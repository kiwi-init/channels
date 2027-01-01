use kiwi_core::wire::receive;
use kiwi_proto::Identity;
use kiwi_proto::identity::verify;
use serde_json::{Value, json};

#[test]
fn a_message_whose_picture_says_its_size_is_read_like_any_other() {
    let imgs = json!([
        { "name": "a.png", "mime": "image/png", "data": "iVBORw0KGgo=", "width": 1200, "height": 750 },
        { "name": "b.png", "mime": "image/png", "width": 1200, "height": 750,
          "ref": { "id": "ab".repeat(32), "key": "k".repeat(43), "size": 10 } },
        { "name": "c.png", "mime": "image/png", "data": "iVBORw0KGgo=", "width": "wide", "height": -1 },
    ]);
    let said = json!({
        "v": 1, "id": "m-1", "from": "jow", "kind": "msg", "body": "look",
        "ts": 1_760_000_000_000_i64, "imgs": imgs,
    });
    let said = Identity::generate("jow").sign(said.as_object().unwrap());
    let said = Value::Object(said.unwrap());
    assert!(verify(&said));
    let got = receive(&said, 1, 1_760_000_000_500, true, None).unwrap();
    assert_eq!(got.rest["imgs"], imgs);
}
