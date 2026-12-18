//! Port of src/up/all.ts: start every startable seat, each in its own window, then wait for
//! each seat's own report (or, for a loop, its hold) and say how each one came out.

use super::launch::{RunOpts, printed_line, seat_argv};
use super::outcome::{placed_why, row};
use super::plan::{PlanKind, SeatAt, SeatPlan, StartKind, Startable};
use super::ready::{Report, ReportResult};
use super::{n, records_of, s, truthy};
use serde_json::{Map, Value, json};

pub const SEAT_TOKEN: &str = "KIWI_SEAT_TOKEN";
pub const UP_LOOP: &str = "KIWI_UP_LOOP";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Opened {
    Opened(Option<String>),
    Failed(String),
}

/// Opens one window for a seat (tmux in the daemon).
pub trait Launcher {
    fn name(&self) -> &str;
    fn open(&self, at: &SeatAt, argv: &[String], env: &[(String, String)]) -> Opened;
}

/// `reserveSeat`'s outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reservation {
    Held,
    NoSeat,
    Running,
    Starting,
    Unknown(String),
}

/// What `upAll` asks of this computer.
pub trait UpDeps {
    fn load(&self) -> Map<String, Value>;
    fn sleep(&self, ms: u64);
    fn now(&self) -> i64;
    fn new_id(&self) -> String;
    fn report(&self, id: &str) -> Option<Report>;
    fn forget(&self, id: &str);
    fn token(&self) -> String;
    fn key_of(&self, token: &str) -> String;
    fn reserve(&self, p: &Startable, token: &str) -> Reservation;
    fn abandon(&self, p: &Startable, token: &str);
    /// The pane a Claude seat can be typed into, as its place.
    fn pane(&self, p: &Startable) -> Option<String>;
    /// Start a detached process; the error, if it couldn't.
    fn detach(&self, argv: &[String]) -> Option<String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Result {
    Restored,
    Running,
    Failed,
    Skipped,
}

impl Result {
    fn as_str(self) -> &'static str {
        match self {
            Result::Restored => "restored",
            Result::Running => "running",
            Result::Failed => "failed",
            Result::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Done {
        plan: SeatPlan,
        result: Result,
        why: String,
        vars: Vec<String>,
        place: Option<String>,
    },
    Waiting {
        plan: SeatPlan,
        why: String,
        report: String,
        place: Option<String>,
    },
    Printed {
        plan: SeatPlan,
        line: String,
    },
}

impl Outcome {
    pub fn plan(&self) -> &SeatPlan {
        match self {
            Outcome::Done { plan, .. }
            | Outcome::Waiting { plan, .. }
            | Outcome::Printed { plan, .. } => plan,
        }
    }
    pub fn failed(&self) -> bool {
        matches!(
            self,
            Outcome::Done {
                result: Result::Failed,
                ..
            }
        )
    }
    fn done(plan: &SeatPlan, result: Result, why: impl Into<String>) -> Outcome {
        Outcome::Done {
            plan: plan.clone(),
            result,
            why: why.into(),
            vars: vec![],
            place: None,
        }
    }
}

const POLL_MS: u64 = 500;

struct Pending {
    i: usize,
    start: Startable,
    at: i64,
    id: String,
    token: Option<String>,
    place: Option<String>,
}

fn settled(
    cfg: &Map<String, Value>,
    w: &Pending,
    plan: &SeatPlan,
    deps: &dyn UpDeps,
) -> Option<Outcome> {
    if let StartKind::Loop { .. } = w.start.kind {
        let key = w.token.as_deref().map(|t| deps.key_of(t));
        let back = records_of(cfg, &plan.at.alias, &plan.at.as_)
            .iter()
            .any(|b| {
                let hold = b.get("hold").and_then(Value::as_object);
                let held = hold.is_some_and(|h| {
                    !truthy(h, "up") && key.is_some() && s(h, "key") == key.as_deref()
                });
                held || (truthy(b, "loop") && !truthy(b, "hold") && n(b, "at").unwrap_or(0) >= w.at)
            });
        return back.then(|| Outcome::done(plan, Result::Restored, "its kiwi loop runs again"));
    }
    let r = deps.report(&w.id)?;
    let place = r.place.clone().or_else(|| w.place.clone());
    Some(match r.result {
        ReportResult::Waiting => Outcome::Waiting {
            plan: plan.clone(),
            why: r.why,
            report: w.id.clone(),
            place,
        },
        other => Outcome::Done {
            plan: plan.clone(),
            result: match other {
                ReportResult::Restored => Result::Restored,
                ReportResult::Running => Result::Running,
                _ => Result::Failed,
            },
            why: r.why,
            vars: r.vars,
            place,
        },
    })
}

/// `upAll`: `prog` is this binary, as seat argv starts with it.
pub fn up_all(
    plans: &[SeatPlan],
    launcher: Option<&dyn Launcher>,
    prog: &[String],
    run: (u64, u64),
    wait_ms: i64,
    deps: &dyn UpDeps,
) -> Vec<Outcome> {
    let mut done: Vec<Option<Outcome>> = vec![None; plans.len()];
    let mut pending: Vec<Pending> = Vec::new();
    for (i, plan) in plans.iter().enumerate() {
        match &plan.kind {
            PlanKind::Running { why } => {
                done[i] = Some(Outcome::done(plan, Result::Running, why.clone()))
            }
            PlanKind::Unsupported { why }
            | PlanKind::Tool { why, .. }
            | PlanKind::Unknown { why }
            | PlanKind::Skipped { why, .. }
            | PlanKind::Launch { why, .. } => {
                done[i] = Some(Outcome::done(plan, Result::Skipped, why.clone()))
            }
            PlanKind::Idle { why, .. } | PlanKind::Stopped { why, .. } => {
                let st = plan
                    .startable()
                    .expect("idle and stopped carry their start");
                done[i] = Some(Outcome::done(
                    plan,
                    Result::Skipped,
                    format!("{why}; to bring it back: {}", printed_line(&st)),
                ));
            }
            PlanKind::Start(kind) => {
                let st = Startable {
                    at: plan.at.clone(),
                    kind: kind.clone(),
                };
                let Some(launcher) = launcher else {
                    done[i] = Some(Outcome::Printed {
                        plan: plan.clone(),
                        line: printed_line(&st),
                    });
                    continue;
                };
                let at = deps.now();
                let id = deps.new_id();
                let token = matches!(kind, StartKind::Loop { .. }).then(|| deps.token());
                if let Some(t) = &token {
                    match deps.reserve(&st, t) {
                        Reservation::Held => {}
                        Reservation::Running | Reservation::Starting => {
                            done[i] = Some(Outcome::done(
                                plan,
                                Result::Running,
                                "another kiwi up or loop has it",
                            ));
                            continue;
                        }
                        Reservation::Unknown(why) => {
                            done[i] = Some(Outcome::done(plan, Result::Skipped, why));
                            continue;
                        }
                        Reservation::NoSeat => {
                            done[i] =
                                Some(Outcome::done(plan, Result::Skipped, "its seat is gone"));
                            continue;
                        }
                    }
                }
                let spot = match kind {
                    StartKind::RestoreClaude { .. } => deps.pane(&st),
                    _ => None,
                };
                let opts = RunOpts {
                    bind_seconds: Some(run.0),
                    answer_seconds: Some(run.1),
                    report: Some(id.clone()),
                    pane: spot.is_some(),
                };
                let argv = seat_argv(prog, &st, &opts);
                let opened = match &spot {
                    Some(place) => match deps.detach(&argv) {
                        None => Opened::Opened(Some(place.clone())),
                        Some(e) => Opened::Failed(format!(
                            "kiwi up couldn't start typing into its pane {place}: {e}"
                        )),
                    },
                    None => {
                        let env: Vec<(String, String)> = match &token {
                            Some(t) => {
                                vec![(SEAT_TOKEN.into(), t.clone()), (UP_LOOP.into(), "1".into())]
                            }
                            None => vec![],
                        };
                        launcher.open(&plan.at, &argv, &env)
                    }
                };
                match opened {
                    Opened::Failed(why) => {
                        if let Some(t) = &token {
                            deps.abandon(&st, t);
                        }
                        let why = if spot.is_some() {
                            why
                        } else {
                            format!("{} didn't open its window: {why}", launcher.name())
                        };
                        done[i] = Some(Outcome::done(plan, Result::Failed, why));
                    }
                    Opened::Opened(place) => pending.push(Pending {
                        i,
                        start: st,
                        at,
                        id,
                        token,
                        place,
                    }),
                }
            }
        }
    }
    let deadline = deps.now() + wait_ms;
    let mut open: Vec<usize> = (0..pending.len()).collect();
    while !open.is_empty() {
        let cfg = deps.load();
        for &k in &open {
            let w = &pending[k];
            if let Some(o) = settled(&cfg, w, &plans[w.i], deps) {
                done[w.i] = Some(o);
            }
        }
        open.retain(|&k| done[pending[k].i].is_none());
        if open.is_empty() {
            break;
        }
        if deps.now() >= deadline {
            for &k in &open {
                if let Some(t) = &pending[k].token {
                    deps.abandon(&pending[k].start, t);
                }
            }
            let name = launcher.map(|l| l.name().to_string()).unwrap_or_default();
            for &k in &open {
                let w = &pending[k];
                let plan = &plans[w.i];
                let shows = match &w.place {
                    Some(p) => format!("{p} shows why"),
                    None => format!("its {name} window ({}) shows why", plan.at.as_),
                };
                done[w.i] = Some(Outcome::Done {
                    plan: plan.clone(),
                    result: Result::Failed,
                    why: format!(
                        "it didn't come back within {}s; {shows}",
                        (wait_ms as f64 / 1000.0).round() as i64
                    ),
                    vars: vec![],
                    place: w.place.clone(),
                });
            }
            break;
        }
        deps.sleep(POLL_MS);
    }
    for w in &pending {
        if !matches!(done[w.i], Some(Outcome::Waiting { .. })) {
            deps.forget(&w.id);
        }
    }
    done.into_iter().flatten().collect()
}

/// `outcomeJson`: the row `up --json` writes.
pub fn outcome_json(o: &Outcome) -> Value {
    let at = &o.plan().at;
    let mut m = row(&at.alias, &at.as_, &at.dir);
    match o {
        Outcome::Printed { line, .. } => {
            m.insert("result".into(), json!("printed"));
            m.insert("why".into(), json!(line));
        }
        Outcome::Waiting {
            why, report, place, ..
        } => {
            m.insert("result".into(), json!("waiting"));
            m.insert("why".into(), json!(placed_why(why, place.as_deref())));
            m.insert("report".into(), json!(report));
            if let Some(p) = place {
                m.insert("place".into(), json!(p));
            }
        }
        Outcome::Done {
            result,
            why,
            vars,
            place,
            ..
        } => {
            m.insert("result".into(), json!(result.as_str()));
            m.insert("why".into(), json!(placed_why(why, place.as_deref())));
            if !vars.is_empty() {
                m.insert("vars".into(), json!(vars));
            }
            if let Some(p) = place {
                m.insert("place".into(), json!(p));
            }
        }
    }
    Value::Object(m)
}

/// `outcomeLine`: the line `up` prints for a person.
pub fn outcome_line(o: &Outcome) -> String {
    let at = &o.plan().at;
    let seat = format!("{} in {} ({})", at.as_, at.alias, at.dir);
    match o {
        Outcome::Printed { line, .. } => line.clone(),
        Outcome::Waiting { why, place, .. } => format!(
            "{:<8} {seat}: {}",
            "waiting",
            placed_why(why, place.as_deref())
        ),
        Outcome::Done {
            result, why, place, ..
        } => format!(
            "{:<8} {seat}: {}",
            result.as_str(),
            placed_why(why, place.as_deref())
        ),
    }
}

/// The line for a seat a later report settled (`followWaiting`).
pub fn settled_line(plan: &SeatPlan, r: &Report, place: Option<&str>) -> String {
    let o = Outcome::Done {
        plan: plan.clone(),
        result: match r.result {
            ReportResult::Restored => Result::Restored,
            ReportResult::Running => Result::Running,
            _ => Result::Failed,
        },
        why: r.why.clone(),
        vars: vec![],
        place: r.place.clone().or(place.map(str::to_string)),
    };
    outcome_line(&o)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::up::launch_record::LaunchView;
    use std::cell::{Cell, RefCell};

    struct Fake {
        now: Cell<i64>,
        reports: RefCell<Vec<(String, Report)>>,
        forgot: RefCell<Vec<String>>,
        ids: Cell<u32>,
    }
    impl UpDeps for Fake {
        fn load(&self) -> Map<String, Value> {
            Map::new()
        }
        fn sleep(&self, ms: u64) {
            self.now.set(self.now.get() + ms as i64);
        }
        fn now(&self) -> i64 {
            self.now.get()
        }
        fn new_id(&self) -> String {
            self.ids.set(self.ids.get() + 1);
            format!("id{}", self.ids.get())
        }
        fn report(&self, id: &str) -> Option<Report> {
            self.reports
                .borrow()
                .iter()
                .find(|(i, _)| i == id)
                .map(|(_, r)| r.clone())
        }
        fn forget(&self, id: &str) {
            self.forgot.borrow_mut().push(id.into());
        }
        fn token(&self) -> String {
            "t".into()
        }
        fn key_of(&self, t: &str) -> String {
            t.into()
        }
        fn reserve(&self, _: &Startable, _: &str) -> Reservation {
            Reservation::Held
        }
        fn abandon(&self, _: &Startable, _: &str) {}
        fn pane(&self, _: &Startable) -> Option<String> {
            None
        }
        fn detach(&self, _: &[String]) -> Option<String> {
            None
        }
    }
    struct Win(RefCell<Vec<Vec<String>>>);
    impl Launcher for Win {
        fn name(&self) -> &str {
            "tmux"
        }
        fn open(&self, at: &SeatAt, argv: &[String], _: &[(String, String)]) -> Opened {
            self.0.borrow_mut().push(argv.to_vec());
            Opened::Opened(Some(format!("kiwi:{}", at.as_)))
        }
    }

    fn claude(as_: &str) -> SeatPlan {
        SeatPlan {
            at: SeatAt {
                alias: "a".into(),
                as_: as_.into(),
                dir: "/w".into(),
            },
            kind: PlanKind::Start(StartKind::RestoreClaude {
                launch: LaunchView::Unrecorded { launcher: None },
            }),
        }
    }

    // "kiwi up opens one window per seat and reports each as restored once its session takes the seat, or failed when none does"
    #[test]
    fn opens_and_waits_for_reports() {
        let deps = Fake {
            now: Cell::new(0),
            reports: RefCell::new(vec![]),
            forgot: RefCell::new(vec![]),
            ids: Cell::new(0),
        };
        deps.reports.borrow_mut().push((
            "id1".into(),
            Report {
                result: ReportResult::Restored,
                why: "back".into(),
                vars: vec![],
                place: None,
            },
        ));
        let win = Win(RefCell::new(vec![]));
        let plans = vec![claude("x"), claude("y")];
        let out = up_all(
            &plans,
            Some(&win),
            &["/bin/channels".into()],
            (60, 60),
            2_000,
            &deps,
        );
        assert_eq!(
            win.0.borrow()[0],
            [
                "/bin/channels",
                "channel",
                "up",
                "--seat",
                "x",
                "-c",
                "a",
                "--bind-timeout",
                "60",
                "--answer-wait",
                "60",
                "--report",
                "id1"
            ]
        );
        assert_eq!(
            outcome_line(&out[0]),
            "restored x in a (/w): back, in kiwi:x"
        );
        assert_eq!(
            outcome_line(&out[1]),
            "failed   y in a (/w): it didn't come back within 2s; kiwi:y shows why, in kiwi:y"
        );
        assert_eq!(
            *deps.forgot.borrow(),
            vec!["id1".to_string(), "id2".to_string()]
        );
        let none = up_all(
            &plans[..1],
            None,
            &["/bin/channels".into()],
            (60, 60),
            2_000,
            &deps,
        );
        assert_eq!(outcome_json(&none[0])["result"], "printed");
    }
}
