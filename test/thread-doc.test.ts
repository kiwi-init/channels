import { describe, expect, test } from "bun:test";
import { newChannelKey, newRoomId } from "@kiwi/core/crypto.ts";
import { b64url, fromB64url } from "@kiwi/core/bytes.ts";
import { DOC_LEVEL, raiseWriterFloor, writerFloor } from "@kiwi/core/doc/level.ts";
import { pipeDoc } from "@kiwi/core/doc/pipe.ts";
import { appendToBlock, blocksOf, newBlock, newDocId, threadOf, threadText } from "@kiwi/core/doc/blocks.ts";
import * as Y from "yjs";
import { ThreadDoc, type DocIn, type DocKeys, type DocOut, type DocSaved } from "@kiwi/core/doc/thread-doc.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { DOC_COMPACT, MAX_CT_LENGTH } from "@kiwi/core/protocol.ts";

interface Row {
  dseq: number;
  ts: number;
  iv: string;
  ct: string;
  e?: number;
  snap?: true;
}

class FakeRelay {
  rows: Row[] = [];
  head = 0;
  compactAfter = Infinity;
  sinceSnap = 0;
  sent: DocOut[] = [];
  private subs = new Map<Peer, string>();

  link(peer: Peer): (f: DocOut) => void {
    return (f) => {
      this.sent.push(f);
      if (f.t === "doc.sub") {
        this.subs.set(peer, f.th);
        const snap = this.rows.find((r) => r.snap);
        const tail = this.rows.filter((r) => !r.snap && r.dseq > Math.max(f.since, snap?.dseq ?? 0));
        for (const r of [...(snap && snap.dseq > f.since ? [snap] : []), ...tail]) peer.deliver({ t: "doc", th: f.th, ...r });
        peer.deliver({ t: "doc.ready", th: f.th, head: this.head });
        return;
      }
      if (f.t === "doc.unsub") {
        this.subs.delete(peer);
        return;
      }
      if (f.t === "doc.snap") {
        if (f.upto > this.head) return;
        const snap: Row = { dseq: f.upto, ts: Date.now(), iv: f.iv, ct: f.ct, ...(f.e === undefined ? {} : { e: f.e }), snap: true };
        this.rows = [snap, ...this.rows.filter((r) => !r.snap && r.dseq > f.upto)];
        this.sinceSnap = this.rows.length - 1;
        peer.deliver({ t: "ack", id: f.id, seq: f.upto });
        for (const [other, th] of this.subs) if (other !== peer && th === f.th) other.deliver({ t: "doc", th, ...snap });
        return;
      }
      if (f.ct.length > MAX_CT_LENGTH) return peer.deliver({ t: "err", id: f.id, error: "doc update too large", tag: "TooLarge" });
      const row: Row = { dseq: ++this.head, ts: Date.now(), iv: f.iv, ct: f.ct, ...(f.e === undefined ? {} : { e: f.e }) };
      this.rows.push(row);
      this.sinceSnap++;
      peer.deliver({ t: "ack", id: f.id, seq: row.dseq, ...(this.sinceSnap >= this.compactAfter ? { compact: true as const } : {}) });
      for (const [other, th] of this.subs) if (other !== peer && th === f.th) other.deliver({ t: "doc", th, ...row });
    };
  }
}

class Peer {
  td!: ThreadDoc;
  inbox: Promise<void> = Promise.resolve();
  aware: Uint8Array[] = [];
  lose: ((f: DocIn) => boolean) | null = null;
  intercept: ((f: DocOut, pass: (f: DocOut) => void) => void) | null = null;
  held: DocIn[] = [];
  deliver(f: DocIn): void {
    if (this.lose?.(f)) return void this.held.push(f);
    this.inbox = this.inbox.then(() => this.td.receive(f));
  }
}

async function setup(n: number, opts: { trusts?: (pk: string) => boolean } = {}) {
  const roomId = newRoomId();
  const key = newChannelKey();
  const th = newDocId();
  const relay = new FakeRelay();
  const ids = await Promise.all(Array.from({ length: n }, (_, i) => generateIdentity(`p${i}`)));
  const make = (me: Identity, k = key, keys?: DocKeys, saved?: DocSaved) => {
    const peer = new Peer();
    const pass = relay.link(peer);
    peer.td = new ThreadDoc({
      roomId,
      th,
      me,
      keys: keys ?? { current: async () => ({ key: k, e: 1 }), opening: async (e) => (e === 1 ? [k] : []) },
      links: {
        send: (f) => {
          if (peer.intercept) peer.intercept(f, pass);
          else pass(f);
        },
        aware: (_th, u) => peer.aware.push(u),
      },
      flushMs: 1,
      retryMs: 5,
      ...(saved ? { saved } : {}),
      ...opts,
    });
    return peer;
  };
  return { relay, ids, make, key, peers: ids.map((id) => make(id)), th };
}

async function settle(...peers: Peer[]) {
  for (let i = 0; i < 4; i++) {
    await Promise.all(peers.map((p) => p.td.flush()));
    await Promise.all(peers.map((p) => p.inbox));
  }
}

const texts = (p: Peer) => blocksOf(p.td.doc).map((b) => b.text);

describe("a thread doc syncs sealed Yjs updates through the relay", () => {
  test("two people typing at once both keep every keystroke", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const ba = newBlock(a.td.doc, "text", ids[0]!.pk, "hello");
    await settle(a, b);
    for (const ch of "abc") appendToBlock(a.td.doc, ba.id, ch);
    for (const ch of "xyz") appendToBlock(b.td.doc, ba.id, ch);
    newBlock(b.td.doc, "text", ids[1]!.pk, "second");
    await settle(a, b);
    expect(texts(a)).toEqual(texts(b));
    expect(texts(a)[0]).toContain("abc");
    expect(texts(a)[0]).toContain("xyz");
    expect(texts(a)[1]).toBe("second");
  });

  test("the relay only ever sees ciphertext", async () => {
    const { peers, ids, relay } = await setup(1);
    const [a] = peers as [Peer];
    a.td.start();
    await settle(a);
    newBlock(a.td.doc, "text", ids[0]!.pk, "a secret plan");
    await settle(a);
    expect(JSON.stringify(relay.sent)).not.toContain("secret");
    expect(relay.rows.length).toBe(1);
    expect(relay.rows[0]!.e).toBe(1);
  });

  test("a late joiner gets the whole doc, and after a snapshot only the snapshot and what follows", async () => {
    const { peers, ids, relay, make } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    relay.compactAfter = 3;
    a.td.start();
    await settle(a);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    for (const ch of "one two three four") {
      appendToBlock(a.td.doc, blk.id, ch);
      await settle(a);
    }
    expect(relay.rows[0]!.snap).toBe(true);
    expect(relay.rows.length).toBeLessThan(4);
    b.td.start();
    await settle(a, b);
    expect(b.td.synced).toBe(true);
    expect(texts(b)).toEqual(["one two three four"]);
    const c = make(ids[1]!);
    c.td.start();
    await settle(c);
    expect(texts(c)).toEqual(["one two three four"]);
  });

  test("compactNow folds the whole log into one snapshot and says so; with nothing written it says no (T1430)", async () => {
    const { peers, ids, relay } = await setup(1);
    const a = peers[0]!;
    a.td.start();
    await settle(a);
    expect(await a.td.compactNow()).toBe(false);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    for (const ch of "done") {
      appendToBlock(a.td.doc, blk.id, ch);
      await settle(a);
    }
    expect(relay.rows.filter((r) => !r.snap).length).toBeGreaterThan(1);
    expect(await a.td.compactNow()).toBe(true);
    expect(relay.rows).toEqual([expect.objectContaining({ snap: true, dseq: relay.head })]);
  });

  test("an update from a key outside the channel, or someone it doesn't trust, is dropped", async () => {
    const outsider = await generateIdentity("x");
    const { make, ids } = await setup(1, { trusts: (pk) => pk !== outsider.pk });
    const a = make(ids[0]!);
    const bad = make(outsider);
    a.td.start();
    bad.td.start();
    await settle(a, bad);
    newBlock(bad.td.doc, "text", outsider.pk, "spoofed");
    await settle(a, bad);
    expect(texts(a)).toEqual([]);
  });

  test("updates sealed with another key never apply", async () => {
    const { make, ids } = await setup(1);
    const a = make(ids[0]!);
    const wrong = make(ids[0]!, newChannelKey());
    a.td.start();
    wrong.td.start();
    await settle(a, wrong);
    newBlock(wrong.td.doc, "text", ids[0]!.pk, "wrong key");
    await settle(a, wrong);
    expect(texts(a)).toEqual([]);
  });

  test("cursors go out as awareness updates and come back in", async () => {
    const { peers } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.awareness.setLocalStateField("user", { name: "a" });
    expect(a.aware.length).toBe(1);
    b.td.applyAwareness(a.aware[0]!);
    expect(b.td.awareness.getStates().get(a.td.doc.clientID)).toEqual({ user: { name: "a" } });
    b.td.destroy();
    a.td.destroy();
  });

  test("the thread reads as plain text for agents", async () => {
    const { peers } = await setup(1);
    const doc = peers[0]!.td.doc;
    newBlock(doc, "text", "pkperson", "Can you fix it?\nIt breaks on start.");
    const reply = newBlock(doc, "agent", "pkagent", "On it");
    appendToBlock(doc, reply.id, ": found it");
    expect(threadOf(doc).length).toBe(2);
    expect(threadText(doc, (pk) => pk.slice(2))).toBe("person: Can you fix it?\nIt breaks on start.\n\nagent (agent): On it: found it");
  });

  test("an update too big for the relay goes out in a snapshot, and that person's next edits reach everyone", async () => {
    const { peers, ids, relay } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "small first");
    await settle(a, b);
    const pasted = "x".repeat(400_000);
    newBlock(a.td.doc, "text", ids[0]!.pk, pasted);
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "a short reply");
    await settle(a, b);
    expect(texts(b)).toEqual(["small first", pasted, "a short reply"]);
    expect(relay.sent.filter((f) => f.t === "doc" && f.ct.length > MAX_CT_LENGTH)).toHaveLength(0);
    expect(relay.rows[0]!.snap).toBe(true);
  });
});

describe("a thread doc keeps going through faults (T1355)", () => {
  test("a seal that throws once doesn't stop the doc: that edit is sent again and the next ones follow", async () => {
    const { make, ids, key } = await setup(2);
    let fail = true;
    const a = make(ids[0]!, key, {
      current: async () => {
        if (!fail) return { key, e: 1 };
        fail = false;
        throw new Error("no channel key for this epoch yet");
      },
      opening: async (e) => (e === 1 ? [key] : []),
    });
    const b = make(ids[1]!);
    a.td.start();
    b.td.start();
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "first");
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "second");
    await settle(a, b);
    await Bun.sleep(20);
    await settle(a, b);
    expect(texts(b)).toEqual(["first", "second"]);
  });

  test("an update sealed under a key it doesn't have yet isn't skipped, and its snapshot never covers it", async () => {
    const { make, ids, key: k1, relay } = await setup(3);
    const k2 = newChannelKey();
    const both = async (e: number | undefined) => (e === 1 ? [k1] : e === 2 ? [k2] : []);
    let bHasK2 = false;
    const a = make(ids[0]!, k1, { current: async () => ({ key: k2, e: 2 }), opening: both });
    const b = make(ids[1]!, k1, {
      current: async () => (bHasK2 ? { key: k2, e: 2 } : { key: k1, e: 1 }),
      opening: async (e) => (e === 1 ? [k1] : e === 2 && bHasK2 ? [k2] : []),
    });
    b.td.start();
    await settle(b);
    newBlock(b.td.doc, "text", ids[1]!.pk, "b before the rotation");
    await settle(b);
    a.td.start();
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "a after the rotation");
    await settle(a, b);
    expect(b.td.save().head).toBeLessThan(relay.head);
    bHasK2 = true;
    newBlock(b.td.doc, "text", ids[1]!.pk, "b after the rotation");
    await settle(a, b);
    newBlock(a.td.doc, "text", ids[0]!.pk, "a again");
    await settle(a, b);
    const c = make(ids[2]!, k1, { current: async () => ({ key: k2, e: 2 }), opening: both });
    c.td.start();
    await settle(c);
    expect(relay.rows.some((r) => r.snap)).toBe(true);
    for (const p of [b, c]) expect(texts(p).sort()).toEqual(["a after the rotation", "a again", "b after the rotation", "b before the rotation"]);
  });
});

describe("a refused snapshot backs off, never loops (T1426)", () => {
  const scripted = async (answer: (f: DocOut, td: ThreadDoc) => DocIn | null) => {
    const th = newDocId();
    const key = newChannelKey();
    const me = await generateIdentity("a");
    const roomId = newRoomId();
    const out: { f: DocOut; at: number }[] = [];
    let inbox: Promise<void> = Promise.resolve();
    const written: Extract<DocOut, { t: "doc" }>[] = [];
    const writer = new ThreadDoc({
      roomId,
      th,
      me,
      flushMs: 1,
      keys: { current: async () => ({ key, e: 1 }), opening: async () => [key] },
      links: { aware: () => {}, send: (f) => void (f.t === "doc" && written.push(f)) },
    });
    const line = newBlock(writer.doc, "text", me.pk, "");
    for (const ch of "seven!") {
      appendToBlock(writer.doc, line.id, ch);
      await writer.flush();
    }
    writer.destroy();
    const backlog: DocIn[] = written.map((f, i) => ({ t: "doc", th, dseq: i + 1, ts: 0, iv: f.iv, ct: f.ct, e: 1 }));
    const td: ThreadDoc = new ThreadDoc({
      roomId,
      th,
      me,
      flushMs: 1,
      retryMs: 40,
      keys: { current: async () => ({ key, e: 1 }), opening: async () => [key] },
      links: {
        aware: () => {},
        send: (f) => {
          out.push({ f, at: performance.now() });
          const replies = f.t === "doc.sub" ? [...backlog, { t: "doc.ready" as const, th, head: backlog.length }] : [answer(f, td)];
          for (const reply of replies) if (reply) setTimeout(() => void (inbox = inbox.then(() => td.receive(reply))), 5);
        },
      },
    });
    td.start();
    await Bun.sleep(20);
    newBlock(td.doc, "text", me.pk, "one more line");
    return { td, out, me, snaps: () => out.filter((o) => o.f.t === "doc.snap"), updates: () => out.filter((o) => o.f.t === "doc") };
  };

  test("a snapshot the relay keeps refusing goes again after twice the wait each time, and the update it was for isn't sent again", async () => {
    const { td, snaps, updates } = await scripted((f) =>
      f.t === "doc.snap" ? { t: "err", id: f.id, error: "doc snapshot too large", tag: "TooLarge" } : f.t === "doc" ? { t: "err", id: f.id, error: DOC_COMPACT, tag: "TooLarge" } : null,
    );
    await Bun.sleep(700);
    td.destroy();
    const at = snaps().map((s) => s.at);
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(at.length).toBeGreaterThanOrEqual(3);
    expect(at.length).toBeLessThanOrEqual(6);
    for (const [i, gap] of gaps.entries()) expect(gap).toBeGreaterThanOrEqual(40 * 2 ** i);
    expect(updates()).toHaveLength(1);
    expect(td.refused).toBe("doc snapshot too large");
  });

  test("a snapshot the relay paces waits the retry time it was given, instead of sealing and sending again on its own backoff", async () => {
    const { td, snaps } = await scripted((f) =>
      f.t === "doc.snap"
        ? { t: "err", id: f.id, error: "the doc in this thread is not due for a snapshot yet", tag: "TooMany", retryAfter: 1 }
        : f.t === "doc"
          ? { t: "err", id: f.id, error: DOC_COMPACT, tag: "TooLarge" }
          : null,
    );
    await Bun.sleep(300);
    expect(snaps()).toHaveLength(1);
    await Bun.sleep(1000);
    expect(snaps()).toHaveLength(2);
    expect(snaps()[1]!.at - snaps()[0]!.at).toBeGreaterThanOrEqual(1000);
    td.destroy();
  });

  test("a paced snapshot waits out its retry time even when a large edit or a reconnect asks for one meanwhile, and one retry sends the pending work", async () => {
    let refused = 0;
    const { td, snaps, updates, me } = await scripted((f) => {
      if (f.t === "doc.snap") return refused++ === 0 ? { t: "err", id: f.id, error: "not due yet", tag: "TooMany", retryAfter: 1 } : { t: "ack", id: f.id, seq: 9 };
      return f.t === "doc" ? { t: "err", id: f.id, error: DOC_COMPACT, tag: "TooLarge" } : null;
    });
    await Bun.sleep(100);
    expect(snaps()).toHaveLength(1);

    const big = newBlock(td.doc, "text", me.pk, "");
    appendToBlock(td.doc, big.id, "x".repeat(1_000_000));
    await Bun.sleep(50);
    await td.receive({ t: "doc.ready", th: td.th, head: 9 });
    await Bun.sleep(200);
    expect(snaps()).toHaveLength(1);

    await Bun.sleep(1000);
    expect(snaps()).toHaveLength(2);
    expect(snaps()[1]!.at - snaps()[0]!.at).toBeGreaterThanOrEqual(1000);
    expect(updates()).toHaveLength(1);
    expect(td.save().unsent).toBeNull();
    await Bun.sleep(300);
    expect(snaps()).toHaveLength(2);
    td.destroy();
  });

  test("once a snapshot lands, the update it carries is done, the refusal clears and nothing is left unsent; the hub routes the snapshot's answers to its doc", async () => {
    let refusals = 1;
    let owned = false;
    const { td, snaps } = await scripted((f, doc) => {
      if (f.t === "doc") return { t: "err", id: f.id, error: DOC_COMPACT, tag: "TooLarge" };
      if (f.t !== "doc.snap") return null;
      owned = doc.owns(f.id);
      return refusals-- > 0 ? { t: "err", id: f.id, error: "not ready", tag: "Conflict" } : { t: "ack", id: f.id, seq: 7 };
    });
    await Bun.sleep(200);
    expect(snaps()).toHaveLength(2);
    expect(owned).toBe(true);
    expect(td.refused).toBeNull();
    expect(td.save().unsent).toBeNull();
    td.destroy();
  });
});

describe("a doc line's text is what was typed (T2141)", () => {
  test("angle brackets in a line stay, bold or not", () => {
    const doc = new Y.Doc();
    const made = newBlock(doc, "text", "ana", "use <div> and a<b>c");
    const block = threadOf(doc)
      .toArray()
      .find((x): x is Y.XmlElement => x instanceof Y.XmlElement && x.getAttribute("id") === made.id)!;
    const words = (block.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    expect(blocksOf(doc).map((b) => b.text)).toEqual(["use <div> and a<b>c"]);
    words.format(0, 3, { strong: true });
    expect(blocksOf(doc).map((b) => b.text)).toEqual(["use <div> and a<b>c"]);
  });
});

function uiOn(host: Peer, level: number) {
  const doc = new Y.Doc();
  let refused = false;
  const pipe = pipeDoc(host.td.doc, host.td.awareness, (out) => out._tag === "Update" && Y.applyUpdate(doc, fromB64url(out.u), "host"), Promise.resolve(), {
    level,
    refused: () => void (refused = true),
  });
  doc.on("update", (u: Uint8Array, origin: unknown) => origin !== "host" && pipe.update(b64url(u)));
  return { doc, refused: () => refused };
}

describe("an upgraded host takes no writes from a UI older than the doc's writer floor (T2558)", () => {
  test("once a new UI raised the floor, an old UI's line and its offline full-state resend never reach the doc; the new UI's do", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const fresh = uiOn(a, DOC_LEVEL);
    const old = uiOn(a, 0);
    await Promise.resolve();
    raiseWriterFloor(fresh.doc, DOC_LEVEL);
    newBlock(fresh.doc, "text", ids[0]!.pk, "from the new look");
    await settle(a, b);
    expect(writerFloor(b.td.doc)).toBe(DOC_LEVEL);
    newBlock(old.doc, "text", ids[0]!.pk, "from an old window");
    const offline = new Y.Doc();
    newBlock(offline, "text", ids[0]!.pk, "typed while offline");
    const again = uiOn(a, 0);
    Y.applyUpdate(again.doc, Y.encodeStateAsUpdate(offline));
    await settle(a, b);
    expect(old.refused()).toBe(true);
    expect(again.refused()).toBe(true);
    expect(fresh.refused()).toBe(false);
    expect(texts(a)).toEqual(["from the new look"]);
    expect(texts(b)).toEqual(["from the new look"]);
  });

  test("the floor never drops when copies raise it at once, in either order", () => {
    for (const first of [0, 1]) {
      const a = new Y.Doc();
      const b = new Y.Doc();
      a.clientID = 1;
      b.clientID = 2;
      raiseWriterFloor(a, 2);
      raiseWriterFloor(b, 1);
      const [x, y] = first ? [b, a] : [a, b];
      Y.applyUpdate(y, Y.encodeStateAsUpdate(x));
      Y.applyUpdate(x, Y.encodeStateAsUpdate(y));
      expect(writerFloor(a)).toBe(2);
      expect(writerFloor(b)).toBe(2);
      raiseWriterFloor(b, 1);
      expect(writerFloor(b)).toBe(2);
    }
  });

  test("an old UI writes as before while no new UI has raised the floor", async () => {
    const { peers, ids } = await setup(1);
    const [a] = peers as [Peer];
    a.td.start();
    await settle(a);
    const old = uiOn(a, 0);
    await Promise.resolve();
    newBlock(old.doc, "text", ids[0]!.pk, "hello");
    await settle(a);
    expect(old.refused()).toBe(false);
    expect(texts(a)).toEqual(["hello"]);
  });

  test("agents still write after the floor rises: the gate is only on UI pipes", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    raiseWriterFloor(uiOn(a, DOC_LEVEL).doc, DOC_LEVEL);
    await settle(a, b);
    newBlock(b.td.doc, "text", ids[1]!.pk, "agent on 11.7");
    newBlock(a.td.doc, "text", ids[0]!.pk, "agent here");
    await settle(a, b);
    expect(texts(a).sort()).toEqual(["agent here", "agent on 11.7"]);
    expect(texts(b).sort()).toEqual(texts(a).sort());
  });

  test("the limit: a host that isn't upgraded still sends its old UI's deletion, and upgraded hosts apply it", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const fresh = uiOn(a, DOC_LEVEL);
    await Promise.resolve();
    raiseWriterFloor(fresh.doc, DOC_LEVEL);
    newBlock(fresh.doc, "text", ids[0]!.pk, "jow's line");
    await settle(a, b);
    const line = threadOf(b.td.doc);
    line.delete(0, line.length);
    await settle(a, b);
    expect(texts(a)).toEqual([]);
  });

  test("a snapshot taken after a refusal never carries the refused edit to a late joiner", async () => {
    const { peers, ids, relay, make } = await setup(2);
    const [a] = peers as [Peer, Peer];
    relay.compactAfter = 2;
    a.td.start();
    await settle(a);
    const fresh = uiOn(a, DOC_LEVEL);
    const old = uiOn(a, 0);
    await Promise.resolve();
    raiseWriterFloor(fresh.doc, DOC_LEVEL);
    const blk = newBlock(fresh.doc, "text", ids[0]!.pk, "");
    for (const ch of "kept") {
      appendToBlock(fresh.doc, blk.id, ch);
      await settle(a);
    }
    newBlock(old.doc, "text", ids[0]!.pk, "refused");
    await settle(a);
    expect(relay.rows[0]!.snap).toBe(true);
    const late = make(ids[1]!);
    late.td.start();
    await settle(late);
    expect(texts(late)).toEqual(["kept"]);
  });
});

describe("a doc frame that never arrives, or arrives late, is fetched again (T2998)", () => {
  const live = (f: DocIn): f is Extract<DocIn, { t: "doc" }> => f.t === "doc" && !f.snap;

  test("a frame the relay never delivers is fetched again, and every edit after it applies", async () => {
    const { peers, ids, relay } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    let lost = false;
    b.lose = (f) => !lost && live(f) && f.dseq === 2 && (lost = true);
    for (const ch of "abc") {
      appendToBlock(a.td.doc, blk.id, ch);
      await settle(a, b);
    }
    expect(b.held.map((f) => f.t === "doc" && f.dseq)).toEqual([2]);
    expect(texts(b)).toEqual(["abc"]);
    expect(texts(a)).toEqual(texts(b));
    expect(relay.sent.filter((f) => f.t === "doc.sub").length).toBe(3);
  });

  test("two frames that arrive swapped both apply, and nothing after them is lost", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    b.lose = (f) => live(f) && f.dseq === 2;
    appendToBlock(a.td.doc, blk.id, "x");
    await settle(a, b);
    b.lose = null;
    appendToBlock(a.td.doc, blk.id, "y");
    await settle(a, b);
    for (const f of b.held.splice(0)) b.deliver(f);
    appendToBlock(a.td.doc, blk.id, "z");
    await settle(a, b);
    expect(texts(b)).toEqual(["xyz"]);
  });

  test("a frame missing from the replay when it opens is fetched again, not covered by the relay's head", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    await settle(a);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a);
    for (const ch of "abc") {
      appendToBlock(a.td.doc, blk.id, ch);
      await settle(a);
    }
    let lost = false;
    b.lose = (f) => !lost && live(f) && f.dseq === 2 && (lost = true);
    b.td.start();
    await settle(a, b);
    expect(lost).toBe(true);
    expect(texts(b)).toEqual(["abc"]);
  });

  test("a frame missing from the replay after a reconnect is fetched again", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    let lost = false;
    b.lose = (f) => live(f) && f.dseq >= 2 && !lost;
    for (const ch of "xyz") {
      appendToBlock(a.td.doc, blk.id, ch);
      await settle(a, b);
    }
    lost = false;
    b.held = [];
    b.lose = (f) => !lost && live(f) && f.dseq === 3 && (lost = true);
    b.td.reconnect();
    await settle(a, b);
    expect(lost).toBe(true);
    expect(texts(b)).toEqual(["xyz"]);
  });

  test("a relay that keeps leaving a frame out is asked again with a growing wait, never in a tight loop", async () => {
    const th = newDocId();
    const key = newChannelKey();
    const subs: number[] = [];
    let inbox: Promise<void> = Promise.resolve();
    const td: ThreadDoc = new ThreadDoc({
      roomId: newRoomId(),
      th,
      me: await generateIdentity("a"),
      retryMs: 20,
      keys: { current: async () => ({ key, e: 1 }), opening: async () => [key] },
      links: {
        aware: () => {},
        send: (f) => {
          if (f.t !== "doc.sub") return;
          subs.push(performance.now());
          setTimeout(() => void (inbox = inbox.then(() => td.receive({ t: "doc.ready", th, head: 3 }))), 1);
        },
      },
    });
    td.start();
    await Bun.sleep(400);
    td.destroy();
    const gaps = subs.slice(2).map((t, i) => t - subs[i + 1]!);
    expect(subs.length).toBeGreaterThanOrEqual(3);
    expect(subs.length).toBeLessThanOrEqual(7);
    for (const [i, gap] of gaps.entries()) expect(gap).toBeGreaterThanOrEqual(20 * 2 ** i - 2);
  });

  test("a refused recovery subscription is asked again after the wait, even with no later frame to prompt it", async () => {
    const { peers, ids } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    let lost = false;
    b.lose = (f) => !lost && live(f) && f.dseq === 2 && (lost = true);
    let refusals = 2;
    b.intercept = (f, pass) => {
      if (f.t === "doc.sub" && refusals-- > 0) return b.deliver({ t: "err", th: f.th, error: "busy", retryAfter: 0 });
      pass(f);
    };
    appendToBlock(a.td.doc, blk.id, "x");
    await settle(a, b);
    appendToBlock(a.td.doc, blk.id, "y");
    await settle(a, b);
    for (let i = 0; i < 40 && texts(b)[0] !== "xy"; i++) {
      await Bun.sleep(5);
      await settle(a, b);
    }
    expect(refusals).toBeLessThan(0);
    expect(texts(b)).toEqual(["xy"]);
  });

  test("its own edits, which the relay never sends back, aren't taken for a gap", async () => {
    const { peers, ids, relay } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    for (const ch of "abcdef") {
      appendToBlock((ch < "d" ? a : b).td.doc, blk.id, ch);
      await settle(a, b);
    }
    expect(texts(a)).toEqual(["abcdef"]);
    expect(texts(b)).toEqual(["abcdef"]);
    expect(relay.sent.filter((f) => f.t === "doc.sub").length).toBe(2);
  });

  test("a snapshot never covers a frame it hasn't received, so the relay keeps it for everyone", async () => {
    const { peers, ids, relay, make } = await setup(2);
    const [a, b] = peers as [Peer, Peer];
    relay.compactAfter = 3;
    a.td.start();
    b.td.start();
    await settle(a, b);
    const blk = newBlock(a.td.doc, "text", ids[0]!.pk, "");
    await settle(a, b);
    let lost = false;
    b.lose = (f) => !lost && live(f) && f.dseq === 2 && (lost = true);
    appendToBlock(a.td.doc, blk.id, "a");
    await settle(a, b);
    appendToBlock(b.td.doc, blk.id, "b");
    await settle(a, b);
    expect(relay.rows[0]?.snap).toBe(true);
    const late = make(ids[1]!);
    late.td.start();
    await settle(a, b, late);
    expect([...(texts(late)[0] ?? "")].toSorted()).toEqual(["a", "b"]);
    expect(texts(b)).toEqual(texts(late));
    expect(texts(a)).toEqual(texts(late));
  });
});

describe("a thread doc is whole only when everything the relay announced is there", () => {
  const listen = (td: ThreadDoc, patienceMs = 60_000) => {
    const out: string[] = [];
    const on = (e: { _tag: string; waiting?: true }): void => {
      if (e._tag === "Ready" || e._tag === "Synced" || e._tag === "Unreadable") out.push(e.waiting ? "waiting" : e._tag);
    };
    pipeDoc(td.doc, td.awareness, on, td.whenSynced(), undefined, { whole: td.whenWhole(), unreadable: td.whenUnreadable(), patienceMs });
    return out;
  };

  const written = async (words: string[]) => {
    const s = await setup(2);
    const [a, b] = s.peers as [Peer, Peer];
    a.td.start();
    await settle(a);
    for (const text of words) {
      newBlock(a.td.doc, "text", s.ids[0]!.pk, text);
      await settle(a);
    }
    return { ...s, a, b };
  };

  test("a doc that arrives in one go is ready, with nothing to wait for", async () => {
    const { b } = await written(["one", "two"]);
    const out = listen(b.td);
    b.td.start();
    await settle(b);
    expect([out, b.td.arrival]).toEqual([["Ready"], "whole"]);
    b.td.destroy();
  });

  test("an empty doc is whole too", async () => {
    const { b } = await written([]);
    const out = listen(b.td);
    b.td.start();
    await settle(b);
    expect([out, b.td.arrival]).toEqual([["Ready"], "whole"]);
    b.td.destroy();
  });

  test("a relay that says ready while lines are missing leaves it waiting, also while it asks again", async () => {
    const { b } = await written(["one", "two", "three"]);
    const out = listen(b.td);
    b.lose = (f) => f.t === "doc" && f.dseq >= 2;
    b.td.start();
    await settle(b);
    await Bun.sleep(30);
    await settle(b);
    expect(b.td.synced).toBe(true);
    expect([out, b.td.arrival, texts(b)]).toEqual([["waiting"], "coming", ["one"]]);
    b.lose = null;
    const missing = b.held.filter((f) => f.t === "doc");
    b.deliver(missing.find((f) => f.dseq === 3)!);
    await b.inbox;
    expect([out, b.td.arrival]).toEqual([["waiting"], "coming"]);
    b.deliver(missing.find((f) => f.dseq === 2)!);
    await settle(b);
    expect([out, b.td.arrival, texts(b)]).toEqual([["waiting", "Synced"], "whole", ["one", "two", "three"]]);
    b.td.destroy();
  });

  test("a line whose key hasn't come yet leaves it waiting until the key is there", async () => {
    const { a, ids, make, key } = await written(["one", "two"]);
    let has = false;
    const late = make(ids[1]!, key, { current: async () => ({ key, e: 1 }), opening: async () => (has ? [key] : []) });
    const out = listen(late.td);
    late.td.start();
    await settle(late);
    expect([out, late.td.arrival]).toEqual([["waiting", "Unreadable"], "unreadable"]);
    has = true;
    newBlock(a.td.doc, "text", ids[0]!.pk, "three");
    await settle(a, late);
    await settle(late);
    expect([out, late.td.arrival, texts(late)]).toEqual([["waiting", "Unreadable", "Synced"], "whole", ["one", "two", "three"]]);
    late.td.destroy();
  });

  const twoKeys = async () => {
    const s = await setup(2);
    const old = newChannelKey();
    const fresh = newChannelKey();
    let has: string[] = [fresh];
    const writer = make2(
      s,
      s.ids[0]!,
      () => old,
      () => [fresh, old],
    );
    writer.td.start();
    await settle(writer);
    const reader = make2(
      s,
      s.ids[1]!,
      () => fresh,
      () => has,
    );
    return { ...s, writer, reader, give: () => void (has = [fresh, old]), old, fresh };
  };
  const make2 = (s: Awaited<ReturnType<typeof setup>>, me: Identity, seals: () => string, opens: () => string[]) =>
    s.make(me, s.key, { current: async () => ({ key: seals(), e: 1 }), opening: async () => opens() });

  test("a room with one key at hand and another still coming: the part it can't open is missing, and is opened again when the key comes, with no new line needed", async () => {
    const { writer, reader, ids, give } = await twoKeys();
    newBlock(writer.td.doc, "text", ids[0]!.pk, "sealed with the old key");
    await settle(writer);
    const out = listen(reader.td);
    reader.td.start();
    await settle(reader);
    expect([out, reader.td.arrival, texts(reader)]).toEqual([["waiting", "Unreadable"], "unreadable", []]);
    const asked = out.length;
    await Bun.sleep(60);
    await settle(reader);
    expect(out).toHaveLength(asked);
    give();
    await Bun.sleep(400);
    await settle(reader);
    expect([out, reader.td.arrival, texts(reader)]).toEqual([["waiting", "Unreadable", "Synced"], "whole", ["sealed with the old key"]]);
    reader.td.destroy();
    writer.td.destroy();
  });

  test("a later snapshot it can open and that covers the missing part ends the wait in the same session, one that stops before it doesn't", async () => {
    const { writer, reader, ids, relay, make, fresh, old } = await twoKeys();
    newBlock(writer.td.doc, "text", ids[0]!.pk, "one");
    await settle(writer);
    newBlock(writer.td.doc, "text", ids[0]!.pk, "two");
    await settle(writer);
    const out = listen(reader.td);
    reader.td.start();
    await settle(reader);
    expect(reader.td.arrival).toBe("unreadable");
    const member = make(ids[0]!, fresh, { current: async () => ({ key: fresh, e: 1 }), opening: async () => [fresh, old] });
    member.lose = (f) => f.t === "doc" && f.dseq > 1;
    member.td.start();
    await settle(member);
    expect(relay.rows.some((r) => r.snap && r.dseq < relay.head)).toBe(true);
    await settle(reader);
    expect([reader.td.arrival, texts(reader), reader.td.save().head]).toEqual(["unreadable", ["one"], 1]);
    member.td.destroy();
    const whole = make(ids[0]!, fresh, { current: async () => ({ key: fresh, e: 1 }), opening: async () => [fresh, old] });
    whole.td.start();
    await settle(whole, reader);
    expect(relay.rows.some((r) => r.snap && r.dseq === relay.head)).toBe(true);
    expect([out, reader.td.arrival, texts(reader)]).toEqual([["waiting", "Unreadable", "Synced"], "whole", ["one", "two"]]);
    for (const p of [reader, writer, whole]) p.td.destroy();
  });

  test("after a snapshot that stops before the part it can't open, neither what it saves nor a snapshot of its own goes past that part", async () => {
    const { writer, ids, relay, make, fresh, old } = await twoKeys();
    for (const text of ["one", "two"]) {
      newBlock(writer.td.doc, "text", ids[0]!.pk, text);
      await settle(writer);
    }
    const open = (has: string[], saved?: DocSaved) => make(ids[1]!, fresh, { current: async () => ({ key: fresh, e: 1 }), opening: async () => has }, saved);
    const reader = open([fresh]);
    reader.td.start();
    await settle(reader);
    const member = open([fresh, old]);
    member.lose = (f) => f.t === "doc" && f.dseq > 1;
    member.td.start();
    await settle(member, reader);
    member.td.destroy();
    expect(texts(reader)).toEqual(["one"]);
    newBlock(reader.td.doc, "text", ids[1]!.pk, "three");
    await settle(reader);
    relay.sent = [];
    await reader.td.compactNow();
    await settle(reader);
    expect(relay.sent.filter((f) => f.t === "doc.snap" && f.upto > 1)).toEqual([]);
    const saved = reader.td.save();
    expect(saved.head).toBe(1);
    reader.td.destroy();
    const stillWithout = open([fresh], saved);
    const out = listen(stillWithout.td);
    stillWithout.td.start();
    await settle(stillWithout);
    expect([out, stillWithout.td.arrival]).toEqual([["waiting", "Unreadable"], "unreadable"]);
    stillWithout.td.destroy();
    const again = open([fresh, old], saved);
    again.td.start();
    await settle(again);
    expect([again.td.arrival, texts(again).sort()]).toEqual(["whole", ["one", "three", "two"]]);
    for (const p of [again, writer]) p.td.destroy();
  });

  test("a relay that doesn't answer at all: it opens after the wait and is whole when the rest is there", async () => {
    const { b } = await written(["one"]);
    const out = listen(b.td, 5);
    await Bun.sleep(20);
    expect([out, b.td.arrival]).toEqual([["waiting"], "coming"]);
    b.td.start();
    await settle(b);
    expect([out, b.td.arrival]).toEqual([["waiting", "Synced"], "whole"]);
    b.td.destroy();
  });
});
