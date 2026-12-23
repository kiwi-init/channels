use std::io::{IsTerminal, Write};

#[cfg(unix)]
pub(crate) fn shown_on() -> Option<String> {
    use std::os::fd::AsFd;
    use std::os::unix::fs::MetadataExt;
    let out = std::io::stdout();
    if !out.is_terminal() {
        return None;
    }
    let screen = std::fs::File::from(out.as_fd().try_clone_to_owned().ok()?);
    let device = screen.metadata().ok()?.rdev();
    let session = rustix::process::getsid(None).ok()?.as_raw_nonzero();
    Some(format!("{device}-{session}"))
}

#[cfg(windows)]
#[allow(unsafe_code)]
pub(crate) fn shown_on() -> Option<String> {
    if !std::io::stdout().is_terminal() {
        return None;
    }
    let window = unsafe { windows_sys::Win32::System::Console::GetConsoleWindow() };
    (!window.is_null()).then(|| format!("{}", window as usize))
}

pub(crate) fn asks(question: &str) -> Option<bool> {
    let (keys, mut screen) = (std::io::stdin(), std::io::stderr());
    if !keys.is_terminal() || !screen.is_terminal() {
        return None;
    }
    write!(screen, "{question} [y/N] ").ok()?;
    screen.flush().ok()?;
    let mut answer = String::new();
    keys.read_line(&mut answer).ok()?;
    Some(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}
