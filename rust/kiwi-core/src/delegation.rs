//! Port of packages/core/src/delegation.ts: the pure parts. Making a delegation signs it,
//! so `makeDelegation` is the caller's; `read_delegation` takes the signature check as a
//! closure, called last, where TypeScript calls `verify(o)`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::checks::safe_integer;
use crate::member_record::ReadRecord;
use crate::state::types::MemberKind;

const DAY_MS: i64 = 86_400_000;
pub const DELEGATION_DAYS: i64 = 14;
const RENEW_DAYS: i64 = 7;
const SKEW_MS: i64 = 600_000;
/// A delegation's keys, sorted: nothing more, nothing less.
const FIELDS: [&str; 11] = [
    "at", "delegate", "dxpk", "kind", "person", "pk", "room", "scope", "sig", "until", "v",
];
/// The keys a record a delegate signs may carry.
const RECORD_FIELDS: [&str; 12] = [
    "room", "member", "mxpk", "name", "kind", "display", "sponsor", "from", "scopes", "at", "pk",
    "sig",
];

/// The owner's word that a computer (`delegate`) may let in its person's own agents.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delegation {
    /// Always "kiwi-delegation".
    pub kind: String,
    /// Always 1.
    pub v: i64,
    pub room: String,
    pub delegate: String,
    pub dxpk: String,
    pub person: String,
    /// Always "own-agents".
    pub scope: String,
    pub at: i64,
    pub until: i64,
    pub pk: String,
    pub sig: String,
}

/// `KEY_RE`: `^[A-Za-z0-9_-]{43}$`.
fn key_ok(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|k| {
        k.len() == 43
            && k.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `readDelegation`: `x` as the JSON value or as text holding it. `verify` checks the
/// owner's signature over it, once everything else checks out.
pub fn read_delegation(
    x: &Value,
    room: &str,
    owner_pk: &str,
    verify: impl FnOnce(&Value) -> bool,
) -> Option<Delegation> {
    let parsed;
    let d = match x {
        // Text that isn't JSON is no delegation.
        Value::String(s) => {
            parsed = serde_json::from_str::<Value>(s).ok()?;
            &parsed
        }
        other => other,
    };
    let o = d.as_object()?;
    let mut keys: Vec<&str> = o.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != FIELDS {
        return None;
    }
    let text = |k: &str| o.get(k).and_then(Value::as_str);
    if text("kind") != Some("kiwi-delegation")
        || o.get("v").and_then(Value::as_f64) != Some(1.0)
        || text("scope") != Some("own-agents")
        || text("room") != Some(room)
        || text("pk") != Some(owner_pk)
    {
        return None;
    }
    if !["delegate", "dxpk", "person"]
        .iter()
        .all(|k| key_ok(o.get(*k)))
    {
        return None;
    }
    let at = safe_integer(o.get("at"))?;
    let until = safe_integer(o.get("until"))?;
    if until <= at || until - at > DELEGATION_DAYS * DAY_MS {
        return None;
    }
    if text("delegate") == Some(owner_pk) {
        return None;
    }
    if !verify(d) {
        return None;
    }
    Some(Delegation {
        kind: "kiwi-delegation".into(),
        v: 1,
        room: room.into(),
        delegate: text("delegate")?.into(),
        dxpk: text("dxpk")?.into(),
        person: text("person")?.into(),
        scope: "own-agents".into(),
        at,
        until,
        pk: owner_pk.into(),
        sig: text("sig")?.into(),
    })
}

/// `delegationLive`.
pub fn delegation_live(d: &Delegation, now: i64) -> bool {
    d.at - SKEW_MS <= now && now < d.until
}

/// `delegationDue`: under a week left, so the owner's app renews it.
pub fn delegation_due(d: &Delegation, now: i64) -> bool {
    d.until - now < RENEW_DAYS * DAY_MS
}

/// `delegatedMember`: a record the delegate signed counts only for its own person's agent
/// on its own computer, made while the delegation lasted, claiming nothing more.
pub fn delegated_member(read: &ReadRecord, d: &Delegation) -> bool {
    let m = &read.member;
    read.signer == d.delegate
        && read
            .fields
            .iter()
            .all(|f| RECORD_FIELDS.contains(&f.as_str()))
        && m.kind == Some(MemberKind::Agent)
        && !m.owner
        && m.from.as_ref().is_some_and(|f| f.pk == d.delegate)
        && m.sponsor.as_ref().is_some_and(|s| s.user == d.person)
        && d.at - SKEW_MS <= m.at
        && m.at < d.until
}

/// `delegateStatement`.
pub fn delegate_statement(room: &str, member_pk: &str, dpk: &str, dbox: &str) -> String {
    format!("kiwi-delegate-box\n{room}\n{member_pk}\n{dpk}\n{dbox}")
}

#[cfg(test)]
mod tests {
    //! Ported from test/delegation.test.ts ("a delegation is the owner's word, and nothing
    //! else's"): signatures are the caller's, so a stranger's is one `verify` refuses.
    use super::*;
    use crate::member_record::{MemberFrom, RecordMember};
    use crate::state::types::Sponsor;
    use serde_json::json;

    const OWNER: &str = "OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO";
    const DEVICE: &str = "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD";
    const DXPK: &str = "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
    const PERSON: &str = "PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP";
    const STRANGER: &str = "SSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSS";
    const AT: i64 = 1_700_000_000_000;

    fn made() -> Value {
        json!({"kind": "kiwi-delegation", "v": 1, "room": "room-1", "delegate": DEVICE, "dxpk": DXPK, "person": PERSON, "scope": "own-agents", "at": AT, "until": AT + DELEGATION_DAYS * DAY_MS, "pk": OWNER, "sig": "sig"})
    }

    fn with(k: &str, v: Value) -> Value {
        let mut d = made();
        d[k] = v;
        d
    }

    #[test]
    fn only_the_owners_signature_for_this_room_and_scope_within_14_days_with_no_extra_fields_reads_as_one()
     {
        let ok = |x: &Value| read_delegation(x, "room-1", OWNER, |_| true);
        let d = ok(&made()).unwrap();
        assert_eq!(serde_json::to_value(&d).unwrap(), made());
        assert_eq!(ok(&Value::String(made().to_string())), Some(d.clone()));
        assert_eq!(read_delegation(&made(), "room-2", OWNER, |_| true), None);
        assert_eq!(
            read_delegation(&with("pk", json!(STRANGER)), "room-1", STRANGER, |_| false),
            None
        );
        assert_eq!(ok(&with("until", json!(d.until + DAY_MS))), None);
        assert_eq!(ok(&with("scope", json!("everything"))), None);
        assert_eq!(ok(&with("extra", json!(true))), None);
        assert_eq!(ok(&with("delegate", json!(OWNER))), None);
        assert_eq!(ok(&with("delegate", json!("short"))), None);
        assert_eq!(ok(&json!("not json")), None);
        assert_eq!(ok(&json!([1])), None);
    }

    #[test]
    fn a_record_it_signed_counts_only_for_its_own_agent_made_while_it_lasted() {
        let d = read_delegation(&made(), "room-1", OWNER, |_| true).unwrap();
        let member = RecordMember {
            name: "helper".into(),
            pk: "x".into(),
            xpk: "y".into(),
            kind: Some(MemberKind::Agent),
            owner: false,
            at: d.at + 1,
            active: true,
            from: Some(MemberFrom {
                pk: DEVICE.into(),
                label: "mac".into(),
            }),
            sponsor: Some(Sponsor {
                user: PERSON.into(),
                name: "Jo".into(),
                handle: None,
            }),
            ..serde_json::from_value(
                json!({"pk": "", "xpk": "", "name": "", "owner": false, "at": 0, "active": true}),
            )
            .unwrap()
        };
        let fields: Vec<String> = [
            "room", "member", "mxpk", "name", "kind", "sponsor", "from", "at", "pk", "sig",
        ]
        .map(String::from)
        .to_vec();
        let read = |m: &RecordMember, signer: &str, fields: &[String]| ReadRecord {
            member: m.clone(),
            signer: signer.into(),
            fields: fields.to_vec(),
        };
        assert!(delegated_member(&read(&member, DEVICE, &fields), &d));
        let at = |at: i64| RecordMember {
            at,
            ..member.clone()
        };
        assert!(!delegated_member(&read(&at(d.until), DEVICE, &fields), &d));
        assert!(delegated_member(
            &read(&at(d.at - 60_000), DEVICE, &fields),
            &d
        ));
        assert!(!delegated_member(
            &read(&at(d.at - DAY_MS), DEVICE, &fields),
            &d
        ));
        assert!(!delegated_member(&read(&member, OWNER, &fields), &d));
        let mut more = fields.clone();
        more.push("role".into());
        assert!(!delegated_member(&read(&member, DEVICE, &more), &d));
        let human = RecordMember {
            kind: Some(MemberKind::Human),
            ..member.clone()
        };
        assert!(!delegated_member(&read(&human, DEVICE, &fields), &d));
        let other = RecordMember {
            from: Some(MemberFrom {
                pk: OWNER.into(),
                label: "other".into(),
            }),
            ..member.clone()
        };
        assert!(!delegated_member(&read(&other, DEVICE, &fields), &d));
        let eve = RecordMember {
            sponsor: Some(Sponsor {
                user: OWNER.into(),
                name: "Eve".into(),
                handle: None,
            }),
            ..member.clone()
        };
        assert!(!delegated_member(&read(&eve, DEVICE, &fields), &d));
    }

    #[test]
    fn live_and_due() {
        let d = read_delegation(&made(), "room-1", OWNER, |_| true).unwrap();
        assert!(delegation_live(&d, AT - SKEW_MS));
        assert!(!delegation_live(&d, AT - SKEW_MS - 1));
        assert!(!delegation_live(&d, d.until));
        assert!(!delegation_due(&d, AT));
        assert!(delegation_due(&d, d.until - RENEW_DAYS * DAY_MS + 1));
    }
}
