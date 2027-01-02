//! The pure rules of `update` (the Rust channels updater). The daemon's tools group does the
//! network, the files and the links; these decide what a release tag means, which checksum
//! line is the one, whether a binary reports the version it was built as, and whether an
//! update is due at all. Port of the rules in src/cli/upgrade.ts and the release thread's plan:
//! never downgrade, equal is a no-op, and a binary's `--version` must name the release.

use crate::versions::compare_versions;
use std::cmp::Ordering;
use std::io::Read;

/// The GitHub releases page the stable release is read from.
pub const RELEASES: &str = "https://github.com/kiwi-init/channels/releases";

/// The gzip release asset for a platform (`linux`/`darwin`/`windows`, `x64`/`arm64`).
/// The Rust release packs each binary `channels-<os>-<arch>` (with `.exe` on Windows), then
/// gzips it, so the asset is `channels-linux-x64.gz` or `channels-windows-x64.exe.gz`.
pub fn asset_name(platform: &str, arch: &str) -> Option<String> {
    match (platform, arch) {
        ("linux" | "darwin", "x64" | "arm64") => Some(format!("channels-{platform}-{arch}")),
        ("windows", "x64" | "arm64") => Some(format!("channels-{platform}-{arch}.exe")),
        _ => None,
    }
}

/// The version of the stable release a `…/releases/latest` redirect names, from its Location
/// header: `…/releases/tag/vX.Y.Z` gives `X.Y.Z`. None for anything else (a prerelease, a page).
pub fn version_from_location(location: &str) -> Option<String> {
    let tag = location.strip_prefix(&format!("{RELEASES}/tag/"))?;
    let v = tag.strip_prefix('v')?;
    let parts: Vec<&str> = v.split('.').collect();
    let ok = parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    ok.then(|| v.to_string())
}

/// The one checksum for `name` in a SHA256SUMS body: exactly one line names it, and its sum is
/// 64 hex digits. Lowercased.
pub fn checksum_for(sums: &str, name: &str) -> Option<String> {
    let mut found = sums
        .lines()
        .map(|l| l.split_whitespace().collect::<Vec<_>>())
        .filter(|parts| parts.len() >= 2 && parts[1] == name);
    let first = found.next()?;
    if found.next().is_some() {
        return None;
    }
    let sum = first[0];
    (sum.len() == 64 && sum.bytes().all(|b| b.is_ascii_hexdigit())).then(|| sum.to_lowercase())
}

/// Whether a binary's `--version` output names the release `version`: the last word of the
/// trimmed output equals it, or equals it with a `-…` suffix (TS upgrade's check).
pub fn reports_version(stdout: &str, version: &str) -> bool {
    let Some(last) = stdout.split_whitespace().last() else {
        return false;
    };
    last == version
        || last
            .strip_prefix(version)
            .is_some_and(|rest| rest.starts_with('-'))
        || version
            .strip_prefix(last)
            .is_some_and(|rest| rest.starts_with('-'))
}

/// Whether a version string is a plain `N.N.N` release (digits and dots, three parts).
pub fn is_release_version(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether an update is due: the installed version is older than the release. Equal or newer
/// is never replaced (no downgrade).
pub fn update_due(installed: &str, latest: &str) -> bool {
    compare_versions(installed, latest) == Ordering::Less
}

/// Unpack a gzip asset, refusing more than `max` bytes out.
pub fn gunzip(packed: &[u8], max: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(packed)
        .take(max + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("could not unpack the download: {e}"))?;
    if out.len() as u64 > max {
        return Err("the unpacked download is too large".to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_names_match_the_platforms_the_release_ships() {
        assert_eq!(
            asset_name("linux", "x64").as_deref(),
            Some("channels-linux-x64")
        );
        assert_eq!(
            asset_name("darwin", "arm64").as_deref(),
            Some("channels-darwin-arm64")
        );
        assert_eq!(
            asset_name("windows", "x64").as_deref(),
            Some("channels-windows-x64.exe")
        );
        assert_eq!(
            asset_name("windows", "arm64").as_deref(),
            Some("channels-windows-arm64.exe")
        );
        assert_eq!(asset_name("freebsd", "x64"), None);
    }

    #[test]
    fn tags_come_only_from_stable_release_locations() {
        assert_eq!(
            version_from_location(&format!("{RELEASES}/tag/v1.2.3")).as_deref(),
            Some("1.2.3")
        );
        assert_eq!(
            version_from_location(&format!("{RELEASES}/tag/v1.2.3-rc.1")),
            None
        );
        assert_eq!(
            version_from_location("https://example.com/tag/v1.2.3"),
            None
        );
    }

    #[test]
    fn checksum_must_be_unique_and_well_formed() {
        let s = "a".repeat(64);
        let body = format!("{s}  kiwi-linux-x64.gz\n");
        assert_eq!(checksum_for(&body, "kiwi-linux-x64.gz"), Some(s.clone()));
        assert_eq!(checksum_for(&body, "kiwi-darwin-arm64.gz"), None);
        let twice = format!("{body}{body}");
        assert_eq!(checksum_for(&twice, "kiwi-linux-x64.gz"), None);
        assert_eq!(
            checksum_for("short  kiwi-linux-x64.gz", "kiwi-linux-x64.gz"),
            None
        );
    }

    #[test]
    fn version_output_is_the_last_word() {
        assert!(reports_version("kiwi 1.2.3\n", "1.2.3"));
        assert!(reports_version("1.2.3-rc.1", "1.2.3"));
        assert!(!reports_version("kiwi 1.2.4", "1.2.3"));
        assert!(!reports_version("", "1.2.3"));
    }

    #[test]
    fn never_downgrades_and_no_op_when_equal() {
        assert!(update_due("1.2.3", "1.2.4"));
        assert!(!update_due("1.2.4", "1.2.4"));
        assert!(!update_due("1.3.0", "1.2.4"));
    }

    #[test]
    fn gunzip_round_trips_and_caps_size() {
        use flate2::{Compression, write::GzEncoder};
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(b"hello world").unwrap();
        let packed = enc.finish().unwrap();
        assert_eq!(gunzip(&packed, 100).unwrap(), b"hello world");
        assert!(gunzip(&packed, 3).is_err());
    }
}
