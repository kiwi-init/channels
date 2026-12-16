//! Port of src/up/liveness.ts: whether a seat's recorded session still runs.

use super::{Record, n, s, truthy};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Liveness {
    Alive,
    Dead,
    Unknown(String),
}

/// What liveness asks of this computer.
pub trait Probe {
    /// `process.platform`: linux, darwin, win32, ...
    fn platform(&self) -> &str;
    fn alive(&self, pid: i64) -> bool;
    fn start(&self, pid: i64) -> Option<String>;
    /// When this computer started, Unix ms.
    fn boot(&self) -> Option<i64>;
}

/// `sessionLiveness`.
pub fn session_liveness(b: &Record, probe: &dyn Probe) -> Liveness {
    let platform = probe.platform();
    if platform != "linux" && platform != "darwin" {
        return Liveness::Unknown(format!(
            "kiwi up can't tell whether a session still runs on {platform}"
        ));
    }
    let pid = n(b, "pid").filter(|p| *p != 0);
    if !truthy(b, "session") && pid.is_none() {
        return Liveness::Dead;
    }
    if let (Some(pid), Some(started)) = (pid, s(b, "started").filter(|s| !s.is_empty())) {
        return if probe.start(pid).as_deref() == Some(started) {
            Liveness::Alive
        } else {
            Liveness::Dead
        };
    }
    let Some(boot) = probe.boot() else {
        return Liveness::Unknown("this computer didn't say when it started, so a session from before a restart can't be told apart".into());
    };
    let seen = n(b, "seen").or_else(|| n(b, "at")).unwrap_or(0);
    if seen < boot {
        return Liveness::Dead;
    }
    if let Some(pid) = pid {
        return if probe.alive(pid) {
            Liveness::Alive
        } else {
            Liveness::Dead
        };
    }
    Liveness::Unknown("its session records no process to check".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct P(&'static str, Option<i64>);
    impl Probe for P {
        fn platform(&self) -> &str {
            self.0
        }
        fn alive(&self, pid: i64) -> bool {
            pid == 10
        }
        fn start(&self, pid: i64) -> Option<String> {
            (pid == 10).then(|| "s10".into())
        }
        fn boot(&self) -> Option<i64> {
            self.1
        }
    }

    fn rec(v: serde_json::Value) -> Record {
        v.as_object().unwrap().clone()
    }

    // "liveness: a recorded start must match; without one, a session from before this boot is gone; other platforms say unsupported"
    #[test]
    fn liveness() {
        let p = P("linux", Some(1000));
        assert_eq!(session_liveness(&rec(json!({})), &p), Liveness::Dead);
        assert_eq!(
            session_liveness(&rec(json!({"pid": 10, "started": "s10"})), &p),
            Liveness::Alive
        );
        assert_eq!(
            session_liveness(&rec(json!({"pid": 10, "started": "other"})), &p),
            Liveness::Dead
        );
        assert_eq!(
            session_liveness(&rec(json!({"session": "x", "pid": 10, "seen": 999})), &p),
            Liveness::Dead
        );
        assert_eq!(
            session_liveness(&rec(json!({"session": "x", "pid": 10, "at": 1001})), &p),
            Liveness::Alive
        );
        assert_eq!(
            session_liveness(&rec(json!({"session": "x", "pid": 11, "at": 1001})), &p),
            Liveness::Dead
        );
        assert!(matches!(
            session_liveness(&rec(json!({"session": "x", "at": 1001})), &p),
            Liveness::Unknown(_)
        ));
        assert!(matches!(
            session_liveness(&rec(json!({"session": "x"})), &P("linux", None)),
            Liveness::Unknown(_)
        ));
        assert_eq!(
            session_liveness(&rec(json!({"session": "x"})), &P("win32", None)),
            Liveness::Unknown("kiwi up can't tell whether a session still runs on win32".into())
        );
    }
}
