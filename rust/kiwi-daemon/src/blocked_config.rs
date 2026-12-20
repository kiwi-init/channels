use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::thread::JoinHandle;
use std::time::Duration;

pub struct Blocked {
    pub ran: Sender<()>,
    config: PathBuf,
    feeder: JoinHandle<std::io::Result<bool>>,
}

pub fn block(home: &Path, then: &str) -> Blocked {
    let config = home.join("config.json");
    let settled = home.join("config.settled");
    std::fs::write(&settled, then).unwrap();
    let _ = std::fs::remove_file(&config);
    let made = std::process::Command::new("mkfifo")
        .arg(&config)
        .status()
        .unwrap();
    assert!(made.success());
    let (ran, heard) = std::sync::mpsc::channel::<()>();
    let (fifo, text) = (config.clone(), then.to_string());
    let feeder = std::thread::spawn(move || -> std::io::Result<bool> {
        use std::io::Write;
        let progressed = heard.recv_timeout(Duration::from_secs(5)).is_ok();
        let mut pipe = std::fs::OpenOptions::new().write(true).open(&fifo)?;
        std::fs::rename(&settled, &fifo)?;
        pipe.write_all(text.as_bytes())?;
        Ok(progressed)
    });
    Blocked {
        ran,
        config,
        feeder,
    }
}

impl Blocked {
    pub fn progressed(self) -> bool {
        let unblock = rustix::fs::open(
            &self.config,
            rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::NONBLOCK,
            rustix::fs::Mode::empty(),
        );
        let progressed = self.feeder.join().unwrap().unwrap();
        drop(unblock);
        progressed
    }
}
