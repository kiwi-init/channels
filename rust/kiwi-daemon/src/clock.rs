//! One clock for the whole daemon: lease expiry, the lock's heartbeat and
//! the worktree sweep all wait on the same timer. Nothing polls.

use crate::Shared;
use crate::lock::DaemonLock;
use crate::store::now_ms;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

const BEAT: Duration = Duration::from_secs(5);
const SWEEP: Duration = Duration::from_secs(600);
/// How often joined channels are checked for new agent keys.
const SEATS: Duration = Duration::from_secs(30);
/// How often the channels are looked at for a scheduled task that is due.
const SCHEDULES: Duration = Duration::from_secs(30);
/// How often the seats that run are noted in running.json, for `up` after a restart.
const RUNNING: Duration = Duration::from_secs(60);

pub async fn run(shared: Arc<Shared>, lock: Arc<DaemonLock>) {
    let mut stop = shared.stop_tx.subscribe();
    let mut beat_at = Instant::now() + BEAT;
    let mut sweep_at = Instant::now() + SWEEP;
    let mut seats_at = Instant::now() + SEATS;
    let mut running_at = Instant::now();
    let mut schedules_at = Instant::now() + SCHEDULES;
    let mut scheduling: Option<tokio::task::JoinHandle<()>> = None;
    let mut prune_at = Instant::now() + SWEEP;
    let mut pruning: Option<tokio::task::JoinHandle<()>> = None;
    let mut told: Vec<(std::path::PathBuf, String)> = Vec::new();
    loop {
        let now = now_ms();
        let lease = shared.store.next_lock_expiry().ok().flatten();
        let mut at = beat_at
            .min(sweep_at)
            .min(seats_at)
            .min(running_at)
            .min(schedules_at)
            .min(prune_at);
        if let Some(ms) = lease {
            at = at
                .min(Instant::now() + Duration::from_millis(ms.saturating_sub(now).max(0) as u64));
        }
        tokio::select! {
            _ = tokio::time::sleep_until(at) => {}
            _ = shared.clock.notified() => {}
            _ = stop.wait_for(|s| *s) => return,
        }
        let t = Instant::now();
        if t >= beat_at {
            beat_at = t + BEAT;
            if !lock.beat() {
                eprintln!("daemon: another daemon took this home's lock; stopping");
                shared.stop();
                return;
            }
        }
        if shared.seats_are_due() || t >= seats_at {
            seats_at = t + SEATS;
            if let Some(seat) = shared.tend_seats() {
                let shared = shared.clone();
                tokio::spawn(async move {
                    let mut s = seat.lock().await;
                    let _ = s.state_to_read(&shared.store, now_ms()).await;
                    shared.learn_ended(&s);
                });
            }
            crate::cmds::run::retry_uncleared(&shared);
            let resting = shared.clone();
            tokio::task::spawn_blocking(move || resting.rest_sessions());
        }
        if t >= schedules_at || shared.schedules_are_asked() {
            schedules_at = t + SCHEDULES;
            if scheduling.as_ref().is_none_or(|s| s.is_finished()) {
                let shared = shared.clone();
                scheduling = Some(tokio::spawn(async move {
                    crate::said::scheduled::run_due(&shared, shared.wall_ms()).await;
                }));
            }
        }
        if t >= running_at {
            running_at = t + RUNNING;
            let home = shared.home.clone();
            let _ = tokio::task::spawn_blocking(move || {
                crate::cmds::up::sample_running(&home, now_ms())
            })
            .await;
        }
        if t >= prune_at {
            prune_at = t + crate::hooks::prune::EVERY;
            if pruning.as_ref().is_none_or(|p| p.is_finished()) {
                let (shared, lock) = (shared.clone(), lock.clone());
                pruning = Some(tokio::task::spawn_blocking(move || {
                    shared.prune_hook_files();
                    drop(lock);
                }));
            }
        }
        if t >= sweep_at {
            sweep_at = t + SWEEP;
            let swept = shared.sweep(crate::worktree::SWEEP_IDLE_MS).await;
            for (dir, why) in swept.kept.iter().filter(|k| !told.contains(*k)) {
                crate::log(format!("kept {}: {why}", dir.display()));
            }
            told = swept.kept;
        }
        // Expired leases go on the next read; reading here drops them now.
        let _ = shared.store.locks(now_ms());
    }
}
