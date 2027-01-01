//! Codex through `codex app-server`. Port of `src/headless/codex.ts`.
//!
//! One adapter is one Codex thread. Alone, it does the handshake itself and owns its process. Shared,
//! it is one lane of a [`crate::mux::CodexMux`]: the mux did the handshake once for every thread, and
//! routes each notification to the lane whose thread it names.

use crate::kind::HarnessKind;
use crate::protocol::{Answered, Harness, Out, Turns, obj, s, tool_summary};
use crate::rpc::{Incoming, Rpc};
use crate::spec::{AgentEvent, Capabilities, Permission, Said, SessionSpec};
use serde_json::{Map, Value, json};

const APPROVALS: [&str; 2] = [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
];

pub fn argv(spec: &SessionSpec) -> Vec<String> {
    vec![spec.bin_str(), "app-server".into()]
}

/// The `initialize` params kiwi sends, alone or once for a shared server.
pub fn hello() -> Value {
    json!({ "clientInfo": { "name": "kiwi", "title": "Kiwi Channels", "version": "1" }, "capabilities": { "experimentalApi": true } })
}

pub fn thread_params(spec: &SessionSpec) -> Value {
    let sandbox = match spec.permission {
        Permission::Bypass => "danger-full-access",
        Permission::Plan => "read-only",
        _ => "workspace-write",
    };
    let mut p =
        json!({ "cwd": spec.dir.to_string_lossy(), "approvalPolicy": "never", "sandbox": sandbox });
    if let Some(m) = &spec.model {
        p["model"] = json!(m);
    }
    p
}

fn input_of(said: &Said) -> Value {
    let images = said
        .images
        .iter()
        .map(|i| json!({ "type": "image", "url": format!("data:{};base64,{}", i.mime, i.data) }));
    let text = (!said.text.is_empty() || said.images.is_empty())
        .then(|| json!({ "type": "text", "text": said.text, "textElements": [] }));
    Value::Array(text.into_iter().chain(images).collect())
}

pub fn item_event(item: &Map<String, Value>) -> Option<AgentEvent> {
    let id = s(item.get("id")).unwrap_or("");
    match s(item.get("type"))? {
        "agentMessage" => s(item.get("text")).map(AgentEvent::text),
        "commandExecution" => Some(AgentEvent::tool(
            id,
            "Bash",
            tool_summary("Bash", &json!({ "command": s(item.get("command")) })),
        )),
        "fileChange" => {
            let paths: Vec<&str> = item
                .get("changes")
                .and_then(Value::as_array)
                .map(|c| {
                    c.iter()
                        .filter_map(|c| s(obj(Some(c)).get("path")))
                        .collect()
                })
                .unwrap_or_default();
            Some(AgentEvent::tool(
                id,
                "Edit",
                tool_summary("Edit", &json!({ "file_path": paths.join(", ") })),
            ))
        }
        "contextCompaction" => Some(AgentEvent::Compacted),
        "mcpToolCall" => {
            let tool = s(item.get("tool")).unwrap_or("mcp");
            Some(AgentEvent::tool(id, tool, tool))
        }
        _ => None,
    }
}

#[derive(Debug)]
enum Req {
    Init,
    Thread,
    Turn,
    Steer(Said),
    Interrupt,
}

pub struct Codex {
    spec: SessionSpec,
    shared: bool,
    rpc: Rpc<Req>,
    turns: Turns,
    thread: Option<String>,
    turn: Option<String>,
    steered: usize,
    steering: usize,
}

impl Codex {
    /// A thread in a process of its own.
    pub fn new(spec: &SessionSpec) -> Self {
        Self::with(spec, false)
    }

    /// A thread on a shared app-server that has already been initialized.
    pub fn shared(spec: &SessionSpec) -> Self {
        Self::with(spec, true)
    }

    fn with(spec: &SessionSpec, shared: bool) -> Self {
        let mut turns = Turns::default();
        turns.push(spec.first());
        Codex {
            spec: spec.clone(),
            shared,
            rpc: Rpc::new(false),
            turns,
            thread: spec.resume.clone(),
            turn: None,
            steered: 0,
            steering: 0,
        }
    }

    fn open_thread(&mut self, out: &mut Out) {
        let mut params = thread_params(&self.spec);
        if self.shared {
            // One process serves every Codex agent, so its environment names none of them. Each
            // thread's commands get their own agent's variables through Codex's config.
            let seat: Map<String, Value> = crate::env::thread_env(&self.spec.env)
                .map(|(k, v)| (k.clone(), json!(v)))
                .collect();
            if !seat.is_empty() {
                params["config"] = json!({ "shell_environment_policy.set": seat });
            }
        }
        match self.thread.clone() {
            Some(id) => {
                params["threadId"] = json!(id);
                self.rpc.request("thread/resume", params, Req::Thread, out);
            }
            None => {
                self.rpc.request("thread/start", params, Req::Thread, out);
            }
        }
    }

    fn pump(&mut self, out: &mut Out) {
        if self.steering > 0 {
            return;
        }
        if let Some(said) = self.turns.take(out) {
            let mut params = json!({ "threadId": self.thread, "input": input_of(&said) });
            if let Some(effort) = &self.spec.effort {
                params["effort"] = json!(effort);
            }
            self.rpc.request("turn/start", params, Req::Turn, out);
        }
    }

    fn fail(&mut self, error: String, out: &mut Out) {
        out.event(AgentEvent::turn_failed(error));
        out.kill = true;
    }

    fn steer(&mut self, said: &Said, out: &mut Out) -> bool {
        let (Some(thread), Some(turn), true) = (&self.thread, &self.turn, self.turns.busy()) else {
            return false;
        };
        let params = json!({ "threadId": thread, "expectedTurnId": turn, "input": input_of(said) });
        self.steering += 1;
        self.rpc
            .request("turn/steer", params, Req::Steer(said.clone()), out);
        true
    }

    fn ended(&mut self, e: AgentEvent, out: &mut Out) {
        out.answered = Answered::These((0..=std::mem::take(&mut self.steered)).collect());
        out.event(e);
        self.turn = None;
        self.turns.ended();
        self.pump(out);
    }
}

impl Harness for Codex {
    fn kind(&self) -> HarnessKind {
        HarnessKind::Codex
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            queue: true,
            interrupt: true,
            resume: true,
        }
    }
    fn start(&mut self, out: &mut Out) {
        if self.shared {
            self.open_thread(out);
        } else {
            self.rpc.request("initialize", hello(), Req::Init, out);
        }
    }
    fn send(&mut self, text: &str, out: &mut Out) {
        self.turns.push(text);
        self.pump(out);
    }
    fn go_on(&mut self, out: &mut Out) {
        self.pump(out);
    }
    fn say(&mut self, said: &Said, out: &mut Out) {
        if self.turns.waiting() || out.telling.is_due() || !self.steer(said, out) {
            self.turns.push(said.clone());
            self.pump(out);
        }
    }
    fn interrupt(&mut self, out: &mut Out) -> bool {
        if let (Some(thread), Some(turn)) = (self.thread.clone(), self.turn.clone()) {
            self.rpc.request(
                "turn/interrupt",
                json!({ "threadId": thread, "turnId": turn }),
                Req::Interrupt,
                out,
            );
        }
        true
    }
    fn line(&mut self, line: &str, out: &mut Out) {
        match self.rpc.incoming(line) {
            Incoming::Reply {
                tag: Req::Init,
                result: Ok(_),
            } => {
                self.rpc.notify("initialized", None, out);
                self.open_thread(out);
            }
            Incoming::Reply {
                tag: Req::Thread,
                result: Ok(r),
            } => {
                self.thread = s(obj(r.get("thread")).get("id"))
                    .map(str::to_owned)
                    .or(self.thread.take());
                match self.thread.clone() {
                    Some(id) => {
                        out.event(AgentEvent::started(id, self.spec.model.clone()));
                        self.turns.ready();
                        self.pump(out);
                    }
                    None => self.fail("codex app-server started no thread".into(), out),
                }
            }
            Incoming::Reply {
                tag: Req::Init | Req::Thread,
                result: Err(e),
            } => self.fail(e, out),
            Incoming::Reply {
                tag: Req::Steer(_),
                result: Ok(_),
            } => {
                self.steering -= 1;
                self.steered += 1;
                self.pump(out);
            }
            Incoming::Reply {
                tag: Req::Steer(said),
                result: Err(_),
            } => {
                self.steering -= 1;
                self.turns.push(said);
                self.pump(out);
            }
            Incoming::Reply {
                tag: Req::Turn,
                result: Ok(r),
            } => {
                if let Some(id) = s(obj(r.get("turn")).get("id")) {
                    self.turn = Some(id.to_owned());
                }
            }
            Incoming::Reply {
                tag: Req::Turn,
                result: Err(e),
            } => {
                out.telling.turned_down();
                self.ended(AgentEvent::turn_failed(e), out);
            }
            Incoming::Reply {
                tag: Req::Interrupt,
                ..
            }
            | Incoming::Other => {}
            Incoming::Request { id, method, .. } => {
                let answer = if APPROVALS.contains(&method.as_str()) {
                    json!({ "decision": if self.spec.permission == Permission::Bypass { "acceptForSession" } else { "decline" } })
                } else {
                    json!({})
                };
                self.rpc.reply(id, answer, out);
            }
            Incoming::Notification { method, params } => match method.as_str() {
                "item/completed" => {
                    if let Some(e) = item_event(obj(params.get("item"))) {
                        out.event(e);
                    }
                }
                "turn/started" => {
                    if let Some(id) = s(obj(params.get("turn")).get("id")) {
                        self.turn = Some(id.to_owned());
                    }
                }
                "turn/completed" => {
                    let turn = obj(params.get("turn"));
                    let status = s(turn.get("status"));
                    let e = if status == Some("completed") {
                        AgentEvent::turn_ok()
                    } else {
                        AgentEvent::turn_failed(
                            s(obj(turn.get("error")).get("message"))
                                .or(status)
                                .unwrap_or("the turn failed"),
                        )
                    };
                    self.ended(e, out);
                }
                _ => {}
            },
        }
    }
    fn closed(&mut self, out: &mut Out) {
        for (tag, error) in self.rpc.drain() {
            if !matches!(tag, Req::Interrupt | Req::Steer(_)) {
                out.event(AgentEvent::turn_failed(error));
            }
        }
    }
    fn session_id(&self) -> Option<&str> {
        self.thread.as_deref()
    }
    fn shares_process(&self) -> bool {
        self.shared
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Peer;

    fn spec() -> SessionSpec {
        SessionSpec::new(
            HarnessKind::Codex,
            "/bin/codex",
            "/work",
            "read the channel",
        )
    }

    #[test]
    fn argv_and_thread_params_follow_the_permission() {
        assert_eq!(argv(&spec()), ["/bin/codex", "app-server"]);
        let mut sp = spec();
        sp.permission = Permission::Bypass;
        sp.model = Some("gpt-5".into());
        assert_eq!(
            thread_params(&sp),
            json!({ "cwd": "/work", "model": "gpt-5", "approvalPolicy": "never", "sandbox": "danger-full-access" })
        );
        sp.permission = Permission::Plan;
        assert_eq!(thread_params(&sp)["sandbox"], "read-only");
        assert_eq!(thread_params(&spec())["sandbox"], "workspace-write");
    }

    #[test]
    fn items_become_text_and_tool_events() {
        let item = |v: Value| item_event(v.as_object().unwrap());
        assert_eq!(
            item(json!({ "type": "agentMessage", "text": "hi" })),
            Some(AgentEvent::text("hi"))
        );
        assert_eq!(
            item(json!({ "type": "contextCompaction", "id": "x1" })),
            Some(AgentEvent::Compacted)
        );
        assert_eq!(
            item(json!({ "type": "commandExecution", "id": "c1", "command": "ls" })),
            Some(AgentEvent::tool("c1", "Bash", "Bash ls"))
        );
        assert_eq!(item(json!({ "type": "reasoning" })), None);
    }

    fn server() -> Peer {
        let mut turns = 0;
        Peer::new(move |row, say| match row["method"].as_str() {
            Some("initialize") => say(json!({ "id": row["id"], "result": {} })),
            Some("thread/start") => {
                say(json!({ "id": row["id"], "result": { "thread": { "id": "th-1" } } }))
            }
            Some("thread/resume") => say(
                json!({ "id": row["id"], "result": { "thread": { "id": row["params"]["threadId"] } } }),
            ),
            Some("turn/start") => {
                turns += 1;
                say(
                    json!({ "id": row["id"], "result": { "turn": { "id": format!("tu-{turns}") } } }),
                );
                say(
                    json!({ "method": "item/completed", "params": { "item": { "type": "agentMessage", "text": format!("reply {turns}") } } }),
                );
                say(
                    json!({ "method": "turn/completed", "params": { "turn": { "id": format!("tu-{turns}"), "status": "completed" } } }),
                );
            }
            _ => {}
        })
    }

    #[test]
    fn one_long_lived_thread_handshake_brief_then_each_message_is_a_turn_on_the_same_thread() {
        let mut peer = server();
        let mut c = Codex::new(&spec());
        let first = peer.run(&mut c, |c, out| c.start(out));
        assert_eq!(
            first,
            [
                AgentEvent::started("th-1", None),
                AgentEvent::text("reply 1"),
                AgentEvent::turn_ok()
            ]
        );
        let second = peer.run(&mut c, |c, out| c.send("new message in the channel", out));
        assert_eq!(second, [AgentEvent::text("reply 2"), AgentEvent::turn_ok()]);
        assert_eq!(
            peer.methods()
                .iter()
                .filter(|m| *m == "thread/start")
                .count(),
            1
        );
        let threads: Vec<_> = peer
            .seen
            .iter()
            .filter(|r| r["method"] == "turn/start")
            .map(|r| r["params"]["threadId"].clone())
            .collect();
        assert_eq!(threads, [json!("th-1"), json!("th-1")]);
        assert!(peer.methods().contains(&"initialized".to_owned()));
        assert_eq!(c.session_id(), Some("th-1"));
    }

    #[test]
    fn a_persons_words_join_the_running_turn_and_wait_when_it_just_ended() {
        let mut c = Codex::new(&spec());
        let line = |c: &mut Codex, v: Value| {
            let mut out = Out::default();
            c.line(&v.to_string(), &mut out);
            out
        };
        let sent = |out: &Out| -> Vec<Value> {
            out.writes
                .iter()
                .map(|w| serde_json::from_str(w).unwrap())
                .collect()
        };
        c.start(&mut Out::default());
        line(&mut c, json!({ "id": 1, "result": {} }));
        line(
            &mut c,
            json!({ "id": 2, "result": { "thread": { "id": "th" } } }),
        );
        line(
            &mut c,
            json!({ "id": 3, "result": { "turn": { "id": "tu-1" } } }),
        );
        let said = Said {
            text: "look at this".into(),
            images: vec![crate::spec::Image {
                mime: "image/png".into(),
                data: "AAAA".into(),
            }],
        };
        let mut out = Out::default();
        c.say(&said, &mut out);
        let steer = &sent(&out)[0];
        assert_eq!(steer["method"], "turn/steer");
        assert_eq!(steer["params"]["expectedTurnId"], "tu-1");
        assert_eq!(
            steer["params"]["input"],
            json!([
                { "type": "text", "text": "look at this", "textElements": [] },
                { "type": "image", "url": "data:image/png;base64,AAAA" }
            ])
        );
        line(&mut c, json!({ "id": 4, "result": { "turnId": "tu-1" } }));
        let done = json!({ "method": "turn/completed", "params": { "turn": { "id": "tu-1", "status": "completed" } } });
        assert_eq!(
            line(&mut c, done.clone()).answered,
            Answered::These(vec![0, 1])
        );

        c.send("next", &mut Out::default());
        line(
            &mut c,
            json!({ "id": 5, "result": { "turn": { "id": "tu-2" } } }),
        );
        c.say(&"late".into(), &mut Out::default());
        let ended = line(&mut c, done);
        assert_eq!(ended.answered, Answered::These(vec![0]));
        assert!(
            ended.writes.is_empty(),
            "its answer decides what comes next"
        );
        let refused = line(
            &mut c,
            json!({ "id": 6, "error": { "message": "no active turn" } }),
        );
        let again = &sent(&refused)[0];
        assert_eq!(again["method"], "turn/start");
        assert_eq!(again["params"]["input"][0]["text"], "late");
    }

    #[test]
    fn every_turn_asks_for_the_agents_effort_and_none_when_it_has_none() {
        for effort in [Some("high"), None] {
            let mut peer = server();
            let mut sp = spec();
            sp.effort = effort.map(str::to_owned);
            let mut c = Codex::shared(&sp);
            peer.run(&mut c, |c, out| c.start(out));
            peer.run(&mut c, |c, out| c.send("more", out));
            let asked: Vec<_> = peer
                .seen
                .iter()
                .filter(|r| r["method"] == "turn/start")
                .map(|r| r["params"].get("effort").and_then(Value::as_str))
                .collect();
            assert_eq!(asked, [effort, effort]);
        }
    }

    #[test]
    fn approvals_are_accepted_under_full_access_and_declined_otherwise() {
        for (permission, decision) in [
            (Permission::Bypass, "acceptForSession"),
            (Permission::Default, "decline"),
        ] {
            let mut sp = spec();
            sp.permission = permission;
            let mut c = Codex::new(&sp);
            let mut out = Out::default();
            c.line(&json!({ "id": 77, "method": "item/commandExecution/requestApproval", "params": {} }).to_string(), &mut out);
            assert_eq!(
                serde_json::from_str::<Value>(&out.writes[0]).unwrap(),
                json!({ "id": 77, "result": { "decision": decision } })
            );
        }
    }

    #[test]
    fn resume_reopens_the_thread_instead_of_starting_one() {
        let mut peer = server();
        let mut sp = spec();
        sp.resume = Some("th-old".into());
        let mut c = Codex::new(&sp);
        let got = peer.run(&mut c, |c, out| c.start(out));
        assert_eq!(got[0], AgentEvent::started("th-old", None));
        assert!(!peer.methods().contains(&"thread/start".to_owned()));
    }

    #[test]
    fn a_shared_thread_skips_the_handshake() {
        let mut peer = server();
        let mut c = Codex::shared(&spec());
        let got = peer.run(&mut c, |c, out| c.start(out));
        assert_eq!(got[0], AgentEvent::started("th-1", None));
        assert!(!peer.methods().contains(&"initialize".to_owned()));
    }

    #[test]
    fn interrupt_names_the_running_turn_and_a_dead_server_fails_the_turn() {
        let mut c = Codex::new(&spec());
        let mut peer = Peer::new(|row, say| match row["method"].as_str() {
            Some("initialize") => say(json!({ "id": row["id"], "result": {} })),
            Some("thread/start") => {
                say(json!({ "id": row["id"], "result": { "thread": { "id": "th-1" } } }))
            }
            Some("turn/start") => {
                say(json!({ "method": "turn/started", "params": { "turn": { "id": "tu-9" } } }))
            }
            _ => {}
        });
        peer.run(&mut c, |c, out| c.start(out));
        let mut out = Out::default();
        assert!(c.interrupt(&mut out));
        assert_eq!(
            serde_json::from_str::<Value>(&out.writes[0]).unwrap()["params"],
            json!({ "threadId": "th-1", "turnId": "tu-9" })
        );
        let mut out = Out::default();
        c.closed(&mut out);
        assert_eq!(
            out.events,
            [AgentEvent::turn_failed("turn/start: the agent exited")]
        );
    }
}
