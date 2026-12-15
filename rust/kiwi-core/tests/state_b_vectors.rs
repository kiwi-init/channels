//! The second batch of state rules must answer exactly what the TypeScript answers.
//! Vectors come from `vectors/state_b.ts` (run with bun from the repo root).

use std::borrow::Cow;

use indexmap::IndexMap;
use kiwi_core::changes::{change_to, mentions_of};
use kiwi_core::membership::inline_text;
use kiwi_core::permission::{
    answers_as_human, permission_answer, permission_choices, permission_reply,
    well_formed_perm_reply, well_formed_permission, well_formed_settled,
};
use kiwi_core::prs::{
    checks_of, landing_waits, pr_links, pr_of_task, review_still_required, task_of_branch, task_pr,
};
use kiwi_core::review_check::{recorded_runs, retired_heads};
use kiwi_core::serde_util::OMap;
use kiwi_core::stage::{evidence_of, pr_lines, ref_text, stage_of, stage_text};
use kiwi_core::state::authors::{pack_authors, unpack_authors};
use kiwi_core::state::compact::{HANDOVER_OPEN, unnamed_asks, unnamed_tasks};
use kiwi_core::state::duty_notes::{kept_off_duty, newly_ticked};
use kiwi_core::state::expiry::next_expiry;
use kiwi_core::state::github::{
    add_release, apply_github, drop_release, github_news, link_safe, pr_checks, pr_key, release_of,
    repo_key, run_key, run_start, runs_unknown_since, sha_key, succeeded_by,
};
use kiwi_core::state::lead::{handover_checkpoint_refusal, lead_checkpoint_key_refusal};
use kiwi_core::state::leases::{free, left_at, next_in, place_in, settle, take};
use kiwi_core::state::mentions::{bare_at, member_named, reads_as_handle};
use kiwi_core::state::repos::{outside_repos, repos_of};
use kiwi_core::state::same::{JsValue, Leaf, same};
use kiwi_core::state::times::{held_before, in_order_of_happening};
use kiwi_core::state::tracked::{TrackedMap, mirrored, unrecorded};
use kiwi_core::state::{
    ChannelState, DutyNote, Fact, GithubCheck, GithubPr, GithubRelease, GithubState, Lease,
    LeaseWaiter, Member, Place, Task,
};
use kiwi_core::wire_tmp::{Card, GithubEvent, GithubNote, Message, Trust, handoff_url};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../vectors/state_b.json")).unwrap()
}

fn de<T: DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{e}: {v}"))
}

fn js(v: &impl serde::Serialize) -> Value {
    serde_json::to_value(v).unwrap()
}

fn opt_str(v: &Value) -> Option<&str> {
    v.as_str()
}

#[test]
fn authors_match_typescript() {
    let v = vectors();
    for c in v["authors"]["cases"].as_array().unwrap() {
        let by: OMap<i64, String> = de(&c[0]);
        let packed = pack_authors(&by);
        assert_eq!(js(&packed), c[1], "packAuthors({})", c[0]);
        assert_eq!(js(&unpack_authors(&c[1])), c[2]);
    }
    for c in v["authors"]["bad"].as_array().unwrap() {
        assert_eq!(js(&unpack_authors(&c[0])), c[1], "unpackAuthors({})", c[0]);
    }
}

#[test]
fn leases_match_typescript() {
    let v = vectors();
    for c in v["leases"].as_array().unwrap() {
        let mut lease: Lease = de(&c[0]);
        for step in c[1].as_array().unwrap() {
            let op = &step[0];
            let mut told: Vec<Value> = vec![];
            let mut left = |q: &LeaseWaiter, at: i64| told.push(json!([q.name, at, q.task]));
            let at = op["at"].as_i64().unwrap_or_default();
            let who = op["who"].as_str().unwrap_or_default();
            let result = match op["op"].as_str().unwrap() {
                "take" => {
                    take(
                        &mut lease,
                        who,
                        op["ttl"].as_i64().unwrap(),
                        at,
                        op["note"].as_str(),
                        op["task"].as_i64(),
                        Some(&mut left),
                    );
                    Value::Null
                }
                "free" => json!(free(
                    &mut lease,
                    who,
                    at,
                    op["breaking"].as_bool().unwrap(),
                    Some(&mut left)
                )),
                "settle" => {
                    settle(&mut lease, at, Some(&mut left));
                    Value::Null
                }
                "leftAt" => json!(left_at(&lease, who, at)),
                "nextIn" => json!(next_in(&lease, at)),
                "placeIn" => json!(place_in(&lease, who)),
                other => panic!("{other}"),
            };
            assert_eq!(js(&lease), step[1], "lease after {op}");
            assert_eq!(Value::Array(told), step[2], "told after {op}");
            assert_eq!(result, step[3], "result of {op}");
        }
    }
}

fn github_of(v: &Value) -> GithubState {
    de(v)
}

#[test]
fn github_notes_match_typescript() {
    let v = vectors();
    let cases = v["github"].as_array().unwrap();
    assert!(cases.len() >= 20);
    for c in cases {
        let mut g = GithubState::default();
        for batch in c[0].as_array().unwrap() {
            let notes: Vec<GithubNote> = de(&batch[0]);
            let seq = batch[1].as_i64().unwrap();
            let news = github_news(&g, &notes);
            let at: Vec<usize> = news
                .iter()
                .map(|n| notes.iter().position(|x| x == n).unwrap())
                .collect();
            assert_eq!(js(&at), batch[2], "githubNews({})", batch[0]);
            apply_github(&mut g, &notes, seq);
        }
        assert_eq!(js(&g), c[1], "applyGithub({})", c[0]);
        for q in c[2].as_array().unwrap() {
            match q[0].as_str().unwrap() {
                "prChecks" => {
                    let pr: GithubPr = de(&q[1]);
                    assert_eq!(js(&pr_checks(&g, &pr)), q[2]);
                }
                "runStart" => {
                    let got = run_start(&g, q[1].as_str().unwrap(), q[2].as_i64().unwrap());
                    assert_eq!(js(&got), q[3], "runStart({}, {})", q[1], q[2]);
                }
                "succeededBy" => {
                    let check: GithubCheck = de(&q[1]);
                    let got = succeeded_by(&check, q[2].as_i64().unwrap(), q[3].as_i64().unwrap());
                    assert_eq!(
                        json!(got),
                        q[4],
                        "succeededBy({}, {}, {})",
                        q[1],
                        q[2],
                        q[3]
                    );
                }
                "runsUnknownSince" => {
                    let got = runs_unknown_since(&g, q[1].as_i64().unwrap(), q[2].as_i64());
                    assert_eq!(json!(got), q[3], "runsUnknownSince({}, {})", q[1], q[2]);
                }
                other => panic!("{other}"),
            }
        }
    }
}

#[test]
fn github_caps_match_typescript() {
    let v = vectors();
    let mut many = vec![];
    for i in 0..320i64 {
        many.push(GithubNote {
            sha: Some(format!("{i:040x}")),
            name: Some("ci".into()),
            ..note(GithubEvent::CheckRun, "o/r", i)
        });
    }
    for i in 0..510i64 {
        many.push(GithubNote {
            run: Some(i + 1),
            started: Some(1000 - i),
            ..note(
                GithubEvent::WorkflowRun,
                if i % 2 == 1 { "o/r" } else { "O/R" },
                i,
            )
        });
    }
    let mut g = GithubState::default();
    apply_github(&mut g, &many, 7);
    let ends = |keys: Vec<&String>| json!([keys.len(), keys[..3], keys[keys.len() - 3..]]);
    let c = &v["githubCaps"];
    assert_eq!(ends(g.checks.keys().collect()), c[0]);
    assert_eq!(ends(g.runs.keys().collect()), c[1]);
    assert_eq!(json!(g.runs_since), c[2]);
    assert_eq!(json!(g.runs_forgotten), c[3]);
}

fn note(event: GithubEvent, repo: &str, at: i64) -> GithubNote {
    GithubNote {
        event,
        repo: repo.into(),
        action: None,
        number: None,
        title: None,
        url: None,
        state: None,
        merged: None,
        additions: None,
        deletions: None,
        files: None,
        run: None,
        attempt: None,
        branch: None,
        sha: None,
        merge: None,
        name: None,
        status: None,
        conclusion: None,
        reason: None,
        by: None,
        at,
        happened: None,
        started: None,
    }
}

// github-sync.test.ts: "keeps what's new or different, drops what's the same, and never
// steps back to an older run"
#[test]
fn github_news_keeps_only_what_changed() {
    let v = vectors();
    let g = github_of(&v["githubNewsState"]);
    let a40 = "a".repeat(40);
    let n = |event, number: Option<i64>, f: &dyn Fn(&mut GithubNote)| {
        let mut x = GithubNote {
            number,
            action: Some("synced".into()),
            ..note(event, "o/r", 1)
        };
        f(&mut x);
        x
    };
    use GithubEvent::{CheckRun, Issues, PullRequest};
    let same = [
        n(PullRequest, Some(1), &|x| {
            x.title = Some("One".into());
            x.state = Some("closed".into());
            x.merged = Some(true);
        }),
        n(PullRequest, Some(2), &|x| {
            x.title = Some("Two".into());
            x.state = Some("open".into());
            x.sha = Some(a40.clone());
        }),
        n(Issues, Some(3), &|x| {
            x.title = Some("Three".into());
            x.state = Some("open".into());
        }),
        n(CheckRun, None, &|x| {
            x.name = Some("ci".into());
            x.sha = Some(a40.clone());
            x.run = Some(5);
            x.status = Some("completed".into());
            x.conclusion = Some("success".into());
        }),
        n(CheckRun, None, &|x| {
            x.name = Some("ci".into());
            x.sha = Some(a40.clone());
            x.run = Some(4);
            x.status = Some("completed".into());
            x.conclusion = Some("failure".into());
        }),
    ];
    assert!(github_news(&g, &same).is_empty());
    let changed = [
        n(PullRequest, Some(2), &|x| {
            x.title = Some("Two".into());
            x.state = Some("open".into());
            x.sha = Some("b".repeat(40));
        }),
        n(Issues, Some(3), &|x| {
            x.title = Some("Three".into());
            x.state = Some("closed".into());
        }),
        n(CheckRun, None, &|x| {
            x.name = Some("ci".into());
            x.sha = Some(a40.clone());
            x.run = Some(6);
            x.status = Some("in_progress".into());
        }),
        n(PullRequest, Some(4), &|x| {
            x.title = Some("Four".into());
            x.state = Some("open".into());
        }),
    ];
    assert_eq!(github_news(&g, &changed), changed);
}

#[test]
fn releases_match_typescript() {
    let v = vectors();
    for c in v["releases"].as_array().unwrap() {
        let mut releases: OMap<String, Vec<GithubRelease>> = OMap::new();
        for op in c[0].as_array().unwrap() {
            match op[0].as_str().unwrap() {
                "add" => add_release(&mut releases, de(&op[1])),
                _ => drop_release(
                    &mut releases,
                    op[1].as_str().unwrap(),
                    op[2].as_str().unwrap(),
                ),
            }
        }
        assert_eq!(js(&releases), c[1]);
        let g = GithubState {
            releases,
            ..Default::default()
        };
        for q in c[2].as_array().unwrap() {
            let pr: GithubPr = de(&q[0]);
            let got = release_of(&g, &pr).map(|r| r.tag.clone());
            assert_eq!(json!(got), q[1], "releaseOf({})", q[0]);
        }
    }
}

fn tagged(v: &Value) -> JsValue {
    match v {
        Value::Array(a) => JsValue::Array(a.iter().map(tagged).collect()),
        Value::Object(o) => {
            if o.contains_key("$undef") {
                JsValue::Undefined
            } else if o.contains_key("$nan") {
                JsValue::Number(f64::NAN)
            } else if let Some(Value::String(name)) = o.get("$other") {
                JsValue::Other(name.clone())
            } else if let Some(Value::Array(entries)) = o.get("$map") {
                JsValue::Map(
                    entries
                        .iter()
                        .map(|e| (tagged(&e[0]), tagged(&e[1])))
                        .collect(),
                )
            } else if let Some(Value::Array(items)) = o.get("$set") {
                JsValue::Set(items.iter().map(tagged).collect())
            } else {
                JsValue::Object(o.iter().map(|(k, v)| (k.clone(), tagged(v))).collect())
            }
        }
        other => JsValue::from(other),
    }
}

#[test]
fn same_matches_typescript() {
    let v = vectors();
    let leaf: Leaf = &|a, b| match (a, b) {
        (JsValue::Array(x), JsValue::Array(y)) => Some(x.len() == y.len()),
        _ => None,
    };
    let cases = v["same"].as_array().unwrap();
    let mut both = [0, 0];
    for c in cases {
        let (a, b) = (tagged(&c[0]), tagged(&c[1]));
        let got = same(&a, &b, None);
        both[usize::from(got)] += 1;
        assert_eq!(json!(got), c[2], "same({}, {})", c[0], c[1]);
        assert_eq!(json!(same(&a, &b, Some(leaf))), c[3], "same with leaf");
    }
    assert!(both[0] > 50 && both[1] > 50, "{both:?}");
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq)]
struct V {
    v: i64,
}

#[test]
fn tracked_maps_match_typescript() {
    let v = vectors();
    for c in v["tracked"].as_array().unwrap() {
        let prev: OMap<i64, V> = de(&c[0]);
        let mut d = TrackedMap::from(prev.clone());
        for op in c[1].as_array().unwrap() {
            let k = op[1].as_i64().unwrap_or_default();
            let n = op[2].as_i64().unwrap_or_default();
            match op[0].as_str().unwrap() {
                "get" => {
                    d.get(&k);
                }
                "set" => {
                    d.set(k, V { v: n });
                }
                "delete" => {
                    d.delete(&k);
                }
                "change" => {
                    if let Some(x) = d.get_mut(&k) {
                        x.v = n;
                    }
                }
                "quiet" => {
                    if let Some(x) = d.peek_mut(&k) {
                        x.v = n;
                    }
                }
                "values" => {
                    let _ = d.values().count();
                }
                "clear" => d.clear(),
                "has" => {
                    d.has(&k);
                    let _ = d.keys().count();
                }
                "rest" => d.rest(),
                other => panic!("{other}"),
            }
        }
        let with_prev = c[2].as_bool().unwrap();
        let m = mirrored(&d, with_prev.then_some(&prev));
        assert_eq!(js(m.as_ref()), c[3], "mirrored after {}", c[1]);
        assert_eq!(
            matches!(m, Cow::Borrowed(_)),
            c[4].as_bool().unwrap(),
            "reused after {}",
            c[1]
        );
        assert_eq!(
            js(&unrecorded(&d, &prev)),
            c[5],
            "unrecorded after {}",
            c[1]
        );
    }
}

#[test]
fn keys_and_repos_match_typescript() {
    let v = vectors();
    for c in v["keys"].as_array().unwrap() {
        let (repo, n) = (c[0].as_str().unwrap(), c[1].as_i64().unwrap());
        assert_eq!(pr_key(repo, n), c[2]);
        assert_eq!(sha_key(repo, "AbC"), c[3]);
        assert_eq!(run_key(repo, n), c[4]);
        assert_eq!(repo_key(repo), c[5]);
    }
    for c in v["repos"].as_array().unwrap() {
        assert_eq!(
            js(&repos_of(c[0].as_array().unwrap())),
            c[1],
            "reposOf({})",
            c[0]
        );
    }
    for c in v["outside"].as_array().unwrap() {
        let state = ChannelState {
            repos: de(&c[0]),
            ..Default::default()
        };
        let card: Option<Card> = de(&c[1]);
        assert_eq!(json!(outside_repos(&state, card.as_ref())), c[2], "{c}");
    }
}

#[test]
fn branches_and_links_match_typescript() {
    let v = vectors();
    for c in v["branches"].as_array().unwrap() {
        let got = task_of_branch(c[0].as_str(), opt_str(&c[1]));
        assert_eq!(json!(got), c[2], "taskOfBranch({}, {})", c[0], c[1]);
    }
    for c in v["prLinks"].as_array().unwrap() {
        assert_eq!(
            js(&pr_links(c[0].as_str().unwrap())),
            c[1],
            "prLinks({})",
            c[0]
        );
    }
}

#[test]
fn mentions_match_typescript() {
    let v = vectors();
    for c in v["mentions"].as_array().unwrap() {
        assert_eq!(
            js(&mentions_of(c[0].as_str().unwrap())),
            c[1],
            "mentionsOf({})",
            c[0]
        );
    }
    for c in v["changeTo"].as_array().unwrap() {
        let mut m: Value = c[0].clone();
        for (k, d) in [
            ("v", json!(1)),
            ("id", json!("x")),
            ("kind", json!("msg")),
            ("seq", json!(1)),
            ("sigOk", json!(true)),
        ] {
            m[k] = d;
        }
        let m: Message = de(&m);
        assert_eq!(js(&change_to(&m)), c[1], "changeTo({})", c[0]);
    }
    for c in v["bareAt"].as_array().unwrap() {
        let (s, e) = (c[1].as_i64().unwrap(), c[2].as_i64().unwrap());
        let got = bare_at(c[0].as_str().unwrap(), s as usize, e as usize);
        assert_eq!(json!(got), c[3], "bareAt({}, {s}, {e})", c[0]);
    }
    let known: IndexMap<&str, &str> = [("ann", "Ann"), ("ann.b", "Ann B"), ("b-", "B")].into();
    for c in v["memberNamed"].as_array().unwrap() {
        let got = member_named(c[0].as_str().unwrap(), |n| {
            known.get(n).map(|s| s.to_string())
        });
        let got = got.map(|n| json!({"name": n.name, "label": n.label}));
        assert_eq!(json!(got), c[1], "memberNamed({})", c[0]);
    }
    for c in v["readsAsHandle"].as_array().unwrap() {
        assert_eq!(
            json!(reads_as_handle(
                c[0].as_str().unwrap(),
                c[1].as_str().unwrap()
            )),
            c[2]
        );
    }
}

#[test]
fn checkpoints_and_duty_notes_match_typescript() {
    let v = vectors();
    for c in v["checkpoints"].as_array().unwrap() {
        let text = c[0].as_str();
        let tasks: Vec<Task> = de(&c[1]);
        let asks: Vec<i64> = de(&c[2]);
        if !c[3].is_null() {
            assert_eq!(
                js(&unnamed_tasks(text.unwrap(), &tasks, None)),
                c[3],
                "unnamedTasks({})",
                c[0]
            );
            assert_eq!(js(&unnamed_asks(text.unwrap(), asks.iter().copied())), c[4]);
        }
        let got = handover_checkpoint_refusal(text, &tasks, asks.iter().copied(), None);
        assert_eq!(json!(got), c[5], "handoverCheckpointRefusal({})", c[0]);
        if !c[6].is_null() {
            let got = handover_checkpoint_refusal(
                text,
                &tasks,
                asks.iter().copied(),
                Some(HANDOVER_OPEN),
            );
            assert_eq!(json!(got), c[6]);
        }
    }
    for c in v["checkpointKeys"].as_array().unwrap() {
        let got = lead_checkpoint_key_refusal(
            c[0].as_str().unwrap(),
            c[1].as_str().unwrap(),
            c[2].as_i64(),
        );
        assert_eq!(json!(got), c[3], "{c}");
    }
    for c in v["ticked"].as_array().unwrap() {
        assert_eq!(
            json!(newly_ticked(c[0].as_str().unwrap(), c[1].as_str().unwrap())),
            c[2],
            "{c}"
        );
    }
    for c in v["offDuty"].as_array().unwrap() {
        let left: OMap<String, i64> = de(&c[0]);
        let notes: Vec<DutyNote> = de(&c[1]);
        assert_eq!(js(&kept_off_duty(&left, &notes)), c[2]);
    }
}

#[test]
fn text_and_links_match_typescript() {
    let v = vectors();
    for c in v["inlineText"].as_array().unwrap() {
        let got = inline_text(c[0].as_str().unwrap(), c[1].as_i64().unwrap());
        assert_eq!(got, c[2], "inlineText({}, {})", c[0], c[1]);
    }
    for c in v["handoffUrl"].as_array().unwrap() {
        assert_eq!(
            json!(handoff_url(c[0].as_str().unwrap())),
            c[1],
            "handoffUrl({})",
            c[0]
        );
    }
    for c in v["linkSafe"].as_array().unwrap() {
        let pr: GithubPr = de(&c[0]);
        assert_eq!(js(&link_safe(&pr)), c[1], "linkSafe({})", c[0]);
    }
}

#[test]
fn permissions_on_the_wire_match_typescript() {
    let v = vectors();
    for c in v["wellFormedPermission"].as_array().unwrap() {
        assert_eq!(
            json!(well_formed_permission(&c[0])),
            c[1],
            "wellFormedPermission({})",
            c[0]
        );
    }
    for c in v["wellFormedPermReply"].as_array().unwrap() {
        assert_eq!(json!(well_formed_perm_reply(&c[0])), c[1], "{}", c[0]);
    }
    for c in v["wellFormedSettled"].as_array().unwrap() {
        assert_eq!(json!(well_formed_settled(&c[0])), c[1], "{}", c[0]);
    }
    for c in v["permissionChoices"].as_array().unwrap() {
        assert_eq!(json!(permission_choices(&c[0])), c[1], "{}", c[0]);
    }
}

#[test]
fn permission_answers_match_typescript() {
    let v = vectors();
    let members: OMap<String, Member> = de(&v["answersAsHuman"][0]);
    let state = ChannelState {
        members: members.clone(),
        ..Default::default()
    };
    for c in v["answersAsHuman"][1].as_array().unwrap() {
        let got = answers_as_human(
            &state.members,
            c[0].as_str().unwrap(),
            c[1].as_str().unwrap(),
        );
        assert_eq!(json!(got), c[2], "answersAsHuman({}, {})", c[0], c[1]);
    }
    let pa = &v["permissionAnswer"];
    let asks: Vec<Message> = de(&pa["asks"]);
    const T: i64 = 1_800_000_000_000;
    for c in pa["cases"].as_array().unwrap() {
        let ask = &asks[c[0].as_u64().unwrap() as usize];
        let (from, allow, twist) = (
            c[1].as_str().unwrap(),
            c[2].as_bool().unwrap(),
            c[3].as_str().unwrap(),
        );
        let seq = c[4].as_i64().unwrap();
        let s = if twist == "early" { ask.seq - 1 } else { seq };
        let sig = ask.rest.get("sig").and_then(Value::as_str).unwrap_or("SIG");
        let mut reply = json!({
            "v": 1, "id": format!("r{seq}"), "from": from,
            "kind": if twist == "event" { "event" } else { "msg" },
            "body": if allow { "A" } else { "B" },
            "ts": if twist == "late" { T + 120_000 } else { T + 1000 },
            "seq": s,
            "re": if twist == "notre" { json!([1]) } else { json!([ask.seq]) },
            "perm": {"ask": ask.id, "by": ask.from, "of": if twist == "wrongsig" { "OTHER" } else { sig }, "allow": allow},
            "sigOk": true,
        });
        if twist == "rts" {
            reply["rts"] = json!(T + 61_000);
        }
        let reply: Message = de(&reply);
        let refused = ask.id == "ask4" && from == "eve" && !allow;
        let mut trust = OMap::new();
        trust.insert(
            ask.seq,
            if refused {
                Trust::Refused
            } else {
                Trust::Verified
            },
        );
        trust.insert(
            s,
            if twist == "unverified" {
                Trust::Forged
            } else {
                Trust::Verified
            },
        );
        let state = ChannelState {
            members: members.clone(),
            trust,
            ..Default::default()
        };
        let mut by_seq = OMap::new();
        by_seq.insert(s, reply.clone());
        let given = if twist == "copy" { &reply } else { &by_seq[&s] };
        let got = permission_answer(ask, given, &state, &by_seq);
        assert_eq!(
            js(&got),
            c[5],
            "permissionAnswer({}, {from}, {allow}, {twist})",
            ask.id
        );
        assert_eq!(
            js(&permission_reply(ask, allow, &state)),
            c[6],
            "permissionReply"
        );
    }
}

#[test]
fn next_expiry_matches_typescript() {
    let v = vectors();
    for c in v["nextExpiry"].as_array().unwrap() {
        let open_asks: Vec<Message> = de(&c[0]);
        let facts: OMap<String, Fact> = de(&c[1]);
        let leases: OMap<String, Lease> = de(&c[2]);
        let state = ChannelState {
            open_asks,
            facts,
            leases,
            ..Default::default()
        };
        assert_eq!(
            json!(next_expiry(&state, c[3].as_i64().unwrap())),
            c[4],
            "{c}"
        );
    }
}

#[test]
fn times_match_typescript() {
    let v = vectors();
    for c in v["inOrder"].as_array().unwrap() {
        let items: Vec<(i64, Option<i64>)> = de(&c[0]);
        let got: Vec<i64> = in_order_of_happening(&items, |x| x.1)
            .into_iter()
            .map(|x| x.0)
            .collect();
        assert_eq!(js(&got), c[1]);
    }
    for c in v["heldBefore"].as_array().unwrap() {
        assert_eq!(json!(held_before(c[0].as_i64(), c[1].as_i64())), c[2]);
    }
}

#[test]
fn stages_match_typescript() {
    let v = vectors();
    for c in v["stages"].as_array().unwrap() {
        let s = &c[0];
        let state = ChannelState {
            github: de(&s["github"]),
            tasks: de(&s["tasks"]),
            branch_prefix: de(&s["branchPrefix"]),
            repos: de(&s["repos"]),
            place_of: de::<OMap<i64, Place>>(&s["placeOf"]),
            trust: de(&s["trust"]),
            ..Default::default()
        };
        let messages: Vec<Message> = de(&c[1]);
        for t in c[2].as_array().unwrap() {
            let task = &state.tasks[&t[0].as_i64().unwrap()];
            let stage = stage_of(&state, task);
            assert_eq!(js(&stage), t[1], "stageOf(T{}) in {}", task.id, s);
            assert_eq!(stage_text(&state, &stage), t[2], "stageText(T{})", task.id);
            let refs = evidence_of(&state, task, &messages);
            assert_eq!(js(&refs), t[3], "evidenceOf(T{})", task.id);
            let texts: Vec<String> = refs.iter().map(|r| ref_text(&state, r)).collect();
            assert_eq!(js(&texts), t[4]);
            assert_eq!(
                json!(landing_waits(task)),
                t[5],
                "landingWaits(T{})",
                task.id
            );
            let tp = task_pr(&state, task.id)
                .map(|p| json!([pr_key(&p.pr.repo, p.pr.number), p.checks]));
            assert_eq!(json!(tp), t[6], "taskPr(T{})", task.id);
            let of = pr_of_task(&state.github, state.branch_prefix.as_deref(), task);
            let of = of.map(|p| pr_key(&p.repo, p.number));
            assert_eq!(json!(of), t[7], "prOfTask(T{})", task.id);
        }
        for p in c[3].as_array().unwrap() {
            let pr: GithubPr = de(&p[0]);
            assert_eq!(js(&pr_lines(&state, &pr)), p[1], "prLines({})", p[0]);
            assert_eq!(js(&checks_of(&state, &pr)), p[2], "checksOf({})", p[0]);
        }
        for r in c[4].as_array().unwrap() {
            if r.as_array().unwrap().len() == 3 && r[2].is_array() && r[1].is_array() {
                let check = r[0].as_str().unwrap();
                assert_eq!(
                    js(&retired_heads(&state, check)),
                    r[1],
                    "retiredHeads({check})"
                );
                assert_eq!(js(&review_still_required(&state, check)), r[2]);
            } else {
                let got = recorded_runs(
                    &state.github,
                    r[0].as_str().unwrap(),
                    r[1].as_str().unwrap(),
                );
                assert_eq!(js(&got), r[2], "recordedRuns({}, {})", r[0], r[1]);
            }
        }
    }
}

#[test]
fn succeeded_by_matches_typescript() {
    let v = vectors();
    let cases = v["succeededBy"].as_array().unwrap();
    assert!(cases.iter().any(|c| c[3] == json!(true)));
    for c in cases {
        let check: GithubCheck = de(&c[0]);
        let got = succeeded_by(&check, c[1].as_i64().unwrap(), c[2].as_i64().unwrap());
        assert_eq!(
            json!(got),
            c[3],
            "succeededBy({}, {}, {})",
            c[0],
            c[1],
            c[2]
        );
    }
}
