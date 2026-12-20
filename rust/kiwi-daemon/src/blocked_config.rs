use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::thread::JoinHandle;
use std::time::Duration;

pub struct Blocked {
    pub ran: Sender<()>,
    file: PathBuf,
    feeder: Option<JoinHandle<std::io::Result<bool>>>,
}

pub fn block(home: &Path, then: &str) -> Blocked {
    block_file(&home.join("config.json"), then)
}

pub fn block_file(file: &Path, then: &str) -> Blocked {
    let settled = file.with_extension("settled");
    std::fs::write(&settled, then).unwrap();
    let _ = std::fs::remove_file(file);
    let made = std::process::Command::new("mkfifo")
        .arg(file)
        .status()
        .unwrap();
    assert!(made.success());
    let (ran, heard) = std::sync::mpsc::channel::<()>();
    let (fifo, text) = (file.to_path_buf(), then.to_string());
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
        file: file.to_path_buf(),
        feeder: Some(feeder),
    }
}

impl Blocked {
    fn release(&mut self) -> Option<std::io::Result<bool>> {
        let feeder = self.feeder.take()?;
        let unblock = rustix::fs::open(
            &self.file,
            rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::NONBLOCK,
            rustix::fs::Mode::empty(),
        );
        let fed = feeder.join().ok();
        drop(unblock);
        fed
    }

    pub fn progressed(mut self) -> bool {
        self.release().unwrap().unwrap()
    }
}

impl Drop for Blocked {
    fn drop(&mut self) {
        let _ = self.ran.send(());
        let _ = self.release();
    }
}
