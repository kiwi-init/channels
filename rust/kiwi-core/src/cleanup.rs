//! The names `cleanup` (doctor --fix) looks for, without a regex: port of the patterns at the top
//! of src/cleanup.ts. The daemon's tools group does the reading, the removing and the process
//! checks; these answer only whether a name is one of Kiwi's.

/// Whether `s` is a lowercase UUID (8-4-4-4-12 hex), as the TS pattern writes it.
pub fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_digit() || (b'a'..=b'f').contains(c)
            }
        })
}

/// The pid in a half-made file `<stem>.new-<pid>-<uuid>[.cstemp]`. For the CLI the stem is
/// `kiwi` or `kiwi.exe`; for an app's copy it is `kiwi-<something>` (TS HALF_MADE_CLI, HALF_MADE_APP_CLI).
pub fn half_made_pid(name: &str, app_copy: bool) -> Option<u32> {
    let (stem, rest) = name.split_once(".new-")?;
    let rest = rest.strip_suffix(".cstemp").unwrap_or(rest);
    let (pid, uuid) = rest.split_once('-')?;
    if !is_uuid(uuid) || pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let stem_ok = if app_copy {
        stem.strip_prefix("kiwi-").is_some_and(|s| !s.is_empty())
    } else {
        stem == "kiwi" || stem == "kiwi.exe"
    };
    if stem_ok { pid.parse().ok() } else { None }
}

/// A CLI left half-written by a plain update: `kiwi[.exe].new-<digits>`.
pub fn plain_new_name(name: &str) -> bool {
    match name.split_once(".new-") {
        Some((stem, digits)) => {
            (stem == "kiwi" || stem == "kiwi.exe")
                && !digits.is_empty()
                && digits.bytes().all(|b| b.is_ascii_digit())
        }
        None => false,
    }
}

/// The pid in an upgrade's staging folder `.kiwi-upgrade-<pid>-<alnum>`.
pub fn upgrade_stage_pid(name: &str) -> Option<u32> {
    let rest = name.strip_prefix(".kiwi-upgrade-")?;
    let (pid, tail) = rest.split_once('-')?;
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    pid.parse().ok()
}

/// An app's bundle id folder: `com.kiwiinit.channels`, optionally with `.<letters, digits, dots or dashes>`.
pub fn app_id(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("com.kiwiinit.channels") else {
        return false;
    };
    match rest.strip_prefix('.') {
        None => rest.is_empty(),
        Some(tail) => {
            !tail.is_empty()
                && tail
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const U: &str = "0a1b2c3d-0000-4000-8000-000000000001";

    #[test]
    fn half_made_cli_and_app_names() {
        assert_eq!(half_made_pid(&format!("kiwi.new-42-{U}"), false), Some(42));
        assert_eq!(
            half_made_pid(&format!("kiwi.exe.new-7-{U}.cstemp"), false),
            Some(7)
        );
        assert_eq!(half_made_pid(&format!("kiwi-x.new-9-{U}"), true), Some(9));
        assert_eq!(half_made_pid(&format!("kiwi-x.new-9-{U}"), false), None);
        assert_eq!(half_made_pid(&format!("kiwi.new-x-{U}"), false), None);
        assert_eq!(half_made_pid("kiwi.new-9-NOTUUID", false), None);
    }

    #[test]
    fn plain_and_stage_names() {
        assert!(plain_new_name("kiwi.new-12"));
        assert!(!plain_new_name("kiwi.new-"));
        assert!(!plain_new_name("other.new-12"));
        assert_eq!(upgrade_stage_pid(".kiwi-upgrade-5-abc123"), Some(5));
        assert_eq!(upgrade_stage_pid(".kiwi-upgrade-5-"), None);
    }

    #[test]
    fn app_ids() {
        assert!(app_id("com.kiwiinit.channels"));
        assert!(app_id("com.kiwiinit.channels.beta-2"));
        assert!(!app_id("com.kiwiinit.channelsX"));
        assert!(!app_id("com.kiwiinit.channels."));
    }
}
