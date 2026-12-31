//! Ordered transformations. Configuration travels with the tag, live state belongs to the RTDB.
use crate::{NumericConfig, ScadaError, Scale, TagDataType as Kind, TagDefinition};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Edge {
    Rising,
    Falling,
    Both,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Bad,
    Hold,
    Clamp,
    Replace,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Step {
    Curve {
        points: Vec<[f64; 2]>,
    },
    Mean {
        window: usize,
    },
    Median {
        window: usize,
    },
    Ema {
        alpha: f64,
    },
    Debounce {
        threshold: f64,
        samples: u32,
        stable_ms: u64,
    },
    Guard {
        low: f64,
        high: f64,
        jump: Option<f64>,
        action: Action,
        replacement: Option<f64>,
    },
    Integrate {
        seconds: f64,
        gap_ms: u64,
        initial: f64,
    },
    Pulse {
        threshold: f64,
        edge: Edge,
        increment: f64,
        gap_ms: u64,
        initial: f64,
    },
}
impl Step {
    pub fn initial(&self) -> Option<f64> {
        match self {
            Self::Pulse { initial, .. } | Self::Integrate { initial, .. } => Some(*initial),
            _ => None,
        }
    }
}
pub fn segment(points: &[[f64; 2]], v: f64, col: usize) -> Option<Scale> {
    let first = points.first()?[col];
    let last = points.last()?[col];
    if !v.is_finite() || v < first.min(last) || v > first.max(last) {
        return None;
    }
    let i = points
        .partition_point(|p| if first < last { p[col] < v } else { p[col] > v })
        .max(1);
    let [raw_min, eng_min] = points[i - 1];
    let [raw_max, eng_max] = *points.get(i)?;
    Some(Scale {
        raw_min,
        eng_min,
        raw_max,
        eng_max,
    })
}

impl TagDefinition {
    pub fn totalizer(&self) -> bool {
        self.processing.last().and_then(Step::initial).is_some()
    }
    pub fn curve(&self) -> Option<&[[f64; 2]]> {
        if let [Step::Curve { points }] = self.processing.as_slice() {
            Some(points)
        } else {
            None
        }
    }
    pub fn validate_processing(&self, modbus: bool) -> Result<(), ScadaError> {
        use Step::*;
        let steps = &self.processing;
        if steps.is_empty() {
            return Ok(());
        }
        let err = |msg: &str| ScadaError::Validation(format!("[{}] 处理链：{msg}", self.id));
        let boolean = self.data_type == Kind::Bool;
        if !matches!(self.scope.as_str(), "calculated" | "external")
            || matches!(
                self.data_type,
                Kind::Struct | Kind::String | Kind::Datetime | Kind::Uint64 | Kind::Int64
            )
            || self.scope == "calculated"
                && !matches!(
                    self.data_type,
                    Kind::Float | Kind::Float32 | Kind::Float64 | Kind::Bool
                )
        {
            return Err(err(
                "请选择外部数值、布尔或浮点计算变量，其他点请派生浮点计算变量",
            ));
        }
        if steps.len() > 12 {
            return Err(err("最多 12 步"));
        }
        if self.writable && self.curve().is_none() {
            return Err(err("写入仅支持单独的可逆分段曲线，其他处理请使用只读点"));
        }
        if !boolean
            && self
                .format
                .as_ref()
                .is_some_and(|f| !f.labels.is_empty() || !f.time_unit.is_empty())
        {
            return Err(err("数值处理不能与枚举或时间格式共用"));
        }
        for (i, step) in steps.iter().enumerate() {
            let invalid = |s: &str| err(&format!("第 {} 步，{s}", i + 1));
            if boolean && !matches!(step, Debounce { .. }) {
                return Err(invalid("布尔点仅支持防抖，计数请派生浮点点"));
            }
            if step.initial().is_some() && i + 1 != steps.len() {
                return Err(invalid("累计或计数必须位于末尾"));
            }
            match step {
                Curve { points } => {
                    if !(2..=64).contains(&points.len())
                        || points.iter().flatten().any(|v| !v.is_finite())
                    {
                        return Err(invalid("曲线需 2–64 个有效坐标"));
                    }
                    let ascending = points[1][1] > points[0][1];
                    for pair in points.windows(2) {
                        let [[a, b], [c, d]] = [pair[0], pair[1]];
                        if c <= a
                            || !(c - a).is_finite()
                            || !(d - b).is_finite()
                            || !((d - b) / (c - a)).is_finite()
                        {
                            return Err(invalid("输入必须严格递增，跨度及斜率必须有限"));
                        }
                        if self.writable
                            && (d == b || (d > b) != ascending || !((c - a) / (d - b)).is_finite())
                        {
                            return Err(invalid("可写曲线的输出须严格单调"));
                        }
                        if i == 0
                            && self.scope == "external"
                            && self.numeric.and_then(|n| n.scale).is_none()
                        {
                            let mut test = self.clone();
                            test.processing.clear();
                            test.writable = false;
                            test.numeric = Some(NumericConfig {
                                scale: Some(Scale {
                                    raw_min: a,
                                    raw_max: c,
                                    eng_min: 0.,
                                    eng_max: 1.,
                                }),
                                ..Default::default()
                            });
                            test.validate_numeric(modbus)?;
                        }
                    }
                    if self.writable {
                        if self.numeric.and_then(|n| n.scale).is_some() {
                            return Err(invalid("可写曲线不可叠加线性换算"));
                        }
                        let a = points[0][1];
                        let b = points[points.len() - 1][1];
                        if self.min_value.is_some_and(|v| v > a.max(b))
                            || self.max_value.is_some_and(|v| v < a.min(b))
                        {
                            return Err(invalid("曲线与写入范围无交集"));
                        }
                    }
                }
                Mean { window } | Median { window } if !(1..=256).contains(window) => {
                    return Err(invalid("窗口应为 1–256 个样本"));
                }
                Ema { alpha } if !(*alpha > 0. && *alpha <= 1.) => {
                    return Err(invalid("平滑系数应大于 0 且不超过 1"));
                }
                Debounce {
                    samples,
                    stable_ms,
                    threshold,
                } if !(1..=10000).contains(samples)
                    || *stable_ms > 86400000
                    || !threshold.is_finite()
                    || boolean && !(*threshold > 0. && *threshold <= 1.) =>
                {
                    return Err(invalid(
                        "连续样本数 1–10000，稳定时间 0–86400000 ms，布尔阈值须在 (0,1]",
                    ));
                }
                Guard {
                    low,
                    high,
                    jump,
                    action,
                    replacement,
                } if !low.is_finite()
                    || !high.is_finite()
                    || low >= high
                    || jump.is_some_and(|n| !n.is_finite() || n <= 0.)
                    || (*action == Action::Replace
                        && replacement.is_none_or(|x| !x.is_finite() || x < *low || x > *high)) =>
                {
                    return Err(invalid("检查上下限、正跳变限及范围内的替代值"));
                }
                Integrate {
                    seconds,
                    gap_ms,
                    initial,
                } if !seconds.is_finite()
                    || *seconds <= 0.
                    || !initial.is_finite()
                    || !(1..=86400000).contains(gap_ms) =>
                {
                    return Err(invalid("时间基准须为正，最大间隔 1–86400000 ms"));
                }
                Pulse {
                    threshold,
                    increment,
                    initial,
                    gap_ms,
                    ..
                } if !threshold.is_finite()
                    || !increment.is_finite()
                    || *increment <= 0.
                    || !initial.is_finite()
                    || !(1..=86400000).contains(gap_ms) =>
                {
                    return Err(invalid("脉冲当量须为正，最大间隔 1–86400000 ms"));
                }
                _ => {}
            }
        }
        Ok(())
    }
}
