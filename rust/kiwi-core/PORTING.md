# Porting TypeScript core to kiwi-core

kiwi-core is a faithful port of `packages/core/src` (the pure parts). Behaviour must match the
TypeScript exactly; parity is proved with vectors, not assumed.

## Rules

- One Rust module per TS file, same name in snake_case: `state/landing-steps.ts` becomes
  `src/state/landing_steps.rs`. Each module starts with `//! Port of packages/core/src/<path>.`
- Same function names in snake_case, same order of checks, same edge cases. Don't "improve" a
  rule while porting; if a TS rule looks wrong, port it and note it in a comment.
- No I/O, no clock reads, no randomness. Time is `i64` Unix milliseconds passed in.
- Numbers: sequence numbers, timestamps and counts are `i64`.
- Maps and sets: a TS `Map` is `serde_util::OMap<K, V>` (insertion order, JSON as entries); a
  TS `Set` is `serde_util::OSet<T>`. `map.delete(k)` is `OMap::delete` (keeps order); a
  delete-then-set that moves a key to the end is `OMap::reinsert`. Plain `Record<string, T>` is
  `indexmap::IndexMap<String, T>` (JSON object).
- Optional fields: `field?: T` is `Option<T>` with `skip_serializing_if = "Option::is_none"`;
  `field?: true` is `bool` with `skip_serializing_if = "is_false"`; `field?: T | null` is
  `Option<Option<T>>` with `state::types::double_option`.
- Text: use `crate::js` for `trim`, `\s`, `.length` (UTF-16 units) and `slice`, so limits
  measure text the way JavaScript does. `localeCompare` on ASCII ids is byte order.
- Types: `state/types.rs` holds ChannelState and every record the fold keeps. Wire types come
  from `wire.rs`; the fold reads `wire::Message` (raw `ev`), converted from kiwi-proto's typed
  `Message` with `TryFrom`.
- Errors and refusals: where TS returns a `string` reason or `null`, return `Option<String>`.

## Tests

- Port the unit tests from `test/*.test.ts` that exercise the module's pure functions, as
  `#[cfg(test)] mod tests` in the module, with the TS test names as comments or fn names.
- Where a function has many inputs (text rules, time math, the fold), add a bun script under
  `vectors/` that runs the TS function over fixtures and writes JSON, and a test in `tests/`
  that reads it and must match every case. Keep committed vectors small (under ~1 MB each).
- Before a PR: `cargo fmt --all`, `cargo clippy --workspace --all-targets --locked -- -D warnings`,
  `cargo test --workspace --locked` from `rust/`. MSRV is 1.85: no let-chains.
