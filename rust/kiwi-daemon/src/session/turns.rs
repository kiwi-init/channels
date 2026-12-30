use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::watch;

const TRIMS_WITHIN: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    Runs,
    Saved,
    Failed,
    OnlyMine,
}

#[derive(Default)]
struct Now {
    step: Option<watch::Receiver<Step>>,
    saved: bool,
}

#[derive(Default)]
pub(super) struct Turns {
    now: Mutex<Now>,
}

pub(super) struct Turn {
    tells: watch::Sender<Step>,
}

pub(super) enum Place {
    First { turn: Turn, saved_before: bool },
    Saved,
    Failed,
    Alone,
}

impl Turns {
    fn now(&self) -> MutexGuard<'_, Now> {
        self.now.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn join(&self) -> Result<watch::Receiver<Step>, Place> {
        let mut now = self.now();
        if let Some(step) = now.step.as_ref().filter(|s| s.has_changed().is_ok()) {
            return Ok(step.clone());
        }
        let (tells, step) = watch::channel(Step::Runs);
        now.step = Some(step);
        Err(Place::First {
            turn: Turn { tells },
            saved_before: now.saved,
        })
    }

    pub(super) async fn place(&self) -> Place {
        loop {
            let mut step = match self.join() {
                Ok(step) => step,
                Err(first) => return first,
            };
            let ended = step.wait_for(|s| *s != Step::Runs).await.map(|s| *s);
            match ended {
                Ok(Step::Saved) => {
                    let gone = async { while step.changed().await.is_ok() {} };
                    let _ = tokio::time::timeout(TRIMS_WITHIN, gone).await;
                    return Place::Saved;
                }
                Ok(Step::Failed) => return Place::Failed,
                Ok(Step::OnlyMine) => return Place::Alone,
                Ok(Step::Runs) | Err(_) => {}
            }
        }
    }

    pub(super) fn end(&self, turn: Turn, step: Step) -> Option<Turn> {
        self.now().saved |= step == Step::Saved;
        turn.tells.send_replace(step);
        (step == Step::Saved).then_some(turn)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    async fn first(turns: &Turns) -> Turn {
        match turns.place().await {
            Place::First { turn, .. } => turn,
            _ => panic!("somebody else is first"),
        }
    }

    fn waits(turns: &Arc<Turns>) -> tokio::task::JoinHandle<Place> {
        let turns = turns.clone();
        tokio::spawn(async move { turns.place().await })
    }

    #[tokio::test(start_paused = true)]
    async fn everyone_waiting_gets_the_end_of_the_one_download() {
        for (step, told) in [
            (Step::Saved, "saved"),
            (Step::Failed, "failed"),
            (Step::OnlyMine, "alone"),
        ] {
            let turns = Arc::new(Turns::default());
            let turn = first(&turns).await;
            let waiting = [waits(&turns), waits(&turns)];
            tokio::time::sleep(Duration::from_secs(60)).await;
            assert!(waiting.iter().all(|w| !w.is_finished()));
            drop(turns.end(turn, step));
            for w in waiting {
                let place = match w.await.unwrap() {
                    Place::First { .. } => "first",
                    Place::Saved => "saved",
                    Place::Failed => "failed",
                    Place::Alone => "alone",
                };
                assert_eq!(place, told);
            }
            match turns.place().await {
                Place::First { saved_before, .. } => assert_eq!(saved_before, told == "saved"),
                _ => panic!("the ended turn still counts"),
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_next_one_takes_the_place_of_one_that_was_stopped() {
        let turns = Arc::new(Turns::default());
        let turn = first(&turns).await;
        let waiting = waits(&turns);
        tokio::task::yield_now().await;
        drop(turn);
        assert!(matches!(waiting.await.unwrap(), Place::First { .. }));
    }

    #[tokio::test(start_paused = true)]
    async fn after_the_save_nobody_waits_long_for_the_trim() {
        let turns = Arc::new(Turns::default());
        let turn = first(&turns).await;
        let turn = turns.end(turn, Step::Saved);
        let began = tokio::time::Instant::now();
        assert!(matches!(turns.place().await, Place::Saved));
        assert_eq!(began.elapsed(), TRIMS_WITHIN);
        drop(turn);
    }
}
