use kiwi_core::dm_plan::{Aim, DmPlan, Hold, dm_members, dm_plan};
use kiwi_core::member_record::RecordMember;
use kiwi_core::serde_util::OMap;
use kiwi_core::state::types::{Member, Room};
use kiwi_core::wire::RoomMember;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn read<T: DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).unwrap()
}

fn vectors() -> Value {
    serde_json::from_str(include_str!("../vectors/dm_plan.json")).unwrap()
}

fn said(plan: &DmPlan) -> Value {
    let to = |aim: &Aim| json!({"pk": aim.pk, "person": aim.person});
    match plan {
        DmPlan::Room { room, aim } => json!({"kind": "room", "room": room, "aim": to(aim)}),
        DmPlan::Open { aim } => json!({"kind": "open", "aim": to(aim)}),
        DmPlan::Make { seat, aim } => json!({
            "kind": "make",
            "seat": {"name": seat.name, "pk": seat.pk, "xpk": seat.xpk},
            "aim": to(aim),
        }),
        DmPlan::Hold(why) => json!({"kind": "hold", "why": match why {
            Hold::Left => "left",
            Hold::Old => "old",
            Hold::Other => "other",
            Hold::Unclear => "unclear",
        }}),
    }
}

#[test]
fn a_line_to_a_person_goes_where_the_app_would_send_it() {
    let v = vectors();
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() > 400);
    for c in cases {
        let list = &v["lists"][c["list"].as_u64().unwrap() as usize];
        let set = &v["rooms"][c["rooms"].as_u64().unwrap() as usize];
        let roster: Vec<RecordMember> = read(&list["roster"]);
        let members: OMap<String, Member> = read(&list["members"]);
        let rooms: OMap<String, Room> = read(&set["rooms"]);
        let aim = c["aim"].as_object().map(|a| Aim {
            pk: read(&a["pk"]),
            person: read(&a["person"]),
        });
        let plan = dm_plan("jon", &rooms, &members, &roster, "ana", aim.as_ref());
        assert_eq!(
            said(&plan),
            c["want"],
            "{}, rooms: {}, {:?}",
            list["name"],
            set["name"],
            aim
        );
    }
}

#[test]
fn a_new_room_holds_every_device_of_both_that_can_read_and_nobody_else() {
    let v = vectors();
    let mut roster: Vec<RecordMember> = read(&v["lists"][1]["roster"]);
    let both = ["jon", "ana"].map(|n| RoomMember {
        name: n.into(),
        pk: n.into(),
    });
    let names = |roster: &[RecordMember]| -> Vec<String> {
        dm_members(roster, &both)
            .into_iter()
            .map(|m| m.name)
            .collect()
    };
    assert_eq!(names(&roster), ["jon", "ana", "jon-2", "ana-2"]);
    roster[3].unverified = true;
    assert_eq!(names(&roster), ["jon", "ana", "jon-2"]);
    roster[1].active = false;
    assert_eq!(names(&roster), ["jon", "ana"]);
}
