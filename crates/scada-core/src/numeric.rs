//! The device type describes the wire value. Everything above the acquisition
//! boundary uses engineering units, independently of display rounding.
use crate::{ScadaError, TagDataType as Kind, TagDefinition, TagQuality, TagValue};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NumericConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<Scale>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decimals: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_max: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scale {
    pub raw_min: f64,
    pub raw_max: f64,
    pub eng_min: f64,
    pub eng_max: f64,
}

fn outside(v: f64, a: f64, b: f64) -> bool {
    v < a.min(b) || v > a.max(b)
}

pub fn interpolate(v: f64, a: f64, b: f64, c: f64, d: f64) -> f64 {
    if v == a {
        return c;
    }
    if v == b {
        return d;
    }
    ((v - a) / (b - a)).mul_add(d - c, c)
}

impl NumericConfig {
    pub fn read_quality(&self, value: &TagValue, quality: TagQuality, kind: Kind) -> TagQuality {
        if quality != TagQuality::Good {
            return quality;
        }
        let precision = |v: f64| {
            if self.scale.is_none() && kind == Kind::Float32 {
                v as f32 as f64
            } else {
                v
            }
        };
        if let Some(v) = value.as_f64()
            && (self.read_min.is_some_and(|lo| precision(v) < precision(lo))
                || self.read_max.is_some_and(|hi| precision(v) > precision(hi)))
        {
            return TagQuality::Uncertain;
        }
        quality
    }
}

impl TagDefinition {
    fn invalid_numeric(&self, msg: &str) -> ScadaError {
        ScadaError::Validation(format!("[{}] {msg}", self.id))
    }

    pub fn scale(&self) -> Option<Scale> {
        self.numeric.and_then(|n| n.scale).or_else(|| {
            let p = self.curve()?;
            let [raw_min, eng_min] = *p.first()?;
            let [raw_max, eng_max] = *p.last()?;
            Some(Scale {
                raw_min,
                raw_max,
                eng_min,
                eng_max,
            })
        })
    }

    pub fn validate_numeric(&self, modbus: bool) -> Result<(), ScadaError> {
        self.validate_processing(modbus)?;
        let Some(n) = self.numeric else { return Ok(()) };
        if matches!(
            self.data_type,
            Kind::Bool | Kind::String | Kind::Datetime | Kind::Struct
        ) {
            return Err(self.invalid_numeric("只有数值变量支持量程、读取范围和小数位"));
        }
        if n.decimals.is_some_and(|d| d > 12) {
            return Err(self.invalid_numeric("小数位应为 0–12"));
        }
        if [n.read_min, n.read_max, self.min_value, self.max_value]
            .into_iter()
            .flatten()
            .any(|v| !v.is_finite())
            || n.read_min.zip(n.read_max).is_some_and(|(a, b)| a > b)
        {
            return Err(self.invalid_numeric("读取范围无效或下限大于上限"));
        }
        let Some(s) = n.scale else { return Ok(()) };
        if self.scope != "external" || matches!(self.data_type, Kind::Int64 | Kind::Uint64) {
            return Err(self.invalid_numeric("仅外部浮点和不超过 32 位的整型支持线性换算"));
        }
        let raw_span = s.raw_max - s.raw_min;
        let eng_span = s.eng_max - s.eng_min;
        if !raw_span.is_finite()
            || !eng_span.is_finite()
            || raw_span == 0.
            || eng_span == 0.
            || !(eng_span / raw_span).is_finite()
            || !(raw_span / eng_span).is_finite()
        {
            return Err(self.invalid_numeric("原始量程及工程量程的起止值必须有限且不同"));
        }
        for v in [s.raw_min, s.raw_max] {
            let fits = match self.data_type {
                Kind::Int16 => !outside(v, -32768., 32767.),
                Kind::Uint16 => !outside(v, 0., 65535.),
                Kind::Int if modbus => !outside(v, 0., 65535.),
                Kind::Int | Kind::Int32 => !outside(v, i32::MIN as f64, i32::MAX as f64),
                Kind::Uint32 => !outside(v, 0., u32::MAX as f64),
                Kind::Float32 => (v as f32).is_finite(),
                Kind::Float if modbus => (v as f32).is_finite(),
                _ => true,
            };
            if !fits || self.raw_integer() && v.fract() != 0. {
                return Err(self.invalid_numeric("原始量程超出设备类型范围或整型端点含小数"));
            }
        }
        if (self.data_type == Kind::Float32 || modbus && self.data_type == Kind::Float)
            && s.raw_min as f32 == s.raw_max as f32
        {
            return Err(self.invalid_numeric("原始量程在 Float32 精度下端点相同"));
        }
        if self.writable
            && (self.min_value.is_some_and(|v| v > s.eng_min.max(s.eng_max))
                || self.max_value.is_some_and(|v| v < s.eng_min.min(s.eng_max)))
        {
            return Err(self.invalid_numeric("写入范围与工程量程没有交集"));
        }
        Ok(())
    }

    fn raw_integer(&self) -> bool {
        matches!(
            self.data_type,
            Kind::Int | Kind::Int16 | Kind::Uint16 | Kind::Int32 | Kind::Uint32
        )
    }

    /// Keep out-of-band readings visible, without reporting them as good samples.
    pub fn engineering_sample(
        &self,
        value: TagValue,
        quality: TagQuality,
    ) -> (TagValue, TagQuality, Option<TagValue>) {
        if let Some(p) = self.curve()
            && self.writable
            && quality == TagQuality::Good
        {
            let Some(x) = value.as_f64() else {
                return (TagValue::Null, TagQuality::Bad, Some(value));
            };
            let Some(s) = crate::processing::segment(p, x, 0) else {
                return (TagValue::Null, TagQuality::Bad, Some(value));
            };
            let y = TagValue::Float(interpolate(x, s.raw_min, s.raw_max, s.eng_min, s.eng_max));
            return (
                y.clone(),
                self.numeric
                    .map_or(quality, |n| n.read_quality(&y, quality, self.data_type)),
                Some(value),
            );
        }
        self.scaled_sample(value, quality)
    }
    pub fn scaled_sample(
        &self,
        value: TagValue,
        mut quality: TagQuality,
    ) -> (TagValue, TagQuality, Option<TagValue>) {
        let Some(n) = self.numeric else {
            return (value, quality, None);
        };
        if quality == TagQuality::Bad {
            return (value, quality, None);
        }
        let (value, raw) = if let Some(s) = n.scale {
            let Some(v) = value
                .as_f64()
                .filter(|v| v.is_finite() && !matches!(value, TagValue::Bool(_)))
            else {
                return (TagValue::Null, TagQuality::Bad, None);
            };
            let v = if self.data_type == Kind::Float32 && v == s.raw_min as f32 as f64 {
                s.raw_min
            } else if self.data_type == Kind::Float32 && v == s.raw_max as f32 as f64 {
                s.raw_max
            } else {
                v
            };
            let eng = interpolate(v, s.raw_min, s.raw_max, s.eng_min, s.eng_max);
            if !eng.is_finite() {
                return (TagValue::Null, TagQuality::Bad, Some(value));
            }
            if outside(v, s.raw_min, s.raw_max) {
                quality = TagQuality::Uncertain;
            }
            (TagValue::Float(eng), Some(value))
        } else {
            (value, None)
        };
        if self.processing.is_empty() {
            quality = n.read_quality(&value, quality, self.data_type);
        }
        (value, quality, raw)
    }

    /// Convert only at dispatch. Integer devices use the nearest raw count.
    /// Recheck the representable engineering value after quantization.
    pub fn raw_command(&self, value: &TagValue) -> Result<TagValue, ScadaError> {
        let Some(s) = (if let Some(p) = self.curve() {
            Some(
                crate::processing::segment(p, value.as_f64().unwrap_or(f64::NAN), 1)
                    .ok_or_else(|| self.invalid_numeric("写入值超出分段曲线"))?,
            )
        } else {
            self.scale()
        }) else {
            return Ok(value.clone());
        };
        let invalid = || self.invalid_numeric("写入值超出工程量程或允许写入范围");
        let valid = |v: f64| {
            v.is_finite()
                && !outside(v, s.eng_min, s.eng_max)
                && self.min_value.is_none_or(|lo| v >= lo)
                && self.max_value.is_none_or(|hi| v <= hi)
        };
        if !matches!(value, TagValue::Int(_) | TagValue::Float(_)) {
            return Err(invalid());
        }
        let v = value.as_f64().filter(|v| valid(*v)).ok_or_else(invalid)?;
        let raw = interpolate(v, s.eng_min, s.eng_max, s.raw_min, s.raw_max);
        if !raw.is_finite() {
            return Err(invalid());
        }
        if self.raw_integer() {
            let raw = raw.round();
            if !valid(interpolate(raw, s.raw_min, s.raw_max, s.eng_min, s.eng_max)) {
                return Err(self.invalid_numeric("按设备整数分辨率取整后超出写入范围"));
            }
            Ok(TagValue::Int(raw as i64))
        } else {
            Ok(TagValue::Float(raw))
        }
    }
}
