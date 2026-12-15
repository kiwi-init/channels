//! `CHANNELS_MEASURE=1`: a client prints its own peak memory on stderr as it exits, so
//! `kiwi-cli/bench/measure.py` can read it on any Linux build (musl included) without a
//! C helper. Nothing is printed, and nothing is read, unless the variable is set.

/// The variable that turns it on.
pub const ENV: &str = "CHANNELS_MEASURE";

/// Print `channels-measure: peak_kb=N` (Linux: VmHWM from /proc/self/status).
pub fn report() {
    if std::env::var_os(ENV).is_none() {
        return;
    }
    if let Some(kb) = peak_kb() {
        eprintln!("channels-measure: peak_kb={kb}");
    }
}

/// The process's peak resident set so far, in KB, where the system says.
pub fn peak_kb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    parse_hwm(&status)
}

fn parse_hwm(status: &str) -> Option<u64> {
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_vmhwm() {
        assert_eq!(
            parse_hwm("Name:\tx\nVmPeak:\t 9 kB\nVmHWM:\t    3524 kB\nVmRSS:\t 1 kB\n"),
            Some(3524)
        );
        assert_eq!(parse_hwm("Name:\tx\n"), None);
        #[cfg(target_os = "linux")]
        assert!(peak_kb().is_some_and(|k| k > 0));
    }
}
