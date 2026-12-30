//! The macOS (and Linux) side of the relay. There is no job object here: a small watcher process
//! (this program with `WATCH_FLAG`) ends `claude` when the relay ends in any way, also by SIGKILL.

use std::env;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::Duration;

use crate::Launch;

/// How the messages name Claude Code.
pub const CLAUDE_FILE: &str = "claude";
pub const NOT_FOUND: &str = "no claude was found on PATH, in ~/.local/bin, /opt/homebrew/bin or /usr/local/bin";

/// `<this program> --solomons-ring-watch <pid>`: started by the relay only.
pub const WATCH_FLAG: &str = "--solomons-ring-watch";

const SIGKILL: i32 = 9;
const SIGTERM: i32 = 15;

unsafe extern "C" {
    fn getppid() -> i32;
    fn kill(pid: i32, signal: i32) -> i32;
}

/// The process that started this one.
pub fn parent_pid() -> Option<u32> {
    u32::try_from(unsafe { getppid() }).ok()
}

/// Nothing to do: the standard library marks its own pipes close-on-exec, and the core gets
/// /dev/null for its three standard streams.
pub fn keep_std_handles_private() {}

/// Holds the watcher's input open. The system closes it when the relay ends, in any way; the
/// watcher then ends `claude`.
pub struct Tie {
    watcher: Child,
    input: ChildStdin,
}

impl Tie {
    /// `claude` has ended by itself: the watcher goes without touching its process id, which the
    /// system may give to another program.
    pub fn release(mut self) {
        let _ = self.input.write_all(b"x");
        drop(self.input);
        let _ = self.watcher.wait();
    }
}

pub fn tie_to_relay(child: &Child) -> Option<Tie> {
    let mut watcher = Command::new(env::current_exe().ok()?)
        .arg(WATCH_FLAG)
        .arg(child.id().to_string())
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Its own group: a signal to the group of the chat must not end it before `claude`.
        .process_group(0)
        .spawn()
        .ok()?;
    let input = watcher.stdin.take()?;
    Some(Tie { watcher, input })
}

/// The watcher: waits for the end of the relay, then ends `claude`, first politely.
pub fn watch(pid: &str) {
    let Some(pid) = pid.parse::<i32>().ok().filter(|p| *p > 1) else { return };
    let mut byte = [0u8; 1];
    if matches!(std::io::stdin().read(&mut byte), Ok(1)) {
        return;
    }
    unsafe {
        if kill(pid, SIGTERM) != 0 {
            return;
        }
        for _ in 0..50 {
            thread::sleep(Duration::from_millis(100));
            if kill(pid, 0) != 0 {
                return;
            }
        }
        kill(pid, SIGKILL);
    }
}

/// Starts a program that lives longer than the chat, outside its process group.
pub fn spawn_detached(command: impl Fn() -> Command) -> std::io::Result<Child> {
    command().process_group(0).spawn()
}

/// The chain value for the program that `run_direct` becomes: it keeps this process id. `:exec`
/// keeps it apart from a child, so a relay that a tool of that Claude starts does not count.
pub fn direct_chain(count: u32) -> String {
    format!("{}:{count}:exec", std::process::id())
}

/// Becomes Claude: the same process, terminal, job control and signals. Returns only on an error.
pub fn run_direct(command: &mut Command) -> std::io::Result<i32> {
    Err(command.exec())
}

fn home() -> Option<PathBuf> {
    env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)
}

/// The data folder of Solomon's Ring (the same rule as `core/src/config.ts`). No space in it: the
/// relay's path goes into Orca's Command setting.
pub fn data_dir() -> Option<PathBuf> {
    home().map(|h| h.join(".local").join("share").join("solomons-ring"))
}

/// Folders to look for Claude Code in after those on PATH: an app that Finder starts gets a short
/// PATH without them.
pub fn usual_dirs() -> Vec<PathBuf> {
    let native = home().map(|h| h.join(".local").join("bin"));
    native.into_iter().chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from)).collect()
}

fn runnable(path: &Path) -> bool {
    path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// The Claude Code of one folder. An npm installation is a link to a script that runs by itself.
pub fn claude_in(dir: &Path, usable: &dyn Fn(&Path) -> bool) -> Option<Launch> {
    let program = dir.join("claude");
    (runnable(&program) && usable(&program)).then(|| Launch { program, prefix: Vec::new(), kind: "exe" })
}

/// The way to start Claude for a `claude` entry of the settings.
pub fn named_claude(path: &Path) -> Option<Launch> {
    runnable(path).then(|| Launch { program: path.to_path_buf(), prefix: Vec::new(), kind: "exe" })
}
