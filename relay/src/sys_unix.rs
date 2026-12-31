//! The macOS (and Linux) side of the relay. There is no job object here: a small watcher process
//! (this program with `WATCH_FLAG`) ends `claude` and what `claude` started in its process group
//! (for example MCP servers) when the relay ends in any way, also by SIGKILL.

use std::env;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::Launch;

/// How the messages name Claude Code.
pub const CLAUDE_FILE: &str = "claude";
pub const NOT_FOUND: &str = "no claude was found on PATH, in ~/.local/bin, /opt/homebrew/bin or /usr/local/bin";

/// `<this program> --solomons-ring-watch <pid>`: started by the relay only. A negative number names
/// a process group, as for `kill`.
pub const WATCH_FLAG: &str = "--solomons-ring-watch";

/// How long `claude` and its helpers have for a polite end.
const POLITE: Duration = Duration::from_secs(5);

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
    /// `claude` has ended by itself. Helpers that it left in its group end too, as in the job object
    /// of Windows: the watcher does this without the relay (a living group keeps its number).
    /// Without helpers the watcher goes without touching the number, which the system may give to
    /// another program.
    pub fn release(mut self, group: Option<u32>) {
        let left = group.and_then(|pid| i32::try_from(pid).ok()).is_some_and(|pid| unsafe { kill(-pid, 0) } == 0);
        if left {
            drop(self.input);
            return;
        }
        let _ = self.input.write_all(b"x");
        drop(self.input);
        let _ = self.watcher.wait();
    }
}

/// Gives `claude` its own process group, so that its helpers can end with it, and says whether it
/// did. Not in a terminal: there a second group would lose Ctrl+C and could not ask the person.
pub fn own_group(command: &mut Command) -> bool {
    // Opens only for a process with a controlling terminal.
    let alone = File::open("/dev/tty").is_err();
    if alone {
        command.process_group(0);
    }
    alone
}

/// What `kill` takes for `claude`: its group, or the process alone.
fn target_of(child: &Child, group: bool) -> Option<i32> {
    let pid = i32::try_from(child.id()).ok().filter(|p| *p > 1)?;
    Some(if group { -pid } else { pid })
}

/// Ends `claude` at once, with its group. The relay has not waited for it yet, so the number is
/// still its own.
pub fn end_claude(child: &mut Child, group: bool) {
    let ended = target_of(child, group).is_some_and(|target| unsafe { kill(target, SIGKILL) } == 0);
    if !ended {
        let _ = child.kill();
    }
}

pub fn tie_to_relay(child: &Child, group: bool) -> Option<Tie> {
    let mut watcher = Command::new(env::current_exe().ok()?)
        .arg(WATCH_FLAG)
        .arg(target_of(child, group)?.to_string())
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

/// Waits for the end of the relay. True: the relay is gone; false: it sent the watcher away. A
/// signal can interrupt the read (EINTR): that is not the end of the relay (relay 0.9.1).
fn relay_ended(input: &mut impl Read) -> bool {
    let mut byte = [0u8; 1];
    loop {
        match input.read(&mut byte) {
            Ok(0) => return true,
            Ok(_) => return false,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return true,
        }
    }
}

/// The watcher: waits for the end of the relay, then ends `claude`, first politely. With a group,
/// it also ends the helpers that `claude` leaves behind.
pub fn watch(target: &str) {
    let Some(target) = target.parse::<i32>().ok().filter(|t| *t > 1 || *t < -1) else { return };
    if !relay_ended(&mut std::io::stdin()) {
        return;
    }
    unsafe {
        if kill(target, SIGTERM) != 0 {
            return;
        }
        // By the clock, not by the number of sleeps: macOS stretches the sleeps of a process with a
        // low priority (50 sleeps of 100 ms took 13 s).
        let until = Instant::now() + POLITE;
        while Instant::now() < until {
            thread::sleep(Duration::from_millis(100));
            if kill(target, 0) != 0 {
                return;
            }
        }
        kill(target, SIGKILL);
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads that a signal interrupts, then the given result.
    struct Interrupted(u32, Option<u8>);

    impl Read for Interrupted {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.0 > 0 {
                self.0 -= 1;
                return Err(ErrorKind::Interrupted.into());
            }
            match self.1 {
                Some(byte) => {
                    buf[0] = byte;
                    Ok(1)
                }
                None => Ok(0),
            }
        }
    }

    #[test]
    fn an_interrupted_read_is_not_the_end_of_the_relay() {
        assert!(!relay_ended(&mut Interrupted(3, Some(b'x'))));
        assert!(relay_ended(&mut Interrupted(3, None)));
    }
}
