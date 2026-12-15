//! Printing: colour on a terminal, plain text when piped, JSON with --json.

use serde_json::{Map, Value};
use std::io::{IsTerminal, Write};

#[derive(Clone, Copy, Debug)]
pub struct Style {
    pub color: bool,
    pub tty: bool,
}

impl Style {
    pub fn detect(no_color: bool) -> Style {
        let tty = std::io::stdout().is_terminal();
        let forced = std::env::var("CLICOLOR_FORCE").is_ok_and(|v| v != "0");
        let off = no_color
            || std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty())
            || std::env::var("TERM").is_ok_and(|t| t == "dumb");
        Style {
            color: forced || (tty && !off),
            tty,
        }
    }

    pub fn stderr(no_color: bool) -> Style {
        let tty = std::io::stderr().is_terminal();
        let off = no_color || std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
        Style {
            color: tty && !off,
            tty,
        }
    }

    fn paint(&self, code: &str, s: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{s}\x1b[0m")
        } else {
            s.to_string()
        }
    }
    pub fn bold(&self, s: &str) -> String {
        self.paint("1", s)
    }
    pub fn dim(&self, s: &str) -> String {
        self.paint("2", s)
    }
    pub fn red(&self, s: &str) -> String {
        self.paint("31", s)
    }
    /// The brand rose (#ff8fa3), on terminals that take 24-bit colour.
    pub fn rose(&self, s: &str) -> String {
        self.paint("38;2;255;143;163", s)
    }
    pub fn cyan(&self, s: &str) -> String {
        self.paint("36", s)
    }
    pub fn magenta(&self, s: &str) -> String {
        self.paint("35", s)
    }
}

/// An error line, and the command that fixes it.
pub fn error(style: Style, line: &str, fix: Option<&str>) {
    let mut e = std::io::stderr().lock();
    let _ = writeln!(e, "{} {line}", style.red(&style.bold("channels:")));
    if let Some(fix) = fix {
        let _ = writeln!(e, "  {} {}", style.dim("fix:"), style.bold(fix));
    }
}

/// A word with its colour: #channel, T7, @name, #12. Everything else as is.
fn word(style: Style, w: &str) -> String {
    let core = w.trim_end_matches([',', '.', ':', ';', ')']);
    let tail = &w[core.len()..];
    let painted = if let Some(rest) = core.strip_prefix('#') {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            style.dim(core)
        } else if !rest.is_empty() {
            style.rose(&style.bold(core))
        } else {
            return w.to_string();
        }
    } else if core.len() > 1
        && core.starts_with('T')
        && core[1..].bytes().all(|b| b.is_ascii_digit())
    {
        style.cyan(core)
    } else if core.len() > 1 && core.starts_with('@') {
        style.magenta(core)
    } else {
        return w.to_string();
    };
    format!("{painted}{tail}")
}

/// The daemon's plain text, coloured for a terminal.
pub fn paint_text(style: Style, text: &str) -> String {
    if !style.color {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len() + 64);
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let mut first = true;
        for piece in line.split(' ') {
            if !first {
                out.push(' ');
            }
            first = false;
            out.push_str(&word(style, piece));
        }
    }
    out
}

/// A value with no text: tables for lists of rows, aligned pairs for objects.
pub fn render(style: Style, v: &Value) -> String {
    match v {
        Value::Array(rows) if rows.iter().all(Value::is_object) && !rows.is_empty() => {
            table(style, rows)
        }
        Value::Array(items) => items.iter().map(cell).collect::<Vec<_>>().join("\n"),
        Value::Object(m) => pairs(style, m),
        Value::Null => String::new(),
        other => cell(other),
    }
}

fn cell(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "-".into(),
        Value::Array(a) => a.iter().map(cell).collect::<Vec<_>>().join(", "),
        other => other.to_string(),
    }
}

fn width(s: &str) -> usize {
    s.chars().count()
}

fn table(style: Style, rows: &[Value]) -> String {
    let mut cols: Vec<String> = Vec::new();
    for r in rows {
        for k in r.as_object().into_iter().flat_map(|m| m.keys()) {
            if !cols.contains(k) {
                cols.push(k.clone());
            }
        }
    }
    let cells: Vec<Vec<String>> = rows
        .iter()
        .map(|r| {
            cols.iter()
                .map(|c| r.get(c).map(cell).unwrap_or_default())
                .collect()
        })
        .collect();
    let widths: Vec<usize> = cols
        .iter()
        .enumerate()
        .map(|(i, c)| {
            cells
                .iter()
                .map(|r| width(&r[i]))
                .chain([width(c)])
                .max()
                .unwrap_or(0)
        })
        .collect();
    let mut out = String::new();
    let line = |vals: &[String], head: bool, out: &mut String| {
        let last = vals.len().saturating_sub(1);
        for (i, v) in vals.iter().enumerate() {
            let pad = if i == last {
                0
            } else {
                widths[i] - width(v) + 2
            };
            let shown = if head {
                style.dim(&v.to_uppercase())
            } else if i == 0 {
                style.bold(v)
            } else {
                paint_text(style, v)
            };
            out.push_str(&shown);
            out.push_str(&" ".repeat(pad));
        }
        out.push('\n');
    };
    line(&cols, true, &mut out);
    for r in &cells {
        line(r, false, &mut out);
    }
    out.pop();
    out
}

fn pairs(style: Style, m: &Map<String, Value>) -> String {
    let w = m.keys().map(|k| width(k)).max().unwrap_or(0);
    m.iter()
        .map(|(k, v)| {
            format!(
                "{}{}  {}",
                style.dim(k),
                " ".repeat(w - width(k)),
                paint_text(style, &cell(v))
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// JSON for scripts: one line when piped, indented on a terminal.
pub fn json(style: Style, v: &Value) -> String {
    if style.tty {
        serde_json::to_string_pretty(v)
    } else {
        serde_json::to_string(v)
    }
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PLAIN: Style = Style {
        color: false,
        tty: false,
    };
    const COLOR: Style = Style {
        color: true,
        tty: true,
    };

    #[test]
    fn piped_text_is_untouched() {
        assert_eq!(paint_text(PLAIN, "#ch T7 @bob #12"), "#ch T7 @bob #12");
    }

    #[test]
    fn terminal_text_is_coloured() {
        let s = paint_text(COLOR, "T7, @bob");
        assert!(s.contains("\x1b[36mT7\x1b[0m,"));
        assert!(s.contains("\x1b[35m@bob"));
        assert_eq!(paint_text(COLOR, "plain words"), "plain words");
    }

    #[test]
    fn tables_align() {
        let t = render(
            PLAIN,
            &json!([{"name":"quick-wren","state":"working"},{"name":"otter","state":"idle"}]),
        );
        assert_eq!(
            t,
            "NAME        STATE\nquick-wren  working\notter       idle"
        );
    }

    #[test]
    fn objects_as_pairs() {
        assert_eq!(
            render(PLAIN, &json!({"a":1,"long":"x"})),
            "a     1\nlong  x"
        );
    }
}
