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
    /// When this process started, Unix ms. Only Windows is asked.
    fn created(&self, pid: i64) -> Option<i64>;
}

/// `sessionLiveness`.
pub fn session_liveness(b: &Record, probe: &dyn Probe) -> Liveness {
    let platform = probe.platform();
    let windows = platform == "win32";
    if !windows && platform != "linux" && platform != "darwin" {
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
    let Some(pid) = pid else {
        return Liveness::Unknown("its session records no process to check".into());
    };
    if !probe.alive(pid) {
        return Liveness::Dead;
    }
    if windows {
        let last = n(b, "at").max(n(b, "seen")).unwrap_or(0);
        return since(pid, last, probe);
    }
    Liveness::Alive
}

/// A process that started after the seat was last seen only reuses the number of the seat's own.
fn since(pid: i64, last: i64, probe: &dyn Probe) -> Liveness {
    match probe.created(pid) {
        None => Liveness::Unknown(format!(
            "Windows didn't say when process {pid} started, so it can't be told from a later process with the same number"
        )),
        Some(at) if at <= last => Liveness::Alive,
        Some(_) => Liveness::Dead,
    }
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
        fn created(&self, _pid: i64) -> Option<i64> {
            None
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
            session_liveness(&rec(json!({"session": "x"})), &P("freebsd", None)),
            Liveness::Unknown("kiwi up can't tell whether a session still runs on freebsd".into())
        );
    }

    struct W {
        boot: Option<i64>,
        created: Option<i64>,
    }
    impl Probe for W {
        fn platform(&self) -> &str {
            "win32"
        }
        fn alive(&self, pid: i64) -> bool {
            pid == 42
        }
        fn start(&self, pid: i64) -> Option<String> {
            (pid == 42).then(|| "win:7".into())
        }
        fn boot(&self) -> Option<i64> {
            self.boot
        }
        fn created(&self, _pid: i64) -> Option<i64> {
            self.created
        }
    }

    #[test]
    fn on_windows_a_later_process_only_reuses_the_number() {
        use Liveness::{Alive, Dead};
        let w = |created: i64| W {
            boot: Some(1000),
            created: Some(created),
        };
        let says = |v: serde_json::Value, w: W| session_liveness(&rec(v), &w);
        assert_eq!(
            says(json!({"pid": 42, "at": 2000, "seen": 9000}), w(1500)),
            Alive
        );
        assert_eq!(says(json!({"pid": 42, "at": 1500}), w(1500)), Alive);
        assert_eq!(
            says(json!({"pid": 42, "at": 2000, "seen": 9000}), w(5000)),
            Alive
        );
        assert_eq!(
            says(json!({"pid": 42, "at": 9000, "seen": 2000}), w(5000)),
            Alive
        );
        assert_eq!(
            says(json!({"pid": 42, "at": 2000, "seen": 3000}), w(5000)),
            Dead
        );
        assert_eq!(says(json!({"pid": 42, "seen": 2000}), w(5000)), Dead);
        assert_eq!(says(json!({"pid": 43, "at": 2000}), w(1500)), Dead);
        assert_eq!(says(json!({"pid": 42, "at": 500}), w(400)), Dead);
        assert_eq!(says(json!({}), w(1500)), Dead);
        assert_eq!(says(json!({"pid": 42, "started": "win:7"}), w(5000)), Alive);
        assert_eq!(says(json!({"pid": 42, "started": "win:8"}), w(1500)), Dead);
        let unsure =
            |v, boot, created| matches!(says(v, W { boot, created }), Liveness::Unknown(_));
        assert!(unsure(json!({"pid": 42, "at": 2000}), Some(1000), None));
        assert!(unsure(json!({"pid": 42, "at": 2000}), None, Some(1500)));
        assert!(unsure(
            json!({"session": "s", "at": 2000}),
            Some(1000),
            None
        ));
    }
}
