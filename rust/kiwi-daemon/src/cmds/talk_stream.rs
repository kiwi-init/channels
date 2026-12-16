//! The talk group's streaming paths (listen tail, `--once`, `--webhook`; the `-w`
//! dashboard). See [`super::stream`].

use super::Out;
use super::stream::Frames;
use crate::Shared;
use kiwi_ipc::CmdParams;
use std::sync::Arc;

/// Which talk paths stream.
pub fn streams(_c: &CmdParams) -> bool {
    false
}

pub async fn cmd(_shared: &Arc<Shared>, _f: &Frames, _c: &CmdParams) -> Option<Out> {
    None
}
