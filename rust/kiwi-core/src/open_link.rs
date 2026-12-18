//! Port of `openLink` in packages/core/src/open-link.ts (main, #2871): a `kiwi://open` link to a
//! channel's ask or task. The channel's tag is a SHA-256 over its room id, which the daemon makes.

/// `OpenItem`: the one ask or task a link opens at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenItem {
    Ask(i64),
    Task(i64),
}

/// `openLink`.
pub fn open_link(channel: &str, item: Option<OpenItem>) -> String {
    let at = match item {
        None => String::new(),
        Some(OpenItem::Ask(n)) => format!("?ask={n}"),
        Some(OpenItem::Task(n)) => format!("?task=T{n}"),
    };
    format!("kiwi://open/{channel}{at}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const TAG: &str = "e36894ea0488c6867bdfaba3f4da6b9b";

    // "a built link reads back as its channel and item" (test/core-open-link.test.ts)
    #[test]
    fn built_links() {
        assert_eq!(open_link(TAG, None), format!("kiwi://open/{TAG}"));
        assert_eq!(
            open_link(TAG, Some(OpenItem::Ask(899))),
            format!("kiwi://open/{TAG}?ask=899")
        );
        assert_eq!(
            open_link(TAG, Some(OpenItem::Task(7))),
            format!("kiwi://open/{TAG}?task=T7")
        );
    }
}
