#![allow(unsafe_code)]

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_SUCCESS, FILETIME, GetLastError, HANDLE, STILL_ACTIVE,
};
use windows_sys::Win32::System::Registry::{HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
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
}

fn find(pid: u32) -> Found {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return match unsafe { GetLastError() } {
            ERROR_ACCESS_DENIED if pid % 4 == 0 => Found::NotOurs,
            _ => Found::Nothing,
        };
    }
    let p = Process(handle);
    let mut code = 0;
    let known = unsafe { GetProcessId(p.0) == pid && GetExitCodeProcess(p.0, &mut code) != 0 };
    if known && code == STILL_ACTIVE as u32 {
        Found::Running(p)
    } else {
        Found::Nothing
    }
}

pub fn running(pid: u32) -> bool {
    !matches!(find(pid), Found::Nothing)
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
        assert!(!running(child.id()));
        assert_eq!(started(child.id()), None);
        assert_eq!(start_by_powershell(child.id()), None);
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
