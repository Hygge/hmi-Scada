//! Numeric codecs use canonical big-endian bytes. Wire adapters set byte order.
use scada_core::{TagDataType as Kind, TagValue};
pub(crate) fn decode(kind: Kind, data: &[u8]) -> Result<TagValue, &'static str> {
    let width = data.len();
    let n = data.iter().fold(0u64, |n, &b| n << 8 | u64::from(b));
    let value = match kind {
        Kind::Float | Kind::Float32 => TagValue::Float(f32::from_bits(n as u32) as f64),
        Kind::Float64 => TagValue::Float(f64::from_bits(n)),
        Kind::Int64 if (n as i64).unsigned_abs() > 9_007_199_254_740_991 => {
            TagValue::String((n as i64).to_string())
        }
        Kind::Uint64 if n > 9_007_199_254_740_991 => TagValue::String(n.to_string()),
        Kind::Int16 | Kind::Int if width == 2 => TagValue::Int(n as i16 as i64),
        Kind::Int32 | Kind::Int if width == 4 => TagValue::Int(n as i32 as i64),
        _ => TagValue::Int(n as i64),
    };
    if matches!(value,TagValue::Float(v) if !v.is_finite()) {
        return Err("非有限浮点值");
    }
    Ok(value)
}

pub(crate) fn encode(kind: Kind, width: usize, value: &TagValue) -> Result<Vec<u8>, &'static str> {
    match (kind, value) {
        (Kind::Float | Kind::Float32 | Kind::Float64, TagValue::Float(_) | TagValue::Int(_)) => {
            let f = value.as_f64().unwrap();
            if !f.is_finite() || width == 4 && !(f as f32).is_finite() {
                return Err("浮点写入越界");
            }
            Ok(if width == 4 {
                (f as f32).to_be_bytes().to_vec()
            } else {
                f.to_be_bytes().to_vec()
            })
        }
        (
            Kind::Int
            | Kind::Int16
            | Kind::Int32
            | Kind::Int64
            | Kind::Uint16
            | Kind::Uint32
            | Kind::Uint64,
            _,
        ) => {
            let v = match value {
                TagValue::Int(v) => i128::from(*v),
                TagValue::String(s) if matches!(kind, Kind::Int64 | Kind::Uint64) => {
                    s.parse::<i128>().map_err(|_| "无效整数")?
                }
                _ => return Err("需要整数"),
            };
            let signed =
                width > 1 && matches!(kind, Kind::Int | Kind::Int16 | Kind::Int32 | Kind::Int64);
            let limit = 1i128 << (width * 8 - usize::from(signed));
            if v < if signed { -limit } else { 0 } || v >= limit {
                return Err("整数超出地址宽度");
            }
            Ok(v.to_be_bytes()[16 - width..].to_vec())
        }
        _ => Err("值类型不匹配"),
    }
}
