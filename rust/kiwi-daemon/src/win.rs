#![allow(unsafe_code)]

use crate::lock::Alive;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, ERROR_SUCCESS, FILETIME,
    GetLastError, HANDLE, STILL_ACTIVE,
};
use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
use windows_sys::Win32::System::SystemInformation::{
    GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX,
};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, GetProcessId, GetProcessTimes, OpenProcess,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::w;

struct Process(HANDLE);

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

enum Found {
    Running(Process),
    NotOurs,
    Nothing,
    Unknown,
}

fn find(pid: u32) -> Found {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return refused(pid, unsafe { GetLastError() });
    }
    look(pid, Process(handle))
}

fn refused(pid: u32, error: u32) -> Found {
    match error {
        ERROR_ACCESS_DENIED if pid % 4 == 0 => Found::NotOurs,
        ERROR_INVALID_PARAMETER => Found::Nothing,
        _ => Found::Unknown,
    }
}

fn look(pid: u32, p: Process) -> Found {
    let mut code = 0;
    match unsafe { GetProcessId(p.0) } {
        0 => Found::Unknown,
        id if id != pid => Found::Nothing,
        _ if unsafe { GetExitCodeProcess(p.0, &mut code) } == 0 => Found::Unknown,
        _ if code == STILL_ACTIVE as u32 => Found::Running(p),
        _ => Found::Nothing,
    }
}

pub fn alive(pid: u32) -> Alive {
    match find(pid) {
        Found::Running(_) | Found::NotOurs => Alive::Runs,
        Found::Nothing => Alive::Gone,
        Found::Unknown => Alive::Unknown,
    }
}

pub fn started(pid: u32) -> Option<u64> {
    let Found::Running(p) = find(pid) else {
        return None;
    };
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
    let read =
        unsafe { GetProcessTimes(p.0, &mut created, &mut exited, &mut kernel, &mut user) } != 0;
    let at = u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
    (read && at != 0).then_some(at)
}

/// Between 1601, where a FILETIME starts, and 1970, in its 100 ns steps.
const UNIX_EPOCH: u64 = 116_444_736_000_000_000;

/// When a process started, Unix ms.
pub fn created(pid: u32) -> Option<i64> {
    i64::try_from(started(pid)?.checked_sub(UNIX_EPOCH)? / 10_000).ok()
}

/// When this computer started, Unix ms.
pub fn booted() -> Option<i64> {
    let up = i64::try_from(unsafe { GetTickCount64() }).ok()?;
    Some(crate::store::now_ms() - up)
}

pub fn memory() -> Option<u64> {
    let mut m = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    (unsafe { GlobalMemoryStatusEx(&mut m) } != 0).then_some(m.ullTotalPhys)
}

pub fn chip() -> Option<String> {
    let mut text = [0u16; 256];
    let mut bytes = size_of_val(&text) as u32;
    let read = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            w!("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0"),
            w!("ProcessorNameString"),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            text.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    let end = text.iter().position(|c| *c == 0)?;
    (read == ERROR_SUCCESS).then(|| String::from_utf16_lossy(&text[..end]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_HANDLE, ERROR_NOT_ENOUGH_MEMORY};
    use windows_sys::Win32::System::Threading::PROCESS_SYNCHRONIZE;

    fn running(pid: u32) -> bool {
        alive(pid) == Alive::Runs
    }

    fn said(program: &str, args: &[&str]) -> String {
        let out = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn start_by_powershell(pid: u32) -> Option<u64> {
        let script = format!("(Get-Process -Id {pid}).StartTime.ToFileTimeUtc()");
        let args = ["-NoProfile", "-NonInteractive", "-Command", script.as_str()];
        said("powershell", &args).trim().parse().ok()
    }

    #[test]
    fn a_process_starts_when_powershell_says_it_did() {
        let mut child = Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        for pid in [std::process::id(), child.id()] {
            let at = started(pid);
            assert!(at.is_some() && running(pid));
            assert_eq!(at, start_by_powershell(pid));
        }
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(alive(child.id()), Alive::Gone);
        assert_eq!(started(child.id()), None);
        assert_eq!(start_by_powershell(child.id()), None);
    }

    #[test]
    fn this_process_started_after_the_computer_and_before_now() {
        let me = created(std::process::id()).unwrap();
        assert!(booted().unwrap() < me && me <= crate::store::now_ms());
        assert_eq!(created(0), None);
    }

    #[test]
    fn what_a_daemon_without_a_console_starts_has_a_console_and_no_window() {
        use kiwi_harness::Quiet;
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Console::{GetConsoleCP, GetConsoleWindow};
        use windows_sys::Win32::System::Threading::DETACHED_PROCESS;
        const PART: &str = "WINDOW_TEST_PART";
        let again = |part: &str| {
            let name = std::thread::current().name().unwrap().to_owned();
            let mut c = Command::new(std::env::current_exe().unwrap());
            c.args([name.as_str(), "--exact", "--nocapture"])
                .env(PART, part)
                .stdin(Stdio::null());
            c
        };
        let console = || unsafe { GetConsoleCP() } != 0;
        let out = match std::env::var(PART).as_deref() {
            Ok("agent") => {
                let window = !unsafe { GetConsoleWindow() }.is_null();
                println!("agent: console {} window {window}", console());
                return;
            }
            Ok(_) => {
                println!("daemon: console {}", console());
                again("agent").quiet().output()
            }
            Err(_) => again("daemon").creation_flags(DETACHED_PROCESS).output(),
        };
        let out = String::from_utf8_lossy(&out.unwrap().stdout).into_owned();
        println!("{out}");
        if std::env::var_os(PART).is_none() {
            assert!(out.contains("daemon: console false"), "{out}");
            assert!(out.contains("agent: console true window false"), "{out}");
        }
    }

    #[test]
    fn a_pid_nobody_has_is_not_the_one_beside_it() {
        let me = std::process::id();
        for pid in [0, me + 1, me + 3, u32::MAX - 3] {
            assert!(!running(pid), "{pid}");
            assert_eq!(started(pid), None);
        }
        assert!(running(4), "the system's own process");
    }

    #[test]
    fn a_question_that_fails_is_not_taken_for_a_process_that_is_gone() {
        for error in [ERROR_NOT_ENOUGH_MEMORY, ERROR_INVALID_HANDLE] {
            assert!(matches!(refused(8, error), Found::Unknown), "{error}");
        }
        assert!(matches!(refused(8, ERROR_ACCESS_DENIED), Found::NotOurs));
        assert!(matches!(refused(9, ERROR_ACCESS_DENIED), Found::Unknown));
        assert!(matches!(
            refused(8, ERROR_INVALID_PARAMETER),
            Found::Nothing
        ));
        let me = std::process::id();
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, me) };
        assert!(!handle.is_null());
        assert!(matches!(look(me, Process(handle)), Found::Unknown));
    }

    #[test]
    fn the_memory_is_what_powershell_says() {
        let theirs = said(
            "powershell",
            &[
                "-NoProfile",
                "-Command",
                "(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory",
            ],
        );
        assert_eq!(memory(), Some(theirs.trim().parse().unwrap()));
    }

    #[test]
    fn the_chip_is_what_reg_says() {
        let key = r"HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor\0";
        let theirs = said("reg", &["query", key, "/v", "ProcessorNameString"]);
        let (_, theirs) = theirs.split_once("REG_SZ").unwrap();
        assert_eq!(chip().unwrap().trim(), theirs.trim());
    }
}
