use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, timeout, timeout_at};

pub(super) const WAITS: Duration = Duration::from_secs(5);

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

#[derive(Default)]
struct Now {
    running: Option<watch::Receiver<Step>>,
    saved: bool,
}

#[derive(Default)]
pub(super) struct Turns {
    now: Mutex<Now>,
    loads: tokio::sync::Mutex<()>,
    pub(super) trims: tokio::sync::Mutex<()>,
}

pub(super) struct Turn {
    tells: watch::Sender<Step>,
}

pub(super) enum Place {
    First { turn: Turn, saved_before: bool },
    Saved,
    Failed,
    Late { saved: bool },
}

impl Now {
    fn runs(&self) -> Option<watch::Receiver<Step>> {
        let running = self.running.as_ref();
        running.filter(|step| step.has_changed().is_ok()).cloned()
    }
}

impl Turns {
    fn now(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn join(&self) -> Result<watch::Receiver<Step>, Place> {
        let mut now = self.now();
        if let Some(step) = now.runs() {
            return Ok(step);
        }
        let (tells, step) = watch::channel(Step::Runs);
        now.running = Some(step);
        Err(Place::First {
            turn: Turn { tells },
            saved_before: now.saved,
        })
    }

    pub(super) async fn place(&self, until: Instant) -> Place {
        loop {
            let step = match self.join() {
                Ok(step) => step,
                Err(first) => return first,
            };
            if let Some(place) = self.waited(step, until).await {
                return place;
            }
        }
    }

    async fn waited(&self, mut step: watch::Receiver<Step>, until: Instant) -> Option<Place> {
        let ended = timeout_at(until, step.wait_for(|s| *s != Step::Runs)).await;
        let ended = ended.map(|step| step.map(|s| *s));
        match ended {
            Ok(Ok(Step::Saved)) => {
                let gone = async { while step.changed().await.is_ok() {} };
                let _ = timeout(WAITS, gone).await;
                Some(Place::Saved)
            }
            Ok(Ok(Step::Failed)) => Some(Place::Failed),
            Ok(Ok(Step::Runs) | Err(_)) => None,
            Err(_) => Some(Place::Late {
                saved: self.now().saved,
            }),
        }
    }

    pub(super) async fn first_load<T>(
        &self,
        until: Instant,
        load: impl FnOnce() -> T,
    ) -> (T, Option<Place>) {
        loop {
            let one = timeout_at(until, self.loads.lock()).await;
            let Some(step) = self.now().runs() else {
                return (load_then_pause(load, one).await, None);
            };
            drop(one);
            if let Some(place) = self.waited(step, until).await {
                return (self.one_by_one(until, load).await, Some(place));
            }
        }
    }

    pub(super) async fn one_by_one<T>(&self, until: Instant, load: impl FnOnce() -> T) -> T {
        let one = timeout_at(until, self.loads.lock()).await;
        load_then_pause(load, one).await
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
            End::OnlyMine => {}
        }
        None
    }
}

async fn load_then_pause<T, G>(load: impl FnOnce() -> T, one: G) -> T {
    let loaded = load();
    tokio::task::yield_now().await;
    drop(one);
    loaded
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
    async fn a_stopped_download_is_taken_over_however_long_it_ran() {
        for ran in [1, 4, 40] {
            let turns = Turns::default();
            let turn = first(&turns).await;
            tokio::time::advance(Duration::from_secs(ran)).await;
            let (place, took) = while_waiting(&turns, || drop(turn)).await;
            assert_eq!((name(&place), took), ("first", Duration::ZERO));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn nobody_waits_longer_than_the_limit() {
        let turns = Turns::default();
        let turn = first(&turns).await;
        let (place, took) = while_waiting(&turns, || {}).await;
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
        drop(turn);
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
    async fn a_first_load_waits_for_the_running_download_and_happens_once() {
        for (end, told) in [
            (Some(End::Saved), Some("saved")),
            (Some(End::Failed), Some("failed")),
            (Some(End::OnlyMine), None),
            (None, Some("late")),
        ] {
            let turns = Turns::default();
            let mut turn = Some(first(&turns).await);
            let loaded = std::cell::Cell::new(0);
            let began = Instant::now();
            let load = || loaded.set(loaded.get() + 1);
            let mut waits = Box::pin(turns.first_load(began + WAITS, load));
            let polled =
                std::future::poll_fn(|cx| Poll::Ready(waits.as_mut().poll(cx).is_pending()));
            assert!(polled.await);
            assert_eq!(loaded.get(), 0, "{told:?}");
            if let Some(end) = end {
                drop(turns.end(turn.take(), end));
            }
            let ((), place) = waits.await;
            assert_eq!(place.as_ref().map(name), told);
            assert_eq!(loaded.get(), 1, "{told:?}");
            let waited = if end.is_some() { Duration::ZERO } else { WAITS };
            assert_eq!(began.elapsed(), waited, "{told:?}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn after_the_save_the_trim_has_a_limit_of_its_own() {
        let turns = Turns::default();
        let turn = first(&turns).await;
        let mut waits = Box::pin(turns.place(Instant::now() + WAITS));
        let almost = WAITS - Duration::from_secs(1);
        assert!(timeout(almost, waits.as_mut()).await.is_err());
        let turn = turns.end(Some(turn), End::Saved);
        let saved = Instant::now();
        assert!(timeout(almost, waits.as_mut()).await.is_err());
        assert_eq!(name(&waits.await), "saved");
        assert_eq!(saved.elapsed(), WAITS);
        drop(turn);
    }
}
