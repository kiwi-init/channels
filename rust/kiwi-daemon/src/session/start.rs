use super::relay_api::Refusal;
use super::state::{Session, View};
use crate::store::Store;
use kiwi_core::wire::Message;

impl Session {
    pub async fn start_reading(
        &mut self,
        store: &Store,
        resumed: bool,
        started: i64,
        slack: i64,
        now: i64,
    ) -> Result<View, Refusal> {
        let me = self.me().to_string();
        let view = self.state(store, now).await?;
        let head = self.head().await?;
        let at = if !resumed {
            Some(seen_before(&view.messages, head, started - slack, &me))
        } else if let Ok(None) = store.cursor_read(&self.home, &self.alias, &me) {
            Some(match self.let_in_unheard(&view) {
                Some(at) => seen_before(&view.messages, head, at - slack, &me),
                None => head,
            })
        } else {
            None
        };
        if let Some(at) = at {
            if let Err(e) = store.position_start(&self.home, &self.alias, &me, at) {
                crate::log(format!(
                    "{me} in {}: couldn't save where it starts reading: {e}",
                    self.alias
                ));
            }
        }
        Ok(view)
    }

    /// When this key was let in, if it never wrote here: an earlier try of its first start
    /// then ended before it could read.
    fn let_in_unheard(&self, view: &View) -> Option<i64> {
        let pk = self.access.id.pk.as_str();
        let wrote = |m: &Message| m.sig_ok && m.pk.as_deref() == Some(pk);
        let me = view.state.members.values().find(|m| m.pk == pk)?;
        (me.joined > 0 && !view.messages.iter().any(wrote)).then_some(me.joined)
    }
}

/// join.ts seenBefore: where the joiner's cursor starts, just before the first message
/// it hasn't seen (its own join events and anything older than `since` count as seen).
fn seen_before(messages: &[Message], head: i64, since: i64, me: &str) -> i64 {
    let mut ordered: Vec<&Message> = messages.iter().collect();
    ordered.sort_by_key(|m| m.seq);
    let first = ordered.first().map(|m| m.seq).unwrap_or(head + 1);
    let mut at = (first - 1).max(0);
    for m in &ordered {
        if m.rts.unwrap_or(m.ts) < since {
            at = m.seq;
        }
    }
    for m in &ordered {
        if m.seq <= at {
            continue;
        }
        if m.kind != "event" && m.from != me {
            break;
        }
        at = m.seq;
    }
    head.min(at)
}

#[cfg(test)]
mod tests {
    use super::super::history::Access;
    use super::super::state::tests::{envelope, record, relay_with};
    use super::*;
    use kiwi_proto::Identity;
    use serde_json::json;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const LATER: i64 = 5_000;

    #[derive(Clone, Copy, PartialEq)]
    enum Refuses {
        Nothing,
        Head,
        Everything,
    }

    async fn through(relay: String, refuses: Arc<Mutex<Refuses>>) -> String {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut from, _)) = l.accept().await {
                let mut asked = vec![];
                while !asked.ends_with(b"\r\n\r\n") {
                    let Ok(byte) = from.read_u8().await else {
                        break;
                    };
                    asked.push(byte);
                }
                let text = String::from_utf8_lossy(&asked).to_string();
                let path = text.split([' ', '?']).nth(1).unwrap_or_default();
                let head = path.trim_end_matches('/') == "/v1/rooms/ROOM";
                let mut said = b"HTTP/1.1 403 Forbidden\r\ncontent-length: 16\r\nconnection: close\r\n\r\n{\"error\":\"busy\"}".to_vec();
                let refuses = *refuses.lock().unwrap();
                if refuses == Refuses::Nothing || (refuses == Refuses::Head && !head) {
                    let mut to = TcpStream::connect(relay.trim_start_matches("http://"))
                        .await
                        .unwrap();
                    to.write_all(&asked).await.unwrap();
                    said.clear();
                    to.read_to_end(&mut said).await.unwrap();
                }
                let _ = from.write_all(&said).await;
            }
        });
        url
    }

    struct Seat {
        s: Session,
        store: Store,
        refuses: Arc<Mutex<Refuses>>,
        _home: tempfile::TempDir,
    }

    impl Seat {
        fn cursor(&self) -> Option<i64> {
            self.store.cursor_read(&self.s.home, "ch", "wren").unwrap()
        }

        fn seen(&self) -> Vec<i64> {
            let seen = self.store.seen_read(&self.s.home, "ch", "wren").unwrap();
            seen.into_iter().collect()
        }

        fn read_before(&self) {
            let home = &self.s.home;
            self.store.cursor_write(home, "ch", "wren", 1).unwrap();
            self.store.seen_mark(home, "ch", "wren", &[3]).unwrap();
        }

        async fn unread(&mut self) -> Vec<i64> {
            let all = kiwi_core::agent_state::Delivery::default();
            let u = self.s.unread(&self.store, LATER, &all).await.unwrap();
            u.messages.iter().map(|m| m.seq).collect()
        }
    }

    async fn seat(refuses: Refuses) -> Seat {
        seat_where(refuses, 1, &[]).await
    }

    fn let_in(owner: &Identity, key: &str, who: &Identity, at: i64) -> serde_json::Value {
        let rec = json!({
            "room": "ROOM", "member": who.pk, "mxpk": who.xpk, "name": who.name,
            "kind": "agent", "at": at
        });
        let signed = owner.sign(rec.as_object().unwrap()).unwrap();
        let signed = serde_json::Value::Object(signed).to_string();
        let ad = kiwi_core::member_record::record_ad("ROOM");
        let sealed = kiwi_proto::crypto::seal_with(key, &signed, &ad).unwrap();
        json!({ "pk": who.pk, "xpk": who.xpk, "rec": sealed, "e": 0, "active": 1 })
    }

    async fn seat_where(refuses: Refuses, at: i64, wrote: &[&str]) -> Seat {
        let ash = Identity::generate("ash");
        let wren = Identity::generate("wren");
        let namesake = Identity::generate("wren");
        let key = kiwi_proto::crypto::new_channel_key();
        let members = json!([record(&ash, &key, &ash), let_in(&ash, &key, &wren, at)]);
        let mut said: Vec<_> = (1..=3)
            .map(|s| envelope(&ash, &key, s, &format!("@wren look {s}")))
            .collect();
        for (who, seq) in wrote.iter().zip(4..) {
            let by = if *who == "itself" { &wren } else { &namesake };
            said.push(envelope(by, &key, seq, "here I am"));
        }
        let (relay, _) = relay_with(said, members).await;
        let home = tempfile::tempdir().unwrap();
        let refuses = Arc::new(Mutex::new(refuses));
        let access = Access {
            relay: through(relay, refuses.clone()).await,
            room: "ROOM".into(),
            owner_pk: ash.pk.clone(),
            epoch: 0,
            keys: json!({"0": key}).as_object().cloned().unwrap(),
            id: wren,
        };
        Seat {
            s: Session::without_key_file("ch", home.path().to_path_buf(), access),
            store: Store::memory().unwrap(),
            refuses,
            _home: home,
        }
    }

    #[tokio::test]
    async fn a_join_that_gets_no_newest_number_does_not_start_at_zero() {
        for resumed in [false, true] {
            let mut w = seat_where(Refuses::Head, 1, &["itself"]).await;
            w.s.start_reading(&w.store, resumed, LATER, 0, LATER)
                .await
                .unwrap();
            assert_eq!(w.cursor(), Some(4), "resumed: {resumed}");
        }
    }

    #[tokio::test]
    async fn a_second_try_of_a_first_start_reads_from_when_it_was_let_in() {
        for (at, slack, wrote, unread) in [
            (1_002, 0, &[][..], &[2, 3][..]),
            (1_003, 1, &[], &[2, 3]),
            (LATER, 0, &[], &[]),
            (1_002, 0, &["itself"], &[]),
            (1_002, 0, &["a namesake"], &[2, 3]),
        ] {
            let mut w = seat_where(Refuses::Nothing, at, wrote).await;
            w.s.start_reading(&w.store, true, LATER, slack, LATER)
                .await
                .unwrap();
            let for_it: Vec<i64> = w.unread().await.into_iter().filter(|s| *s < 4).collect();
            assert_eq!(for_it, unread, "let in at {at}, {wrote:?} wrote");
        }
    }

    #[tokio::test]
    async fn a_new_join_forgets_what_the_same_name_read_before() {
        let mut w = seat(Refuses::Nothing).await;
        w.read_before();
        w.s.start_reading(&w.store, false, 1_002, 0, LATER)
            .await
            .unwrap();
        assert_eq!((w.cursor(), w.seen()), (Some(1), vec![]));
        assert_eq!(w.unread().await, [2, 3]);
    }

    #[tokio::test]
    async fn a_resumed_join_keeps_what_it_read() {
        let mut w = seat(Refuses::Nothing).await;
        w.read_before();
        w.s.start_reading(&w.store, true, LATER, 0, LATER)
            .await
            .unwrap();
        assert_eq!((w.cursor(), w.seen()), (Some(1), vec![3]));
        assert_eq!(w.unread().await, [2]);
    }

    #[tokio::test]
    async fn a_join_that_could_not_read_the_channel_leaves_the_old_position_for_the_next_try() {
        let mut w = seat(Refuses::Everything).await;
        w.read_before();
        let got = w.s.start_reading(&w.store, false, LATER, 0, LATER).await;
        assert!(got.is_err());
        assert_eq!((w.cursor(), w.seen()), (Some(1), vec![3]));

        *w.refuses.lock().unwrap() = Refuses::Nothing;
        w.s.start_reading(&w.store, true, LATER, 0, LATER)
            .await
            .unwrap();
        assert_eq!(w.unread().await, [2]);
    }
}
