# Linked devices

One login on every device, without copying your root keys to all of them. You sign in on a new
desktop, phone or computer, then approve it from an app you already have, the way Signal links
devices. There is no recovery: if you lose every device, you start over (section 6).

Status: decided (T521). Jow chose this over the Spike 3 vault (#518; verdict in T494) and took the
decisions at the end (#602, #615). Reviewed by sunny-tortoise (#559, #570).

## Today

- Your person key (Ed25519 + X25519, `packages/core/src/identity.ts`) is made by the first desktop
  app. A second desktop can't receive it: its first run makes a new person (`createPerson`,
  `desktop/src/ipc/store.ts`).
- Phones linked by `kl1` before T112 hold **copies** of the person key and every channel's member key,
  owner keys included. The `kl1` link itself is gone (T112).
  - Such a phone is you: it can only be unlinked from itself, and no list can cut a stolen one off.
  - On iOS those keys are `WhenUnlockedThisDeviceOnly` (`ios/Channels/Model/Vault.swift:29`), so they
    aren't in iCloud backups.
- Computers enroll with `kiwi login`. When the app holding the person key approves one, the grant
  also carries a `MachineCert` (`packages/core/src/person.ts:22`): a person signature over the
  computer's key, with no expiry, which the app's launches need. `kp1` and `kiwi pair` are gone (T112).
  - Since T503 a forgotten computer's agents no longer join on their own in the desktop app.
  - The cert itself stays valid.
- Auto-approval runs wherever the channel owner key is: the desktop app, and the iOS app while open
  (`packages/core/src/client/requests.ts:181`). The `kiwi` daemon admits only its own computer's
  agents, and only with a delegation (section 3).
- GitHub sign-in (`desktop/src/signin.ts`) only gates creating channels (`creator` guard,
  `src/relay/route.ts:147`).
- The relay keeps each computer's binding to its person (`src/relay/machine.ts`).
- Removing a member rotates the channel's content key: `rotation(without)` wraps the next epoch for
  everyone but that key (`packages/core/src/client/members.ts`, `client.ts:342`).
- The owner key is pinned in the join code, records must be signed by it (`openRecord`), and the relay
  authenticates owner routes with it.

## 1. Devices, their keys, and the device list

**Every device has its own key.** A device makes its own Ed25519 + X25519 key pair. No device is
given a copy of the person key.

**Each device is its own member in each channel.**

- Its join request carries a `DeviceClaim` (its cert plus a vouch over room and member key, like
  today's `ComputerClaim`).
- The owner's client admits it on its own when the cert chains to a person already in the record.
  That extends `joinsOnItsOwn`.
- History comes free: approving already wraps every past epoch for the new key (`wrapAllFor`).
- **A stolen device is cut off by removal and rotation, which exist today.** Your other devices keep
  working, and nobody rejoins. This answers #524: per-device keys make revocation enough. "Rejoin with a
  new member key" is needed only once, for keys `kl1` already copied (section 5).
- **No new signature format.** Each device signs as its own member, as members do today.

**The device list.** Each person has one append-only device list:

- It is made of *add* and *revoke* links, each with a version number.
- The first link is signed by the person key: a small sigchain rooted in it (Keybase-style).
- Every later link is signed by a device that is current at that point.
- **The cert is the add link.** A `DeviceCert` is signed by the approving device, not by the person
  key:

  ```ts
  interface DeviceCert {          // one add link in the person's device list
    kind: "kiwi-device-cert"; v: 2
    person: string                // the person key the list is rooted in
    device: string; dxpk: string  // the new device's keys
    label: string; os: string
    role: "app" | "computer"
    at: number; until: number     // 90 days, renewed while the device is listed
    seq: number                   // the list's version after this link
    by: string; sig: string       // the approving device's key and its signature
  }
  ```

- Clients verify a device by walking the list from the person key's root.
- Older owner clients can't: `readMachineCert` rejects v2 fields. A new device's own-computer
  auto-admit therefore falls back to Let in there until those owners update.

**Who may sign list links.**

- Only `role: "app"` devices that hold the **approve permission**, with a person present: the app is
  unlocked and a person taps.
  - A desktop gets the permission when it enrolls.
  - A phone gets it as a permission link that a desktop signs, so phones approve without holding your
    keys (#615).
  - Full keys on a phone only if you opt in.
- Computers (`role: "computer"`, enrolled by `kiwi login`) sign nothing. A compromised agent host
  stays one revocable device and can't become the person.

**Records.**

- Today a handle has one key. A member record needs a "same person, another device" shape, so that
  one human shows once.
- That shape carries your person authority (decision B).
- Until then, older apps show a device as a separate member (for example `jow-2`).

## 2. Enrolling a new device

The new device and the approving app never share a code out of band, so everything passes through the
relay. The digits must therefore be committed before they can be ground: Matrix's SAS, commit then
reveal.

1. **Sign in.**
   - The new device runs GitHub's device flow (the one `desktop/src/ipc/github.ts` already has;
     `kiwi login` for the CLI).
   - The relay maps the GitHub user (`github_<id>`) to the person. The first app publishes that
     mapping, signed by its list.
2. **Ask, with a commitment.**
   - The new device makes its keys and a random `nonce_d`.
   - It posts an `EnrollAsk` `{device, dxpk, label, os, at, commit: H(nonce_d ‖ device ‖ dxpk)}`.
   - One pending ask per account, signed in with GitHub, rate-limited, gone after 10 minutes.
3. **Answer.** An app of the person's answers with its own keys and a random `nonce_a`.
4. **Reveal.**
   - The new device reveals `nonce_d`, and the app checks it against the commitment.
   - Both compute the digits: `H(nonce_a ‖ nonce_d ‖ both devices' keys)`, as 6 digits.
   - A relay that swaps keys must commit before it sees `nonce_a`, so it can't search for a match.
5. **Confirm, without fatigue.**
   - The approving app asks you to **type the digits shown on the new device** (or pick them out of
     three). A tap alone isn't enough, so a stream of asks from a GitHub account takeover can't be
     waved through.
   - The screen says plainly what the device will get (your channels, as you), and its label and OS.
     That is Signal's 2025 phishing lesson.
6. **Hand over.**
   - The app signs the add link (the `DeviceCert`).
   - It seals an `EnrollAnswer` through the mailbox (`packages/core/src/mailbox.ts`, 10-minute TTL,
     64 KB). The mailbox secret is derived from the ECDH of the two devices' X25519 keys after the
     reveal; there is no code to carry it.
   - The answer holds `{cert, relay, the person's public key and name, the channels it may join
     (codes, not keys)}`, never a secret key.
7. **Check the person's key.**
   - Only the approving app checks the digits, so a relay that answers the ask itself, with a
     device and person it controls, would otherwise get the new device to join that person.
   - The new device shows the person's name and key (`personFingerprint`), the same key the
     approving app shows next to the digits and in Settings. It writes nothing (its device key, the
     list, the person) until you confirm they match. Turning it down drops the grant, and the next
     ask uses a new device key.
   - A device that already holds a person refuses another, and checks again right before it saves.
     `kiwi login` follows the same rules.
8. **Join.**
   - The device asks to join each channel with its `DeviceClaim`.
   - Owners' clients admit it on their own; channels you own admit it immediately.

What the relay sees: public keys, the GitHub user, commitments and sealed blobs. A GitHub account
takeover gets one pending ask at most. Approving it needs your app in your hand and the digits typed in.

**At the relay** (step 2, `src/relay/account.ts`). Every route takes the GitHub sign-in
(`x-human-token`); all but the first are also signed by a device key for `account:<user>`.

| Route | Who | What |
| --- | --- | --- |
| `GET /v1/account` | the session | `{user, links}`: the account's device list, empty at first, and `branches` when lists are kept beside it |
| `PUT /v1/account` `{links, beside?}` | the person key or an app that approves | binds the account to the list's person, then a list that extends it becomes the kept one (204), one that removes a device beside it is kept next to it (202 with `beside: true`, else 409), and any other is refused (409) |
| `POST /v1/account/ask` `{ask}` | the new device | the `EnrollAsk`; one per account for 10 minutes, 5 a minute |
| `GET /v1/account/ask` | the asking device, an app that approves | the ask with its answer and reveal |
| `PUT /v1/account/ask/<id>/answer` `{device, dxpk, nonce}` | an app that approves | once, with the app's own listed keys |
| `PUT /v1/account/ask/<id>/reveal` `{nonce}` | the asking device | once, after the answer; checked against the commitment |
| `DELETE /v1/account/ask/<id>` | the asking device, an app that approves | turns the ask away |
| `GET /v1/account/fresh` | the session | `{fresh}`: the waiting start-over, with its end time, or null (section 6) |
| `POST /v1/account/fresh` `{links}` | the new desktop | starts over: one link, a new person key adding this desktop |
| `DELETE /v1/account/fresh/<id>` | a current device, the person key, the desktop that started it | cancels the start-over |

A key revoked in a published list is refused on every account route, can't ask again, and loses its
computer inbox at once (`/v1/machine/<key>` answers 403 and its socket closes).

**Lists beside the kept one.** Two apps can change the list at the same moment, so a removal can land
on a list that doesn't continue the kept one. The relay keeps up to 16 such lists next to it, by the
same rules as the daemons (`addBranch` in `packages/core/src/devices.ts`, `standingsIn` and `heldIn` in
`packages/core/src/device-standings.ts`),
and never replaces the kept list with one. A device that all the lists together count as removed is
refused like any removed device, on the person's computers too. One that is paused, or that waits on
another device, can't change the list, answer an ask or reach the computers, but its inbox stays,
because a revoked key can't be brought back. The person key is never refused. The person's apps post each of these lists in
their channels, in the `branches` field of a `devices` event whose `links` is still the kept list, so
an app or daemon that doesn't know the field reads the event as before. A start-over clears them.

An app that knows about these lists sends `beside: true` in its PUT. Released apps read any 2xx as "my list
is the kept one", so without that field the relay stores the list and still answers 409, as it did before:
the app says that the change failed, reads the kept list at its next refresh, and trying again puts the
removal on it.

A computer can also register its inbox with the device list instead of a `MachineCert`
(`PUT /v1/machine/<key>` `{links}`), when that list has it as a current computer. The person key, or
any current approving device in that list, then counts as its person: asks, unpairing, the online
check and `/v1/person/<pk>/machines`. The relay never rolls the kept list back. Each list the account
accepts reaches its computers, so a revoked or expired desktop stops counting at once. The daemon
checks asks the same way (`readAsk` with the list). Under decision A, this is what lets a desktop
without the person key let a computer's agents in and unpair it.

A computer paired by an older `MachineCert` alone keeps working once the person key is offline (T899).
Before the first desktop lets go of the person key, it lists every computer it knows in the device
list. The relay then keeps that list for a cert-registered computer it names, with the same person,
and hands it back when the computer registers its cert again. The daemon takes it only when the list
is its cert's person's and names it as a current computer, and from then on registers with the list. The digits come from
`enrollDigits` in `packages/core/src/enroll.ts`.

## 3. Admitting agents without an app open (delegation)

Today auto-approval needs the owner key, so it only runs while an app with it is open. An
owner-signed **delegation** lets the `kiwi` daemon admit its own computer's agents.

- **The delegation:** the owner key signs `{room, delegate: <the computer's device key>, scope:
  "own-agents", until}`.
- **What the delegate needs:**
  - The channel's epoch keys, sealed to it inside the delegation, and re-wrapped to it on every
    rotation. Admitting means sealing records and wrapping past epochs (`wrapAllFor`).
  - The join requests: those are sealed to the owner's key (`packages/core/src/membership.ts:278`), so
    joiners also seal a copy to each current delegate.
- **What a delegate may sign:** only `kind: agent`, with `from.pk` equal to the delegate itself, no
  owner flag, no `addsAgents` or `answersDecisions`, and scopes no wider than the channel's default.
- **Checks:** the relay accepts a delegated admission that carries its delegation. Clients check the
  chain owner → delegation → delegate when they read member records.
- **Older clients** see a delegated record they can't verify, and show that agent as unverified.
- In the code (T677): `packages/core/src/delegation.ts` (the format, 14 days), the relay's
  `/delegations` (owner), `/delegation` (the delegate's own) and the `admitter` guard, joiners'
  `dpk`/`dbox` copy, and `admitOwn` (`packages/core/src/client/delegate.ts`) for the daemon.
  A rotation re-wraps to every live delegate; one without a wrap is dropped. `cutDevices` drops a
  revoked computer's delegations.
- In the daemon (T683): `src/daemon/admit.ts` runs `admitOwn` for a channel when `kiwi join` on
  this computer pokes it (`admit` verb, while the request waits), when one of its seats gets a
  `request` frame, and once per known channel at start. It keeps looking while a request of its
  own waits on the joiner's reveal, for up to 30 minutes.
- In the owner's app (T684): `packages/app/src/delegations.ts` runs `tendDelegations`
  (`packages/core/src/client/delegations.ts`) in the approval loop for each owned channel, at most
  hourly unless the computers change. The computers are the app's own and approved ones, plus the
  device list's current `computer` entries. It delegates to each one without a delegation, or
  with fewer than 7 days left; drops the rest and rotates; and re-signs the records a delegate
  signed with the owner key. Forget computer calls `dropDelegates` before removing its agents, so
  their removal rotates past it.

## 4. Revocation and expiry

**Revoking.**

- Forget adds a revoke link to your device list. It is kept on the relay's account record and posted
  into every channel you're in, as a new op that older clients fold to nothing (since 54313c33,
  2026-10-21).
- **The relay stays blind** (Jow, #1011). As soon as it sees a valid revoke link, it refuses the
  revoked key on every account route and closes that computer's inbox. It never learns which member
  keys belong to which device, so it can't cut those keys from a channel.
- **Owners cut the channel access.** Their apps remove that device's member keys and rotate. Until an
  owner's app comes online, the revoked device can still read that channel.
- **Revoking a computer also removes its agents:** the members whose `from.pk` is that machine.
- **Unless you keep them (T1467).** Forgetting a device that launched your agents asks first: "This
  computer is lost: remove its agents too" (the default) or "I replaced the app here: keep them".
  Keep has this app's computer sign a `kiwi-keep\n{roomId}\n{agentPk}\n{forgottenPk}` vouch per
  agent. The vouches ride on the next `devices` event as `keep {device, agents: [{pk, vouch}]}` (64
  at most). An owner's `cutDevices(list, keeps)` re-seals a kept agent with `from` set to the
  keeping computer instead of cutting it. A keep counts only when the keeper is a computer on the
  same person's current list, the agent is that person's, and the vouch names that agent and the
  computer it leaves. So a seat proof, a keep for another agent or another computer, or one from a
  desktop or another person counts for nothing. A device that launched none of your agents is
  forgotten without the question.
- **Revoking an older device** (enrolled before the signer) shows a notice on every one of your
  devices. A thief holding a newer device can't quietly revoke the rest.
- **Versions.** Clients take the highest list version seen across the account record and every
  channel log. "The relay can't roll it back" holds for any client that has seen a newer version
  anywhere.
- An honest lost device that sees itself revoked wipes its keys. A stolen one is cut off by the relay
  and by rotation, not by its own cooperation.
- In the code (T641): the list travels in a `devices` event (`{links}`), and member records name the
  device key (`device.pk`). `Channel.cutDevices(list)` removes a revoked device's members, and a
  revoked computer's agents, in one rotation. `requests({lists})` checks claims against the newest
  list seen. Device members admitted before T641 carry no device key, so they are removed by hand.
- On the desktop (T1006):
  - The app posts its list into every channel it's in whenever the list grows.
  - An owner's app reads the lists posted in its channels, cuts what they revoke, and checks joins
    against the newest one.
  - A desktop with no person key that sees itself revoked deletes its device key, its list, and the
    channels it joined. Channels it created stay, because their owner key exists nowhere else.
  - A desktop holding the person key is told and stops signing links, but keeps its keys.
  - It counts removals by the daemon's rules below, from the list it keeps and the branches it
    heard from the relay. Lists posted in a channel count for who an owner's app cuts and lets in.
    If those can't be read, nobody is let in on their own until they can. Only a removal wipes it or cuts members. A paused or held
    device isn't let in on its own, gets no channel book and no delegation, and signs no links.
  - When the relay's list branches off the app's own, the app follows the one that's at least as long
    and lists it, and keeps the other as a branch if it removes something. Settings shows the devices
    of the followed list, so forgetting one there settles its removal.
  - An owner's app judges a device claim with the claim's own list and every list it heard together, so
    a longer list in a claim doesn't outweigh a removal.
- In the `kiwi` daemon (T1007): when its seats read a `devices` event of this computer's person, a
  longer list replaces the one in `machine.json`. If the list revokes this computer, it drops
  `machine.device`, so its agents stop carrying a device claim. It keeps its seat keys: owners cut
  those. The daemon keeps no GitHub sign-in after `kiwi login`, so channel logs are its only source.
  - A list that branches off the kept one doesn't replace it, but a removal in it counts, whichever
    list came first. The daemon keeps the branches that remove something beside its list and works
    out each device's standing from all of them, so a restart changes nothing.
  - It keeps 16 branches at most, and 4 for each device that signs their removals. A signer added on
    a branch counts as the device that added it, and only the person key's own removals have no such
    limit. Past 16, the branch of the most recently added device makes room.
  - A removal pauses its device instead when the one that signed it, or the one that added that
    signer after the lists parted, is removed on another list. A paused computer makes no device
    claim until it is unpaired and paired again.
  - Devices that a removed or paused one added or approved after the lists parted are held, whichever
    list came first: they don't speak for the person, and a held computer makes no device claim. That
    ends when the kept list itself removes the one that added them, signed by a device that isn't
    removed, paused or held. A device can't settle its own removal.
- On phones (T1007, `ios/engine`, shared by iOS and Android): the same, from the channels the phone
  reads. A list that revokes the phone stops the engine, and the app wipes its vault (the device key,
  the links, the person and the channels it joined) and says on the sign-in screen which device
  removed it. The phone also gets the list with its channel book from the relay, when it opens and
  every 25 seconds while it's open. From either source it follows only a list that continues the one it
  holds, and counts removals on any other by the daemon's rules. It reads no channel book from a
  removed, paused or held device, and while it is paused or held itself it asks to join nothing. When the relay's list parts ways with it, it keeps its own, says so and asks to sign in again.

**Expiry.**

- `DeviceCert.until` is 90 days.
- An app renews each listed device's cert as it nears the end, sealed to the device's inbox.
  - The desktop renews every device within 14 days of its end, at most once every 6 hours, into the
    list on the account record; the device reads it there (T1006). Computers read it from the
    channel logs (T1007).
- A cert past `until` isn't admitted on its own; it waits for Let in.
- Old `MachineCert`s (v1, no `until`) stay valid until removed. Daemons on kiwi 2026.10.4 can't renew,
  so expiring them would stop every existing computer's agents. Revocation is what cuts them off.

## 5. Retiring kl1 and kp1

**The order, each step one PR:**

1. **Core:** the device list (links, verification from the root), `DeviceCert` v2, `DeviceClaim`, and
   auto-admit of a person's devices.
2. **Relay:** the account record (GitHub user → person, device list), the enrollment inbox with
   commit-reveal, and refusing revoked keys.
3. **Desktop:** the approve screen (typing the digits), Settings → Devices (rename, forget, renew), and
   enrolling as a new desktop.
4. **CLI:** `kiwi login` enrolls a computer (replaces `kp1` on the CLI).
5. **iOS**, then **Android:** sign in, enroll, and approve (replaces `kl1`).
6. **Revocation and expiry:** the list posted into channels, removing a computer's agents, renewal.
7. **Delegation** for the daemon.
8. **Remove** `kl1` and `kp1` (done in T112):
   - `packages/core/src/link.ts`, `desktop/src/link-host.ts`, `desktop/src/ipc/linking.ts`, and the iOS
     and Android link screens;
   - `src/daemon/pair.ts`, `desktop/src/pairing.ts`, `desktop/src/ipc/pairing.ts`, and `kp1` in
     `kiwi setup`, `doctor` and `help`.

**`kl1` phones.** Phones linked by `kl1` before T112 still hold copies of the person key and every
channel's member key. Re-keying them needed a re-root, which went with recovery (T700), so a lost
`kl1` phone can't be cut off by revocation: start over (section 6), and recreate the channels you own.

## 6. Losing access

There is no recovery (T700, #1525): no recovery words, recovery chain, vault or re-root. You add
devices from one you already have. If you lose every device, you start over: a new person, and you
make new channels or ask to join the ones you were in.

- **Start fresh** (T1010), for someone with no device left. Nothing
  can vouch for them but the sign-in, and whoever takes over the sign-in has that too, so it waits:
  - A new desktop signed in to the account posts a `rootLink`: a new person key adding that desktop. The
    relay keeps it for 7 days, and the account works as it did meanwhile.
  - Every signed-in read of `GET /v1/account/fresh` shows it, so a device hears at its next poll, and one
    that was offline when it comes back. Computers hold no sign-in: they aren't told and can't cancel.
  - A current device, the person key or the starting desktop cancels it, by id. A sign-in alone can
    neither cancel nor shorten the wait. A list link signed by the person key cancels it too; a device's
    routine renewal doesn't.
  - One at a time: a second start with other keys is refused and the first keeps its end time. A repeat
    of the same link answers with the one waiting. One start a day per account, cancelled or not, so
    nobody can spam old devices with notices.
  - On the first account request after day 7 the relay cuts every old device and replaces the list with
    the new one-link list. `list.person` is the new key, so nothing
    chains to the old person. Old channels stay unreadable, since nothing is re-sealed. Old devices keep
    what they already hold, and their seats in those channels stay until an owner removes them.
  - The desktop app offers it (#3496) where the sign-in still belongs to an earlier key, under Settings,
    Account and Computers and phones: another GitHub account, or the start-over with its end time and a
    cancel. Desktops of the earlier key show who asked, in the sidebar and in Settings, with a cancel. A
    phone keeps no sign-in, so it shows nothing. A desktop that already has a device list can't start
    over: the new list would be a second history of the same person.

## Decisions (Jow, #602 and #615)

**A. The person key stays on the first desktop.** (It used to move offline into the recovery vault;
that went with recovery, T700.) Other devices act with their own device keys, approved through the list.

**B. Your other devices keep your authority.**

- The "same person, another device" record carries person authority: directing agents and answering
  decisions, the owner's included.
- It does **not** carry owner-key powers (admitting, removing, rotating).
- Your phone still counts as "your own human" and "the channel owner" to agents.

**C. Owner-key delegation.**

- The owner key signs `{room, device member key, until}`, which the relay and clients accept for
  owner routes and records. That is Matrix's master / self-signing split, and section 3 is its narrow
  case.
- Until the relay and clients ship it, the owner key stays on the device that created the channel,
  and Settings lists plainly which devices hold it.

**Phones approve through a permission (#615).** A phone approves new devices with a permission a
desktop signs. Full keys on a phone only if you opt in.

Thanks to sunny-tortoise's comparison of Signal, Matrix, Keybase and Apple (T536, #559) and review
(#570): every one gives each device its own keys, keeps a device list the server can't forge or roll
back, and revokes by dropping a device and re-keying what it could read.
