use std::time::Duration;

#[cfg(windows)]
const INSTANCES: usize = 4;
const FIRST_PAUSE: Duration = Duration::from_millis(50);
const MOST_PAUSE: Duration = Duration::from_secs(5);

fn pause_after(failures: u32) -> Duration {
    FIRST_PAUSE
        .saturating_mul(1 << failures.min(16))
        .min(MOST_PAUSE)
}

pub async fn arm<T>(name: &str, open: impl Fn() -> std::io::Result<T>) -> T {
    let mut failures = 0u32;
    loop {
        match open() {
            Ok(t) => {
                if failures > 0 {
                    crate::log(format!(
                        "{name} takes connections again after {failures} failed tries"
                    ));
                }
                return t;
            }
            Err(e) => {
                if failures == 0 {
                    crate::log(format!(
                        "couldn't open another instance of {name}: {e}; trying again"
                    ));
                }
                tokio::time::sleep(pause_after(failures)).await;
                failures = failures.saturating_add(1);
            }
        }
    }
}

#[cfg(windows)]
pub fn accept(
    name: String,
    first: tokio::net::windows::named_pipe::NamedPipeServer,
    serve: impl Fn(tokio::net::windows::named_pipe::NamedPipeServer) + Clone + Send + 'static,
) {
    use tokio::net::windows::named_pipe::ServerOptions;
    let mut first = Some(first);
    for _ in 0..INSTANCES {
        let (name, serve, mut ready) = (name.clone(), serve.clone(), first.take());
        tokio::spawn(async move {
            let open = || ServerOptions::new().create(&name);
            let mut failures = 0u32;
            loop {
                let server = match ready.take() {
                    Some(s) => s,
                    None => arm(&name, &open).await,
                };
                let connected = server.connect().await;
                ready = open().ok();
                match connected {
                    Ok(()) => {
                        failures = 0;
                        serve(server);
                    }
                    Err(e) => {
                        if failures == 0 {
                            crate::log(format!("a connection to {name} failed: {e}"));
                        }
                        tokio::time::sleep(pause_after(failures)).await;
                        failures = failures.saturating_add(1);
                    }
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn the_pause_doubles_up_to_a_ceiling() {
        assert_eq!(pause_after(0), Duration::from_millis(50));
        assert_eq!(pause_after(1), Duration::from_millis(100));
        assert_eq!(pause_after(3), Duration::from_millis(400));
        assert_eq!(pause_after(7), MOST_PAUSE);
        assert_eq!(pause_after(u32::MAX), MOST_PAUSE);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_instance_is_tried_again_with_backoff() {
        let tries = Cell::new(0);
        let started = tokio::time::Instant::now();
        let got = arm("pipe", || {
            tries.set(tries.get() + 1);
            if tries.get() < 4 {
                Err(std::io::Error::other("no instance"))
            } else {
                Ok(tries.get())
            }
        })
        .await;
        assert_eq!(got, 4);
        assert_eq!(started.elapsed(), Duration::from_millis(50 + 100 + 200));
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "current_thread")]
    async fn a_blocked_daemon_still_takes_every_pending_client() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::windows::named_pipe::ServerOptions;
        let name = format!(r"\\.\pipe\kiwi-daemon-test-pool-{}", std::process::id());
        let first = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&name)
            .unwrap();
        let served = Arc::new(AtomicUsize::new(0));
        let count = served.clone();
        accept(name.clone(), first, move |_conn| {
            count.fetch_add(1, Ordering::SeqCst);
        });
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        let open = |n: String| {
            std::thread::spawn(move || std::fs::OpenOptions::new().read(true).write(true).open(&n))
        };
        let clients: Vec<_> = (0..INSTANCES).map(|_| open(name.clone())).collect();
        let held: Vec<std::fs::File> = clients
            .into_iter()
            .map(|c| c.join().unwrap().expect("a pending instance takes it"))
            .collect();
        let over = open(name.clone()).join().unwrap();
        assert_eq!(over.err().and_then(|e| e.raw_os_error()), Some(231));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while served.load(Ordering::SeqCst) < INSTANCES {
            assert!(tokio::time::Instant::now() < deadline, "not all served");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let again = open(name.clone()).join().unwrap();
        assert!(again.is_ok(), "the pool is armed again");
        drop(held);
    }
}
