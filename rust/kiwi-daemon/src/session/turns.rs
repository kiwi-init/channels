use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, timeout, timeout_at};

pub(super) const WAITS: Duration = Duration::from_secs(5);
const TOLD_AGAIN: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Runs(Option<Instant>),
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
    saves: u64,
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

tokio::task_local! {
    static HEARS_OF_MOVES: watch::Sender<Step>;
}

pub(super) fn download_moves() {
    let _ = HEARS_OF_MOVES.try_with(|tells| {
        tells.send_if_modified(|step| {
            let now = Instant::now();
            let news = match step {
                Step::Runs(moved) => moved.is_none_or(|at| now - at >= TOLD_AGAIN),
                Step::Saved | Step::Failed => false,
            };
            if news {
                *step = Step::Runs(Some(now));
            }
            news
        })
    });
}

impl Turn {
    pub(super) async fn tells_of_moves<T>(&self, download: impl Future<Output = T>) -> T {
        HEARS_OF_MOVES.scope(self.tells.clone(), download).await
    }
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

    pub(super) fn saves(&self) -> u64 {
        self.now().saves
    }

    fn join(&self, moves_from: Option<Instant>) -> Result<watch::Receiver<Step>, Place> {
        let mut now = self.now();
        if let Some(step) = now.runs() {
            return Ok(step);
        }
        let (tells, step) = watch::channel(Step::Runs(moves_from));
        now.running = Some(step);
        Err(Place::First {
            turn: Turn { tells },
            saved_before: now.saves > 0,
        })
    }

    pub(super) async fn place(&self, until: Instant) -> Place {
        self.place_of(until, || None).await
    }

    pub(super) async fn place_with_nothing(&self, until: Instant) -> Place {
        self.place_of(until, || Some(Instant::now())).await
    }

    async fn place_of(&self, until: Instant, moves_from: impl Fn() -> Option<Instant>) -> Place {
        loop {
            let step = match self.join(moves_from()) {
                Ok(step) => step,
                Err(first) => return first,
            };
            if let Some(place) = self.waited(step, until).await {
                return place;
            }
        }
    }

    async fn waited(&self, mut step: watch::Receiver<Step>, until: Instant) -> Option<Place> {
        loop {
            let now = *step.borrow_and_update();
            let until = match now {
                Step::Runs(moved) => moved.map_or(until, |at| until.max(at + WAITS)),
                Step::Failed => return Some(Place::Failed),
                Step::Saved => {
                    let gone = async { while step.changed().await.is_ok() {} };
                    let _ = timeout(WAITS, gone).await;
                    return Some(Place::Saved);
                }
            };
            match timeout_at(until, step.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return None,
                Err(_) => {
                    let saved = self.saves() > 0;
                    return Some(Place::Late { saved });
                }
            }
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
                return (self.one_by_one(load).await, Some(place));
            }
        }
    }

    pub(super) async fn one_by_one<T>(&self, load: impl FnOnce() -> T) -> T {
        let one = timeout(WAITS, self.loads.lock()).await;
        load_then_pause(load, one).await
    }

    pub(super) fn end(&self, turn: Option<Turn>, end: End) -> Option<Turn> {
        let Some(turn) = turn else {
            if end == End::Saved {
                let mut now = self.now();
                now.saves += 1;
                now.running = None;
            }
            return None;
        };
        match end {
            End::Saved => {
                self.now().saves += 1;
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

    async fn first_with_nothing(turns: &Turns) -> Turn {
        match turns.place_with_nothing(Instant::now() + WAITS).await {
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

    #[tokio::test(start_paused = true)]
    async fn a_download_is_waited_for_as_long_as_it_moves() {
        let page = WAITS - Duration::from_secs(1);
        for (pages, ends, told, took) in [
            (3, true, "saved", page * 3),
            (3, false, "late", page * 3 + WAITS),
            (0, false, "late", WAITS),
        ] {
            let turns = Turns::default();
            let turn = first_with_nothing(&turns).await;
            let began = Instant::now();
            let download = async {
                let arrive = async {
                    for _ in 0..pages {
                        tokio::time::sleep(page).await;
                        download_moves();
                    }
                };
                turn.tells_of_moves(arrive).await;
                match ends {
                    true => drop(turns.end(Some(turn), End::Saved)),
                    false => tokio::time::sleep(WAITS * 9).await,
                }
            };
            let waits = async {
                let place = turns.place(began + WAITS).await;
                (name(&place), began.elapsed())
            };
            let ((), waited) = tokio::join!(download, waits);
            assert_eq!(waited, (told, took));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn one_takes_over_a_long_download_that_stopped_and_the_others_wait_for_it() {
        let turns = Turns::default();
        let turn = first_with_nothing(&turns).await;
        let page = WAITS - Duration::from_secs(1);
        let looks = || async {
            let began = Instant::now();
            let place = turns.place_with_nothing(began + WAITS).await;
            let told = name(&place);
            if let Place::First { turn, .. } = place {
                turn.tells_of_moves(tokio::time::sleep(page)).await;
                drop(turns.end(Some(turn), End::Saved));
            }
            (told, began.elapsed())
        };
        let stops = async move {
            let long = turn.tells_of_moves(async {
                tokio::time::sleep(page).await;
                download_moves();
                tokio::time::sleep(page).await;
            });
            long.await;
        };
        let ((), one, two, three) = tokio::join!(stops, looks(), looks(), looks());
        let mut told = [one, two, three];
        told.sort_unstable();
        let took = page * 3;
        assert_eq!(told, [("first", took), ("saved", took), ("saved", took)]);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_long_download_the_others_still_load_one_by_one() {
        let turns = Turns::default();
        let turn = first_with_nothing(&turns).await;
        let loaded = std::cell::Cell::new(false);
        let mut waits = Box::pin(turns.first_load(Instant::now(), || loaded.set(true)));
        turn.tells_of_moves(async {
            let polled = std::future::poll_fn(|cx| Poll::Ready(waits.as_mut().poll(cx)));
            assert!(polled.await.is_pending());
            assert!(!loaded.get());
        })
        .await;
        let another = turns.loads.lock().await;
        drop(turns.end(Some(turn), End::Saved));
        let almost = WAITS - Duration::from_secs(1);
        assert!(timeout(almost, waits.as_mut()).await.is_err());
        assert!(!loaded.get());
        drop(another);
        let ((), place) = waits.await;
        assert_eq!(place.as_ref().map(name), Some("saved"));
        assert!(loaded.get());
    }

    #[tokio::test(start_paused = true)]
    async fn who_waited_too_long_for_a_download_still_loads_one_by_one() {
        let turns = Turns::default();
        let turn = first(&turns).await;
        let loaded = std::cell::Cell::new(0);
        let load = || loaded.set(loaded.get() + 1);
        let until = Instant::now() + WAITS;
        let waits = (0..3).map(|_| turns.first_load(until, load));
        let mut waits = Box::pin(futures_util::future::join_all(waits));
        let almost = WAITS - Duration::from_secs(1);
        assert!(timeout(almost, waits.as_mut()).await.is_err());
        let another = turns.loads.lock().await;
        assert!(timeout(almost, waits.as_mut()).await.is_err());
        assert_eq!(loaded.get(), 0);
        drop(another);
        for ((), place) in waits.await {
            assert_eq!(place.as_ref().map(name), Some("late"));
        }
        assert_eq!(loaded.get(), 3);
        drop(turn);
    }

    #[tokio::test(start_paused = true)]
    async fn a_save_that_takes_longer_than_the_wait_sends_nobody_off_alone() {
        let turns = Turns::default();
        let turn = first_with_nothing(&turns).await;
        let began = Instant::now();
        let mut waits = Box::pin(turns.place(began + WAITS));
        let polled = std::future::poll_fn(|cx| Poll::Ready(waits.as_mut().poll(cx).is_pending()));
        assert!(polled.await);
        let mut saves = Box::pin(tokio::time::advance(WAITS * 3));
        let polled = std::future::poll_fn(|cx| Poll::Ready(saves.as_mut().poll(cx).is_pending()));
        assert!(polled.await);
        assert!(began.elapsed() >= WAITS * 3);
        drop(turns.end(Some(turn), End::Saved));
        saves.await;
        tokio::task::yield_now().await;
        assert_eq!(name(&waits.await), "saved");
    }

    #[tokio::test(start_paused = true)]
    async fn the_others_wait_while_answers_of_the_relay_arrive() {
        use crate::session::history::{PAGE_LIMIT, history};
        use crate::session::http::stopped_clock_stands_still;
        use crate::session::state::tests::{access_to, envelope};
        use serde_json::json;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let stands_still = stopped_clock_stands_still();
        let id = kiwi_proto::Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let page = WAITS - Duration::from_secs(1);
        let offer = json!({"cap": "x", "next": PAGE_LIMIT});
        let answers = [
            ("/messages?", 1, offer),
            ("/pages/1?cap=x", PAGE_LIMIT + 1, json!(null)),
            ("/pages/2?cap=x", PAGE_LIMIT * 2 + 1, json!(null)),
        ];
        let sealed = answers.map(|(asks, seq, offer)| {
            let messages = [envelope(&id, &key, seq, "hi")];
            let body = json!({"head": PAGE_LIMIT * 3, "messages": messages, "pages": offer});
            (asks, body.to_string())
        });
        let turns = Turns::default();
        let turn = first_with_nothing(&turns).await;
        let mut told = turn.tells.subscribe();
        let (gives_up, too_long) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(20));
            let _ = gives_up.send(());
        });
        let server = tokio::spawn(async move {
            for (asks, body) in sealed {
                let (mut s, _) = l.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = s.read(&mut buf).await.unwrap();
                let asked = String::from_utf8_lossy(&buf[..n]).into_owned();
                assert!(asked.contains(asks), "{asked}");
                tokio::time::advance(page).await;
                let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", body.len());
                let answer = head + &body;
                let (begins, ends) = answer.as_bytes().split_at(answer.len() / 2);
                s.write_all(begins).await.unwrap();
                told.changed().await.unwrap();
                tokio::time::advance(page).await;
                s.write_all(ends).await.unwrap();
                told.changed().await.unwrap();
            }
        });
        let began = Instant::now();
        let mut access = access_to(relay, &id, &key);
        let download = async {
            let read = turn.tells_of_moves(history(&mut access, 0, 0)).await;
            drop(turns.end(Some(turn), End::Saved));
            read.unwrap().opened.len()
        };
        let waits = async {
            let place = turns.place(began + WAITS).await;
            (name(&place), began.elapsed())
        };
        let (read, waited) = tokio::select! {
            both = async { tokio::join!(download, waits) } => both,
            _ = too_long => panic!("the others never heard that it moved"),
        };
        assert_eq!((read, waited), (3, ("saved", page * 6)));
        server.await.unwrap();
        drop(stands_still);
    }

    #[tokio::test]
    async fn sessions_load_one_by_one_and_let_others_in_between() {
        let turns = Turns::default();
        let loaded = std::cell::Cell::new(0);
        let load = || loaded.set(loaded.get() + 1);
        let loads = (0..20).map(|_| turns.one_by_one(load));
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
