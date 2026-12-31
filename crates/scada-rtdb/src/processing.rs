use super::*;
#[cfg(test)]
mod tests;
use TagQuality::{Bad, Good, Uncertain};
use scada_core::{
    numeric::interpolate,
    processing::{Action, Edge, Step, segment},
};
use std::collections::VecDeque;

#[derive(Default)]
struct Memory {
    samples: VecDeque<f64>,
    previous: Option<f64>,
    pending: Option<(bool, Instant, u32)>,
    at: Option<Instant>,
}
#[derive(Default)]
pub struct Processor {
    states: Vec<Memory>,
    last: Option<f64>,
    total: Option<f64>,
}
impl Processor {
    pub fn total(&self) -> Option<f64> {
        self.total
    }
    pub fn restore(&mut self, n: f64) {
        if n.is_finite() {
            self.total = Some(n)
        }
    }
    // Never bridge a communication gap, a bad sample, or a failed conversion.
    fn break_sequence(&mut self) {
        self.states.clear();
    }
    pub fn sample(
        &mut self,
        t: &TagDefinition,
        raw: TagValue,
        q: TagQuality,
        now: Instant,
        mut trace: Option<&mut Vec<f64>>,
    ) -> (TagValue, TagQuality, &'static str) {
        let (value, quality, _) = t.scaled_sample(raw, q);
        if quality != Good {
            self.break_sequence();
            return (
                TagValue::Null,
                quality,
                if q == Good { "out_of_range" } else { "" },
            );
        }
        let Some(mut x) = value.as_f64().filter(|n| n.is_finite()) else {
            self.break_sequence();
            return (TagValue::Null, Bad, "conversion_error");
        };
        let fail = |this: &mut Self, reason| {
            this.break_sequence();
            (TagValue::Null, Bad, reason)
        };
        let mut reason = "";
        self.states
            .resize_with(t.processing.len(), Default::default);
        for (i, step) in t.processing.iter().enumerate() {
            use Step::*;
            let m = &mut self.states[i];
            match *step {
                Curve { ref points } => {
                    if i == 0
                        && t.data_type == TagDataType::Float32
                        && t.numeric.and_then(|n| n.scale).is_none()
                        && let Some(p) = points.iter().find(|p| p[0] as f32 as f64 == x)
                    {
                        x = p[0]
                    }
                    let Some(s) = segment(points, x, 0) else {
                        return fail(self, "curve_range");
                    };
                    x = interpolate(x, s.raw_min, s.raw_max, s.eng_min, s.eng_max);
                }
                Mean { window } | Median { window } => {
                    if m.samples.len() >= window {
                        m.samples.pop_front();
                    }
                    m.samples.push_back(x);
                    let len = m.samples.len();
                    x = if matches!(step, Mean { .. }) {
                        m.samples.iter().sum::<f64>() / len as f64
                    } else {
                        let mut a = Vec::from(m.samples.clone());
                        a.sort_unstable_by(f64::total_cmp);
                        a[(len - 1) / 2].midpoint(a[len / 2])
                    };
                }
                Ema { alpha } => {
                    if let Some(p) = m.previous {
                        x = alpha * x + (1. - alpha) * p
                    }
                    m.previous = Some(x);
                }
                Debounce {
                    samples,
                    stable_ms,
                    threshold,
                } => {
                    let on = x >= threshold;
                    let old = *m.previous.get_or_insert(u8::from(on) as f64);
                    if on == (old != 0.) {
                        m.pending = None;
                    } else {
                        let (_, since, n) = m.pending.get_or_insert((on, now, 0));
                        *n += 1;
                        if *n >= samples
                            && now.duration_since(*since) >= Duration::from_millis(stable_ms)
                        {
                            m.previous = Some(u8::from(on) as f64);
                            m.pending = None;
                        }
                    }
                    x = m.previous.unwrap();
                }
                Guard {
                    low,
                    high,
                    jump,
                    action,
                    replacement,
                } => {
                    let (lo, hi) = if let Some((p, j)) = m.previous.zip(jump) {
                        (low.max(p - j), high.min(p + j))
                    } else {
                        (low, high)
                    };
                    if x < lo || x > hi {
                        match action {
                            Action::Bad => return fail(self, "rejected"),
                            Action::Hold => {
                                // Hold the last *output*, never feed a repeated input to an integrator.
                                for state in &mut self.states[i + 1..] {
                                    *state = Memory::default()
                                }
                                return (
                                    self.last.map(TagValue::Float).unwrap_or(TagValue::Null),
                                    if self.last.is_some() { Uncertain } else { Bad },
                                    "held",
                                );
                            }
                            Action::Clamp => {
                                x = x.clamp(lo, hi);
                                reason = "clamped";
                            }
                            Action::Replace => {
                                x = replacement.unwrap_or_default();
                                reason = "replaced";
                            }
                        }
                    } else {
                        m.previous = Some(x)
                    }
                }
                Integrate {
                    gap_ms, initial, ..
                }
                | Pulse {
                    gap_ms, initial, ..
                } => {
                    let total = self.total.get_or_insert(initial);
                    if !reason.is_empty() {
                        m.previous = None;
                        m.at = None;
                    } else {
                        if let Some((prev, at)) = m.previous.zip(m.at) {
                            let dt = now.duration_since(at);
                            if dt > Duration::from_millis(gap_ms) {
                                reason = "sample_gap";
                            } else {
                                let add = match *step {
                                    Integrate { seconds, .. } => {
                                        prev.midpoint(x) * dt.as_secs_f64() / seconds
                                    }
                                    Pulse {
                                        threshold,
                                        edge,
                                        increment,
                                        ..
                                    } => {
                                        let rise = prev < threshold && x >= threshold;
                                        let fall = prev >= threshold && x < threshold;
                                        if (rise && edge != Edge::Falling)
                                            || (fall && edge != Edge::Rising)
                                        {
                                            increment
                                        } else {
                                            0.
                                        }
                                    }
                                    _ => unreachable!(),
                                };
                                let next = *total + add;
                                if !next.is_finite()
                                    || (add != 0. && next == *total && matches!(step, Pulse { .. }))
                                {
                                    return fail(self, "processing_overflow");
                                }
                                *total = next;
                            }
                        }
                        m.previous = Some(x);
                        m.at = Some(now);
                    }
                    x = *total;
                }
            }
            if !x.is_finite() {
                return fail(self, "processing_overflow");
            }
            if let Some(v) = trace.as_deref_mut() {
                v.push(x)
            }
        }
        let value = if t.data_type == TagDataType::Bool {
            TagValue::Bool(x != 0.)
        } else {
            TagValue::Float(x)
        };
        let mut quality = if reason.is_empty() { Good } else { Uncertain };
        if let Some(n) = t.numeric {
            quality = n.read_quality(&value, quality, TagDataType::Float64)
        }
        if quality == Good {
            self.last = Some(x)
        } else if reason.is_empty() {
            reason = "out_of_range";
        }
        (value, quality, reason)
    }
}

impl RealTimeDb {
    pub fn total(&self, id: &str) -> Option<f64> {
        self.values.get(id)?.processor.as_ref()?.total()
    }
}
