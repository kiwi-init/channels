//! A small backtracking matcher with JavaScript's regular expression semantics, for the
//! ported rules that lean on what Rust's regex engines don't have or read differently:
//! lookbehind, lookahead, backreferences, and JavaScript's own `\s`, `\w`, `\b` and case
//! folding.
//!
//! It matches over UTF-16 code units, as a JavaScript `RegExp` without the `u` flag does, so
//! counts like `{20}` and a negated class see an astral character as two units, as there.
//! It reads the subset of the syntax the ported patterns use: alternation, groups (capturing,
//! `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`), classes with ranges and the `\s \S \w \W \d \D`
//! escapes, `\b \B`, backreferences `\1`-`\9`, `^ $ .`, and greedy or lazy `* + ? {n,m}`;
//! flags `i` and `m`. Case-insensitive matching follows JavaScript's non-Unicode
//! canonicalization, which for the ASCII patterns here means an ASCII letter matches its other
//! case and nothing else (not `ſ`, not the Kelvin sign).
//!
//! Two limits the ported patterns never reach: a lookaround holds no capturing group, and a
//! repeated group can't match the empty string. Patterns are fixed strings in this crate; one
//! it can't read is a bug, so `new` panics on it (the unit tests build every pattern).
//!
//! The pattern compiles to a small program run with an explicit backtracking stack (no
//! recursion per character or per pass of a repeat), so long input can't overflow the stack.
//! Like JavaScript's engine it backtracks, and it tries alternatives in the same order, so
//! groups capture what JavaScript's do.

#[derive(Debug)]
enum Item {
    Range(u16, u16),
    Space(bool),
    Word(bool),
    Digit(bool),
}

#[derive(Debug)]
enum Node {
    Empty,
    Char(u16),
    Class {
        neg: bool,
        items: Vec<Item>,
    },
    Any,
    Start,
    End,
    WordBoundary(bool),
    Seq(Vec<Node>),
    Alt(Vec<Node>),
    Group(Box<Node>, Option<usize>),
    Look {
        node: Box<Node>,
        ahead: bool,
        neg: bool,
        min: usize,
        max: Option<usize>,
    },
    Repeat {
        node: Box<Node>,
        min: usize,
        max: Option<usize>,
        greedy: bool,
        groups: (usize, usize),
    },
    Backref(usize),
}

/// A compiled pattern.
#[derive(Debug)]
pub struct Regex {
    prog: Vec<Inst>,
    first: First,
    groups: usize,
    icase: bool,
    multiline: bool,
}

/// One match: `caps[0]` is the whole match, `caps[n]` group `n` (None when it took no part),
/// as UTF-16 offsets.
pub type Caps = Vec<Option<(usize, usize)>>;

/// JavaScript's `\s`, over UTF-16 code units (every space character is in the BMP).
pub fn is_space_unit(c: u16) -> bool {
    char::from_u32(u32::from(c)).is_some_and(crate::js::is_space)
}

fn is_word_unit(c: u16) -> bool {
    c < 128 && ((c as u8).is_ascii_alphanumeric() || c == u16::from(b'_'))
}

fn is_line_terminator(c: u16) -> bool {
    matches!(c, 0x0a | 0x0d | 0x2028 | 0x2029)
}

fn other_case(c: u16) -> Option<u16> {
    if c >= 128 {
        return None;
    }
    let b = c as u8;
    if b.is_ascii_lowercase() {
        Some(u16::from(b.to_ascii_uppercase()))
    } else if b.is_ascii_uppercase() {
        Some(u16::from(b.to_ascii_lowercase()))
    } else {
        None
    }
}

struct Parser<'p> {
    p: Vec<u16>,
    at: usize,
    groups: usize,
    src: &'p str,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u16> {
        self.p.get(self.at).copied()
    }

    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(c as u16) {
            self.at += 1;
            true
        } else {
            false
        }
    }

    fn fail(&self, why: &str) -> ! {
        panic!("js_regex: {why} at {} in {:?}", self.at, self.src)
    }

    fn alternation(&mut self) -> Node {
        let mut alts = vec![self.sequence()];
        while self.eat('|') {
            alts.push(self.sequence());
        }
        if alts.len() == 1 {
            alts.pop().unwrap_or(Node::Empty)
        } else {
            Node::Alt(alts)
        }
    }

    fn sequence(&mut self) -> Node {
        let mut items = Vec::new();
        while let Some(c) = self.peek() {
            if c == u16::from(b'|') || c == u16::from(b')') {
                break;
            }
            let before = self.groups;
            let atom = self.atom();
            let atom = self.quantified(atom, before);
            items.push(atom);
        }
        Node::Seq(items)
    }

    fn number(&mut self) -> Option<usize> {
        let start = self.at;
        let mut n: usize = 0;
        while let Some(c) = self.peek().filter(|c| (0x30..=0x39).contains(c)) {
            n = n.saturating_mul(10).saturating_add(usize::from(c - 0x30));
            self.at += 1;
        }
        (self.at > start).then_some(n)
    }

    /// `{n}`, `{n,}` or `{n,m}`; a `{` that isn't one is a literal (Annex B).
    fn braces(&mut self) -> Option<(usize, Option<usize>)> {
        let start = self.at;
        if !self.eat('{') {
            return None;
        }
        let Some(lo) = self.number() else {
            self.at = start;
            return None;
        };
        let hi = if self.eat(',') {
            self.number()
        } else {
            Some(lo)
        };
        if !self.eat('}') {
            self.at = start;
            return None;
        }
        Some((lo, hi))
    }

    fn quantified(&mut self, atom: Node, before: usize) -> Node {
        let (min, max) = match self.peek().map(|c| c as u8 as char) {
            Some('*') => {
                self.at += 1;
                (0, None)
            }
            Some('+') => {
                self.at += 1;
                (1, None)
            }
            Some('?') => {
                self.at += 1;
                (0, Some(1))
            }
            Some('{') => match self.braces() {
                Some(q) => q,
                None => return atom,
            },
            _ => return atom,
        };
        let greedy = !self.eat('?');
        Node::Repeat {
            node: Box::new(atom),
            min,
            max,
            greedy,
            groups: (before + 1, self.groups + 1),
        }
    }

    fn atom(&mut self) -> Node {
        let c = self.peek().unwrap_or(0);
        self.at += 1;
        match c as u8 as char {
            '(' if c < 128 => {
                let node = if self.eat('?') {
                    if self.eat(':') {
                        Node::Group(Box::new(self.alternation()), None)
                    } else if self.eat('=') || self.eat('!') {
                        let neg = self.p[self.at - 1] == u16::from(b'!');
                        self.look(true, neg)
                    } else if self.eat('<') && (self.eat('=') || self.eat('!')) {
                        let neg = self.p[self.at - 1] == u16::from(b'!');
                        self.look(false, neg)
                    } else {
                        self.fail("unknown group")
                    }
                } else {
                    self.groups += 1;
                    let n = self.groups;
                    Node::Group(Box::new(self.alternation()), Some(n))
                };
                if !self.eat(')') {
                    self.fail("unclosed group");
                }
                node
            }
            '[' if c < 128 => self.class(),
            '^' if c < 128 => Node::Start,
            '$' if c < 128 => Node::End,
            '.' if c < 128 => Node::Any,
            '\\' if c < 128 => self.escape(false),
            '*' | '+' | '?' if c < 128 => self.fail("nothing to repeat"),
            _ => Node::Char(c),
        }
    }

    fn look(&mut self, ahead: bool, neg: bool) -> Node {
        let before = self.groups;
        let node = self.alternation();
        if self.groups != before {
            self.fail("a group inside a lookaround");
        }
        let (min, max) = width(&node);
        Node::Look {
            node: Box::new(node),
            ahead,
            neg,
            min,
            max,
        }
    }

    fn hex(&mut self, n: usize) -> Option<u16> {
        let digits = self.p.get(self.at..self.at + n)?;
        let s: String = digits.iter().map(|&d| d as u8 as char).collect();
        let v = u16::from_str_radix(&s, 16).ok()?;
        self.at += n;
        Some(v)
    }

    /// After a backslash. In a class, `\b` is a backspace and there are no backreferences.
    fn escape(&mut self, in_class: bool) -> Node {
        let c = self
            .peek()
            .unwrap_or_else(|| self.fail("trailing backslash"));
        self.at += 1;
        let ch = if c < 128 { c as u8 as char } else { '\0' };
        let item = |i: Item| Node::Class {
            neg: false,
            items: vec![i],
        };
        match ch {
            'd' => item(Item::Digit(true)),
            'D' => item(Item::Digit(false)),
            'w' => item(Item::Word(true)),
            'W' => item(Item::Word(false)),
            's' => item(Item::Space(true)),
            'S' => item(Item::Space(false)),
            'b' if in_class => Node::Char(8),
            'b' => Node::WordBoundary(true),
            'B' if !in_class => Node::WordBoundary(false),
            '1'..='9' if !in_class => Node::Backref(usize::from(c - 0x30)),
            'n' => Node::Char(0x0a),
            'r' => Node::Char(0x0d),
            't' => Node::Char(0x09),
            'f' => Node::Char(0x0c),
            'v' => Node::Char(0x0b),
            '0' => Node::Char(0),
            'u' => Node::Char(self.hex(4).unwrap_or_else(|| self.fail("bad \\u"))),
            'x' => Node::Char(self.hex(2).unwrap_or_else(|| self.fail("bad \\x"))),
            _ => Node::Char(c),
        }
    }

    fn class(&mut self) -> Node {
        let neg = self.eat('^');
        let mut items = Vec::new();
        loop {
            let Some(c) = self.peek() else {
                self.fail("unclosed class")
            };
            if c == u16::from(b']') {
                self.at += 1;
                break;
            }
            let lo = self.class_atom();
            // A range needs a `-` that isn't last and two single characters (Annex B: else
            // the `-` is a literal).
            if let Item::Range(a, _) = lo {
                let dash = self.peek() == Some(u16::from(b'-'));
                let closes = self.p.get(self.at + 1) == Some(&u16::from(b']'));
                if dash && !closes && self.p.get(self.at + 1).is_some() {
                    let save = self.at;
                    self.at += 1;
                    match self.class_atom() {
                        Item::Range(b, _) => {
                            if b < a {
                                self.fail("range out of order");
                            }
                            items.push(Item::Range(a, b));
                            continue;
                        }
                        _ => self.at = save,
                    }
                }
            }
            items.push(lo);
        }
        Node::Class { neg, items }
    }

    fn class_atom(&mut self) -> Item {
        let c = self.peek().unwrap_or(0);
        self.at += 1;
        if c != u16::from(b'\\') {
            return Item::Range(c, c);
        }
        match self.escape(true) {
            Node::Char(c) => Item::Range(c, c),
            Node::Class { mut items, .. } => items.pop().unwrap_or(Item::Range(0, 0)),
            _ => self.fail("bad class escape"),
        }
    }
}

/// The fewest and most code units a node can match (None: no bound).
fn width(n: &Node) -> (usize, Option<usize>) {
    match n {
        Node::Empty | Node::Start | Node::End | Node::WordBoundary(_) | Node::Look { .. } => {
            (0, Some(0))
        }
        Node::Char(_) | Node::Class { .. } | Node::Any => (1, Some(1)),
        Node::Backref(_) => (0, None),
        Node::Group(n, _) => width(n),
        Node::Seq(ns) => ns.iter().map(width).fold((0, Some(0)), |(a, b), (c, d)| {
            (a + c, b.zip(d).map(|(b, d)| b + d))
        }),
        Node::Alt(ns) => {
            let ws: Vec<_> = ns.iter().map(width).collect();
            let lo = ws.iter().map(|w| w.0).min().unwrap_or(0);
            let hi = ws
                .iter()
                .try_fold(0, |m, w| w.1.map(|h| std::cmp::max(m, h)));
            (lo, hi)
        }
        Node::Repeat { node, min, max, .. } => {
            let (lo, hi) = width(node);
            (
                lo * min,
                hi.zip(*max)
                    .map(|(h, m)| h * m)
                    .or(if hi == Some(0) { Some(0) } else { None }),
            )
        }
    }
}

/// One code unit's test.
#[derive(Debug)]
enum One {
    Char(u16),
    Any,
    Class { neg: bool, items: Vec<Item> },
}

#[derive(Debug)]
enum Inst {
    One(One),
    /// A single-unit test repeated `min..=max` times, greedy or lazy.
    Many {
        one: One,
        min: usize,
        max: Option<usize>,
        greedy: bool,
    },
    /// Go on at the first; on failure, at the second.
    Split(usize, usize),
    Jmp(usize),
    /// Capture slot `2g` is group `g`'s start, `2g + 1` its end.
    Save(usize),
    /// Clear the slots of groups `a..b` (each pass of a repeated atom starts without them).
    Clear(usize, usize),
    Start,
    End,
    WordBoundary(bool),
    Look {
        prog: Vec<Inst>,
        ahead: bool,
        neg: bool,
        min: usize,
        max: Option<usize>,
    },
    Backref(usize),
    Match,
}

fn compile(n: Node, out: &mut Vec<Inst>) {
    match n {
        Node::Empty => {}
        Node::Char(c) => out.push(Inst::One(One::Char(c))),
        Node::Any => out.push(Inst::One(One::Any)),
        Node::Class { neg, items } => out.push(Inst::One(One::Class { neg, items })),
        Node::Start => out.push(Inst::Start),
        Node::End => out.push(Inst::End),
        Node::WordBoundary(yes) => out.push(Inst::WordBoundary(yes)),
        Node::Backref(g) => out.push(Inst::Backref(g)),
        Node::Seq(ns) => {
            for n in ns {
                compile(n, out);
            }
        }
        Node::Alt(ns) => {
            let last = ns.len() - 1;
            let mut jumps = Vec::new();
            for (i, n) in ns.into_iter().enumerate() {
                if i < last {
                    let split = out.len();
                    out.push(Inst::Split(split + 1, 0));
                    compile(n, out);
                    jumps.push(out.len());
                    out.push(Inst::Jmp(0));
                    let next = out.len();
                    out[split] = Inst::Split(split + 1, next);
                } else {
                    compile(n, out);
                }
            }
            let end = out.len();
            for j in jumps {
                out[j] = Inst::Jmp(end);
            }
        }
        Node::Group(inner, None) => compile(*inner, out),
        Node::Group(inner, Some(g)) => {
            out.push(Inst::Save(2 * g));
            compile(*inner, out);
            out.push(Inst::Save(2 * g + 1));
        }
        Node::Look {
            node,
            ahead,
            neg,
            min,
            max,
        } => {
            let mut prog = Vec::new();
            compile(*node, &mut prog);
            prog.push(Inst::Match);
            out.push(Inst::Look {
                prog,
                ahead,
                neg,
                min,
                max,
            });
        }
        Node::Repeat {
            node,
            min,
            max,
            greedy,
            groups,
        } => {
            let one = match *node {
                Node::Char(c) => Ok(One::Char(c)),
                Node::Any => Ok(One::Any),
                Node::Class { neg, items } => Ok(One::Class { neg, items }),
                other => Err(other),
            };
            let node = match one {
                Ok(one) => {
                    out.push(Inst::Many {
                        one,
                        min,
                        max,
                        greedy,
                    });
                    return;
                }
                Err(node) => node,
            };
            // JavaScript refuses a pass of an atom that matched nothing; the patterns here
            // never repeat an atom that can.
            assert!(
                width(&node).0 > 0,
                "js_regex: a repeated atom that can match nothing"
            );
            let mut body = Vec::new();
            compile(node, &mut body);
            let pass = |out: &mut Vec<Inst>| {
                out.push(Inst::Clear(groups.0, groups.1));
                let at = out.len();
                for inst in &body {
                    out.push(relocate(inst, at));
                }
            };
            for _ in 0..min {
                pass(out);
            }
            match max {
                None => {
                    let split = out.len();
                    out.push(Inst::Split(0, 0));
                    pass(out);
                    out.push(Inst::Jmp(split));
                    let exit = out.len();
                    out[split] = if greedy {
                        Inst::Split(split + 1, exit)
                    } else {
                        Inst::Split(exit, split + 1)
                    };
                }
                Some(max) => {
                    let mut splits = Vec::new();
                    for _ in min..max {
                        splits.push(out.len());
                        out.push(Inst::Split(0, 0));
                        pass(out);
                    }
                    let exit = out.len();
                    for s in splits {
                        out[s] = if greedy {
                            Inst::Split(s + 1, exit)
                        } else {
                            Inst::Split(exit, s + 1)
                        };
                    }
                }
            }
        }
    }
}

/// A copy of an instruction compiled at 0, moved to start at `at`.
fn relocate(inst: &Inst, at: usize) -> Inst {
    match inst {
        Inst::One(o) => Inst::One(copy_one(o)),
        Inst::Many {
            one,
            min,
            max,
            greedy,
        } => Inst::Many {
            one: copy_one(one),
            min: *min,
            max: *max,
            greedy: *greedy,
        },
        Inst::Split(a, b) => Inst::Split(a + at, b + at),
        Inst::Jmp(a) => Inst::Jmp(a + at),
        Inst::Save(s) => Inst::Save(*s),
        Inst::Clear(a, b) => Inst::Clear(*a, *b),
        Inst::Start => Inst::Start,
        Inst::End => Inst::End,
        Inst::WordBoundary(y) => Inst::WordBoundary(*y),
        Inst::Look {
            prog,
            ahead,
            neg,
            min,
            max,
        } => Inst::Look {
            prog: prog.iter().map(|i| relocate(i, 0)).collect(),
            ahead: *ahead,
            neg: *neg,
            min: *min,
            max: *max,
        },
        Inst::Backref(g) => Inst::Backref(*g),
        Inst::Match => Inst::Match,
    }
}

fn copy_one(o: &One) -> One {
    match o {
        One::Char(c) => One::Char(*c),
        One::Any => One::Any,
        One::Class { neg, items } => One::Class {
            neg: *neg,
            items: items
                .iter()
                .map(|it| match *it {
                    Item::Range(a, b) => Item::Range(a, b),
                    Item::Space(y) => Item::Space(y),
                    Item::Word(y) => Item::Word(y),
                    Item::Digit(y) => Item::Digit(y),
                })
                .collect(),
        },
    }
}

/// What to try when a path fails.
enum Back {
    Branch(usize, usize),
    Slot(usize, Option<usize>),
    /// The other counts of a `Many` at `base`: `next`, stepping toward `last`.
    Count {
        pc: usize,
        base: usize,
        next: usize,
        last: usize,
    },
}

struct Vm<'s> {
    s: &'s [u16],
    icase: bool,
    multiline: bool,
}

impl Vm<'_> {
    fn item(it: &Item, c: u16) -> bool {
        match *it {
            Item::Range(a, b) => (a..=b).contains(&c),
            Item::Space(yes) => is_space_unit(c) == yes,
            Item::Word(yes) => is_word_unit(c) == yes,
            Item::Digit(yes) => (0x30..=0x39).contains(&c) == yes,
        }
    }

    fn one(&self, o: &One, c: u16) -> bool {
        match o {
            One::Char(a) => *a == c || (self.icase && other_case(c) == Some(*a)),
            One::Any => !is_line_terminator(c),
            One::Class { neg, items } => {
                let hit = |c: u16| items.iter().any(|it| Self::item(it, c));
                let found = hit(c) || (self.icase && other_case(c).is_some_and(hit));
                found != *neg
            }
        }
    }

    fn word_at(&self, i: usize) -> bool {
        self.s.get(i).is_some_and(|&c| is_word_unit(c))
    }

    /// Runs `prog` from `start`; the end of the first match (one that ends at `target`, when
    /// given). `caps` holds the path's captures on success and is unchanged on failure.
    fn run(
        &self,
        prog: &[Inst],
        start: usize,
        target: Option<usize>,
        caps: &mut [Option<usize>],
    ) -> Option<usize> {
        let s = self.s;
        let mut stack: Vec<Back> = Vec::new();
        let (mut pc, mut pos) = (0usize, start);
        loop {
            let ok = match &prog[pc] {
                Inst::One(o) => {
                    let hit = pos < s.len() && self.one(o, s[pos]);
                    if hit {
                        pos += 1;
                        pc += 1;
                    }
                    hit
                }
                Inst::Many {
                    one,
                    min,
                    max,
                    greedy,
                } => {
                    let lim = max.unwrap_or(usize::MAX);
                    let mut n = 0;
                    while n < lim && pos + n < s.len() && self.one(one, s[pos + n]) {
                        n += 1;
                    }
                    if n < *min {
                        false
                    } else {
                        let (first, next, last) = if *greedy {
                            (n, n.wrapping_sub(1), *min)
                        } else {
                            (*min, min + 1, n)
                        };
                        if n > *min {
                            stack.push(Back::Count {
                                pc: pc + 1,
                                base: pos,
                                next,
                                last,
                            });
                        }
                        pos += first;
                        pc += 1;
                        true
                    }
                }
                Inst::Split(a, b) => {
                    stack.push(Back::Branch(*b, pos));
                    pc = *a;
                    true
                }
                Inst::Jmp(a) => {
                    pc = *a;
                    true
                }
                Inst::Save(slot) => {
                    stack.push(Back::Slot(*slot, caps[*slot]));
                    caps[*slot] = Some(pos);
                    pc += 1;
                    true
                }
                Inst::Clear(a, b) => {
                    for (slot, cap) in caps.iter_mut().enumerate().take(2 * b).skip(2 * a) {
                        if cap.is_some() {
                            stack.push(Back::Slot(slot, cap.take()));
                        }
                    }
                    pc += 1;
                    true
                }
                Inst::Start => {
                    pc += 1;
                    pos == 0 || (self.multiline && is_line_terminator(s[pos - 1]))
                }
                Inst::End => {
                    pc += 1;
                    pos == s.len() || (self.multiline && is_line_terminator(s[pos]))
                }
                Inst::WordBoundary(yes) => {
                    pc += 1;
                    let before = pos > 0 && self.word_at(pos - 1);
                    (before != self.word_at(pos)) == *yes
                }
                Inst::Look {
                    prog: sub,
                    ahead,
                    neg,
                    min,
                    max,
                } => {
                    // A lookaround holds no groups (`look` checks), so it needs no slots.
                    let found = if *ahead {
                        self.run(sub, pos, None, &mut []).is_some()
                    } else {
                        let lo = max.map_or(0, |mx| pos.saturating_sub(mx));
                        pos >= *min
                            && (lo..=pos - min)
                                .any(|j| self.run(sub, j, Some(pos), &mut []).is_some())
                    };
                    pc += 1;
                    found != *neg
                }
                Inst::Backref(g) => {
                    pc += 1;
                    match (caps[2 * g], caps[2 * g + 1]) {
                        (Some(a), Some(b)) if b >= a => {
                            let len = b - a;
                            let same = pos + len <= s.len()
                                && (0..len).all(|x| {
                                    let (p, q) = (s[a + x], s[pos + x]);
                                    p == q || (self.icase && other_case(p) == Some(q))
                                });
                            if same {
                                pos += len;
                            }
                            same
                        }
                        _ => true,
                    }
                }
                Inst::Match => {
                    if target.is_none_or(|t| t == pos) {
                        return Some(pos);
                    }
                    false
                }
            };
            if ok {
                continue;
            }
            loop {
                match stack.pop() {
                    None => return None,
                    Some(Back::Slot(slot, old)) => caps[slot] = old,
                    Some(Back::Branch(p, q)) => {
                        pc = p;
                        pos = q;
                        break;
                    }
                    Some(Back::Count {
                        pc: p,
                        base,
                        next,
                        last,
                    }) => {
                        if next != last {
                            let step = if next > last { next - 1 } else { next + 1 };
                            stack.push(Back::Count {
                                pc: p,
                                base,
                                next: step,
                                last,
                            });
                        }
                        pc = p;
                        pos = base + next;
                        break;
                    }
                }
            }
        }
    }
}

/// The code units a match can start with, so `exec` skips the starts that can't.
#[derive(Debug)]
struct First {
    ascii: [bool; 128],
    /// Some unit past ASCII may start one.
    other: bool,
    /// A match may be empty (so it may start at the end).
    empty: bool,
}

impl First {
    fn may_start(&self, c: u16) -> bool {
        self.empty
            || if c < 128 {
                self.ascii[usize::from(c)]
            } else {
                self.other
            }
    }

    fn any(&mut self) {
        self.ascii = [true; 128];
        self.other = true;
        self.empty = true;
    }

    fn add(&mut self, o: &One, icase: bool) {
        let vm = Vm {
            s: &[],
            icase,
            multiline: false,
        };
        for c in 0..128u16 {
            if vm.one(o, c) {
                self.ascii[usize::from(c)] = true;
            }
        }
        self.other |= match o {
            One::Char(c) => *c >= 128,
            One::Any => true,
            One::Class { neg, items } => {
                *neg || items.iter().any(|it| match *it {
                    Item::Range(_, b) => b >= 128,
                    Item::Space(_) => true,
                    Item::Word(yes) | Item::Digit(yes) => !yes,
                })
            }
        };
    }
}

/// Gathers into `f` the units a match from `pc` can start with.
fn first_units(prog: &[Inst], pc: usize, icase: bool, seen: &mut Vec<bool>, f: &mut First) {
    if seen[pc] {
        return;
    }
    seen[pc] = true;
    match &prog[pc] {
        Inst::One(o) => f.add(o, icase),
        Inst::Many { one, min, .. } => {
            f.add(one, icase);
            if *min == 0 {
                first_units(prog, pc + 1, icase, seen, f);
            }
        }
        Inst::Split(a, b) => {
            first_units(prog, *a, icase, seen, f);
            first_units(prog, *b, icase, seen, f);
        }
        Inst::Jmp(a) => first_units(prog, *a, icase, seen, f),
        Inst::Save(_)
        | Inst::Clear(..)
        | Inst::Start
        | Inst::End
        | Inst::WordBoundary(_)
        | Inst::Look { .. } => first_units(prog, pc + 1, icase, seen, f),
        // A backreference may match the empty string or anything: give up on filtering.
        Inst::Backref(_) => f.any(),
        Inst::Match => f.empty = true,
    }
}

impl Regex {
    /// Compiles `pattern` with JavaScript flags (`i`, `m`; others are not supported).
    pub fn new(pattern: &str, flags: &str) -> Regex {
        let mut p = Parser {
            p: pattern.encode_utf16().collect(),
            at: 0,
            groups: 0,
            src: pattern,
        };
        let node = p.alternation();
        if p.at != p.p.len() {
            p.fail("unmatched )");
        }
        for f in flags.chars() {
            if !matches!(f, 'i' | 'm') {
                p.fail("unsupported flag");
            }
        }
        let mut prog = Vec::new();
        compile(node, &mut prog);
        prog.push(Inst::Match);
        let icase = flags.contains('i');
        let mut first = First {
            ascii: [false; 128],
            other: false,
            empty: false,
        };
        first_units(&prog, 0, icase, &mut vec![false; prog.len()], &mut first);
        Regex {
            prog,
            first,
            groups: p.groups,
            icase,
            multiline: flags.contains('m'),
        }
    }

    /// The first match at or after `from`, as `exec` with `lastIndex = from` finds it.
    pub fn exec_at(&self, s: &[u16], from: usize) -> Option<Caps> {
        let vm = Vm {
            s,
            icase: self.icase,
            multiline: self.multiline,
        };
        let mut slots = vec![None; 2 * (self.groups + 1)];
        for start in from..=s.len() {
            let may = match s.get(start) {
                None => self.first.empty,
                Some(&c) => self.first.may_start(c),
            };
            if !may {
                continue;
            }
            if let Some(end) = vm.run(&self.prog, start, None, &mut slots) {
                let mut caps: Caps = vec![Some((start, end))];
                for g in 1..=self.groups {
                    caps.push(slots[2 * g].zip(slots[2 * g + 1]));
                }
                return Some(caps);
            }
        }
        None
    }

    /// `re.test(s)` (no `g` flag).
    pub fn test(&self, s: &[u16]) -> bool {
        self.exec_at(s, 0).is_some()
    }

    /// `re.test(s)` over a Rust string.
    pub fn test_str(&self, s: &str) -> bool {
        self.test(&s.encode_utf16().collect::<Vec<_>>())
    }

    /// `s.matchAll(re)` for a `g` pattern: every match, left to right; an empty match steps
    /// one code unit on.
    pub fn match_all(&self, s: &[u16]) -> Vec<Caps> {
        let mut out = Vec::new();
        let mut at = 0;
        while at <= s.len() {
            let Some(caps) = self.exec_at(s, at) else {
                break;
            };
            let (a, b) = caps[0].unwrap_or((at, at));
            at = if b == a { b + 1 } else { b };
            out.push(caps);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    fn t(p: &str, f: &str, s: &str) -> bool {
        Regex::new(p, f).test(&u(s))
    }

    #[test]
    fn basics() {
        assert!(t("a+b", "", "xaab"));
        assert!(!t("^a+b$", "", "xaab"));
        assert!(t("^b$", "m", "a\nb\nc"));
        assert!(!t("^b$", "", "a\nb\nc"));
        assert!(t(r"(?<![A-Za-z0-9])sk-", "", "x sk-"));
        assert!(!t(r"(?<![A-Za-z0-9])sk-", "", "xsk-"));
        assert!(t(r"(?<=\s)#", "", "a #"));
        assert!(t(r"\bfoo\b", "", "a foo."));
        assert!(!t(r"\bfoo\b", "", "afoo"));
        assert!(t("ABC", "i", "xabc"));
        // Non-Unicode case folding: no long s, no Kelvin sign.
        assert!(!t("s", "i", "\u{17f}"));
        assert!(!t("k", "i", "\u{212a}"));
        assert!(t("[a-z]", "i", "Q"));
        assert!(!t(r"\w", "", "é"));
        assert!(t(r"\s", "", "\u{feff}"));
        assert!(!t(r"\s", "", "\u{85}"));
        // An astral character is two code units.
        assert!(t("^[^a]{2}$", "", "😀"));
        assert!(t("^.{2}$", "", "😀"));
        assert!(t(r"x{2,3}?y", "", "xxxy"));
        assert!(t(r"a{,2}", "", "a{,2}"));
        assert!(t(r"(['\x22])x\1", "", "'x'"));
        assert!(t(r"(?:\\|(['\x22]))?(\w+)\1;", "", r"\abc;"));
        assert!(t(r"(?!ab)a", "", "ac"));
        assert!(!t(r"^(?!ab)a", "", "ab"));
    }

    #[test]
    fn captures_and_global() {
        let re = Regex::new(r"'([^']*)'|\x22([^\x22]*)\x22", "");
        let s = u(r#"a 'b' "c" 'd"#);
        let all = re.match_all(&s);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0][1], Some((3, 4)));
        assert_eq!(all[0][2], None);
        assert_eq!(all[1][2], Some((7, 8)));
        // Lazy and greedy.
        let re = Regex::new(r"<(.+?)>", "");
        assert_eq!(re.exec_at(&u("<a><b>"), 0).unwrap()[1], Some((1, 2)));
        let re = Regex::new(r"(a|ab)(c|bcd)(d*)", "");
        let c = re.exec_at(&u("abcd"), 0).unwrap();
        assert_eq!(c[0], Some((0, 4)));
        assert_eq!(c[1], Some((0, 1)));
        // Groups in a repeated atom are cleared each pass.
        let re = Regex::new(r"(?:(a)|b)+", "");
        assert_eq!(re.exec_at(&u("ab"), 0).unwrap()[1], None);
    }
}
