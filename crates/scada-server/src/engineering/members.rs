//! Produce the same ordered scalar fields for address layout, alarm templates and sync.
//! Project settings retain the original nested definitions and stable type IDs.
use super::{Field, HashMap, Kind, ScadaError, Structure, bad};
pub(super) fn expand(types: &[Structure]) -> Result<Vec<Structure>, ScadaError> {
    let by_id = types.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut result = Vec::new();
    let mut total = 0;
    for ty in types {
        let mut fields = Vec::new();
        visit(ty, &by_id, &mut vec![], "", 0, &mut fields)?;
        total += fields.len();
        if total > 65536 {
            return Err(bad("模板展开总量超过 65536 个成员"));
        }
        result.push(Structure {
            id: ty.id.clone(),
            name: ty.name.clone(),
            fields,
        });
    }
    Ok(result)
}
fn visit<'a>(
    ty: &'a Structure,
    types: &HashMap<&str, &'a Structure>,
    stack: &mut Vec<&'a str>,
    prefix: &str,
    base: u32,
    out: &mut Vec<Field>,
) -> Result<(), ScadaError> {
    if stack.contains(&ty.name.as_str()) {
        return Err(bad(format!(
            "结构体循环引用：{} → {}",
            stack.join(" → "),
            ty.name
        )));
    }
    if stack.len() >= 8 {
        return Err(bad("结构体嵌套不能超过 8 层"));
    }
    stack.push(&ty.name);
    for field in &ty.fields {
        let count = field.array_len.unwrap_or(1);
        let stride = field.stride.unwrap_or(0);
        let invalid = || {
            bad(format!(
                "{} / {} 偏移或数组参数无效，数组长度 1–2048，多元素需正步长",
                ty.name, field.name
            ))
        };
        if count == 0 || count > 2048 || count > 1 && stride == 0 {
            return Err(invalid());
        }
        let nested = field.data_type == Kind::Struct;
        let raw = field.offset.trim().trim_start_matches('+');
        let (number, suffix) = raw.split_at(raw.find(['.', '/']).unwrap_or(raw.len()));
        let delta = if !nested && count == 1 && base == 0 || number.is_empty() {
            0
        } else {
            number.parse::<u32>().map_err(|_| invalid())?
        };
        if nested
            && (!suffix.is_empty()
                || field.archive
                || !field.alarm_templates.is_empty()
                || field.archive_template.is_some())
        {
            return Err(bad(format!(
                "{} 需要整数偏移，请在子类型的标量成员上配置报警和归档",
                field.name
            )));
        }
        for i in 0..count {
            let offset = i
                .checked_mul(stride)
                .and_then(|n| n.checked_add(delta))
                .and_then(|n| n.checked_add(base))
                .ok_or_else(invalid)?;
            let mut name = format!("{prefix}{}", field.name);
            if field.array_len.is_some() {
                name.push_str(&format!("[{i}]"));
            }
            if nested {
                let child = types
                    .get(field.type_id.as_deref().unwrap_or_default())
                    .ok_or_else(|| {
                        bad(format!("{} / {} 引用的子结构体不存在", ty.name, field.name))
                    })?;
                visit(child, types, stack, &format!("{name}."), offset, out)?;
            } else {
                if out.len() >= 2048 {
                    return Err(bad("单个结构体展开后最多 2048 个标量成员"));
                }
                let mut leaf = field.clone();
                leaf.name = name;
                if base != 0 || count > 1 {
                    leaf.offset = format!("+{offset}{suffix}");
                }
                out.push(leaf);
            }
        }
    }
    stack.pop();
    Ok(())
}
#[test]
fn array_tree_and_cycles() {
    let mut settings = serde_json::json!({"udts":[{"id":"a","name":"泵","fields":[{"name":"Run","dataType":"bool","offset":"+1.3"},{"name":"Speed","dataType":"float32","offset":"+2","arrayLen":2,"stride":2}]},{"id":"b","name":"站","fields":[{"name":"Pump","dataType":"struct","typeId":"a","offset":"+4","arrayLen":2,"stride":10}]}]});
    let cfg = super::Config::default();
    let x = super::structures(&settings, &cfg).unwrap();
    assert_eq!(x[1].fields.len(), 6);
    assert_eq!(x[1].fields[3].name, "Pump[1].Run");
    assert_eq!(x[1].fields[3].offset, "+15.3");
    assert_eq!(x[1].fields[5].name, "Pump[1].Speed[1]");
    assert_eq!(x[1].fields[5].offset, "+18");
    settings["udts"][1]["fields"][0]["typeId"] = serde_json::json!("b");
    assert!(super::structures(&settings, &cfg).is_err());
    settings["udts"][1]["fields"][0]["typeId"] = serde_json::json!("missing");
    assert!(super::structures(&settings, &cfg).is_err());
}
