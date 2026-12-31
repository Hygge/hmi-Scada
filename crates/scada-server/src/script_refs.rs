//! Only literal arguments to the SCADA bridge are bindings.
#[derive(Debug)]
pub struct Binding<'a> {
    pub id: &'a str,
    pub method: &'a str,
    pub start: usize,
    pub line: usize,
}
struct Token<'a> {
    s: &'a str,
    at: usize,
    line: usize,
}
fn tokens(src: &str) -> Vec<Token<'_>> {
    let mut list = vec![];
    let mut rest = src;
    let mut line = 1;
    while !rest.is_empty() {
        let s = rest;
        let c = s.chars().next().unwrap();
        let mut skip = false;
        let n = if s.starts_with("//") {
            skip = true;
            s.find('\n').unwrap_or(s.len())
        } else if s.starts_with("/*") {
            skip = true;
            s.find("*/").map_or(s.len(), |p| p + 2)
        } else if matches!(c, '\'' | '"' | '\x60') {
            let mut escape = false;
            let mut end = s.len();
            for (i, ch) in s.char_indices().skip(1) {
                if escape {
                    escape = false;
                } else if ch == '\\' {
                    escape = true;
                } else if ch == c {
                    end = i + 1;
                    break;
                }
            }
            end
        } else if c.is_alphanumeric() || matches!(c, '_' | '$') {
            s.find(|ch: char| !(ch.is_alphanumeric() || matches!(ch, '_' | '$')))
                .unwrap_or(s.len())
        } else {
            skip = c.is_whitespace();
            c.len_utf8()
        };
        let word = &s[..n];
        if !skip {
            list.push(Token {
                s: word,
                at: src.len() - s.len(),
                line,
            });
        }
        line += word.matches('\n').count();
        rest = &s[n..];
    }
    list
}
pub fn bindings(src: &str) -> Vec<Binding<'_>> {
    let t = tokens(src);
    let word = |i: usize| t.get(i).map_or("", |t| t.s);
    let mut result = vec![];
    for i in 0..t.len() {
        if word(i) != "scada"
            || word(i + 1) != "."
            || word(i + 3) != "("
            || (i > 0 && word(i - 1) == ".")
        {
            continue;
        }
        let method = word(i + 2);
        let list = match method {
            "readTag" | "writeTag" | "queryHistory" => false,
            "readTags" if word(i + 4) == "[" => true,
            "writeTags" if word(i + 4) == "{" => true,
            _ => continue,
        };
        let mut j = i + 4 + usize::from(list);
        let mut depth = 0;
        let mut first = true;
        while let Some(tok) = t.get(j) {
            let s = tok.s;
            if depth == 0 && first {
                let next = word(j + 1);
                let map = method == "writeTags";
                let single = s.starts_with(['\'', '"', '\x60'])
                    && s.len() >= 2
                    && s.ends_with(s.chars().next().unwrap());
                if (if map {
                    next == ":"
                } else if list {
                    matches!(next, "," | "]")
                } else {
                    matches!(next, "," | ")")
                }) && (single || map && s.starts_with(|x: char| x.is_alphabetic() || x == '_'))
                {
                    let pad = usize::from(single);
                    let id = &s[pad..s.len() - pad];
                    if !id.contains("${") && !id.contains('\\') {
                        result.push(Binding {
                            id,
                            method,
                            start: tok.at + pad,
                            line: tok.line,
                        });
                    }
                }
            }
            if !list {
                break;
            }
            first = depth == 0 && s == ",";
            match s {
                "(" | "[" | "{" => depth += 1,
                ")" | "]" | "}" if depth == 0 => break,
                ")" | "]" | "}" => depth -= 1,
                _ => {}
            }
            j += 1;
        }
    }
    result.sort_by_key(|t| t.start);
    result
}
pub fn rename(code: &str, old: &str, new: &str) -> String {
    let mut out = code.to_owned();
    for r in bindings(code).into_iter().rev().filter(|r| r.id == old) {
        let quoted = code[..r.start].ends_with(['\'', '"', '\x60']);
        let replacement = if quoted {
            new.to_string()
        } else {
            serde_json::to_string(new).unwrap()
        };
        out.replace_range(r.start..r.start + old.len(), &replacement);
    }
    out
}
#[test]
fn scoped_literals() {
    let code = r#"// scada.readTag('A')
scada.readTags(["A","AB"]);scada.writeTags({ A:scada.readTag( 'A' ),"ABC": "A" }); /*scada.readTag("A")*/ scada.readTag('A'+id)"#;
    assert_eq!(
        rename(code, "A", "P.1"),
        r#"// scada.readTag('A')
scada.readTags(["P.1","AB"]);scada.writeTags({ "P.1":scada.readTag( 'P.1' ),"ABC": "A" }); /*scada.readTag("A")*/ scada.readTag('A'+id)"#
    );
}
