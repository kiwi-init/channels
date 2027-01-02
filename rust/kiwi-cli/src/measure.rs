//! `CHANNELS_MEASURE=1`: a client prints its own peak memory on stderr as it exits, so
//! `kiwi-cli/bench/measure.py` can read it on any Linux build (musl included) without a
//! C helper. Nothing is printed, and nothing is read, unless the variable is set.

/// The variable that turns it on.
pub const ENV: &str = "CHANNELS_MEASURE";

/// Print `channels-measure: peak_kb=N file_kb=M` (Linux: VmHWM and the pages backed by
/// a file, RssFile and RssShmem, from /proc/self/status).
pub fn report() {
    if std::env::var_os(ENV).is_none() {
        return;
    }
    if let Some(Used { peak_kb, file_kb }) = used() {
        eprintln!("channels-measure: peak_kb={peak_kb} file_kb={file_kb}");
    }
}

/// The process's peak resident set so far and its file pages now, in KB.
#[derive(Debug, PartialEq)]
struct Used {
    peak_kb: u64,
    file_kb: u64,
}

fn used() -> Option<Used> {
    parse(&std::fs::read_to_string("/proc/self/status").ok()?)
}

fn parse(status: &str) -> Option<Used> {
    let kb = |name: &str| -> Option<u64> {
        let line = status.lines().find_map(|l| l.strip_prefix(name))?;
        line.split_whitespace().next()?.parse().ok()
    };
    Some(Used {
        peak_kb: kb("VmHWM:")?,
        file_kb: kb("RssFile:")? + kb("RssShmem:")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_peak_and_the_file_pages() {
        let peak = "Name:\tx\nVmPeak:\t 9 kB\nVmHWM:\t    3524 kB\nVmRSS:\t 1 kB\n";
        let file = "RssAnon:\t 200 kB\nRssFile:\t    2800 kB\nRssShmem:\t 24 kB\n";
        assert_eq!(
            parse(&format!("{peak}{file}")),
            Some(Used {
                peak_kb: 3524,
                file_kb: 2824
            })
        );
        assert_eq!(parse(peak), None);
        assert_eq!(parse(file), None);
        #[cfg(target_os = "linux")]
        assert!(used().is_some_and(|u| u.peak_kb > u.file_kb && u.file_kb > 0));
    }
}
