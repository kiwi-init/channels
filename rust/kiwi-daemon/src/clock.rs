//! One clock for the whole daemon: schedules, lease expiry, the lock's heartbeat and
//! the worktree sweep all wait on the same timer. Nothing polls.

use crate::Shared;
use crate::agent::Ctl;
use crate::lock::DaemonLock;
use crate::store::now_ms;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

const BEAT: Duration = Duration::from_secs(5);
const SAVE_LEFT: std::time::Duration = std::time::Duration::from_secs(10);
const SWEEP: Duration = Duration::from_secs(600);
/// How often joined channels are checked for new agent keys.
const SEATS: Duration = Duration::from_secs(30);
/// How often the seats that run are noted in running.json, for `up` after a restart.
const RUNNING: Duration = Duration::from_secs(60);

pub async fn run(shared: Arc<Shared>, lock: Arc<DaemonLock>) {
    let mut stop = shared.stop_tx.subscribe();
    let mut beat_at = Instant::now() + BEAT;
    let mut sweep_at = Instant::now() + SWEEP;
    let mut seats_at = Instant::now() + SEATS;
    let mut running_at = Instant::now();
    loop {
        let now = now_ms();
        let next_job = fire_due(&shared, now);
        let lease = shared.store.next_lock_expiry().ok().flatten();
        let mut at = beat_at.min(sweep_at).min(seats_at).min(running_at);
        for ms in [next_job, lease].into_iter().flatten() {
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
        if t >= seats_at {
            seats_at = t + SEATS;
            shared.sync_seats();
        }
        if t >= running_at {
            running_at = t + RUNNING;
            let home = shared.home.clone();
            let _ = tokio::task::spawn_blocking(move || {
                crate::cmds::up::sample_running(&home, now_ms())
            })
            .await;
        }
        if t >= sweep_at {
            sweep_at = t + SWEEP;
            let _ = tokio::time::timeout(SAVE_LEFT, save_left_work(shared.clone())).await;
            let s = shared.sweep(crate::worktree::SWEEP_IDLE_MS).await;
            if !s.removed.is_empty() {
                eprintln!("daemon: removed {} stale agent worktrees", s.removed.len());
            }
        }
        // Expired leases go on the next read; reading here drops them now.
        let _ = shared.store.locks(now_ms());
    }
}

async fn save_left_work(shared: Arc<Shared>) {
    for (alias, agent) in crate::session::holds::seats_with_open_holds(&shared.store) {
        if let Some(s) = shared.session(&alias, &agent) {
            let mut s = s.lock().await;
            s.look_again();
            s.save_left_work(&shared.store).await;
        }
    }
}

/// Tell each agent whose schedule came due, move repeating ones on, drop one-offs.
/// Returns when the next one is due.
fn fire_due(shared: &Shared, now: i64) -> Option<i64> {
    let rows = shared.store.schedules().ok()?;
    let mut next: Option<i64> = None;
    for r in rows {
        if r.next_at > now {
            next = Some(next.map_or(r.next_at, |n| n.min(r.next_at)));
            continue;
        }
        if let Some(a) = shared.agent(&r.channel, &r.agent) {
            a.tell(Ctl::Due(r.text.clone()));
        }
        match r.every_ms.filter(|e| *e > 0) {
            Some(every) => {
                // Missed runs while the daemon was down fire once, not once per miss.
                let mut n = r.next_at + every;
                if n <= now {
                    n = now + every - (now - r.next_at) % every;
                }
                let _ = shared.store.move_schedule(r.id, n);
                next = Some(next.map_or(n, |x| x.min(n)));
            }
            None => {
                let _ = shared.store.drop_schedule(r.id);
            }
        }
    }
    next
}
