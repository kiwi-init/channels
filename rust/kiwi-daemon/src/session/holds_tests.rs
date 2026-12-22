use super::*;

fn holder(session: Option<&str>, stage: Stage) -> Holder {
    Holder {
        session: session.map(str::to_string),
        hold: "hold-one".into(),
        path: None,
        stage,
    }
}

fn session(id: &str) -> Who {
    Who::Session {
        id: id.into(),
        serves: true,
    }
}

#[test]
fn only_the_session_that_holds_the_task_speaks_with_its_number() {
    let held = holder(Some("new"), Stage::Held { number: 9 });
    assert!(speaks(&held, &session("new"), 9));
    assert!(!speaks(&held, &session("old"), 9), "a replaced session");
    assert!(!speaks(&held, &session("new"), 12), "the task moved on");
    assert!(!speaks(&held, &Who::Unknown, 9));
    assert!(!speaks(&held, &Who::Loop, 9));
    let asked = holder(Some("new"), Stage::Asked { on: Some(9) });
    assert!(!speaks(&asked, &session("new"), 9), "not accepted yet");
    let looped = holder(None, Stage::Held { number: 9 });
    assert!(speaks(&looped, &Who::Loop, 9));
    assert!(!speaks(&looped, &session("new"), 9));
}
