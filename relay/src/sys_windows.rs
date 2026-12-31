//! The Windows side of the relay: a job object ties `claude` to the relay, so `claude` never
//! survives the relay.

use std::env;
use std::ffi::{OsString, c_void};
use std::fs;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};

use crate::Launch;

/// How the messages name Claude Code and the usual place of its native installer.
pub const CLAUDE_FILE: &str = "claude.exe";
pub const NOT_FOUND: &str = "neither claude.exe nor an npm claude.cmd was found on PATH or in %USERPROFILE%\\.local\\bin";

type Handle = *mut c_void;

#[repr(C)]
#[derive(Default)]
struct JobBasicLimit {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
#[derive(Default)]
struct IoCounters {
    counters: [u64; 6],
}

#[repr(C)]
#[derive(Default)]
struct JobExtendedLimit {
    basic: JobBasicLimit,
    io: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0800;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
    fn GetStdHandle(which: u32) -> Handle;
    fn SetHandleInformation(handle: Handle, mask: u32, flags: u32) -> i32;
    fn CreateToolhelp32Snapshot(flags: u32, process: u32) -> Handle;
    fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
}

const TH32CS_SNAPPROCESS: u32 = 0x2;

/// PROCESSENTRY32W.
#[repr(C)]
struct ProcessEntry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    name: [u16; 260],
}

/// The process that started this one, or None when Windows does not say.
pub fn parent_pid() -> Option<u32> {
    let me = std::process::id();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot as isize == -1 {
            return None;
        }
        let mut entry: ProcessEntry = std::mem::zeroed();
        entry.size = size_of::<ProcessEntry>() as u32;
        let mut parent = None;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            if entry.pid == me {
                parent = Some(entry.parent);
                break;
            }
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        parent
    }
}

const STD_INPUT_HANDLE: u32 = -10i32 as u32;
const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
const STD_ERROR_HANDLE: u32 = -12i32 as u32;
const HANDLE_FLAG_INHERIT: u32 = 0x1;

/// The pipes from Orca must not reach the core service. Windows gives every inheritable handle
/// to a new process, and the core lives long: it would hold Orca's pipes open after the chat.
/// `claude` still gets its own copies, because the standard library duplicates the handles that
/// it passes to a child.
pub fn keep_std_handles_private() {
    unsafe {
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let h = GetStdHandle(which);
            if !h.is_null() && h as isize != -1 {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

/// The job handle is never closed on purpose: Windows closes it when the relay ends, in any
/// way, and then ends every process in the job.
fn tie(process: Handle) -> bool {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if job.is_null() {
            return false;
        }
        let mut info = JobExtendedLimit::default();
        info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let ok = SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            &info as *const _ as *const c_void,
            size_of::<JobExtendedLimit>() as u32,
        );
        ok != 0 && AssignProcessToJobObject(job, process) != 0
    }
}

/// In a terminal, Ctrl+C reaches every process of the console. `claude` decides what it means;
/// the relay must not end before `claude`.
unsafe extern "system" fn ignore_ctrl(_kind: u32) -> i32 {
    1
}

/// Keeps `claude` tied to the relay. Windows does the work, so there is nothing to hold.
pub struct Tie;

impl Tie {
    pub fn release(self, _group: Option<u32>) {}
}

/// Nothing to do: the job object holds everything that `claude` starts.
pub fn own_group(_command: &mut Command) -> bool {
    false
}

/// Ends `claude` at once. What it started ends with the relay, by the job object.
pub fn end_claude(child: &mut Child, _group: bool) {
    let _ = child.kill();
}

pub fn tie_to_relay(child: &Child, _group: bool) -> Option<Tie> {
    tie(child.as_raw_handle() as Handle).then_some(Tie)
}

/// Starts a program that lives longer than the chat, outside its console and process group. It
/// leaves the job of Orca if the job allows this; otherwise it starts inside it.
pub fn spawn_detached(command: impl Fn() -> Command) -> std::io::Result<Child> {
    let flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
    let start = |extra: u32| command().creation_flags(flags | extra).spawn();
    start(CREATE_BREAKAWAY_FROM_JOB).or_else(|_| start(0))
}

/// The chain value for a program that `run_direct` starts: a child of this process.
pub fn direct_chain(count: u32) -> String {
    format!("{}:{count}", std::process::id())
}

/// Runs Claude in the same console and returns its exit code.
pub fn run_direct(command: &mut Command) -> std::io::Result<i32> {
    // In a terminal, Ctrl+C reaches every process of the console. `claude` decides what it means;
    // the relay must not end before `claude`.
    unsafe {
        SetConsoleCtrlHandler(Some(ignore_ctrl), 1);
    }
    command.status().map(|status| status.code().unwrap_or(1))
}

/// The data folder of Solomon's Ring.
pub fn data_dir() -> Option<PathBuf> {
    env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("solomons-ring"))
}

/// Folders to look for Claude Code in after those on PATH.
pub fn usual_dirs() -> Vec<PathBuf> {
    env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join(".local").join("bin")).into_iter().collect()
}

/// The target of an npm or pnpm `claude.cmd` shim (review after step 4). A `.cmd` cannot take the
/// multi-line system prompt safely (cmd.exe splits it at line ends), so the relay runs what the
/// shim runs: a `.exe` directly, or a `.js` file with `node`.
fn shim_target(cmd: &Path) -> Option<Launch> {
    let dir = cmd.parent()?;
    let text = fs::read_to_string(cmd).ok()?;
    // The last quoted path relative to the shim's folder is the target (`"%dp0%\node_modules\..."`).
    let target = text
        .split('"')
        .filter_map(|part| part.strip_prefix("%dp0%\\").or_else(|| part.strip_prefix("%~dp0\\")))
        .filter(|rest| {
            let lower = rest.to_ascii_lowercase();
            lower.ends_with(".js") || lower.ends_with(".cjs") || lower.ends_with(".mjs") || lower.ends_with(".exe")
        })
        .last()?;
    let target = dir.join(target);
    if !target.is_file() || target.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd")) {
        return None;
    }
    if target.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
        return Some(Launch { program: target, prefix: Vec::new(), kind: "shim" });
    }
    // The shim prefers a node.exe beside it, then the one on PATH.
    let node = Some(dir.join("node.exe")).filter(|p| p.is_file()).or_else(|| {
        env::split_paths(&env::var_os("PATH")?).filter(|d| d.is_absolute()).map(|d| d.join("node.exe")).find(|p| p.is_file())
    })?;
    Some(Launch { program: node, prefix: vec![target.into_os_string()], kind: "shim" })
}

/// The Claude Code of one folder: its `claude.exe`, else the target of its `claude.cmd` (npm, pnpm).
pub fn claude_in(dir: &Path, usable: &dyn Fn(&Path) -> bool) -> Option<Launch> {
    let native = dir.join("claude.exe");
    if usable(&native) {
        return Some(Launch { program: native, prefix: Vec::new(), kind: "exe" });
    }
    let shim = dir.join("claude.cmd");
    if !shim.is_file() {
        return None;
    }
    shim_target(&shim).filter(|launch| usable(&launch.program))
}

/// The way to start Claude for a `claude` entry of the settings: a `.cmd` shim is resolved.
pub fn named_claude(path: &Path) -> Option<Launch> {
    if !path.is_file() {
        return None;
    }
    if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd")) {
        return shim_target(path);
    }
    Some(Launch { program: path.to_path_buf(), prefix: Vec::<OsString>::new(), kind: "exe" })
}
