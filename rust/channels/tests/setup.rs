#![cfg(unix)]

mod home;

use home::{Home, said, write};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

struct Place {
    home: Home,
}

impl Place {
    fn new() -> Place {
        let home = Home::new();
        std::fs::create_dir_all(home.dir.path().join(".claude")).unwrap();
        Place { home }
    }

    fn at(&self, name: &str) -> PathBuf {
        self.home.dir.path().join(name)
    }

    fn text(&self, name: &str) -> String {
        std::fs::read_to_string(self.at(name)).unwrap_or_default()
    }

    fn command(&self, line: &str) -> Command {
        let mut c = self.home.command(line);
        c.env("PATH", "/nowhere")
            .env("SHELL", "/bin/zsh")
            .env("KIWI_SOURCE_HOOKS", "1")
            .env_remove("ZDOTDIR")
            .env_remove("XDG_CONFIG_HOME");
        c
    }

    fn says(&self, line: &str) -> String {
        let o = self.command(line).output().unwrap();
        assert!(o.status.success(), "{}", said(&o));
        assert_eq!(String::from_utf8_lossy(&o.stderr), "", "{line}");
        String::from_utf8(o.stdout).unwrap()
    }

    fn types(&self, keys: &str) -> String {
        use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
        let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).unwrap();
        grantpt(&main).unwrap();
        unlockpt(&main).unwrap();
        let path = ptsname(&main, vec![]).unwrap().into_string().unwrap();
        let mut main = std::fs::File::from(main);
        let mut side = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .unwrap();
        main.write_all(keys.as_bytes()).unwrap();
        let mut c = self.command("setup");
        let end = || side.try_clone().unwrap();
        c.stdin(end()).stdout(end()).stderr(end());
        let code = c.spawn().unwrap().wait().unwrap().code();
        side.write_all(b"\nTHE END\n").unwrap();
        let mut said = Vec::new();
        while !said.ends_with(b"THE END\r\n") {
            let mut byte = [0];
            main.read_exact(&mut byte).unwrap();
            said.push(byte[0]);
        }
        let said = String::from_utf8(said).unwrap();
        assert_eq!(code, Some(0), "{said}");
        said
    }

    fn remembers(&self) -> Value {
        let text = std::fs::read_to_string(self.home.kiwi().join("config.json"));
        text.map_or(Value::Null, |t| {
            serde_json::from_str::<Value>(&t).unwrap()["claudeHooks"].clone()
        })
    }

    fn untouched(&self) {
        assert!(!self.at(".zshrc").exists());
        assert!(!self.at(".claude/settings.json").exists());
        assert_eq!(self.remembers(), Value::Null);
    }
}

fn line() -> String {
    let dir = Path::new(env!("CARGO_BIN_EXE_channels")).parent().unwrap();
    format!("export PATH=\"{}:$PATH\"", dir.display())
}

#[test]
fn a_yes_to_each_question_writes_both_files_once() {
    use std::os::unix::fs::PermissionsExt;
    let p = Place::new();
    write(&p.at(".zshrc"), "alias a=b");
    let said = p.types("y\nyes\n");
    assert_eq!(said.matches("[y/N]").count(), 2, "{said}");
    assert!(said.contains("Done, in ~/.claude/settings.json."), "{said}");
    assert!(said.contains("Added to ~/.zshrc."), "{said}");
    assert!(said.contains("channels me login"), "{said}");
    assert!(p.text(".claude/settings.json").contains("hook stop"));
    assert_eq!(p.remembers(), json!("on"));
    let config = std::fs::metadata(p.home.kiwi().join("config.json")).unwrap();
    assert_eq!(config.permissions().mode() & 0o077, 0);
    let profile = p.text(".zshrc");
    let added = format!(
        "alias a=b\n\n# Added by channels setup: a new terminal finds it here.\n{}\n",
        line()
    );
    assert_eq!(profile, added);

    let again = p.types("");
    assert!(!again.contains("[y/N]"), "{again}");
    assert!(
        again.contains("~/.zshrc already names") && again.contains("hooks uninstall claude"),
        "{again}"
    );
    assert_eq!(p.text(".zshrc"), profile);
    assert!(!p.home.kiwi().join("daemon.lock").exists());
}

#[test]
fn a_no_changes_neither_file_and_the_hooks_are_remembered() {
    let p = Place::new();
    let said = p.types("\nn\n");
    assert_eq!(said.matches("Skipped.").count(), 2, "{said}");
    assert!(!p.at(".zshrc").exists());
    assert!(!p.at(".claude/settings.json").exists());
    assert_eq!(p.remembers(), json!("off"));
}

#[test]
fn a_closed_input_is_no_answer() {
    let p = Place::new();
    let said = p.types("\u{4}\u{4}");
    assert_eq!(said.matches("No answer").count(), 2, "{said}");
    p.untouched();
}

#[test]
fn without_a_terminal_it_says_what_it_would_ask() {
    let p = Place::new();
    for line in ["setup", "--json setup"] {
        let said = p.says(line);
        assert!(!said.contains("[y/N]"), "{said}");
        assert!(
            said.contains("Add them?") && said.contains("Add it?"),
            "{said}"
        );
        p.untouched();
    }
}

#[test]
fn yes_is_said_once_for_all_and_json_tells_what_was_done() {
    let p = Place::new();
    let said: Value = serde_json::from_str(&p.says("--json setup --yes")).unwrap();
    let steps = said["steps"].as_array().unwrap();
    assert_eq!(steps[1]["said"], "Done, in ~/.claude/settings.json.");
    assert!(p.text(".zshrc").ends_with(&format!("\n{}\n", line())));
}

#[test]
fn each_shell_has_its_own_file_and_an_unknown_one_only_sees_the_line() {
    let p = Place::new();
    let run = |key: &str, value: &Path| {
        let o = p.command("setup --yes").env(key, value).output().unwrap();
        assert!(o.status.success(), "{}", said(&o));
        String::from_utf8(o.stdout).unwrap()
    };
    run("SHELL", Path::new("/usr/bin/fish"));
    let fish = p.text(".config/fish/conf.d/kiwi.fish");
    assert!(fish.contains("\nfish_add_path -g \"/"), "{fish}");
    assert!(!fish.contains("export"), "{fish}");
    let o = p
        .command("setup --yes")
        .env("SHELL", "/usr/bin/fish")
        .env("XDG_CONFIG_HOME", p.at("xdg"))
        .output()
        .unwrap();
    let told = String::from_utf8_lossy(&o.stdout);
    assert!(
        told.contains("Added to ~/xdg/fish/conf.d/kiwi.fish."),
        "{told}"
    );
    assert_eq!(p.text("xdg/fish/conf.d/kiwi.fish"), fish);
    let o = p
        .command("setup")
        .env("SHELL", "/usr/bin/fish")
        .env("XDG_CONFIG_HOME", "~/.config")
        .output()
        .unwrap();
    let told = String::from_utf8_lossy(&o.stdout);
    assert!(
        told.contains("~/.config/fish/conf.d/kiwi.fish already names"),
        "{told}"
    );
    let told = run("SHELL", Path::new("/usr/bin/nu"));
    assert!(
        told.contains(&line()) && !told.contains("Add it?"),
        "{told}"
    );
    assert!(!p.at(".profile").exists() && !p.at(".zshrc").exists());
    run("ZDOTDIR", &p.at("zsh"));
    assert!(p.text("zsh/.zshrc").ends_with(&format!("{}\n", line())));
    assert!(!p.at(".zshrc").exists());
}

#[test]
fn files_that_are_links_stay_links() {
    use std::os::unix::fs::symlink;
    let p = Place::new();
    std::fs::create_dir(p.at("repo")).unwrap();
    write(&p.at("repo/zshrc"), "a\r\n\tb");
    write(&p.at("repo/claude.json"), "{\"model\":\"x\"}");
    symlink("repo/zshrc", p.at(".zshrc")).unwrap();
    symlink("../repo/claude.json", p.at(".claude/settings.json")).unwrap();
    p.says("setup --yes");
    for link in [".zshrc", ".claude/settings.json"] {
        assert!(p.at(link).is_symlink(), "{link}");
    }
    assert!(p.text("repo/zshrc").starts_with("a\r\n\tb\n\n# Added"));
    let settings = p.text("repo/claude.json");
    assert!(settings.contains("\"model\": \"x\"") && settings.contains("hook stop"));
}

#[test]
fn a_command_that_is_found_and_no_claude_code_leave_nothing_to_ask() {
    let p = Place::new();
    std::fs::remove_dir(p.at(".claude")).unwrap();
    let dir = Path::new(env!("CARGO_BIN_EXE_channels")).parent().unwrap();
    let o = p.command("setup").env("PATH", dir).output().unwrap();
    let text = String::from_utf8_lossy(&o.stdout);
    assert!(
        !text.contains("PATH") && !text.contains("Claude Code"),
        "{text}"
    );
    p.untouched();
}

#[test]
fn a_file_it_cannot_use_stays_and_the_next_question_still_comes() {
    let p = Place::new();
    write(&p.at(".claude/settings.json"), "{ broken");
    std::fs::create_dir(p.at(".zshrc")).unwrap();
    let said = p.says("setup --yes");
    assert!(said.contains("settings can't be read"), "{said}");
    assert!(said.contains("~/.zshrc can't be read"), "{said}");
    assert!(said.contains(&line()), "{said}");
    assert_eq!(p.text(".claude/settings.json"), "{ broken");

    std::fs::remove_dir(p.at(".zshrc")).unwrap();
    std::fs::remove_file(p.at(".claude/settings.json")).unwrap();
    std::os::unix::fs::symlink(p.at("gone/away"), p.at(".zshrc")).unwrap();
    let o = p.command("setup --yes").output().unwrap();
    let told = String::from_utf8_lossy(&o.stdout);
    assert_eq!(o.status.code(), Some(1), "{told}");
    assert!(
        told.contains("Not done: ~/.zshrc can't be written"),
        "{told}"
    );
    assert!(told.contains("channels me login"), "{told}");
}

#[test]
fn a_profile_that_names_the_folder_only_in_a_comment_gets_the_line() {
    let p = Place::new();
    write(&p.at(".zshrc"), &format!("# {}\n", line()));
    assert!(p.says("setup").contains("Add it?"));
    p.says("setup --yes");
    assert!(p.text(".zshrc").ends_with(&format!("\n{}\n", line())));
    let again = p.says("setup");
    assert!(
        again.contains("already names") && again.contains(&line()),
        "{again}"
    );
}

#[test]
fn a_pipe_in_place_of_a_file_is_not_waited_for() {
    let p = Place::new();
    for name in [".zshrc", ".claude/settings.json"] {
        let made = Command::new("mkfifo").arg(p.at(name)).status().unwrap();
        assert!(made.success());
    }
    let said = p.says("setup --yes");
    assert!(said.contains("settings can't be read"), "{said}");
    assert!(said.contains("~/.zshrc can't be read"), "{said}");
    assert!(
        said.contains(&line()) && said.contains("channels me login"),
        "{said}"
    );
}

#[test]
fn without_a_home_the_other_steps_still_come() {
    let p = Place::new();
    let o = p
        .command("setup")
        .env_remove("HOME")
        .env_remove("USERPROFILE")
        .env("CLAUDE_CONFIG_DIR", p.at(".claude"))
        .output()
        .unwrap();
    let told = String::from_utf8_lossy(&o.stdout);
    assert!(o.status.success(), "{}", said(&o));
    for part in ["Add them?", &line(), "channels me login"] {
        assert!(told.contains(part), "{told}");
    }
    p.untouched();
}

#[test]
fn hooks_of_an_older_version_are_brought_up_to_date() {
    let p = Place::new();
    p.says("setup --yes");
    let mut settings: Value = serde_json::from_str(&p.text(".claude/settings.json")).unwrap();
    let hooks = settings["hooks"].as_object_mut().unwrap();
    hooks.remove("PermissionRequest").unwrap();
    write(&p.at(".claude/settings.json"), &settings.to_string());
    assert!(p.says("setup").contains("Bring them up to date?"));
    p.says("setup --yes");
    assert!(
        p.text(".claude/settings.json")
            .contains("PermissionRequest")
    );
}

#[test]
fn cleanup_still_cleans_up() {
    let p = Place::new();
    let o = p.command("cleanup").output().unwrap();
    assert!(
        String::from_utf8_lossy(&o.stdout).contains("nothing to clean up"),
        "{}",
        said(&o)
    );
    p.untouched();
}
