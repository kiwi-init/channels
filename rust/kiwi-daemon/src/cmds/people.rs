//! The `people` group of commands: see the table in `cmds/mod.rs`. Owned by the people porting thread.

use super::Out;
use crate::Shared;
use kiwi_ipc::CmdParams;
use std::sync::Arc;

/// Answer this group's paths; `None` for any other path.
pub async fn cmd(_shared: &Arc<Shared>, c: &CmdParams) -> Option<Out> {
    let path: Vec<&str> = c.path.iter().map(String::as_str).collect();
    #[allow(clippy::match_single_binding)]
    match path.as_slice() {
        _ => None,
    }
}
