use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, timeout_at};

pub(super) const WAITS: Duration = Duration::from_secs(5);
const SILENT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Runs,
    Saved,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum End {
    Saved,
    Failed,
    OnlyMine,
}

#[derive(Clone)]
struct Heard(Arc<Mutex<Instant>>);

impl Heard {
    fn now() -> Heard {
        Heard(Arc::new(Mutex::new(Instant::now())))
    }

    fn at(&self) -> MutexGuard<'_, Instant> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn silent(&self) -> bool {
        self.at().elapsed() >= SILENT
    }
}

#[derive(Clone)]
struct Running {
    step: watch::Receiver<Step>,
    heard: Heard,
}

#[derive(Default)]
struct Now {
    running: Option<Running>,
    saved: bool,
}

#[derive(Default)]
pub(super) struct Turns {
    now: Mutex<Now>,
    loads: tokio::sync::Mutex<()>,
}

pub(super) struct Turn {
    tells: watch::Sender<Step>,
    heard: Heard,
}

pub(super) enum Place {
    First { turn: Turn, saved_before: bool },
    Saved,
    Failed,
    Late { saved: bool },
}

impl Turn {
    pub(super) fn heard(&self) {
        *self.heard.at() = Instant::now();
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let runs = *self.tells.borrow() == Step::Runs;
        if runs && self.heard.silent() {
            self.tells.send_replace(Step::Failed);
        }
    }
}

impl Turns {
    fn now(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn join(&self) -> Result<Running, Place> {
        let mut now = self.now();
        let running = now.running.as_ref();
        if let Some(running) = running.filter(|r| r.step.has_changed().is_ok()) {
            return Ok(running.clone());
        }
        let (tells, step) = watch::channel(Step::Runs);
        let heard = Heard::now();
        now.running = Some(Running {
            step,
            heard: heard.clone(),
        });
        Err(Place::First {
            turn: Turn { tells, heard },
            saved_before: now.saved,
        })
    }

    pub(super) async fn place(&self, until: Instant) -> Place {
        loop {
            let Running { mut step, heard } = match self.join() {
                Ok(running) => running,
                Err(first) => return first,
            };
            let ended = timeout_at(until, step.wait_for(|s| *s != Step::Runs)).await;
            let ended = ended.map(|step| step.map(|s| *s));
            match ended {
                Ok(Ok(Step::Saved)) => {
                    let gone = async { while step.changed().await.is_ok() {} };
                    let _ = timeout_at(until, gone).await;
                    return Place::Saved;
                }
                Ok(Ok(Step::Failed)) => return Place::Failed,
                Ok(Ok(Step::Runs) | Err(_)) => {}
                Err(_) => {
                    let saved = self.now().saved;
                    return match !saved && heard.silent() {
                        true => Place::Failed,
                        false => Place::Late { saved },
                    };
                }
            }
        }
    }

    pub(super) async fn one_by_one<T>(&self, until: Instant, load: impl FnOnce() -> T) -> T {
        let one = timeout_at(until, self.loads.lock()).await;
        let loaded = load();
        tokio::task::yield_now().await;
        drop(one);
        loaded
    }

    pub(super) fn end(&self, turn: Option<Turn>, end: End) -> Option<Turn> {
        let Some(turn) = turn else {
            if end == End::Saved {
                let mut now = self.now();
                now.saved = true;
                now.running = None;
            }
            return None;
        };
        match end {
            End::Saved => {
                self.now().saved = true;
                turn.tells.send_replace(Step::Saved);
                return Some(turn);
            }
            End::Failed => {
                turn.tells.send_replace(Step::Failed);
            }
            End::OnlyMine => turn.heard(),
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    async fn first(turns: &Turns) -> Turn {
        match turns.place(Instant::now() + WAITS).await {
            Place::First { turn, .. } => turn,
            _ => panic!("somebody else is first"),
        }
    }

    fn name(place: &Place) -> &'static str {
        match place {
            Place::First { .. } => "first",
            Place::Saved => "saved",
            Place::Failed => "failed",
            Place::Late { saved: true } => "late, saved",
            Place::Late { saved: false } => "late",
        }
    }

    async fn while_waiting(turns: &Turns, then: impl FnOnce()) -> (Place, Duration) {
        let began = Instant::now();
        let mut waits = Box::pin(turns.place(began + WAITS));
        let polled = std::future::poll_fn(|cx| Poll::Ready(waits.as_mut().poll(cx).is_pending()));
        assert!(polled.await);
        then();
        let place = waits.await;
        (place, began.elapsed())
    }

    #[tokio::test(start_paused = true)]
    async fn the_one_who_waits_gets_the_end_of_the_download() {
        for (end, told) in [
            (End::Saved, "saved"),
            (End::Failed, "failed"),
            (End::OnlyMine, "first"),
        ] {
            let turns = Turns::default();
            let turn = first(&turns).await;
            let ends = || drop(turns.end(Some(turn), end));
            let (place, took) = while_waiting(&turns, ends).await;
            assert_eq!((name(&place), took), (told, Duration::ZERO));
            drop(place);
            match turns.place(Instant::now() + WAITS).await {
                Place::First { saved_before, .. } => assert_eq!(saved_before, end == End::Saved),
                _ => panic!("the ended turn still counts"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_stopped_download_is_taken_over_unless_the_relay_was_silent() {
        for (silent, told) in [(Duration::from_secs(1), "first"), (SILENT, "failed")] {
            let turns = Turns::default();
            let turn = first(&turns).await;
            tokio::time::advance(silent).await;
            let (place, took) = while_waiting(&turns, || drop(turn)).await;
            assert_eq!((name(&place), took), (told, Duration::ZERO));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_waits_longer_than_the_limit() {
        let turns = Turns::default();
        let turn = first(&turns).await;
        let (place, took) = while_waiting(&turns, || {}).await;
        assert_eq!((name(&place), took), ("failed", WAITS));

        let answers = async {
            loop {
                turn.heard();
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        };
        let (place, took) = tokio::select! {
            waited = while_waiting(&turns, || {}) => waited,
            () = answers => unreachable!(),
        };
        assert_eq!((name(&place), took), ("late", WAITS));

        let another = || assert!(turns.end(None, End::Saved).is_none());
        let (place, took) = while_waiting(&turns, another).await;
        assert_eq!((name(&place), took), ("late, saved", WAITS));
        let place = turns.place(Instant::now()).await;
        assert!(matches!(
            place,
            Place::First {
                saved_before: true,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn sessions_load_one_by_one_and_let_others_in_between() {
        let turns = Turns::default();
        let loaded = std::cell::Cell::new(0);
        let load = || loaded.set(loaded.get() + 1);
        let until = Instant::now() + WAITS;
        let loads = (0..20).map(|_| turns.one_by_one(until, load));
        let mut loads = Box::pin(futures_util::future::join_all(loads));
        let polled = std::future::poll_fn(|cx| Poll::Ready(loads.as_mut().poll(cx).is_pending()));
        assert!(polled.await);
        assert_eq!(loaded.get(), 1);
        loads.await;
        assert_eq!(loaded.get(), 20);
    }

    #[tokio::test(start_paused = true)]
    async fn after_the_save_the_trim_is_waited_for_within_the_same_limit() {
        let turns = Turns::default();
        let turn = first(&turns).await;
        let turn = turns.end(Some(turn), End::Saved);
        let (place, took) = while_waiting(&turns, || {}).await;
        assert_eq!((name(&place), took), ("saved", WAITS));
        drop(turn);
    }
}
