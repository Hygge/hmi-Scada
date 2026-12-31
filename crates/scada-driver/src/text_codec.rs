use scada_core::{TagDefinition, TagValue, TextEncoding as Encoding};

pub fn of(tag: &TagDefinition) -> Encoding {
    tag.format.as_ref().map(|f| f.encoding).unwrap_or_default()
}
pub fn decode(enc: Encoding, b: &[u8]) -> Result<TagValue, &'static str> {
    let s = match enc {
        Encoding::Ascii if !b.is_ascii() => return Err("非 ASCII 字节"),
        Encoding::Gbk => encoding_rs::GBK
            .decode_without_bom_handling_and_without_replacement(b)
            .ok_or("无效 GBK 字节序列")?
            .into_owned(),
        _ => std::str::from_utf8(b)
            .map_err(|_| "字符串不是有效 UTF-8")?
            .to_owned(),
    };
    Ok(TagValue::String(s))
}
pub fn encode(enc: Encoding, s: &str, capacity: usize) -> Result<Vec<u8>, &'static str> {
    if s.contains('\0') {
        return Err("文本含 NUL");
    }
    let bytes = match enc {
        Encoding::Ascii if !s.is_ascii() => return Err("文本包含非 ASCII 字符"),
        Encoding::Gbk => {
            let (b, _, bad) = encoding_rs::GBK.encode(s);
            if bad {
                return Err("字符无法用 GBK 表示");
            }
            b.into_owned()
        }
        _ => s.as_bytes().to_vec(),
    };
    if bytes.len() > capacity {
        return Err("编码后的字节数超过字符串容量");
    }
    Ok(bytes)
}
#[test]
fn strict_encoded_width() {
    let bytes = encode(Encoding::Gbk, "中文", 4).unwrap();
    assert_eq!(bytes, [0xd6, 0xd0, 0xce, 0xc4]);
    assert_eq!(
        decode(Encoding::Gbk, &bytes).unwrap(),
        TagValue::String("中文".into())
    );
    assert!(encode(Encoding::Ascii, "中文", 8).is_err());
    assert!(encode(Encoding::Gbk, "中文", 3).is_err());
    assert!(encode(Encoding::Gbk, "🌊", 8).is_err());
    assert!(decode(Encoding::Gbk, &[0x81]).is_err());
}
