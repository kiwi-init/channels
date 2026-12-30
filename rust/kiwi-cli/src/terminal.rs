use std::io::{IsTerminal, Write};

#[cfg(unix)]
fn device(of: &impl std::os::fd::AsFd) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    let open = std::fs::File::from(of.as_fd().try_clone_to_owned().ok()?);
    Some(open.metadata().ok()?.rdev())
}

#[cfg(unix)]
fn one_terminal(keys: &std::io::Stdin, screen: &std::io::Stderr) -> bool {
    device(keys).is_some_and(|d| device(screen) == Some(d))
}

#[cfg(windows)]
fn one_terminal(_: &std::io::Stdin, _: &std::io::Stderr) -> bool {
    true
}

#[cfg(unix)]
pub(crate) fn shown_on() -> Option<String> {
    let out = std::io::stdout();
    if !out.is_terminal() {
        return None;
    }
    let device = device(&out)?;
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
    if !keys.is_terminal() || !screen.is_terminal() || !one_terminal(&keys, &screen) {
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
