//! Solomon's Ring relay, version 2 (PLAN.md section 5, HANDOVER4.md section 4, HANDOVER6.md).
//!
//! Orca starts this program instead of `claude` (設定 > Agent > Claude > コマンド).
//!
//! - Arguments contain `--output-format stream-json`: filter mode. The relay starts the real
//!   `claude` with pipes, forwards the input unchanged, and forwards the output line by line.
//!   It holds each final `assistant` text message of the main agent, asks the core service for
//!   the translation, and sends the message with the translated text.
//! - Prefetch: while Claude writes, the relay sends each finished part of the text (up to the
//!   last blank line) to the core, so the final translation mostly comes from the cache.
//! - Questions: the relay translates the question card of `AskUserQuestion` (the tool call in
//!   the `assistant` message and the `can_use_tool` request), and maps the answer from Orca
//!   back to the English question and option labels before `claude` reads it.
//! - Every other case (a terminal session, `--version`, a short `-p` run): the relay starts
//!   `claude` with the same arguments and the same console, and changes nothing. This must stay
//!   true in every later version: Orca restores terminal sessions with the saved command line.
//!
//! Settings live in `solomons-ring-relay.cfg` beside the executable (the plugin worker writes it),
//! and then in `solomons-ring-relay.user.cfg` (the user's own lines, never touched by the plugin).
//! The files are read at the start and again when one changes (checked at the start of a reply, at
//! each `assistant` line and at a question card).
//!
//! Fail-safe (PLAN-plugin.md step 4): without `solomons-ring-relay.cfg`, or when the core does not
//! answer at the start of a chat, or (relay 0.7.0, core 0.12.0) when the core says that its
//! translator cannot work (`translate_ready: false`: not set up, an unapproved server), the chat
//! runs unchanged: no instruction, no language setting, no translation, so Claude answers as it
//! would without Solomon's Ring. Times in the settings are clamped, and an answer of the core has
//! one deadline and a size limit (review after step 4). Without a `claude` entry,
//! the relay looks for the real Claude Code on PATH and in the usual folders of its installers.
//!
//! The relay reports to the core (`POST /relay/report`) when a chat starts and when it cannot read
//! the stream of `claude`; the reports hold the relay version, the path of `claude` and the kind
//! of a problem, never text.
//!
//! The relay never writes conversation text to its log: the output of `claude` also holds the
//! account email of the user.

use std::collections::HashMap;
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// What differs between the systems: processes, folders and the search for Claude Code.
#[cfg_attr(windows, path = "sys_windows.rs")]
#[cfg_attr(unix, path = "sys_unix.rs")]
mod sys;

const CFG_NAME: &str = "solomons-ring-relay.cfg";
const USER_CFG_NAME: &str = "solomons-ring-relay.user.cfg";
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The only argument that the relay answers itself (the plugin checks its copy with it).
const VERSION_FLAG: &str = "--solomons-ring-relay-version";
/// Prints, as JSON, the Claude Code that the relay would start (for the setup panel).
const FIND_FLAG: &str = "--solomons-ring-find-claude";
/// Set for the program that the relay starts: `<process id of the relay>:<relays in a row>`.
const CHAIN_ENV: &str = "SOLOMONS_RING_RELAY_CHAIN";
/// A relay may start one other relay (a copy named as Claude Code), never a third one in a row.
const MAX_CHAIN: u32 = 2;

/// How many relays started each other directly before this one. Copies of the relay that name each
/// other as `claude` would start processes without end. The variable also reaches everything that
/// Claude itself starts, so it counts only when its process is this relay's own parent: a relay
/// that a tool of a chat starts begins at 0. `:exec` (macOS): the relay became this program, so the
/// process is this one itself.
fn relays_before() -> u32 {
    let Some((pid, count, exec)) = env::var(CHAIN_ENV).ok().and_then(|v| {
        let (pid, rest) = v.split_once(':')?;
        let (count, exec) = rest.strip_suffix(":exec").map_or((rest, false), |count| (count, true));
        Some((pid.parse::<u32>().ok()?, count.parse::<u32>().ok()?, exec))
    }) else {
        return 0;
    };
    let mine = if exec { Some(std::process::id()) } else { sys::parent_pid() };
    if mine == Some(pid) { count } else { 0 }
}

// ---------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Default)]
struct Config {
    /// The real Claude Code program.
    claude: Option<PathBuf>,
    /// Arguments put before the arguments that Orca passes (tests).
    claude_args: Vec<OsString>,
    /// Plain pipe: filter mode changes nothing, adds no instruction and no setting.
    plain: bool,
    /// host:port of the core service.
    core: String,
    /// The program and the arguments that start the core service when it does not answer.
    core_start: Vec<OsString>,
    /// The core's access token file (step 2). Default: `core.token` in the data folder.
    core_token_file: Option<PathBuf>,
    /// How long the core may work on one reply.
    deadline_ms: u64,
    /// Send finished parts of the text to the core while Claude still writes.
    prefetch: bool,
    /// Translate the question cards of AskUserQuestion.
    questions: bool,
    /// How long the core may work on one question card.
    question_deadline_ms: u64,
    /// Put the English original under the translation in a closed <details> block.
    fold: bool,
    /// The label of the folded original. Empty: the label that the core gives for its language.
    fold_label: String,
    /// A file whose text is added to the system prompt (filter mode only). `{user_language}` in
    /// it becomes `user_language`.
    instruction_file: Option<PathBuf>,
    /// The English name of the user's language, for the instruction. Empty: asked from the core.
    user_language: String,
    /// The value of the `language` setting of Claude Code (filter mode only). Empty: not set.
    language: String,
    /// How long a new chat waits for the core to answer before it runs unchanged.
    core_wait_ms: u64,
    /// Events and timings only, never text.
    log: bool,
    log_dir: Option<PathBuf>,
    /// The settings file exists. Without it, every chat runs unchanged.
    found: bool,
    /// Modification times of the settings file and of the user's file.
    mtimes: (Option<SystemTime>, Option<SystemTime>),
}

/// Removes surrounding quotes. Backslashes stay as they are: values are mostly Windows paths.
fn unquote(value: &str) -> String {
    let v = value.trim();
    let v = if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') { &v[1..v.len() - 1] } else { v };
    v.to_owned()
}

fn on(value: &str) -> bool {
    matches!(value.trim().to_ascii_lowercase().as_str(), "on" | "true" | "1" | "yes")
}

fn mtime_of(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// The user's own settings file beside the main one.
fn user_cfg_path(path: &Path) -> PathBuf {
    path.with_file_name(USER_CFG_NAME)
}

/// Upper limits of the times in the settings (the core's own deadline limit is 600 s).
const MAX_DEADLINE_MS: u64 = 600_000;
const MAX_CORE_WAIT_MS: u64 = 30_000;
/// The largest answer of the core that the relay reads (a translated reply is far smaller).
const MAX_ANSWER: usize = 16 * 1024 * 1024;

impl Config {
    fn load(path: &Path) -> Config {
        let mut cfg = Config {
            core: "127.0.0.1:8790".to_owned(),
            deadline_ms: 30_000,
            prefetch: true,
            questions: true,
            question_deadline_ms: 20_000,
            fold: true,
            core_wait_ms: 2_500,
            ..Config::default()
        };
        cfg.core_token_file = sys::data_dir().map(|d| d.join("core.token"));
        let user = user_cfg_path(path);
        cfg.mtimes = (mtime_of(path), mtime_of(&user));
        cfg.found = path.is_file();
        // The user's lines come last, so they win (lists such as claude_arg add to the main file).
        for file in [path, user.as_path()] {
            if let Ok(text) = fs::read_to_string(file) {
                cfg.apply(&text);
            }
        }
        cfg
    }

    fn apply(&mut self, text: &str) {
        let cfg = self;
        for line in text.lines() {
            let line = line.trim_start_matches('\u{feff}').trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else { continue };
            let value = value.trim();
            let path_value = || if value.is_empty() { None } else { Some(PathBuf::from(unquote(value))) };
            match key.trim() {
                "claude" => cfg.claude = path_value(),
                "claude_arg" => cfg.claude_args.push(OsString::from(unquote(value))),
                "plain" => cfg.plain = on(value),
                "core" => cfg.core = unquote(value),
                "core_start" => cfg.core_start.push(OsString::from(unquote(value))),
                "core_token_file" => cfg.core_token_file = path_value(),
                // Times are clamped: a huge value must not overflow or hold a chat forever.
                "deadline_ms" => cfg.deadline_ms = value.parse::<u64>().unwrap_or(30_000).clamp(1_000, MAX_DEADLINE_MS),
                "prefetch" => cfg.prefetch = on(value),
                "questions" => cfg.questions = on(value),
                "question_deadline_ms" => cfg.question_deadline_ms = value.parse::<u64>().unwrap_or(20_000).clamp(1_000, MAX_DEADLINE_MS),
                "fold" => cfg.fold = on(value),
                "fold_label" => cfg.fold_label = unquote(value),
                "instruction_file" => cfg.instruction_file = path_value(),
                "user_language" => cfg.user_language = unquote(value),
                "language" => cfg.language = unquote(value),
                "core_wait_ms" => cfg.core_wait_ms = value.parse::<u64>().unwrap_or(2_500).min(MAX_CORE_WAIT_MS),
                "log" => cfg.log = on(value),
                "log_dir" => cfg.log_dir = path_value(),
                _ => {}
            }
        }
    }

    /// Reloads the files when one changed. Returns true after a reload.
    fn refresh(&mut self, path: &Path) -> bool {
        let now = (mtime_of(path), mtime_of(&user_cfg_path(path)));
        if now == self.mtimes {
            return false;
        }
        *self = Config::load(path);
        use_token_file(self);
        true
    }
}

// ---------------------------------------------------------------------------------------------
// Log: events and timings, never conversation text.
// ---------------------------------------------------------------------------------------------

/// A larger log is put aside as `relay.log.1` when a relay starts; one old part is kept.
const MAX_LOG: u64 = 5 * 1024 * 1024;

/// Other relays that run keep writing to the file that they opened, now `relay.log.1`. When the
/// rename fails, the log only goes on growing until the next start.
fn rotate_log(path: &Path) {
    if fs::metadata(path).is_ok_and(|m| m.len() > MAX_LOG) {
        let _ = fs::rename(path, path.with_file_name("relay.log.1"));
    }
}

#[derive(Clone)]
struct Log {
    file: Option<Arc<Mutex<File>>>,
    start: Instant,
}

impl Log {
    fn open(cfg: &Config) -> Log {
        let start = Instant::now();
        let file = (|| {
            if !cfg.log {
                return None;
            }
            let dir = cfg.log_dir.as_ref()?;
            fs::create_dir_all(dir).ok()?;
            let path = dir.join("relay.log");
            rotate_log(&path);
            let file = OpenOptions::new().create(true).append(true).open(path).ok()?;
            Some(Arc::new(Mutex::new(file)))
        })();
        Log { file, start }
    }

    fn note(&self, text: &str) {
        let Some(file) = &self.file else { return };
        let wall = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let line = format!("{} pid={} +{}ms {}\n", wall, std::process::id(), self.start.elapsed().as_millis(), text);
        if let Ok(mut f) = file.lock() {
            let _ = f.write_all(line.as_bytes());
        }
    }
}

fn trim_eol(line: &[u8]) -> &[u8] {
    let mut end = line.len();
    while end > 0 && (line[end - 1] == b'\n' || line[end - 1] == b'\r') {
        end -= 1;
    }
    &line[..end]
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

fn is_stream_json(args: &[OsString]) -> bool {
    args.iter().enumerate().any(|(i, a)| {
        a == OsStr::new("--output-format=stream-json")
            || (a == OsStr::new("--output-format") && args.get(i + 1).is_some_and(|v| v == OsStr::new("stream-json")))
    })
}

/// A run of `claude -p`: a short run without a chat (Orca's discovery runs). No instruction.
fn is_print_run(args: &[OsString]) -> bool {
    args.iter().any(|a| a == OsStr::new("-p") || a == OsStr::new("--print"))
}

/// Adds the instruction to the system prompt. An `--append-system-prompt` that is already in
/// the arguments keeps its text, and the instruction follows it.
fn add_instruction(args: &mut Vec<OsString>, instruction: &str) -> &'static str {
    const FLAG: &str = "--append-system-prompt";
    for i in 0..args.len() {
        let Some(arg) = args[i].to_str().map(str::to_owned) else { continue };
        if arg == FLAG && i + 1 < args.len() {
            let mut merged = args[i + 1].clone();
            merged.push("\n\n");
            merged.push(instruction);
            args[i + 1] = merged;
            return "merged into the existing --append-system-prompt";
        }
        if let Some(rest) = arg.strip_prefix("--append-system-prompt=") {
            args[i] = OsString::from(format!("{FLAG}={rest}\n\n{instruction}"));
            return "merged into the existing --append-system-prompt=";
        }
    }
    args.insert(0, OsString::from(instruction));
    args.insert(0, OsString::from(FLAG));
    "added as a new --append-system-prompt"
}

/// Sets the `language` setting of Claude Code through `--settings` (HANDOVER4.md 4, rule 2).
/// An existing `--settings` value keeps its other keys.
fn set_language(args: &mut Vec<OsString>, language: &str) -> &'static str {
    const FLAG: &str = "--settings";
    for i in 0..args.len() {
        let Some(arg) = args[i].to_str().map(str::to_owned) else { continue };
        let (value, inline) = if arg == FLAG && i + 1 < args.len() {
            (args[i + 1].to_str().map(str::to_owned), false)
        } else if let Some(rest) = arg.strip_prefix("--settings=") {
            (Some(rest.to_owned()), true)
        } else {
            continue;
        };
        let Some(value) = value else { return "NOT set: the --settings value is not text" };
        // The value is JSON text or the path of a JSON file.
        let text = if value.trim_start().starts_with('{') {
            value
        } else {
            match fs::read_to_string(&value) {
                Ok(text) => text,
                Err(_) => return "NOT set: cannot read the --settings file",
            }
        };
        let Ok(Value::Object(mut map)) = serde_json::from_str::<Value>(&text) else {
            return "NOT set: the --settings value is not a JSON object";
        };
        map.insert("language".to_owned(), Value::String(language.to_owned()));
        let merged = Value::Object(map).to_string();
        if inline {
            args[i] = OsString::from(format!("{FLAG}={merged}"));
        } else {
            args[i + 1] = OsString::from(merged);
        }
        return "merged into the existing --settings";
    }
    let mut map = serde_json::Map::new();
    map.insert("language".to_owned(), Value::String(language.to_owned()));
    args.insert(0, OsString::from(Value::Object(map).to_string()));
    args.insert(0, OsString::from(FLAG));
    "added as a new --settings"
}

// ---------------------------------------------------------------------------------------------
// Core service: a minimal HTTP/1.1 client (127.0.0.1 only, Connection: close).
// ---------------------------------------------------------------------------------------------

/// The core's address, only on this PC: chat text and the token never go elsewhere (review after
/// step 4), whatever a settings file says.
fn addr_of(core: &str) -> Option<SocketAddr> {
    core.to_socket_addrs().ok()?.find(|a| a.ip().is_loopback())
}

/// The core's token file, from the current settings (also after a reload). The token is read at
/// each request: the core makes a new one at each start (step 2).
static TOKEN_FILE: Mutex<Option<PathBuf>> = Mutex::new(None);

fn use_token_file(cfg: &Config) {
    if let Ok(mut file) = TOKEN_FILE.lock() {
        file.clone_from(&cfg.core_token_file);
    }
}

fn auth_header() -> String {
    let file = TOKEN_FILE.lock().ok().and_then(|f| f.clone());
    file.and_then(|p| fs::read_to_string(p).ok())
        .map(|t| t.trim().to_owned())
        .filter(|t| !t.is_empty() && t.bytes().all(|b| b.is_ascii_alphanumeric()))
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default()
}

fn http(core: &str, method: &str, path: &str, body: &[u8], timeout: Duration) -> Result<(u16, Vec<u8>), String> {
    let addr = addr_of(core).ok_or("bad core address")?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(timeout)).map_err(|e| e.to_string())?;
    stream.set_write_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {core}\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        auth_header(),
        body.len()
    );
    stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body)).map_err(|e| e.to_string())?;
    // One deadline for the whole answer (a slow drip of bytes must not hold the relay), and a size
    // limit (review after step 4).
    let until = Instant::now().checked_add(timeout).ok_or("bad timeout")?;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("the answer took too long".to_owned());
        }
        stream.set_read_timeout(Some(left)).map_err(|e| e.to_string())?;
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > MAX_ANSWER {
                    return Err("the answer is too large".to_owned());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let split = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or("no header end")?;
    let status_line = String::from_utf8_lossy(&buf[..split]);
    let code = status_line.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("bad status line")?;
    Ok((code, buf[split + 4..].to_vec()))
}

/// What `/health` says: no core, a core whose translator can work, or a core whose settings do not
/// let it translate (no settings yet, an unapproved server; core 0.12 and newer).
enum CoreHealth {
    Down,
    Ready,
    NotReady(String),
}

fn core_health(core: &str) -> CoreHealth {
    let Ok((200, body)) = http(core, "GET", "/health", b"", Duration::from_secs(2)) else { return CoreHealth::Down };
    let Ok(value) = serde_json::from_slice::<Value>(&body) else { return CoreHealth::Down };
    if value.get("name").and_then(Value::as_str) != Some("solomons-ring-core") {
        return CoreHealth::Down;
    }
    // A core older than 0.12 has no `translate_ready`: it counts as ready, as before.
    match value.get("translate_ready").and_then(Value::as_bool) {
        Some(false) => CoreHealth::NotReady(value.get("not_ready").and_then(Value::as_str).unwrap_or("unknown").to_owned()),
        _ => CoreHealth::Ready,
    }
}

fn core_alive(core: &str) -> bool {
    !matches!(core_health(core), CoreHealth::Down)
}

/// Starts the core service when it does not answer. The start command detaches the core, so the
/// core does not belong to the process tree of this chat.
fn ensure_core(cfg: &Config, log: &Log) -> bool {
    if core_alive(&cfg.core) {
        return true;
    }
    let Some((program, args)) = cfg.core_start.split_first() else {
        log.note("core does not answer, and core_start is not set");
        return false;
    };
    // The core must not keep the folder of a chat in use.
    let home = env::temp_dir();
    let child = sys::spawn_detached(|| {
        let mut command = Command::new(program);
        command.args(args).current_dir(&home).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        command
    });
    match child {
        Ok(mut child) => {
            // The start command returns at once after it has started the real core.
            let _ = child.wait();
        }
        Err(error) => {
            log.note(&format!("cannot start the core: {error}"));
            return false;
        }
    }
    for _ in 0..40 {
        thread::sleep(Duration::from_millis(150));
        if core_alive(&cfg.core) {
            log.note("core started");
            return true;
        }
    }
    log.note("core did not answer after the start");
    false
}

/// Whether a new chat can use the core. The plugin worker starts the core; a chat that starts with
/// Orca may wait a moment for it. A `core_start` command (set by hand) starts the core instead.
/// A core that answers but cannot translate (review after step 4) also leaves the chat unchanged:
/// otherwise Claude would answer in English and nothing would translate it.
fn core_available(cfg: &Config, log: &Log) -> bool {
    if !cfg.core_start.is_empty() && !ensure_core(cfg, log) {
        return false;
    }
    let until = Instant::now().checked_add(Duration::from_millis(cfg.core_wait_ms)).unwrap_or_else(Instant::now);
    loop {
        match core_health(&cfg.core) {
            CoreHealth::Ready => return true,
            CoreHealth::NotReady(reason) => {
                log.note(&format!("the core answers, but its translator is not ready ({reason})"));
                return false;
            }
            CoreHealth::Down => {}
        }
        if Instant::now() >= until {
            return false;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

/// Reports to the core: the start of a chat, or a problem with the stream. Never text. A core
/// older than 0.11 answers 404, which is ignored. At most two reports per chat, each waiting at
/// most 2 s, so they are sent at once (a thread could end with a short chat before it sends).
struct Reporter {
    core: String,
    claude: String,
    /// This relay's own path (the panel compares it with the plugin's copy).
    relay: String,
    problem_sent: AtomicBool,
    log: Log,
    pending: Mutex<Vec<thread::JoinHandle<()>>>,
}

impl Reporter {
    fn send(&self, core: &str, path: &str, body: Value) {
        match http(core, "POST", path, body.to_string().as_bytes(), Duration::from_secs(2)) {
            Ok((200, _)) => {}
            Ok((code, _)) => self.log.note(&format!("{path}: core answered {code}")),
            Err(e) => self.log.note(&format!("{path}: {e}")),
        }
    }

    fn chat(self: &Arc<Self>) {
        self.send_later("/relay/report", serde_json::json!({ "event": "chat", "version": VERSION, "claude": self.claude, "path": self.relay }));
    }

    /// The first problem of a chat goes to the core, in a thread: the output never waits for it
    /// (review after step 4). The log gets each kind.
    fn problem(self: &Arc<Self>, kind: &str) {
        self.log.note(&format!("stream problem: {kind}"));
        if !self.problem_sent.swap(true, Ordering::SeqCst) {
            self.send_later("/relay/report", serde_json::json!({ "event": "problem", "version": VERSION, "kind": kind }));
        }
    }

    /// Sends in a thread; `finish` waits for it at the end of the chat (a short chat must not end
    /// before its report is sent; each report waits at most 2 s).
    fn send_later(self: &Arc<Self>, path: &'static str, body: Value) {
        self.send_to(self.core.clone(), path, body);
    }

    fn send_to(self: &Arc<Self>, core: String, path: &'static str, body: Value) {
        let me = Arc::clone(self);
        let handle = thread::spawn(move || me.send(&core, path, body));
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|h| !h.is_finished());
        pending.push(handle);
    }

    /// Claude calls the document tool: the core serves a caller without a token only for documents
    /// that it knows (relay 0.10.0, core 0.21.0). Orca cannot give the tool a token.
    fn documents(self: &Arc<Self>, core: &str, line: &[u8]) {
        for path in document_paths(line) {
            self.send_to(core.to_owned(), "/documents/expect", serde_json::json!({ "path": path }));
        }
    }

    fn finish(&self) {
        let handles: Vec<_> = self.pending.lock().unwrap().drain(..).collect();
        for h in handles {
            let _ = h.join();
        }
    }
}

/// How to start the real Claude Code: a program and the arguments before the chat's own.
#[derive(Debug, Clone)]
struct Launch {
    program: PathBuf,
    prefix: Vec<OsString>,
    /// `exe`: a program that starts by itself; `shim`: the target of an npm or pnpm `claude.cmd`.
    kind: &'static str,
}

/// The real Claude Code: the first one in the folders on PATH, then in the usual folders
/// (`sys::usual_dirs`). Never the relay itself (Orca may put the relay's folder on PATH).
fn find_claude(exe: &Path) -> Option<Launch> {
    let me = fs::canonicalize(exe).ok();
    let not_me = |c: &Path| c.is_file() && fs::canonicalize(c).ok() != me;
    let mut dirs: Vec<PathBuf> = env::var_os("PATH").map(|p| env::split_paths(&p).filter(|d| d.is_absolute()).collect()).unwrap_or_default();
    dirs.extend(sys::usual_dirs());
    dirs.iter().find_map(|dir| sys::claude_in(dir, &not_me))
}

#[derive(Debug)]
struct Translation {
    text: String,
    status: String,
    /// The core's label for the folded original.
    fold_label: String,
    /// `/translate/items`: one (text, translated) per string sent.
    items: Vec<(String, bool)>,
}

fn request_translation(core: &str, text: &str, session: &str, deadline_ms: u64) -> Result<Translation, String> {
    let cwd = env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let body = serde_json::json!({ "text": text, "session": session, "cwd": cwd, "deadline_ms": deadline_ms }).to_string();
    let (code, reply) = http(core, "POST", "/translate", body.as_bytes(), Duration::from_millis(deadline_ms + 5_000))?;
    if code != 200 {
        return Err(format!("core answered {code}"));
    }
    let value: Value = serde_json::from_slice(&reply).map_err(|e| e.to_string())?;
    Ok(Translation {
        text: value.get("text").and_then(Value::as_str).unwrap_or_default().to_owned(),
        status: value.get("status").and_then(Value::as_str).unwrap_or_default().to_owned(),
        fold_label: value.get("fold_label").and_then(Value::as_str).unwrap_or_default().to_owned(),
        items: Vec::new(),
    })
}

/// Short separate strings (a question card) through `/translate/items` (core 0.10): one answer per
/// string, so no list has to be parsed back.
fn request_items(core: &str, items: &[String], session: &str, deadline_ms: u64) -> Result<Translation, String> {
    let cwd = env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let body = serde_json::json!({ "items": items, "session": session, "cwd": cwd, "deadline_ms": deadline_ms }).to_string();
    let (code, reply) = http(core, "POST", "/translate/items", body.as_bytes(), Duration::from_millis(deadline_ms + 5_000))?;
    if code != 200 {
        return Err(format!("core answered {code}"));
    }
    let value: Value = serde_json::from_slice(&reply).map_err(|e| e.to_string())?;
    let list = value.get("items").and_then(Value::as_array).ok_or("no items in the answer")?;
    if list.len() != items.len() {
        return Err(format!("{} items in the answer for {} strings", list.len(), items.len()));
    }
    Ok(Translation {
        text: String::new(),
        status: value.get("status").and_then(Value::as_str).unwrap_or_default().to_owned(),
        fold_label: String::new(),
        items: list
            .iter()
            .map(|i| (i.get("text").and_then(Value::as_str).unwrap_or_default().to_owned(), i.get("translated").and_then(Value::as_bool).unwrap_or(false)))
            .collect(),
    })
}

/// The English name of the core's target language, from `/health`; empty when the core does not answer.
fn core_language(core: &str) -> String {
    match http(core, "GET", "/health", b"", Duration::from_secs(2)) {
        Ok((200, body)) => serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.get("language_name").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// The instruction text with `{user_language}` filled in.
fn fill_instruction(text: &str, user_language: &str) -> String {
    let name = if user_language.trim().is_empty() { "the user's language" } else { user_language.trim() };
    text.replace("\r\n", "\n").trim().replace("{user_language}", name)
}

// ---------------------------------------------------------------------------------------------
// Waiting: a translation result, or an interrupt on the input, or the deadline.
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct WaitState {
    interrupted: bool,
    /// Results by ticket.
    done: Vec<(u64, Result<Translation, String>)>,
}

type Shared = Arc<(Mutex<WaitState>, Condvar)>;

enum Outcome {
    Done(Result<Translation, String>),
    Interrupted,
    Timeout,
}

fn translate_waiting(shared: &Shared, ticket: u64, core: String, text: String, session: String, deadline_ms: u64) -> Outcome {
    wait_for(shared, ticket, deadline_ms, move || request_translation(&core, &text, &session, deadline_ms))
}

/// Runs a request to the core in a thread and waits for it, for an interrupt, or for the deadline.
fn wait_for(shared: &Shared, ticket: u64, deadline_ms: u64, job: impl FnOnce() -> Result<Translation, String> + Send + 'static) -> Outcome {
    {
        let shared = Arc::clone(shared);
        thread::spawn(move || {
            let r = job();
            let (m, cv) = &*shared;
            m.lock().unwrap().done.push((ticket, r));
            cv.notify_all();
        });
    }
    let (m, cv) = &**shared;
    let until = Instant::now() + Duration::from_millis(deadline_ms.saturating_add(3_000));
    let mut st = m.lock().unwrap();
    // Results that came after their waiter gave up (tickets grow): nobody takes them any more.
    st.done.retain(|(t, _)| *t >= ticket);
    loop {
        if let Some(pos) = st.done.iter().position(|(t, _)| *t == ticket) {
            return Outcome::Done(st.done.swap_remove(pos).1);
        }
        if st.interrupted {
            return Outcome::Interrupted;
        }
        let now = Instant::now();
        if now >= until {
            return Outcome::Timeout;
        }
        st = cv.wait_timeout(st, until - now).unwrap().0;
    }
}

// ---------------------------------------------------------------------------------------------
// Rewrite of the final assistant message
// ---------------------------------------------------------------------------------------------

/// The text that Orca shows: the translation, and the original in a closed block. The label comes
/// from the settings, else from the core, else it is English.
fn compose(translated: &str, original: &str, cfg: &Config, core_label: &str) -> String {
    let mut out = translated.trim_end().to_owned();
    if cfg.fold {
        // An Orca directive must appear once, so the folded copy leaves it out.
        let folded: Vec<&str> = original.lines().filter(|l| !l.trim_start().starts_with("::orca-")).collect();
        out.push_str("\n\n<details>\n<summary>");
        let label = [cfg.fold_label.as_str(), core_label].into_iter().find(|l| !l.trim().is_empty()).unwrap_or("Original (English)");
        out.push_str(label);
        out.push_str("</summary>\n\n");
        out.push_str(folded.join("\n").trim_end());
        out.push_str("\n\n</details>");
    }
    out
}

/// The text blocks of a final assistant message of the main agent.
fn texts_of(value: &Value) -> Option<Vec<String>> {
    if value.get("type")?.as_str()? != "assistant" {
        return None;
    }
    if !value.get("parent_tool_use_id").is_none_or(Value::is_null) {
        return None;
    }
    let content = value.get("message")?.get("content")?.as_array()?;
    let texts: Vec<String> = content
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter(|t| !t.trim().is_empty())
        .map(str::to_owned)
        .collect();
    if texts.is_empty() { None } else { Some(texts) }
}

fn replace_texts(value: &mut Value, new_texts: &[Option<String>]) -> bool {
    let Some(content) = value.get_mut("message").and_then(|m| m.get_mut("content")).and_then(Value::as_array_mut) else {
        return false;
    };
    let mut i = 0;
    let mut changed = false;
    for block in content {
        if block.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let Some(Value::String(text)) = block.get_mut("text") else { continue };
        if text.trim().is_empty() {
            continue;
        }
        if let Some(Some(new_text)) = new_texts.get(i) {
            *text = new_text.clone();
            changed = true;
        }
        i += 1;
    }
    changed
}

fn serialize_like(value: &Value, original_line: &[u8]) -> Option<Vec<u8>> {
    // Some line readers treat U+2028 and U+2029 as line ends. Keep them escaped.
    let json = serde_json::to_string(value).ok()?.replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
    let mut out = json.into_bytes();
    out.extend_from_slice(&original_line[trim_eol(original_line).len()..]);
    Some(out)
}

// ---------------------------------------------------------------------------------------------
// Prefetch: finished parts of the text go to the core while Claude still writes.
// ---------------------------------------------------------------------------------------------

/// The text of the main agent's text blocks, as the stream events build it.
#[derive(Default)]
struct StreamText {
    /// Block index -> (text so far, length already sent to the core).
    blocks: HashMap<u64, (String, usize)>,
}

impl StreamText {
    /// Reads one `stream_event` line. Returns (block index, finished part) when a new part ends
    /// with a blank line.
    fn feed(&mut self, value: &Value) -> Option<(u64, String)> {
        if !value.get("parent_tool_use_id").is_none_or(Value::is_null) {
            return None;
        }
        let event = value.get("event")?;
        match event.get("type")?.as_str()? {
            "message_start" => {
                self.blocks.clear();
                None
            }
            "content_block_start" => {
                let index = event.get("index")?.as_u64()?;
                if event.get("content_block")?.get("type")?.as_str()? == "text" {
                    self.blocks.insert(index, (String::new(), 0));
                }
                None
            }
            "content_block_delta" => {
                let index = event.get("index")?.as_u64()?;
                let delta = event.get("delta")?;
                if delta.get("type")?.as_str()? != "text_delta" {
                    return None;
                }
                let piece = delta.get("text")?.as_str()?;
                let (text, sent) = self.blocks.entry(index).or_default();
                text.push_str(piece);
                let end = text.rfind("\n\n")? + 2;
                if end <= *sent {
                    return None;
                }
                *sent = end;
                Some((index, text[..end].to_owned()))
            }
            _ => None,
        }
    }
}

/// One worker per relay sends the parts. A newer part of the same block replaces an older part
/// that still waits, because it contains it.
fn start_prefetcher(core: String, ready: Arc<AtomicBool>, log: Log) -> mpsc::Sender<(String, u64, String)> {
    let (tx, rx) = mpsc::channel::<(String, u64, String)>();
    thread::spawn(move || {
        let cwd = env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let mut sent = 0u64;
        while let Ok(first) = rx.recv() {
            let mut batch = vec![first];
            while let Ok(next) = rx.try_recv() {
                batch.retain(|(s, i, _)| !(*s == next.0 && *i == next.1));
                batch.push(next);
            }
            // The core may still be starting; the parts wait a little for it.
            let until = Instant::now() + Duration::from_secs(10);
            while !ready.load(Ordering::SeqCst) && Instant::now() < until {
                thread::sleep(Duration::from_millis(100));
            }
            if !ready.load(Ordering::SeqCst) {
                continue;
            }
            for (session, _, text) in batch {
                let body = serde_json::json!({ "text": text, "session": session, "cwd": cwd }).to_string();
                match http(&core, "POST", "/prefetch", body.as_bytes(), Duration::from_secs(3)) {
                    Ok((200, _)) => {
                        sent += 1;
                        if sent == 1 {
                            log.note("prefetch: first part sent");
                        }
                    }
                    Ok((code, _)) => log.note(&format!("prefetch: core answered {code}")),
                    Err(e) => log.note(&format!("prefetch: {e}")),
                }
            }
        }
    });
    tx
}

// ---------------------------------------------------------------------------------------------
// Questions: the card of AskUserQuestion in the user's language, the answer back in English.
// ---------------------------------------------------------------------------------------------

const RECOMMENDED: &str = "(Recommended)";

/// The key under which Orca and Claude Code put the answer of one question.
fn question_id(question: &Value, index: usize) -> String {
    let text = |k: &str| question.get(k).and_then(Value::as_str).filter(|t| !t.trim().is_empty()).map(str::to_owned);
    text("question").or_else(|| text("header")).unwrap_or_else(|| format!("question-{}", index + 1))
}

struct AskQuestionMap {
    /// The key of the answer in the translated card, and in the original.
    id_ja: String,
    id_en: String,
    options: Vec<OptionMap>,
}

/// One option of a question: what Orca can send for the translated card, and the same for the
/// original card.
struct OptionMap {
    label_ja: String,
    label_en: String,
    /// Translated and original description, for answers of the form `label — description`.
    description_ja: Option<String>,
    description_en: Option<String>,
}

/// Orca 1.4.307 sends a picked option as `label — description`, at most 1 KiB (Orca's
/// `optionAnswerWithDescription`); an option without a description sends the label alone. Orca
/// 1.4.327 sends Claude the label alone in every case.
const OPTION_ANSWER_MAX_BYTES: usize = 1024;
const DESCRIPTION_SEPARATOR: &str = " — ";

/// The answer that Orca would send for this option of the original card.
fn option_answer(label: &str, description: Option<&str>) -> String {
    let detail = description.map(str::trim).unwrap_or_default();
    if detail.is_empty() {
        return label.to_owned();
    }
    let prefix = format!("{label}{DESCRIPTION_SEPARATOR}");
    let full = format!("{prefix}{detail}");
    if full.len() <= OPTION_ANSWER_MAX_BYTES {
        return full;
    }
    // A label that alone fills the budget is sent whole, as Orca does.
    let room = OPTION_ANSWER_MAX_BYTES.saturating_sub(prefix.len() + "…".len());
    if room == 0 {
        return label.to_owned();
    }
    let mut end = room.min(detail.len());
    while !detail.is_char_boundary(end) {
        end -= 1;
    }
    format!("{prefix}{}…", &detail[..end])
}

/// One answer string of Orca, for the translated card, in the words of the original card. Only the
/// whole answer that Orca builds for an option counts: a person can also type a text that starts
/// with a label and a dash (relay 0.9.1; before, such a text was replaced by the option).
fn map_option_answer(text: &str, m: &AskQuestionMap) -> String {
    if let Some(o) = m.options.iter().find(|o| o.label_ja == text) {
        return o.label_en.clone();
    }
    match m.options.iter().find(|o| !o.label_ja.is_empty() && is_option_answer(text, o)) {
        Some(o) => option_answer(&o.label_en, o.description_en.as_deref()),
        // Text that the person typed (Other) stays as it is.
        None => text.to_owned(),
    }
}

/// Whether `text` is the `label — description` of this translated option, whole or cut with `…`.
fn is_option_answer(text: &str, o: &OptionMap) -> bool {
    let detail = o.description_ja.as_deref().map(str::trim).unwrap_or_default();
    let Some(rest) = text.strip_prefix(o.label_ja.as_str()).and_then(|rest| rest.strip_prefix(DESCRIPTION_SEPARATOR)) else {
        return false;
    };
    !detail.is_empty() && (rest == detail || text == option_answer(&o.label_ja, Some(detail)))
}

struct AskEntry {
    original: Value,
    translated: Value,
    questions: Vec<AskQuestionMap>,
}

#[derive(Default)]
struct AskState {
    by_tool: HashMap<String, Arc<AskEntry>>,
    by_request: HashMap<String, Arc<AskEntry>>,
}

type AskStore = Arc<Mutex<AskState>>;

#[derive(Clone, Copy)]
enum AskField {
    Question(usize),
    Header(usize),
    Label(usize, usize),
    Description(usize, usize),
}

/// Translates the strings of a question card in one request to `/translate/items`.
fn translate_ask(input: &Value, cfg: &Config, shared: &Shared, ticket: &mut u64, session: &str, log: &Log) -> Option<AskEntry> {
    let questions = input.get("questions")?.as_array()?;
    let mut fields: Vec<(AskField, String)> = Vec::new();
    for (qi, q) in questions.iter().enumerate() {
        let mut add = |field: AskField, text: Option<&str>| {
            if let Some(t) = text.map(str::trim).filter(|t| !t.is_empty()) {
                fields.push((field, t.split_whitespace().collect::<Vec<_>>().join(" ")));
            }
        };
        add(AskField::Question(qi), q.get("question").and_then(Value::as_str));
        add(AskField::Header(qi), q.get("header").and_then(Value::as_str));
        for (oi, o) in q.get("options").and_then(Value::as_array).into_iter().flatten().enumerate() {
            let label = o.get("label").and_then(Value::as_str).map(|l| l.trim().trim_end_matches(RECOMMENDED).trim_end());
            add(AskField::Label(qi, oi), label);
            add(AskField::Description(qi, oi), o.get("description").and_then(Value::as_str));
        }
    }
    if fields.is_empty() {
        return None;
    }
    let strings: Vec<String> = fields.iter().map(|(_, t)| t.clone()).collect();
    *ticket += 1;
    let t0 = Instant::now();
    let (core, owned_session, deadline_ms) = (cfg.core.clone(), session.to_owned(), cfg.question_deadline_ms);
    let outcome = wait_for(shared, *ticket, deadline_ms, move || request_items(&core, &strings, &owned_session, deadline_ms));
    let answers = match outcome {
        Outcome::Done(Ok(t)) if (t.status == "ok" || t.status == "partial") && t.items.iter().any(|(_, done)| *done) => t.items,
        Outcome::Done(Ok(t)) => {
            log.note(&format!("question not translated status={}", t.status));
            return None;
        }
        Outcome::Done(Err(e)) => {
            log.note(&format!("question: core error: {e}"));
            return None;
        }
        Outcome::Interrupted => {
            log.note("question: interrupt released the card");
            return None;
        }
        Outcome::Timeout => {
            log.note("question: core did not answer in time");
            return None;
        }
    };
    let mut translated = input.clone();
    let tq = translated.get_mut("questions")?.as_array_mut()?;
    for ((field, src), (text, done)) in fields.iter().zip(&answers) {
        let out = text.trim();
        // A string that stays English keeps its original text (the core sends it without the mark).
        if !done || out.is_empty() || out == src {
            continue;
        }
        let set = |v: &mut Value, key: &str, text: String| {
            if let Some(obj) = v.as_object_mut() {
                obj.insert(key.to_owned(), Value::String(text));
            }
        };
        match *field {
            AskField::Question(qi) => set(&mut tq[qi], "question", out.to_owned()),
            AskField::Header(qi) => set(&mut tq[qi], "header", out.to_owned()),
            AskField::Label(qi, oi) => {
                let original = questions[qi]["options"][oi]["label"].as_str().unwrap_or_default();
                let text = if original.trim_end().ends_with(RECOMMENDED) { format!("{out} {RECOMMENDED}") } else { out.to_owned() };
                set(&mut tq[qi]["options"][oi], "label", text);
            }
            AskField::Description(qi, oi) => set(&mut tq[qi]["options"][oi], "description", out.to_owned()),
        }
    }
    // Answers come back by question key and by label: both must stay unique.
    let mut maps = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    for (qi, q) in questions.iter().enumerate() {
        let id_en = question_id(q, qi);
        let mut id_ja = question_id(&tq[qi], qi);
        if ids.contains(&id_ja) {
            for key in ["question", "header"] {
                if let (Some(obj), Some(v)) = (tq[qi].as_object_mut(), q.get(key)) {
                    obj.insert(key.to_owned(), v.clone());
                }
            }
            id_ja = id_en.clone();
            // Even the English key collides: the whole card stays English (review after step 4).
            if ids.contains(&id_ja) {
                log.note("question: the keys of the card would collide: the original card passes");
                return None;
            }
        }
        ids.push(id_ja.clone());
        let options: Vec<&Value> = q.get("options").and_then(Value::as_array).into_iter().flatten().collect();
        let en_labels: Vec<String> = options.iter().map(|o| o.get("label").and_then(Value::as_str).unwrap_or_default().to_owned()).collect();
        let mut labels: Vec<(String, String)> = Vec::new();
        for (oi, en) in en_labels.iter().enumerate() {
            let mut ja = tq[qi]["options"][oi]["label"].as_str().unwrap_or_default().to_owned();
            if labels.iter().any(|(j, _)| *j == ja) {
                tq[qi]["options"][oi]["label"] = Value::String(en.clone());
                ja = en.clone();
            }
            labels.push((ja, en.clone()));
        }
        // A fallback label can still equal another label: then all labels of this question stay
        // English, so every answer maps back to exactly one option.
        let unique = labels.iter().enumerate().all(|(i, (j, _))| labels.iter().skip(i + 1).all(|(k, _)| k != j));
        if !unique {
            for (oi, en) in en_labels.iter().enumerate() {
                tq[qi]["options"][oi]["label"] = Value::String(en.clone());
            }
            labels = en_labels.iter().map(|en| (en.clone(), en.clone())).collect();
        }
        let description = |option: &Value| option.get("description").and_then(Value::as_str).map(str::to_owned);
        let options = labels
            .into_iter()
            .zip(&options)
            .enumerate()
            .map(|(oi, ((label_ja, label_en), original))| OptionMap {
                label_ja,
                label_en,
                description_ja: description(&tq[qi]["options"][oi]),
                description_en: description(original),
            })
            .collect();
        maps.push(AskQuestionMap { id_ja, id_en, options });
    }
    log.note(&format!("question translated strings={} ms={}", fields.len(), t0.elapsed().as_millis()));
    Some(AskEntry { original: input.clone(), translated, questions: maps })
}

/// The answer of Orca names the translated card. Claude must read its own English card.
fn map_answer_back(updated: &mut Value, entry: &AskEntry) -> bool {
    let Some(obj) = updated.as_object_mut() else { return false };
    if let Some(q) = entry.original.get("questions") {
        obj.insert("questions".to_owned(), q.clone());
    }
    let find = |key: &str| entry.questions.iter().find(|m| m.id_ja == key);
    if let Some(Value::Object(answers)) = obj.get_mut("answers") {
        let old = std::mem::take(answers);
        for (key, value) in old {
            let Some(m) = find(&key) else {
                answers.insert(key, value);
                continue;
            };
            let label = |v: Value| match v {
                Value::String(t) => Value::String(map_option_answer(&t, m)),
                other => other,
            };
            let value = match value {
                Value::Array(items) => Value::Array(items.into_iter().map(label).collect()),
                other => label(other),
            };
            answers.insert(m.id_en.clone(), value);
        }
    }
    if let Some(Value::Object(notes)) = obj.get_mut("annotations") {
        let old = std::mem::take(notes);
        for (key, value) in old {
            let key = find(&key).map(|m| m.id_en.clone()).unwrap_or(key);
            notes.insert(key, value);
        }
    }
    true
}

/// A `control_response` from Orca to a translated question: the answer in English.
fn map_answer_line(line: &[u8], asks: &AskStore, log: &Log) -> Option<Vec<u8>> {
    let mut value: Value = serde_json::from_slice(trim_eol(line)).ok()?;
    let response = value.get_mut("response")?;
    let request_id = response.get("request_id").and_then(Value::as_str).map(str::to_owned);
    let inner = response.get_mut("response")?;
    let tool_id = inner.get("toolUseID").and_then(Value::as_str).map(str::to_owned);
    let entry = {
        let mut st = asks.lock().unwrap();
        let entry = request_id.as_ref().and_then(|r| st.by_request.remove(r));
        let entry = entry.or_else(|| tool_id.as_ref().and_then(|t| st.by_tool.get(t).cloned()))?;
        if let Some(t) = &tool_id {
            st.by_tool.remove(t);
        }
        entry
    };
    let updated = inner.get_mut("updatedInput")?;
    if !map_answer_back(updated, &entry) {
        return None;
    }
    log.note("question: answer mapped back to English");
    serialize_like(&value, line)
}

// ---------------------------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------------------------

/// Terminal sessions, `--version`, short runs: the same arguments, the same console.
fn run_direct(claude: &Path, prefix: &[OsString], args: &[OsString], chain: &str, log: &Log) -> i32 {
    match sys::run_direct(Command::new(claude).args(prefix).args(args).env(CHAIN_ENV, chain)) {
        Ok(code) => code,
        Err(error) => {
            log.note(&format!("cannot start claude: {error}"));
            eprintln!("solomons-ring-relay: cannot start {}: {error}", claude.display());
            127
        }
    }
}

/// Whether the relay waits for the output of `claude`, and how many lines it has read.
#[derive(Default)]
struct Reading {
    waits: AtomicBool,
    lines: AtomicU64,
}

/// The output of `claude` ends only when nobody holds it any more, also a helper that `claude`
/// started. When `claude` itself has ended and nothing more comes, the relay ends too, and the
/// helpers end with it (relay 0.10.0). A message that still waits for its translation is not cut.
fn end_with_claude(child: &Arc<Mutex<Child>>, tie: &Arc<Mutex<Option<sys::Tie>>>, reading: &Arc<Reading>, group: Option<u32>, reporter: &Arc<Reporter>, log: &Log) {
    let (child, tie, reading, reporter, log) = (Arc::clone(child), Arc::clone(tie), Arc::clone(reading), Arc::clone(reporter), log.clone());
    thread::spawn(move || {
        let mut quiet = 0;
        let mut last = u64::MAX;
        loop {
            thread::sleep(Duration::from_secs(1));
            let ended = child.lock().unwrap().try_wait();
            let Ok(Some(status)) = ended else { continue };
            let lines = reading.lines.load(Ordering::SeqCst);
            quiet = if reading.waits.load(Ordering::SeqCst) && lines == last { quiet + 1 } else { 0 };
            last = lines;
            if quiet < 2 {
                continue;
            }
            log.note("claude has ended, and a program that it started still holds the output: the relay ends");
            if let Some(tie) = tie.lock().unwrap().take() {
                tie.release(group);
            }
            reporter.finish();
            std::process::exit(status.code().unwrap_or(1));
        }
    });
}

#[allow(clippy::too_many_arguments)]
fn run_filter(launch: &Launch, prefix: &[OsString], mut args: Vec<OsString>, mut cfg: Config, cfg_path: &Path, before: u32, chain: &str, log: &Log) -> i32 {
    // Before anything starts: `core_available` below may start the core, which outlives the chat
    // (relay 0.9.1; before, only after the start of `claude`).
    sys::keep_std_handles_private();
    // The path that the reports name: the script of a shim, else the program.
    let claude_path = launch.prefix.first().map(PathBuf::from).unwrap_or_else(|| launch.program.clone());
    // A chat, not a discovery run with `-p`.
    let chat = !is_print_run(&args);
    let mut active = chat && !cfg.plain;
    if active && before > 0 {
        log.note("started by another relay, which translates: this one changes nothing");
        active = false;
    }
    if active && !cfg.found {
        log.note(&format!("no {CFG_NAME}: this chat runs unchanged"));
        active = false;
    }
    // Fail-safe: the instruction "reply in English" only when a translation can follow.
    if active && !core_available(&cfg, log) {
        log.note("the core does not answer or cannot translate: this chat runs unchanged");
        active = false;
    }
    let relay = env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
    let reporter = Arc::new(Reporter { core: cfg.core.clone(), claude: claude_path.display().to_string(), relay, problem_sent: AtomicBool::new(false), log: log.clone(), pending: Mutex::new(Vec::new()) });
    if active {
        if !cfg.language.is_empty() {
            let how = set_language(&mut args, &cfg.language);
            log.note(&format!("language {:?} {how}", cfg.language));
        }
        if let Some(file) = &cfg.instruction_file {
            match fs::read_to_string(file) {
                Ok(text) if !text.trim().is_empty() => {
                    // The same bytes in every session keep the prompt cache valid.
                    let user_language = if !text.contains("{user_language}") || !cfg.user_language.trim().is_empty() {
                        cfg.user_language.clone()
                    } else {
                        core_language(&cfg.core)
                    };
                    let how = add_instruction(&mut args, &fill_instruction(&text, &user_language));
                    log.note(&format!("instruction {how}"));
                }
                Ok(_) => log.note("instruction file is empty"),
                Err(error) => log.note(&format!("cannot read the instruction file: {error}")),
            }
        }
    }

    let mut command = Command::new(&launch.program);
    command.args(prefix).args(&args).env(CHAIN_ENV, chain).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
    let group = sys::own_group(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log.note(&format!("cannot start claude: {error}"));
            eprintln!("solomons-ring-relay: cannot start {}: {error}", launch.program.display());
            return 127;
        }
    };
    let tie = sys::tie_to_relay(&child, group);
    log.note(&format!("filter chat={chat} active={active} claude pid={} ({}) job={}", child.id(), launch.kind, if tie.is_some() { "tied" } else { "NOT tied" }));
    // Reported only once Claude runs (review after step 4); in a thread, so the chat never waits.
    if active {
        reporter.chat();
    }

    // An active chat found the core at its start.
    let core_ready = Arc::new(AtomicBool::new(active));

    // Orca gives an interrupted turn 3 seconds and then closes the process. An interrupt on the
    // input releases every held message at once (HANDOVER4.md 4, rule 1). The flag is cleared by
    // the next user message and by the `result` line that ends the turn.
    let shared: Shared = Arc::new((Mutex::new(WaitState::default()), Condvar::new()));
    let in_shared = Arc::clone(&shared);
    let asks: AskStore = Arc::new(Mutex::new(AskState::default()));
    let in_asks = Arc::clone(&asks);
    let prefetcher = if active { Some(start_prefetcher(cfg.core.clone(), Arc::clone(&core_ready), log.clone())) } else { None };
    let warm_core = if active { Some(cfg.core.clone()) } else { None };

    // Input: forwarded line by line. Only the answer to a translated question changes.
    let mut child_in = child.stdin.take().expect("piped stdin");
    let in_log = log.clone();
    thread::spawn(move || {
        let mut stdin = BufReader::with_capacity(1 << 16, io::stdin().lock());
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            match stdin.read_until(b'\n', &mut line) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) => {
                    in_log.note(&format!("cannot read the input: {error}"));
                    break;
                }
            }
            // Read at the top level: the same words can stand inside a tool result or an answer
            // (relay 0.9.1).
            let stop = is_interrupt(&line);
            let user = top_type(&line) == Some(b"user".as_slice());
            let mut replaced: Option<Vec<u8>> = None;
            if contains(&line, b"\"control_response\"") && contains(&line, b"\"updatedInput\"") {
                let waiting = {
                    let st = in_asks.lock().unwrap();
                    !st.by_request.is_empty() || !st.by_tool.is_empty()
                };
                if waiting {
                    replaced = map_answer_line(&line, &in_asks, &in_log);
                }
            }
            let bytes = replaced.as_deref().unwrap_or(&line);
            if let Err(error) = child_in.write_all(bytes).and_then(|_| child_in.flush()) {
                in_log.note(&format!("cannot write to claude: {error}"));
                break;
            }
            if stop || user {
                let (m, cv) = &*in_shared;
                m.lock().unwrap().interrupted = stop;
                cv.notify_all();
                if stop {
                    in_log.note("interrupt");
                }
            }
            if user {
                // The reply follows soon: let PLaMo load while Claude works.
                if let Some(core) = warm_core.clone() {
                    thread::spawn(move || {
                        let _ = http(&core, "POST", "/warm", b"{}", Duration::from_secs(2));
                    });
                }
            }
        }
        // Dropping the handle closes the input of claude.
        drop(child_in);
    });

    // Output: one JSON message per line, in the original order.
    let mut reader = BufReader::with_capacity(1 << 16, child.stdout.take().expect("piped stdout"));
    let pid = child.id();
    let child = Arc::new(Mutex::new(child));
    let tie = Arc::new(Mutex::new(tie));
    let reading = Arc::new(Reading::default());
    end_with_claude(&child, &tie, &reading, group.then_some(pid), &reporter, log);
    let mut out = io::stdout().lock();
    let mut line: Vec<u8> = Vec::new();
    let mut out_broken = false;
    let mut ticket = 0u64;
    let mut stream = StreamText::default();
    // The session of the chat, for a question card whose request comes before its tool call: the
    // request itself names no session (relay 0.9.1).
    let mut session = String::new();
    // Lines that no byte pattern matched are parsed, up to this many per chat, to see whether
    // Claude Code changed its format (for example spaces in the JSON).
    let mut checks_left = if active { 200u32 } else { 0 };
    loop {
        line.clear();
        reading.waits.store(true, Ordering::SeqCst);
        let read = reader.read_until(b'\n', &mut line);
        reading.waits.store(false, Ordering::SeqCst);
        reading.lines.fetch_add(1, Ordering::SeqCst);
        match read {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) => {
                log.note(&format!("cannot read from claude: {error}"));
                break;
            }
        }
        let mut replaced: Option<Vec<u8>> = None;
        let kind = if line.first() == Some(&b'{') { top_type(&line) } else { None };
        if active
            && (kind == Some(b"system".as_slice()) || kind == Some(b"assistant".as_slice()))
            && let Some(id) = top_string(&line, b"session_id").and_then(|id| std::str::from_utf8(id).ok())
            && !id.is_empty()
            && id != session
        {
            session = id.to_owned();
        }
        // Changed settings count from the next reply or question card on: at its first stream
        // event (so `prefetch` and `plain` apply to the whole reply), not at every small piece.
        if active
            && (kind == Some(b"assistant".as_slice())
                || (kind == Some(b"stream_event".as_slice()) && contains(&line, b"\"message_start\""))
                || (kind == Some(b"control_request".as_slice()) && contains(&line, b"\"AskUserQuestion\"")))
            && cfg.refresh(cfg_path)
        {
            log.note(&format!("settings reloaded: plain={} fold={} deadline_ms={}", cfg.plain, cfg.fold, cfg.deadline_ms));
        }
        // In every chat, also a paused one: the document tool works there too. The core's address and
        // the token file may have changed since the start.
        if chat && before == 0 && kind == Some(b"assistant".as_slice()) && contains(&line, DOCUMENT_TOOL) {
            if !active {
                cfg.refresh(cfg_path);
            }
            reporter.documents(&cfg.core, &line);
        }
        if active && kind == Some(b"stream_event".as_slice()) {
            if let Some(tx) = &prefetcher
                && cfg.prefetch
                && !cfg.plain
                && (contains(&line, b"\"text_delta\"") || contains(&line, b"\"message_start\"") || contains(&line, b"\"content_block_start\""))
                && let Ok(value) = serde_json::from_slice::<Value>(trim_eol(&line))
                && let Some((index, text)) = stream.feed(&value)
            {
                let session = value.get("session_id").and_then(Value::as_str).unwrap_or_default().to_owned();
                let _ = tx.send((session, index, text));
            }
        } else if active && kind == Some(b"assistant".as_slice()) {
            if !cfg.plain {
                replaced = translate_line(&line, &cfg, &shared, &mut ticket, &core_ready, &asks, &reporter, log);
            }
        } else if active && !cfg.plain && cfg.questions && kind == Some(b"control_request".as_slice()) && contains(&line, b"\"AskUserQuestion\"") {
            replaced = translate_question_request(&line, &session, &cfg, &shared, &mut ticket, &core_ready, &asks, log);
        } else if kind == Some(b"result".as_slice()) {
            shared.0.lock().unwrap().interrupted = false;
        } else if checks_left > 0 && kind.is_none() && line.first() == Some(&b'{') {
            // Only lines whose type the fast check could not read count (other known types do not).
            checks_left -= 1;
            if let Some(kind) = missed_type(&line) {
                reporter.problem(kind);
            }
        }
        let bytes = replaced.as_deref().unwrap_or(&line);
        if let Err(error) = out.write_all(bytes).and_then(|_| out.flush()) {
            log.note(&format!("cannot write the output: {error}"));
            out_broken = true;
            break;
        }
    }
    drop(reader);
    if out_broken {
        // Nobody reads the output any more, so the session is over.
        sys::end_claude(&mut child.lock().unwrap(), group);
    }
    let code = match child.lock().unwrap().wait() {
        Ok(status) => status.code().unwrap_or(1),
        Err(_) => 1,
    };
    if let Some(tie) = tie.lock().unwrap().take() {
        tie.release(group.then_some(pid));
    }
    log.note(&format!("claude exited with code {code}"));
    reporter.finish();
    code
}

/// The `type` of a JSON line at its top level, written compactly (`"type":"assistant"`), without
/// parsing the line. A `"type":"..."` inside a nested object (for example in a tool's input) does
/// not count (review after step 4). None when the line has no such key at its top level.
fn top_type(line: &[u8]) -> Option<&[u8]> {
    top_string(line, b"type")
}

/// The same for any key: the raw bytes of its string value (only for values without escapes, such
/// as types and ids).
fn top_string<'a>(line: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < line.len() {
        match line[i] {
            b'"' => {
                // A string: find its end (backslash escapes).
                let start = i + 1;
                let mut j = start;
                while j < line.len() && line[j] != b'"' {
                    j += if line[j] == b'\\' { 2 } else { 1 };
                }
                if j >= line.len() {
                    return None;
                }
                if depth == 1 && &line[start..j] == key && line.get(j + 1) == Some(&b':') && line.get(j + 2) == Some(&b'"') {
                    let vs = j + 3;
                    let ve = vs + line[vs..].iter().position(|&b| b == b'"')?;
                    return Some(&line[vs..ve]);
                }
                i = j + 1;
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// A `control_request` of Orca that interrupts the turn. Only a line with the word is parsed.
fn is_interrupt(line: &[u8]) -> bool {
    contains(line, b"\"interrupt\"")
        && serde_json::from_slice::<Value>(trim_eol(line)).is_ok_and(|value| {
            value.get("type").and_then(Value::as_str) == Some("control_request")
                && value.get("request").and_then(|r| r.get("subtype")).and_then(Value::as_str) == Some("interrupt")
        })
}

/// A line that the byte patterns did not match, but whose type the relay must see: Claude Code
/// changed how it writes its JSON. Returns the kind of the problem.
fn missed_type(line: &[u8]) -> Option<&'static str> {
    let value: Value = serde_json::from_slice(trim_eol(line)).ok()?;
    match value.get("type")?.as_str()? {
        "assistant" => Some("an assistant message was not recognised by its bytes"),
        "stream_event" => Some("a stream event was not recognised by its bytes"),
        "result" => Some("a result was not recognised by its bytes"),
        _ => None,
    }
}

fn core_is_ready(cfg: &Config, core_ready: &AtomicBool, log: &Log) -> bool {
    if !core_ready.load(Ordering::SeqCst) {
        if !ensure_core(cfg, log) {
            return false;
        }
        core_ready.store(true, Ordering::SeqCst);
    }
    true
}

/// The end of the tool's name: Claude Code puts the name of the MCP server in front.
const DOCUMENT_TOOL: &[u8] = b"__translate_document\"";

/// The tool of this plugin's MCP server. Orca adds a number or a short hash to a server name that
/// exists already: `solomons-ring-2`, `solomons-ring_b39cb11d`.
fn is_document_tool(name: &str) -> bool {
    name.strip_prefix("mcp__solomons-ring")
        .and_then(|rest| rest.strip_suffix("__translate_document"))
        .is_some_and(|more| more.is_empty() || (more.starts_with(['-', '_']) && more.chars().all(|c| c.is_ascii_hexdigit() || c == '-' || c == '_')))
}

/// The absolute paths of the documents that this message (also one of a subagent) asks to translate.
fn document_paths(line: &[u8]) -> Vec<String> {
    let Ok(value) = serde_json::from_slice::<Value>(trim_eol(line)) else { return Vec::new() };
    let Some(content) = value.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else { return Vec::new() };
    let call = |b: &&Value| {
        b.get("type").and_then(Value::as_str) == Some("tool_use") && b.get("name").and_then(Value::as_str).is_some_and(is_document_tool)
    };
    content
        .iter()
        .filter(call)
        .filter_map(|b| {
            let input = b.get("input")?;
            let path = Path::new(input.get("path")?.as_str()?.trim());
            let full = if path.is_absolute() { path.to_path_buf() } else { Path::new(input.get("cwd")?.as_str()?).join(path) };
            full.is_absolute().then(|| full.to_string_lossy().into_owned())
        })
        .collect()
}

/// The AskUserQuestion calls in an assistant message: (block position, tool use id).
fn ask_calls(value: &Value) -> Vec<(usize, String)> {
    let Some(content) = value.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) else {
        return Vec::new();
    };
    content
        .iter()
        .enumerate()
        .filter(|(_, b)| b.get("type").and_then(Value::as_str) == Some("tool_use") && b.get("name").and_then(Value::as_str) == Some("AskUserQuestion"))
        .filter_map(|(i, b)| Some((i, b.get("id")?.as_str()?.to_owned())))
        .collect()
}

/// Translates the question card once per tool call; the tool call and the request share it.
fn ask_entry(input: &Value, tool_id: &str, session: &str, cfg: &Config, shared: &Shared, ticket: &mut u64, asks: &AskStore, log: &Log) -> Option<Arc<AskEntry>> {
    if let Some(entry) = asks.lock().unwrap().by_tool.get(tool_id) {
        return Some(Arc::clone(entry));
    }
    let entry = Arc::new(translate_ask(input, cfg, shared, ticket, session, log)?);
    let mut st = asks.lock().unwrap();
    // Old cards that were never answered leave after a while.
    if st.by_tool.len() > 50 {
        st.by_tool.clear();
    }
    st.by_tool.insert(tool_id.to_owned(), Arc::clone(&entry));
    Some(entry)
}

/// The `can_use_tool` request of AskUserQuestion: Orca builds the card from its input.
#[allow(clippy::too_many_arguments)]
fn translate_question_request(line: &[u8], session: &str, cfg: &Config, shared: &Shared, ticket: &mut u64, core_ready: &AtomicBool, asks: &AskStore, log: &Log) -> Option<Vec<u8>> {
    let mut value: Value = serde_json::from_slice(trim_eol(line)).ok()?;
    if value.get("type")?.as_str()? != "control_request" {
        return None;
    }
    let request_id = value.get("request_id")?.as_str()?.to_owned();
    let request = value.get("request")?;
    if request.get("subtype")?.as_str()? != "can_use_tool" || request.get("tool_name")?.as_str()? != "AskUserQuestion" {
        return None;
    }
    let tool_id = request.get("tool_use_id").and_then(Value::as_str).unwrap_or(&request_id).to_owned();
    let input = request.get("input")?.clone();
    if shared.0.lock().unwrap().interrupted || !core_is_ready(cfg, core_ready, log) {
        return None;
    }
    let entry = ask_entry(&input, &tool_id, session, cfg, shared, ticket, asks, log)?;
    {
        let mut st = asks.lock().unwrap();
        if st.by_request.len() > 50 {
            st.by_request.clear();
        }
        st.by_request.insert(request_id, Arc::clone(&entry));
    }
    *value.get_mut("request")?.get_mut("input")? = entry.translated.clone();
    serialize_like(&value, line)
}

/// Returns the rewritten line, or None when the original bytes must pass.
#[allow(clippy::too_many_arguments)]
fn translate_line(line: &[u8], cfg: &Config, shared: &Shared, ticket: &mut u64, core_ready: &AtomicBool, asks: &AskStore, reporter: &Arc<Reporter>, log: &Log) -> Option<Vec<u8>> {
    let mut value: Value = serde_json::from_slice(trim_eol(line)).ok()?;
    if value.get("type").and_then(Value::as_str) == Some("assistant")
        && value.get("parent_tool_use_id").is_none_or(Value::is_null)
        && value.get("message").and_then(|m| m.get("content")).and_then(Value::as_array).is_none()
    {
        reporter.problem("an assistant message without a content list");
        return None;
    }
    let texts = texts_of(&value);
    let calls = if cfg.questions { ask_calls(&value) } else { Vec::new() };
    if texts.is_none() && calls.is_empty() {
        return None;
    }
    if shared.0.lock().unwrap().interrupted {
        log.note("interrupted turn: passed unchanged");
        return None;
    }
    if !core_is_ready(cfg, core_ready, log) {
        return None;
    }
    let session = value.get("session_id").and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut changed = false;
    for (pos, tool_id) in calls {
        let Some(input) = value["message"]["content"][pos].get("input").cloned() else { continue };
        if let Some(entry) = ask_entry(&input, &tool_id, &session, cfg, shared, ticket, asks, log) {
            value["message"]["content"][pos]["input"] = entry.translated.clone();
            changed = true;
        }
    }
    let Some(texts) = texts else {
        return if changed { serialize_like(&value, line) } else { None };
    };
    let t0 = Instant::now();
    // One deadline for the whole message (review after step 4): several text blocks never wait
    // the full deadline each.
    let until = t0 + Duration::from_millis(cfg.deadline_ms);
    let mut new_texts: Vec<Option<String>> = Vec::with_capacity(texts.len());
    for text in &texts {
        let left = until.saturating_duration_since(Instant::now()).as_millis() as u64;
        if left < 500 {
            log.note("deadline of the message reached: the rest stays English");
            new_texts.push(None);
            continue;
        }
        *ticket += 1;
        let outcome = translate_waiting(shared, *ticket, cfg.core.clone(), text.clone(), session.clone(), left);
        match outcome {
            Outcome::Done(Ok(t)) if (t.status == "ok" || t.status == "partial") && !t.text.is_empty() => {
                log.note(&format!("translated status={} chars={} ms={}", t.status, text.len(), t0.elapsed().as_millis()));
                new_texts.push(Some(compose(&t.text, text, cfg, &t.fold_label)));
            }
            Outcome::Done(Ok(t)) => {
                log.note(&format!("not translated status={} ms={}", t.status, t0.elapsed().as_millis()));
                new_texts.push(None);
            }
            Outcome::Done(Err(e)) => {
                log.note(&format!("core error: {e}"));
                new_texts.push(None);
            }
            Outcome::Interrupted => {
                log.note(&format!("interrupt released the message after {} ms", t0.elapsed().as_millis()));
                new_texts.push(None);
                break;
            }
            Outcome::Timeout => {
                log.note("core did not answer in time");
                new_texts.push(None);
            }
        }
    }
    if !replace_texts(&mut value, &new_texts) && !changed {
        return None;
    }
    serialize_like(&value, line)
}

fn main() {
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    if args.len() == 1 && args[0] == OsStr::new(VERSION_FLAG) {
        println!("{VERSION}");
        return;
    }
    #[cfg(unix)]
    if args.len() == 2 && args[0] == OsStr::new(sys::WATCH_FLAG) {
        sys::watch(&args[1].to_string_lossy());
        return;
    }
    let exe = env::current_exe().unwrap_or_default();
    let cfg_path = exe.with_file_name(CFG_NAME);
    let cfg = Config::load(&cfg_path);
    use_token_file(&cfg);
    let filter = is_stream_json(&args);
    let log = Log::open(&cfg);

    // The settings name the real claude, or the relay finds it (a Claude Code update may move it).
    let named = cfg.claude.as_deref().and_then(sys::named_claude);
    if cfg.claude.is_some() && named.is_none() {
        log.note("the 'claude' of the settings does not exist or cannot be started: looking for claude");
    }
    let found = named.or_else(|| find_claude(&exe));
    // The setup panel asks what the relay would start (review after step 4).
    if args.len() == 1 && args[0] == OsStr::new(FIND_FLAG) {
        let answer = match &found {
            Some(l) => serde_json::json!({ "found": true, "kind": l.kind, "program": l.program.display().to_string(), "target": l.prefix.first().map(|p| p.to_string_lossy().into_owned()) }),
            None => serde_json::json!({ "found": false }),
        };
        println!("{answer}");
        return;
    }
    let Some(launch) = found else {
        log.note("claude not found");
        eprintln!(
            "solomons-ring-relay: {}; set 'claude = <path of {}>' in {}",
            sys::NOT_FOUND,
            sys::CLAUDE_FILE,
            user_cfg_path(&cfg_path).display()
        );
        std::process::exit(127);
    };
    let same = fs::canonicalize(&launch.program).ok().zip(fs::canonicalize(&exe).ok()).is_some_and(|(a, b)| a == b);
    if same {
        eprintln!("solomons-ring-relay: 'claude' in {} points to the relay itself", cfg_path.display());
        std::process::exit(127);
    }
    let before = relays_before();
    if before >= MAX_CHAIN {
        log.note("relay loop: copies of the relay start each other as claude: stopped");
        eprintln!(
            "solomons-ring-relay: copies of the relay start each other as Claude Code ({} would start {}). Set 'claude = <path of the real {}>' in {}, or remove the copy named {}",
            exe.display(),
            launch.program.display(),
            sys::CLAUDE_FILE,
            user_cfg_path(&cfg_path).display(),
            sys::CLAUDE_FILE
        );
        std::process::exit(127);
    }
    let chain = if filter { format!("{}:{}", std::process::id(), before + 1) } else { sys::direct_chain(before + 1) };
    // The shim's script comes first, then the settings' own arguments, then the chat's.
    let mut prefix = launch.prefix.clone();
    prefix.extend(cfg.claude_args.iter().cloned());

    let code = if filter {
        run_filter(&launch, &prefix, args, cfg, &cfg_path, before, &chain, &log)
    } else {
        run_direct(&launch.program, &prefix, &args, &chain, &log)
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_document_tool_by_every_name_that_orca_gives_it() {
        for name in ["mcp__solomons-ring__translate_document", "mcp__solomons-ring-2__translate_document", "mcp__solomons-ring_b39cb11d__translate_document"] {
            assert!(is_document_tool(name), "{name}");
        }
        for name in ["mcp__other__translate_document", "mcp__solomons-rings__translate_document", "mcp__solomons-ring__other", "translate_document"] {
            assert!(!is_document_tool(name), "{name}");
        }
    }
}
