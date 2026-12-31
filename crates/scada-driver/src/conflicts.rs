#[cfg(test)]
mod tests {
    use super::*;
    use scada_core::{
        TagDataType as T,
        seed::{default_devices, default_tags},
    };
    #[test]
    fn station_alias_bit_and_word_ranges() {
        let dev = default_devices().pop().unwrap();
        let mut points = BTreeMap::new();
        for (id, address, kind) in [
            ("a", "400001", T::Float32),
            ("b", "1@hr:1.3", T::Bool),
            ("c", "2@hr:1.3", T::Bool),
            ("d", "hr:2.0", T::Bool),
            ("e", "hr:2.1", T::Bool),
            ("f", "hr:2.01", T::Bool),
        ] {
            let mut t = default_tags().remove(0);
            t.id = id.into();
            t.address = address.into();
            t.data_type = kind;
            t.device_id = dev.id.clone();
            points.insert(t.id.clone(), t);
        }
        let hits = address_conflicts(&BTreeMap::from([(dev.id.clone(), dev)]), &points);
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert_eq!(hits[0].reason, "类型冲突");
        assert_eq!(hits[1].reason, "地址重复");
    }
}
// Compare half-open bit ranges, after the driver resolves aliases and station defaults.
use scada_core::{DeviceConfig, ScadaError, TagDefinition};
use std::collections::BTreeMap;
pub(super) type Range = (String, u64, u64);
pub(super) fn range(key: String, start: u32, stride: u64, size: usize, bit: Option<u8>) -> Range {
    let first = u64::from(start) * stride + u64::from(bit.unwrap_or_default());
    (
        key,
        first,
        first
            + if bit.is_some() {
                1
            } else {
                stride * size as u64
            },
    )
}
fn footprint(dev: &DeviceConfig, t: &TagDefinition) -> Result<Range, ScadaError> {
    match dev.driver_type.as_str() {
        id if crate::is_modbus(id) => crate::modbus_tcp::footprint(dev, t),
        "siemens_s7" => crate::s7::footprint(dev, t),
        "mitsubishi_mc" => crate::mc::footprint(dev, t),
        "omron_fins" => crate::fins::footprint(dev, t),
        _ => Ok((t.address.trim().to_owned(), 0, 1)),
    }
}
#[derive(serde::Serialize, Debug)]
pub struct AddressConflict {
    pub id: String,
    pub other: String,
    pub reason: &'static str,
    pub writable: bool,
}
pub fn address_conflicts(
    devices: &BTreeMap<String, DeviceConfig>,
    tags: &BTreeMap<String, TagDefinition>,
) -> Vec<AddressConflict> {
    let mut spans = vec![];
    for t in tags
        .values()
        .filter(|t| t.scope == "external" && !t.address.trim().is_empty())
    {
        if let Some(d) = devices.get(&t.device_id)
            && let Ok((area, start, end)) = footprint(d, t)
        {
            spans.push((&t.device_id, area, start, end, t));
        }
    }
    spans.sort_by(|a, b| (&a.0, &a.1, a.2, a.3).cmp(&(&b.0, &b.1, b.2, b.3)));
    // Report one covering neighbour per colliding point, even with thousands of aliases.
    let mut result = vec![];
    let mut prev: Option<usize> = None;
    for (i, (dev, area, start, end, t)) in spans.iter().enumerate() {
        if let Some(j) = prev {
            let (d, k, lo, hi, a) = &spans[j];
            if d == dev && k == area && hi > start {
                result.push(AddressConflict {
                    id: t.id.clone(),
                    other: a.id.clone(),
                    reason: if t.data_type != a.data_type {
                        "类型冲突"
                    } else if lo == start && hi == end {
                        "地址重复"
                    } else {
                        "地址重叠"
                    },
                    writable: a.writable || t.writable,
                });
                if hi >= end {
                    continue;
                }
            }
        }
        prev = Some(i);
    }
    result
}
