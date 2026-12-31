//! Bounded arithmetic expressions. No script engine or access to device writes.
use scada_core::{
    ScadaError, TagDataType as Kind, TagDefinition, TagPoint, TagQuality as Quality,
    TagValue as Value,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

// References use one outer pair of brackets. Numeric subscripts are part of the ID.
fn point_name(input: &str) -> Parsed<(&str, &str)> {
    let mut rest = input;
    loop {
        let pos = rest.find(['[', ']']).ok_or("测点缺少 ]")?;
        if rest.as_bytes()[pos] == b']' {
            return Ok((&input[..input.len() - rest.len() + pos], &rest[pos + 1..]));
        }
        let (index, tail) = rest[pos + 1..].split_once(']').ok_or("数组下标缺少 ]")?;
        if index.is_empty() || !index.bytes().all(|c| c.is_ascii_digit()) {
            return Err("数组下标须为非负整数".into());
        }
        rest = tail;
    }
}
pub fn rename_input(mut raw: &str, old: &str, new: &str) -> String {
    let mut result = String::new();
    while let Some((start, rest)) = raw.split_once('[') {
        let Ok((id, tail)) = point_name(rest) else {
            break;
        };
        result.push_str(start);
        result.push('[');
        result.push_str(if id == old { new } else { id });
        result.push(']');
        raw = tail;
    }
    result.push_str(raw);
    result
}
enum Expr {
    Bit(String, u8),
    Number(f64),
    Point(String),
    Call(String, Vec<Expr>),
}
struct Parser<'a> {
    rest: &'a str,
    refs: BTreeSet<String>,
    tokens: usize,
}
type Parsed<T> = Result<T, String>;
impl Parser<'_> {
    fn take(&mut self, s: &str) -> bool {
        self.rest = self.rest.trim_start();
        if let Some(rest) = self.rest.strip_prefix(s) {
            self.rest = rest;
            true
        } else {
            false
        }
    }
    fn expr(&mut self, precedence: u8, depth: usize) -> Parsed<Expr> {
        self.tokens += 1;
        if depth > 32 || self.tokens > 128 {
            return Err("表达式嵌套超过 32 层或超过 128 个操作数".into());
        }
        let mut lhs = if self.take("(") {
            let e = self.expr(0, depth + 1)?;
            if !self.take(")") {
                return Err("缺少右括号".into());
            }
            e
        } else if self.take("[") {
            let (name, rest) = point_name(self.rest)?;
            if name.is_empty() {
                return Err("测点 ID 为空".into());
            }
            self.refs.insert(name.to_string());
            self.rest = rest;
            Expr::Point(name.to_string())
        } else if self.take("+") {
            self.expr(7, depth + 1)?
        } else if self.take("-") {
            Expr::Call("neg".into(), vec![self.expr(7, depth + 1)?])
        } else if self.take("!") {
            Expr::Call("!".into(), vec![self.expr(7, depth + 1)?])
        } else if self.rest.starts_with(|c: char| c.is_ascii_alphabetic()) {
            let n = self
                .rest
                .bytes()
                .take_while(u8::is_ascii_alphabetic)
                .count();
            let func = self.rest[..n].to_ascii_lowercase();
            self.rest = &self.rest[n..];
            if func == "true" || func == "false" {
                Expr::Number(if func == "true" { 1. } else { 0. })
            } else {
                let count = match func.as_str() {
                    "abs" | "sqrt" | "round" | "floor" | "ceil" | "trunc" | "bool" => 1,
                    "min" | "max" | "bit" => 2,
                    "if" | "clamp" => 3,
                    "scale" => 5,
                    _ => return Err(format!("未知函数 {func}，测点请用 [ID] 表示")),
                };
                if !self.take("(") {
                    return Err("函数缺少左括号".into());
                }
                let mut args = Vec::new();
                for i in 0..count {
                    if i > 0 && !self.take(",") {
                        return Err(format!("{func} 需要 {count} 个参数"));
                    }
                    args.push(self.expr(0, depth + 1)?);
                }
                if !self.take(")") {
                    return Err(format!("{func} 参数数量错误或缺少右括号"));
                }
                if func == "bit" {
                    match args.as_slice() {
                        [Expr::Point(id), Expr::Number(n)]
                            if (0.0..64.0).contains(n) && n.fract() == 0.0 =>
                        {
                            Expr::Bit(id.clone(), *n as u8)
                        }
                        _ => return Err("位提取格式为 bit([整数点], 0–63)".into()),
                    }
                } else {
                    Expr::Call(func, args)
                }
            }
        } else {
            let mut n = self
                .rest
                .bytes()
                .take_while(|c| c.is_ascii_digit() || *c == b'.')
                .count();
            if self.rest[n..].starts_with(['e', 'E']) {
                n += 1;
                if self.rest[n..].starts_with(['+', '-']) {
                    n += 1;
                }
                n += self.rest[n..]
                    .bytes()
                    .take_while(u8::is_ascii_digit)
                    .count();
            }
            let val = self.rest[..n]
                .parse::<f64>()
                .ok()
                .filter(|x| x.is_finite())
                .ok_or("需要数字、[测点ID] 或函数")?;
            if val.abs() > MAX_INTEGER && !self.rest[..n].contains(['.', 'e', 'E']) {
                return Err("整数字面量超过双精度安全整数范围".into());
            }
            self.rest = &self.rest[n..];
            Expr::Number(val)
        };
        const OPS: [(&str, u8); 13] = [
            ("||", 1),
            ("&&", 2),
            ("==", 3),
            ("!=", 3),
            (">=", 4),
            ("<=", 4),
            (">", 4),
            ("<", 4),
            ("+", 5),
            ("-", 5),
            ("*", 6),
            ("/", 6),
            ("%", 6),
        ];
        loop {
            self.rest = self.rest.trim_start();
            let Some(&(op, p)) = OPS.iter().find(|(op, _)| self.rest.starts_with(op)) else {
                break;
            };
            if p < precedence {
                break;
            }
            self.rest = &self.rest[op.len()..];
            let rhs = self.expr(p + 1, depth + 1)?;
            lhs = Expr::Call(op.into(), vec![lhs, rhs]);
        }
        Ok(lhs)
    }
}
fn parse(raw: &str) -> Parsed<(Expr, BTreeSet<String>)> {
    if raw.len() > 4096 {
        return Err("表达式不能超过 4096 字节".into());
    }
    let mut p = Parser {
        rest: raw,
        refs: Default::default(),
        tokens: 0,
    };
    let expr = p.expr(0, 0)?;
    if !p.rest.is_empty() {
        return Err(format!(
            "无法识别的内容：{}",
            p.rest.chars().take(36).collect::<String>()
        ));
    }
    Ok((expr, p.refs))
}
pub fn dependencies(raw: &str) -> Parsed<BTreeSet<String>> {
    parse(raw).map(|(_, refs)| refs)
}

#[test]
fn indexed_references_and_precise_bits() {
    let s = "bit([Line.Pumps[0].Word[2]],63)";
    let (expr, refs) = parse(s).unwrap();
    assert!(refs.contains("Line.Pumps[0].Word[2]"));
    assert_eq!(rename_input(s, "0", "x"), s);
    assert_eq!(
        rename_input(s, "Line.Pumps[0].Word[2]", "Test"),
        "bit([Test],63)"
    );
    let value = expr
        .eval(&|_| {
            Some(TagPoint {
                tag_id: "W".into(),
                value: Value::String(u64::MAX.to_string()),
                raw_value: None,
                ts: chrono::Utc::now(),
                quality: Quality::Good,
                details: None,
            })
        })
        .unwrap();
    assert_eq!(value, 1.0);
    for bad in ["[A[x]]", "bit([A],64)", "bit([A],-1)", "bit([A]+1,2)"] {
        assert!(parse(bad).is_err());
    }
}
const MAX_INTEGER: f64 = 9_007_199_254_740_991.;

// Keep failures allocation-free in the acquisition loop. Only preview renders messages.
#[derive(Debug)]
enum Fault<'a> {
    Input(&'a str, Quality, &'static str),
    Invalid(&'static str),
}
impl Fault<'_> {
    fn quality(&self) -> Quality {
        match self {
            Self::Input(_, quality, _) => *quality,
            Self::Invalid(_) => Quality::Bad,
        }
    }
}
impl Expr {
    fn check_bits(&self, tags: &BTreeMap<String, TagDefinition>) -> Parsed<()> {
        match self {
            Self::Bit(id, n) => {
                let t = tags
                    .get(id)
                    .ok_or_else(|| format!("引用的测点 {id} 不存在"))?;
                let width = match t.data_type {
                    Kind::Int16 | Kind::Uint16 => 16,
                    Kind::Int | Kind::Int32 | Kind::Uint32 => 32,
                    Kind::Uint64 | Kind::Int64 => 64,
                    _ => 0,
                };
                if *n >= width
                    || !t.processing.is_empty()
                    || t.numeric.as_ref().is_some_and(|n| n.scale.is_some())
                {
                    return Err(format!("{id} 需要未换算的整数点且位号必须小于 {width}"));
                }
            }
            Self::Call(_, args) => {
                for arg in args {
                    arg.check_bits(tags)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    fn eval(&self, read: &impl Fn(&str) -> Option<TagPoint>) -> Result<f64, Fault<'_>> {
        let flag = |v: bool| if v { 1. } else { 0. };
        let n = match self {
            Self::Number(x) => *x,
            Self::Bit(id, index) => {
                let p = read(id).ok_or(Fault::Input(id, Quality::Uncertain, "缺少输入样本"))?;
                if p.quality != Quality::Good {
                    return Err(Fault::Input(id, p.quality, "输入质量异常"));
                }
                let bits = match p.value {
                    Value::Int(v) => v as u64,
                    Value::String(s) => s
                        .parse::<u64>()
                        .or_else(|_| s.parse::<i64>().map(|v| v as u64))
                        .map_err(|_| Fault::Invalid("无效的整数位域"))?,
                    Value::Float(v) if v.abs() <= MAX_INTEGER && v.fract() == 0.0 => {
                        v as i64 as u64
                    }
                    _ => return Err(Fault::Invalid("位提取要求整数样本")),
                };
                ((bits >> index) & 1) as f64
            }
            Self::Point(id) => {
                let p = read(id).ok_or(Fault::Input(id, Quality::Uncertain, "缺少输入样本"))?;
                if p.quality != Quality::Good {
                    return Err(Fault::Input(id, p.quality, "输入质量异常"));
                }
                let n = p
                    .value
                    .as_f64()
                    .ok_or(Fault::Input(id, Quality::Bad, "输入不是数字"))?;
                if matches!(p.value, Value::Int(_) | Value::String(_)) && n.abs() > MAX_INTEGER {
                    return Err(Fault::Input(id, Quality::Bad, "超过双精度安全整数范围"));
                }
                n
            }
            Self::Call(op, args) => {
                let a = args[0].eval(read)?;
                let b = || args[1].eval(read);
                match op.as_str() {
                    "if" => args[if a != 0. { 1 } else { 2 }].eval(read)?,
                    "neg" => -a,
                    "!" => flag(a == 0.),
                    "abs" => a.abs(),
                    "sqrt" if a < 0. => return Err(Fault::Invalid("负数不能开平方")),
                    "sqrt" => a.sqrt(),
                    "floor" => a.floor(),
                    "ceil" => a.ceil(),
                    "trunc" => a.trunc(),
                    "bool" => flag(a != 0.),
                    "clamp" => {
                        let lo = b()?;
                        let hi = args[2].eval(read)?;
                        if lo > hi {
                            return Err(Fault::Invalid("限幅下限不能高于上限"));
                        }
                        a.clamp(lo, hi)
                    }
                    "scale" => {
                        let lo = b()?;
                        let span = args[2].eval(read)? - lo;
                        if span == 0. || !span.is_finite() {
                            return Err(Fault::Invalid("原始量程跨度为零或超出范围"));
                        }
                        let start = args[3].eval(read)?;
                        start + ((a - lo) / span) * (args[4].eval(read)? - start)
                    }
                    "round" => a.round(),
                    "min" => a.min(b()?),
                    "max" => a.max(b()?),
                    "+" => a + b()?,
                    "-" => a - b()?,
                    "*" => a * b()?,
                    "/" | "%" => {
                        let divisor = b()?;
                        if divisor == 0. {
                            return Err(Fault::Invalid("除数不能为零"));
                        }
                        if op == "/" { a / divisor } else { a % divisor }
                    }
                    "==" => flag(a == b()?),
                    "!=" => flag(a != b()?),
                    "<" => flag(a < b()?),
                    "<=" => flag(a <= b()?),
                    ">" => flag(a > b()?),
                    ">=" => flag(a >= b()?),
                    "&&" => flag(a != 0. && b()? != 0.),
                    "||" => flag(a != 0. || b()? != 0.),
                    _ => unreachable!(),
                }
            }
        };
        if n.is_finite() {
            Ok(n)
        } else {
            Err(Fault::Invalid("结果不是有限数"))
        }
    }
}

struct Formula {
    processing: Option<TagDefinition>,
    numeric: Option<scada_core::NumericConfig>,
    id: String,
    kind: Kind,
    expr: Expr,
    sources: BTreeSet<String>,
}

impl Formula {
    fn evaluate(&self, read: &impl Fn(&str) -> Option<TagPoint>) -> Result<Value, Fault<'_>> {
        let n = self.expr.eval(read)?;
        match self.kind {
            Kind::Bool => Ok(Value::Bool(n != 0.)),
            Kind::Float | Kind::Float64 => Ok(Value::Float(n)),
            Kind::Float32 if (n as f32).is_finite() => Ok(Value::Float(n as f32 as f64)),
            Kind::Float32 => Err(Fault::Invalid("结果超出 Float32 范围")),
            _ if n.fract() != 0. => Err(Fault::Invalid("整数输出有小数，请用 round 或 trunc 转换")),
            _ if n.abs() > MAX_INTEGER => Err(Fault::Invalid("结果超过双精度安全整数范围")),
            _ if super::integer_fits(self.kind, n as i64) => Ok(Value::Int(n as i64)),
            _ => Err(Fault::Invalid("结果超出目标整数类型范围")),
        }
    }
}

#[derive(Default)]
pub struct Plan {
    ordered: Vec<Formula>,
    users: HashMap<String, Vec<usize>>,
}

pub struct Analysis<'a> {
    pub inputs: &'a BTreeSet<String>,
    pub leaves: BTreeSet<&'a str>,
    pub affected: Vec<&'a str>,
    order: Vec<&'a Formula>,
}

impl Analysis<'_> {
    pub fn order(&self) -> Vec<&str> {
        self.order.iter().map(|f| f.id.as_str()).collect()
    }

    // The caller supplies only source samples. Intermediate results never enter the live database.
    pub fn preview(&self, mut points: HashMap<String, TagPoint>) -> (TagPoint, Option<String>) {
        let mut errors = HashMap::<&str, String>::new();
        let ts = chrono::Utc::now();
        for f in &self.order {
            let (value, quality) = match f.evaluate(&|id| points.get(id).cloned()) {
                Ok(v) => (v, Quality::Good),
                Err(fault) => {
                    let reason = match fault {
                        Fault::Invalid(reason) => format!("{}：{reason}", f.id),
                        Fault::Input(id, _, reason) => errors
                            .get(id)
                            .cloned()
                            .unwrap_or_else(|| format!("{}：[{id}] {reason}", f.id)),
                    };
                    errors.insert(&f.id, reason);
                    (Value::Null, fault.quality())
                }
            };
            let (value, quality) = if let Some(t) = &f.processing {
                let (v, q, _) = super::processing::Processor::default().sample(
                    t,
                    value,
                    quality,
                    tokio::time::Instant::now(),
                    None,
                );
                (v, q)
            } else {
                let quality = f
                    .numeric
                    .map_or(quality, |n| n.read_quality(&value, quality, f.kind));
                (value, quality)
            };
            points.insert(
                f.id.clone(),
                TagPoint {
                    details: None,
                    raw_value: None,
                    tag_id: f.id.clone(),
                    ts,
                    value,
                    quality,
                },
            );
        }
        let target = &self.order.last().unwrap().id;
        (
            points.remove(target).unwrap(),
            errors.remove(target.as_str()),
        )
    }
}

impl Plan {
    pub fn analyze(&self, id: &str) -> Option<Analysis<'_>> {
        let target = self.ordered.iter().find(|f| f.id == id)?;
        let mut leaves = BTreeSet::from([target.id.as_str()]);
        let mut order = Vec::new();
        for f in self.ordered.iter().rev() {
            if leaves.remove(f.id.as_str()) {
                leaves.extend(f.sources.iter().map(String::as_str));
                order.push(f);
            }
        }
        order.reverse();
        Some(Analysis {
            inputs: &target.sources,
            leaves,
            affected: self.affected(id),
            order,
        })
    }

    /// All transitive consumers, including those of non-calculated input tags.
    pub fn affected(&self, id: &str) -> Vec<&str> {
        let mut affected = Vec::new();
        let mut pending = BTreeSet::new();
        self.mark(id, &mut pending);
        while let Some(index) = pending.pop_first() {
            let name = self.ordered[index].id.as_str();
            affected.push(name);
            self.mark(name, &mut pending);
        }
        affected
    }

    pub fn compile(tags: &BTreeMap<String, TagDefinition>) -> Result<Self, ScadaError> {
        let mut formulas = BTreeMap::new();
        let mut consumers: HashMap<String, Vec<String>> = HashMap::new();
        let mut ready = VecDeque::new();
        for t in tags.values() {
            let invalid = |s: &str| ScadaError::Validation(format!("变量 {}：{s}", t.id));
            if ((t.retain && !t.totalizer()) || t.initial_value.is_some())
                && !matches!(t.scope.as_str(), "internal" | "shared")
            {
                return Err(invalid("只有内部和共享变量可设置初值或保持"));
            }
            if let Some(value) = &t.initial_value {
                super::RealTimeDb::validate_value(t, value)
                    .map_err(|_| invalid("初值类型或范围不符"))?;
            }
            if t.scope != "calculated" {
                if t.expression.is_some() {
                    return Err(invalid("只有计算变量能设置表达式"));
                }
                continue;
            }
            t.validate_processing(false)?;
            if t.writable || matches!(t.data_type, Kind::String | Kind::Datetime | Kind::Struct) {
                return Err(invalid("计算变量必须只读，类型可选布尔、整数或浮点"));
            }
            let (expr, refs) =
                parse(t.expression.as_deref().unwrap_or_default()).map_err(|e| invalid(&e))?;
            expr.check_bits(tags).map_err(|e| invalid(&e))?;
            let mut pending = 0;
            for name in &refs {
                let def = tags
                    .get(name)
                    .ok_or_else(|| invalid(&format!("引用的测点 {name} 不存在")))?;
                if matches!(def.data_type, Kind::String | Kind::Datetime | Kind::Struct) {
                    return Err(invalid(&format!("测点 {name} 不是数字或布尔类型")));
                }
                if def.scope == "calculated" {
                    pending += 1;
                }
                consumers
                    .entry(name.clone())
                    .or_default()
                    .push(t.id.clone());
            }
            if pending == 0 {
                ready.push_back(t.id.clone());
            }
            formulas.insert(t.id.clone(), (pending, expr, refs));
        }
        let mut plan = Self::default();
        while let Some(id) = ready.pop_front() {
            let (_, expr, refs) = formulas.remove(&id).unwrap();
            for source in &refs {
                plan.users
                    .entry(source.clone())
                    .or_default()
                    .push(plan.ordered.len());
            }
            for name in consumers.remove(&id).unwrap_or_default() {
                let pending = &mut formulas.get_mut(&name).unwrap().0;
                *pending -= 1;
                if *pending == 0 {
                    ready.push_back(name);
                }
            }
            plan.ordered.push(Formula {
                processing: (!tags[&id].processing.is_empty()).then(|| tags[&id].clone()),
                numeric: tags[&id].numeric,
                kind: tags[&id].data_type,
                id,
                expr,
                sources: refs,
            });
        }
        if let Some((start, _)) = formulas.first_key_value() {
            // Every remaining node has a remaining input. Discard any prefix blocked by the cycle.
            let mut node = start.as_str();
            let mut path = Vec::new();
            let mut seen = HashMap::new();
            loop {
                if let Some(index) = seen.insert(node, path.len()) {
                    path.push(node);
                    return Err(ScadaError::Validation(format!(
                        "计算变量存在循环依赖：{}",
                        path[index..].join(" → ")
                    )));
                }
                path.push(node);
                node = formulas[node]
                    .2
                    .iter()
                    .find(|id| formulas.contains_key(*id))
                    .unwrap();
            }
        }
        Ok(plan)
    }

    pub(super) fn mark(&self, id: &str, dirty: &mut BTreeSet<usize>) {
        if let Some(users) = self.users.get(id) {
            dirty.extend(users)
        }
    }
    pub(super) fn run(
        &self,
        db: &super::RealTimeDb,
        mut dirty: BTreeSet<usize>,
        all: bool,
        history: &mut Vec<TagPoint>,
        observed: &mut Vec<TagPoint>,
    ) {
        if all {
            dirty.extend(
                (0..self.ordered.len()).filter(|&i| db.get_point(&self.ordered[i].id).is_none()),
            );
        }
        while let Some(index) = dirty.pop_first() {
            let f = &self.ordered[index];
            let (value, quality) = match f.evaluate(&|id| db.get_point(id)) {
                Ok(value) => (value, Quality::Good),
                Err(fault) => (Value::Null, fault.quality()),
            };
            history.extend(db.prepare(&f.id, value, quality, observed));
            self.mark(&f.id, &mut dirty);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::RealTimeDb;
    fn def(id: &str, expression: Option<&str>) -> TagDefinition {
        let mut t = scada_core::seed::default_tags()[0].clone();
        t.id = id.into();
        t.scope = if expression.is_some() {
            "calculated"
        } else {
            "internal"
        }
        .into();
        t.data_type = Kind::Float;
        t.writable = false;
        t.expression = expression.map(str::to_string);
        t
    }
    #[test]
    fn rejects_invalid_and_recursive_input() {
        for text in [
            "", "[a", "1 +", "1; 2", "this()", "min(1)", "if(1,2)", "1 2", "abs()", "1==", "[]",
        ] {
            assert!(parse(text).is_err(), "{text}");
        }
        assert!(parse(&"!".repeat(2048)).is_err());
        for text in ["[missing]", "[x]", "[y]"] {
            let defs = [def("x", Some(text)), def("y", Some("[x]"))]
                .into_iter()
                .map(|t| (t.id.clone(), t))
                .collect();
            assert!(Plan::compile(&defs).is_err());
        }
    }
    #[test]
    fn rejects_only_the_closed_path_in_cycle_diagnostics() {
        let tags = [
            def("a", Some("[b]")),
            def("b", Some("[c]")),
            def("c", Some("[b] + 1")),
        ]
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();
        let err = Plan::compile(&tags).err().unwrap().to_string();
        assert!(err.ends_with("b → c → b"), "{err}");
    }

    #[test]
    fn scaling_conversions_and_short_circuiting() {
        for (text, expected) in [
            ("scale(+1.2e1, 4, 20, 0, 100)", 50.),
            ("scale(8, 20, 4, 0, 100)", 75.),
            ("clamp(scale(22, 4,20,0,100),0,100)", 100.),
            ("floor(-1.2) + ceil(1.1) + trunc(-2.7)", -2.),
            ("if(bool(-1) || [x], 2e-2, sqrt(-1))", 0.02),
            ("false && (1/0)", 0.),
        ] {
            let (e, _) = parse(text).unwrap();
            assert_eq!(e.eval(&|_| panic!("unexpected read")).unwrap(), expected);
        }
        for text in [
            "scale(1,1,1,0,1)",
            "clamp(1,3,2)",
            "sqrt(-1)",
            "1%0",
            "1e308 * 2",
        ] {
            let (e, _) = parse(text).unwrap();
            assert_eq!(e.eval(&|_| None).unwrap_err().quality(), Quality::Bad);
        }
        for text in ["1e-", "scale(1,2,3,4)", "9007199254740993", "1e999"] {
            assert!(parse(text).is_err());
        }
    }

    #[test]
    fn exact_integer_conversion_and_precision_limits() {
        for (kind, text, good) in [
            (Kind::Int16, "-32768", true),
            (Kind::Int16, "32768", false),
            (Kind::Uint16, "65536", false),
            (Kind::Uint16, "65535", true),
            (Kind::Uint32, "4294967295", true),
            (Kind::Int32, "2147483648", false),
            (Kind::Int64, "9007199254740991 + 1", false),
            (Kind::Uint64, "-1", false),
            (Kind::Int, "3 / 2", false),
            (Kind::Int, "round(3 / 2)", true),
            (Kind::Float32, "1e40", false),
            (Kind::Float64, "1e40", true),
        ] {
            let (expr, sources) = parse(text).unwrap();
            let formula = Formula {
                processing: None,
                numeric: None,
                id: "x".into(),
                kind,
                expr,
                sources,
            };
            assert_eq!(formula.evaluate(&|_| None).is_ok(), good, "{text}");
        }
        let (e, _) = parse("[L] - 1").unwrap();
        for value in [Value::String(u64::MAX.to_string()), Value::Int(i64::MIN)] {
            assert_eq!(
                e.eval(&|_| Some(TagPoint {
                    details: None,
                    raw_value: None,
                    tag_id: "L".into(),
                    ts: chrono::Utc::now(),
                    value: value.clone(),
                    quality: Quality::Good
                }))
                .unwrap_err()
                .quality(),
                Quality::Bad
            );
        }
    }

    #[tokio::test]
    async fn batches_are_ordered_before_cov_and_propagate_quality() {
        let mut input = def("a", None);
        input.deadband = 10.;
        let tags = [
            input,
            def("b", None),
            def("z", Some("max([a],0) + 2 * [b]")),
            def("c", Some("if([b] != 0 && [a] > 0, [z] / [b], 0)")),
            def("d", Some("round(sqrt(abs(-[a]))) % 2 + [a] / [b]")),
        ]
        .into_iter()
        .map(|t| (t.id.clone(), t))
        .collect();
        let db = RealTimeDb::new(None);
        db.configure(&tags, vec![], Plan::compile(&tags).unwrap(), vec![], true)
            .await;
        assert_eq!(db.get_point("c").unwrap().quality, Quality::Uncertain);
        let mut rx = db.subscribe();
        db.update_batch([
            ("a", Value::Float(4.), Quality::Good),
            ("b", Value::Float(2.), Quality::Good),
        ])
        .await;
        assert_eq!(db.get_point("c").unwrap().value, Value::Float(4.));
        let mut count = 0;
        while let Ok(p) = rx.try_recv() {
            if p.tag_id == "c" {
                count += 1;
            }
        }
        assert_eq!(count, 1);
        db.update_tag("a", Value::Float(5.), Quality::Good).await;
        assert_eq!(db.get_point("c").unwrap().value, Value::Float(4.5));
        db.update_tag("b", Value::Float(0.), Quality::Good).await;
        assert_eq!(db.get_point("c").unwrap().value, Value::Float(0.));
        assert_eq!(db.get_point("d").unwrap().quality, Quality::Bad);
        db.update_tag("b", Value::Null, Quality::Bad).await;
        assert_eq!(db.get_point("c").unwrap().quality, Quality::Bad);
        db.update_tag("b", Value::Float(1.), Quality::Good).await;
        assert_eq!(db.get_point("c").unwrap().value, Value::Float(7.));
    }
}
