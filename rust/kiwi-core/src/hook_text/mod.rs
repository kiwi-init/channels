//! The pure text and budget parts of the Claude Code hook answers (src/hooks/answer.ts:
//! session start, prompt, stop) and the lines they carry, one sub-module per TS file. The
//! daemon writes the I/O shell around them: sessions, marker files, listener checks, clocks.
//!
//! - `answer`: src/hooks/answer.ts
//! - `context_line`: src/hooks/context-line.ts
//! - `checkpoint_ask`: src/hooks/checkpoint-ask.ts
//! - `persona_line`: src/hooks/persona-line.ts
//! - `reach`: src/hooks/reach.ts
//! - `docs`: `docWakeLine` from src/agent/docs.ts
//!
//! The brief itself (src/brief.ts `briefText` and `COMMANDS`) is `crate::agent_brief`.

pub mod answer;
pub mod checkpoint_ask;
pub mod context_line;
pub mod docs;
pub mod persona_line;
pub mod reach;
