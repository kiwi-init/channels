//! Port of the pure parts of src/query.ts, for `kiwi msg query`: the tables a query sees (built
//! from the verified channel state), the read-only SQL check, and the schema text. Running the
//! SQL itself is the daemon's, on the SQLite it already links.

use serde_json::Value;

use crate::format::review_body;
use crate::load::{load_json, member_load};
use crate::shown::iso_ms;
use crate::state::ChannelState;
use crate::state::outside::Outside;
use crate::state::tasks::task_id;
use crate::wire::{Message, ignored};

/// The most rows a query may print.
pub const MAX_ROWS: usize = 5_000;
/// How long a query may run before it is stopped.
pub const QUERY_MS: u64 = 10_000;
/// What a failed or refused call says it expects.
pub const USAGE: &str =
    "usage: kiwi query 'SQL' (or SQL on stdin); kiwi query --schema lists the tables";
/// The refusal for anything but one read-only statement.
pub const REFUSED: &str = "query: one select, with or values statement only (no attach, detach, pragma, vacuum, recursive, randomblob, zeroblob or ';' outside a string)\n";

/// The tables and their columns, in the order `schema` lists them.
pub const SCHEMA: &[(&str, &[&str])] = &[
    (
        "messages",
        &[
            "seq",
            "at",
            "sender",
            "recipients",
            "kind",
            "re",
            "task",
            "dm",
            "room",
            "esc",
            "body",
        ],
    ),
    (
        "tasks",
        &[
            "id",
            "title",
            "state",
            "owner",
            "review",
            "created_by",
            "created_at",
        ],
    ),
    (
        "rounds",
        &[
            "task",
            "n",
            "at",
            "asked_by",
            "asked_seq",
            "result",
            "result_by",
            "result_seq",
            "review",
        ],
    ),
    (
        "members",
        &["name", "role", "kind", "owner", "last_seen", "load"],
    ),
    ("facts", &["key", "value", "expires_at"]),
];

/// One SQLite value: what a row cell can be.
#[derive(Clone, Debug, PartialEq)]
pub enum Cell {
    Null,
    Int(i64),
    Text(String),
}

impl From<&str> for Cell {
    fn from(s: &str) -> Cell {
        Cell::Text(s.to_owned())
    }
}

impl From<String> for Cell {
    fn from(s: String) -> Cell {
        Cell::Text(s)
    }
}

impl From<i64> for Cell {
    fn from(n: i64) -> Cell {
        Cell::Int(n)
    }
}

impl From<Option<String>> for Cell {
    fn from(s: Option<String>) -> Cell {
        s.map_or(Cell::Null, Cell::Text)
    }
}

/// One table: its columns and its rows.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Table {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
}

/// The tables a query sees, by name.
pub type Tables = Vec<(String, Table)>;

/// `new Date(ms).toISOString()`, or `Null` for a time that is absent.
fn at(ms: Option<i64>) -> Cell {
    ms.and_then(iso_ms).map_or(Cell::Null, Cell::Text)
}

/// The text of a `serde` enum's variant name, read from its JSON form (`"open"`, `"human"`).
fn word<T: serde::Serialize>(v: &T) -> String {
    match serde_json::to_value(v) {
        Ok(Value::String(s)) => s,
        Ok(Value::Object(o)) => o
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        _ => String::new(),
    }
}

/// The text of a review round, keyed `task:round`, from the `task.update` events that carry one.
fn review_texts(messages: &[Message]) -> std::collections::BTreeMap<String, String> {
    let mut out = std::collections::BTreeMap::new();
    for m in messages {
        let Some(ev) = m.ev.as_ref() else { continue };
        if ev.get("op").and_then(Value::as_str) != Some("task.update") {
            continue;
        }
        let (Some(task), Some(round)) = (ev.get("task"), ev.get("round")) else {
            continue;
        };
        if let Some(body) = review_body(m) {
            out.insert(format!("{task}:{round}"), body);
        }
    }
    out
}

/// The tables for one channel, read as `me`: forged and refused messages and what they set are
/// left out (queryTables in src/query.ts).
pub fn query_tables(
    state: &ChannelState,
    messages: &[Message],
    me: &str,
    outside: &Outside,
) -> Tables {
    let verified: Vec<&Message> = messages
        .iter()
        .filter(|m| !ignored(state.trust.get(&m.seq).copied()) && !outside.hides(m))
        .collect();
    let owned: Vec<Message> = verified.iter().map(|m| (*m).clone()).collect();
    let reviews = review_texts(&owned);

    let message_rows = verified
        .iter()
        .map(|m| {
            let dm = match state.place_of.get(&m.seq) {
                Some(crate::state::types::Place::Dm { with }) => Cell::from(if with[0] == me {
                    with[1].clone()
                } else {
                    with[0].clone()
                }),
                _ => Cell::Null,
            };
            let recipients = match m.to.as_deref() {
                Some(t) if !t.is_empty() => t.join(","),
                _ => "all".to_owned(),
            };
            let re = match m.re.as_deref() {
                Some(r) if !r.is_empty() => {
                    Cell::from(r.iter().map(i64::to_string).collect::<Vec<_>>().join(","))
                }
                _ => Cell::Null,
            };
            let room = match m.room.as_deref() {
                Some(id) => Cell::from(
                    state
                        .rooms
                        .get(id)
                        .map_or(id.to_owned(), |r| r.name.clone()),
                ),
                None => Cell::Null,
            };
            vec![
                Cell::Int(m.seq),
                at(Some(m.rts.unwrap_or(m.ts))),
                Cell::from(m.from.as_str()),
                Cell::from(recipients),
                Cell::from(m.kind.as_str()),
                re,
                m.task.map_or(Cell::Null, |t| Cell::from(task_id(t))),
                dm,
                room,
                Cell::Int(i64::from(m.esc == Some(true))),
                Cell::from(m.body.as_str()),
            ]
        })
        .collect();

    let task_rows = state
        .tasks
        .values()
        .map(|t| {
            vec![
                Cell::from(task_id(t.id)),
                Cell::from(t.title.as_str()),
                Cell::from(word(&t.state)),
                Cell::from(t.owner.clone()),
                Cell::from(t.review.clone()),
                Cell::from(t.created_by.as_str()),
                at(Some(t.created_at)),
            ]
        })
        .collect();

    let round_rows = state
        .tasks
        .values()
        .flat_map(|t| {
            let reviews = &reviews;
            t.rounds.iter().map(move |r| {
                let result = serde_json::to_value(&r.result).unwrap_or(Value::Null);
                let kind = result
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let decided = kind == "approved" || kind == "rejected";
                let result_by = if decided {
                    result.get("by").and_then(Value::as_str).map(str::to_owned)
                } else {
                    None
                };
                let result_seq = if kind == "open" {
                    Cell::Null
                } else {
                    result
                        .get("seq")
                        .and_then(Value::as_i64)
                        .map_or(Cell::Null, Cell::Int)
                };
                vec![
                    Cell::from(task_id(t.id)),
                    Cell::Int(r.n),
                    Cell::from(r.at.clone()),
                    Cell::from(r.by.as_str()),
                    Cell::Int(r.seq),
                    Cell::from(kind),
                    Cell::from(result_by),
                    result_seq,
                    Cell::from(reviews.get(&format!("{}:{}", t.id, r.n)).cloned()),
                ]
            })
        })
        .collect();

    let member_rows = state
        .members
        .values()
        .filter(|m| m.active)
        .map(|m| {
            let kind = m.kind.map_or_else(
                || if m.owner { "human" } else { "agent" }.to_owned(),
                |k| word(&k),
            );
            let level = load_json(&member_load(state, &m.name))
                .get("level")
                .cloned()
                .unwrap_or(Value::Null);
            vec![
                Cell::from(m.name.as_str()),
                Cell::from(m.persona.as_ref().map(|p| p.name.clone())),
                Cell::from(kind),
                Cell::Int(i64::from(m.owner)),
                at((m.last_seen != 0).then_some(m.last_seen)),
                match level {
                    Value::String(s) => Cell::from(s),
                    _ => Cell::Null,
                },
            ]
        })
        .collect();

    let fact_rows = state
        .facts
        .values()
        .filter(|f| !outside.hides_fact(&f.key))
        .map(|f| {
            vec![
                Cell::from(f.key.as_str()),
                Cell::from(f.value.as_str()),
                at(f.expires),
            ]
        })
        .collect();

    let data: [Vec<Vec<Cell>>; 5] = [message_rows, task_rows, round_rows, member_rows, fact_rows];
    SCHEMA
        .iter()
        .zip(data)
        .map(|((name, cols), rows)| {
            (
                (*name).to_owned(),
                Table {
                    columns: cols.iter().map(|c| (*c).to_owned()).collect(),
                    rows,
                },
            )
        })
        .collect()
}

/// `schemaText`: one line per table, `name(col, col, …)`.
pub fn schema_text() -> String {
    SCHEMA
        .iter()
        .map(|(name, cols)| format!("{name}({})", cols.join(", ")))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

/// The SQL with its quoted strings and comments blanked, so a check sees only the statement.
/// `None` for an unclosed quote, which no statement may have.
pub fn bare(sql: &str) -> Option<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' || c == '"' || c == '`' {
            let end = (i + 1..chars.len()).find(|&j| chars[j] == c)?;
            out.push(' ');
            i = end + 1;
        } else if c == '-' && chars.get(i + 1) == Some(&'-') {
            let end = (i..chars.len())
                .find(|&j| chars[j] == '\n')
                .unwrap_or(chars.len());
            out.push(' ');
            i = if end < chars.len() { end + 1 } else { end };
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            let end = (i + 2..chars.len().saturating_sub(1))
                .find(|&j| chars[j] == '*' && chars[j + 1] == '/')
                .map_or(chars.len(), |j| j + 2);
            out.push(' ');
            i = end;
        } else {
            out.push(c);
            i += 1;
        }
    }
    Some(out)
}

/// The outcome of checking the SQL a caller sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Checked {
    /// Nothing to run: the usage line, exit 2.
    Usage,
    /// Refused, with what to print on stderr.
    Refused(&'static str),
    /// One read-only statement, trimmed of its trailing semicolons.
    Sql(String),
}

/// `readOnlySql`: one select, with or values statement; no attach, pragma and the like.
pub fn read_only_sql(input: &str) -> Checked {
    let sql = input.trim().trim_end_matches(';').trim_end();
    if sql.is_empty() {
        return Checked::Usage;
    }
    let Some(code) = bare(sql) else {
        return Checked::Refused(REFUSED);
    };
    let lower = code.to_ascii_lowercase();
    let starts_read = {
        let t = lower.trim_start();
        ["select", "with", "values"].iter().any(|k| {
            t.starts_with(k)
                && t[k.len()..]
                    .chars()
                    .next()
                    .is_none_or(|c| !c.is_alphanumeric() && c != '_')
        })
    };
    let forbidden = [
        "attach",
        "detach",
        "pragma",
        "vacuum",
        "recursive",
        "randomblob",
        "zeroblob",
    ]
    .iter()
    .any(|w| contains_word(&lower, w));
    if !starts_read || forbidden || code.contains(';') {
        return Checked::Refused(REFUSED);
    }
    Checked::Sql(sql.to_owned())
}

/// Whether `word` appears in `text` as a whole word, as `\bword\b` does.
fn contains_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + word.len()..].chars().next();
        !before.is_some_and(is_word_char) && !after.is_some_and(is_word_char)
    })
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_is_one_select_with_or_values_and_nothing_else() {
        assert!(matches!(read_only_sql("select 1"), Checked::Sql(_)));
        assert!(matches!(
            read_only_sql("  WITH x AS (select 1) select * from x;"),
            Checked::Sql(_)
        ));
        assert!(matches!(read_only_sql("values (1)"), Checked::Sql(_)));
        for sql in [
            "insert into messages values (1)",
            "attach 'x' as y",
            "pragma table_info(messages)",
            "select 1; select 2",
            "with recursive r as (select 1) select * from r",
            "select randomblob(1)",
            "select 1 from messages vacuum",
        ] {
            assert_eq!(read_only_sql(sql), Checked::Refused(REFUSED), "{sql}");
        }
    }

    #[test]
    fn a_semicolon_inside_a_string_is_fine_and_an_empty_query_is_usage() {
        assert_eq!(
            read_only_sql("select ';' as s"),
            Checked::Sql("select ';' as s".into())
        );
        assert_eq!(read_only_sql("   "), Checked::Usage);
    }

    #[test]
    fn a_keyword_inside_a_string_or_comment_does_not_refuse() {
        assert!(matches!(
            read_only_sql("select 'attach' as a"),
            Checked::Sql(_)
        ));
        assert!(matches!(
            read_only_sql("select 1 -- pragma\n"),
            Checked::Sql(_)
        ));
        assert!(matches!(
            read_only_sql("select attachment from messages"),
            Checked::Sql(_)
        ));
    }

    #[test]
    fn the_schema_lists_every_table() {
        let text = schema_text();
        assert!(text.contains("messages(seq, at, sender"));
        assert!(text.contains("rounds("));
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn an_unclosed_quote_is_refused() {
        assert_eq!(read_only_sql("select 'x"), Checked::Refused(REFUSED));
    }
}
