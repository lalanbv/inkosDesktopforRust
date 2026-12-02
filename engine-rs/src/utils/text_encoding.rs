//! R82（1750 号）：文本编码自动探测与解码——TS `packages/core/src/utils/text-encoding.ts`
//! 逐值同构（同走 WHATWG Encoding Standard：`encoding_rs` vs 浏览器/Node `TextDecoder`）；
//! 共享 golden `text-encoding-vectors.json` 双端同读。
//!
//! 探测顺序（对齐 v13 深化三 §3 R82）：
//! 1. 空切片 → `utf-8`（high）；
//! 2. BOM 优先：`EF BB BF`（utf-8）/ `FF FE`（utf-16le）/ `FE FF`（utf-16be）；
//! 3. 二进制拒收（前 8192 字节含 NUL 或非打印控制字节 > 10%）；
//! 4. UTF-8 严格模式；
//! 5. GB18030 严格 vs Big5 严格（同时通过时短样本给 low 置信度提示人工确认）；
//! 6. 兜底宽松 GB18030 解码（low 置信度）。

use serde::{Deserialize, Serialize};

/// 编码名称（键面与 TS `TextEncodingName` 逐字对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextEncodingName {
    #[serde(rename = "utf-8")]
    Utf8,
    #[serde(rename = "utf-16le")]
    Utf16Le,
    #[serde(rename = "utf-16be")]
    Utf16Be,
    #[serde(rename = "gb18030")]
    Gb18030,
    #[serde(rename = "big5")]
    Big5,
    #[serde(rename = "binary")]
    Binary,
}

/// 探测置信度（与 TS `EncodingConfidence` 逐字对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EncodingConfidence {
    High,
    Medium,
    Low,
}

/// 探测与解码结果（与 TS `TextEncodingDetection` 逐键对齐）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextEncodingDetection {
    pub encoding: TextEncodingName,
    pub confidence: EncodingConfidence,
    pub from_bom: bool,
    pub is_binary: bool,
    pub text: Option<String>,
}

const BINARY_SAMPLE_LIMIT: usize = 8192;
const SCORE_CHAR_LIMIT: usize = 4096;

/// 常用简繁高频汉字与中文全角标点集合（与 TS `COMMON_CJK_STR` 逐字同表）。
const COMMON_CJK_STR: &str = "的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接必场件计管期市直德资命山金指克许统区保至队形社便空决治展马科司五基眼书非则听白却界达光放强即像难且权思王象完设式色路记南品住告类求据程北边死张该交规万取拉格望觉术领共确传师观清今切院让识候带导争运笑飞风步改收根干造言联持组每济车亲极林服快办议往元英士证近失转夫令准布始怎呢存未远叫台单影具罗字爱击流备兵连调深商算质团集百需价花党华城石级整浪易热曾错穿境窗章节卷這個人們來為國說時會對過發後裡經現當沒動還進樣開從實與長機點業兩間問應戰頭體見產話給門氣題變電數報結務場計統區決導運飛風寫讀書嗎吧啊雙眼睜處許遠燈動，。！？、：；“”‘’（）《》「」『』";

fn score_common_cjk(text: &str) -> usize {
    static SET: std::sync::OnceLock<std::collections::HashSet<char>> = std::sync::OnceLock::new();
    let set = SET.get_or_init(|| COMMON_CJK_STR.chars().collect());
    text.chars()
        .take(SCORE_CHAR_LIMIT)
        .filter(|ch| set.contains(ch))
        .count()
}

fn is_disallowed_control_byte(byte: u8) -> bool {
    if byte == 0x7f {
        return true;
    }
    if byte >= 0x20 {
        return false;
    }
    !matches!(byte, 0x09 | 0x0a | 0x0d | 0x0c | 0x1b)
}

fn looks_binary(bytes: &[u8]) -> bool {
    let sample_len = bytes.len().min(BINARY_SAMPLE_LIMIT);
    if sample_len == 0 {
        return false;
    }
    let mut control_count = 0usize;
    for &b in &bytes[..sample_len] {
        if b == 0x00 {
            return true;
        }
        if is_disallowed_control_byte(b) {
            control_count += 1;
        }
    }
    control_count * 10 > sample_len
}

fn has_at_least_non_ascii(bytes: &[u8], threshold: usize) -> bool {
    let mut count = 0usize;
    for &b in bytes {
        if b >= 0x80 {
            count += 1;
            if count >= threshold {
                return true;
            }
        }
    }
    false
}

fn try_decode_utf16_strict(bytes: &[u8], little_endian: bool) -> Option<String> {
    let (chunks, remainder) = bytes.as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    let units = chunks.iter().map(|&pair| {
        if little_endian {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    });
    let mut out = String::with_capacity(chunks.len().saturating_mul(3) / 2);
    for ch in std::char::decode_utf16(units) {
        out.push(ch.ok()?);
    }
    Some(out)
}

fn try_decode_strict(bytes: &[u8], encoding: TextEncodingName) -> Option<String> {
    match encoding {
        TextEncodingName::Utf8 => std::str::from_utf8(bytes).ok().map(str::to_string),
        TextEncodingName::Utf16Le => try_decode_utf16_strict(bytes, true),
        TextEncodingName::Utf16Be => try_decode_utf16_strict(bytes, false),
        TextEncodingName::Gb18030 => encoding_rs::GB18030
            .decode_without_bom_handling_and_without_replacement(bytes)
            .map(|cow| cow.into_owned()),
        TextEncodingName::Big5 => encoding_rs::BIG5
            .decode_without_bom_handling_and_without_replacement(bytes)
            .map(|cow| cow.into_owned()),
        TextEncodingName::Binary => None,
    }
}

/// 按指定编码显式解码（剥离对应 BOM；与 TS `decodeTextWithEncoding` 同构）。
pub fn decode_text_with_encoding(bytes: &[u8], encoding: TextEncodingName) -> Option<String> {
    let slice = match encoding {
        TextEncodingName::Utf8 => bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes),
        TextEncodingName::Utf16Le => bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes),
        TextEncodingName::Utf16Be => bytes.strip_prefix(&[0xfe, 0xff]).unwrap_or(bytes),
        TextEncodingName::Gb18030 | TextEncodingName::Big5 => bytes,
        TextEncodingName::Binary => return None,
    };
    let enc = match encoding {
        TextEncodingName::Utf8 => encoding_rs::UTF_8,
        TextEncodingName::Utf16Le => encoding_rs::UTF_16LE,
        TextEncodingName::Utf16Be => encoding_rs::UTF_16BE,
        TextEncodingName::Gb18030 => encoding_rs::GB18030,
        TextEncodingName::Big5 => encoding_rs::BIG5,
        TextEncodingName::Binary => return None,
    };
    Some(enc.decode_without_bom_handling(slice).0.into_owned())
}

/// 自动探测字节序列编码并解码（与 TS `detectAndDecodeText` 逐值同构）。
pub fn detect_and_decode_text(bytes: &[u8]) -> TextEncodingDetection {
    if bytes.is_empty() {
        return TextEncodingDetection {
            encoding: TextEncodingName::Utf8,
            confidence: EncodingConfidence::High,
            from_bom: false,
            is_binary: false,
            text: Some(String::new()),
        };
    }

    // 1. BOM 优先
    if let Some(rest) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        if let Some(decoded) = try_decode_strict(rest, TextEncodingName::Utf8) {
            return TextEncodingDetection {
                encoding: TextEncodingName::Utf8,
                confidence: EncodingConfidence::High,
                from_bom: true,
                is_binary: false,
                text: Some(decoded),
            };
        }
    }
    if let Some(rest) = bytes.strip_prefix(&[0xff, 0xfe]) {
        if let Some(decoded) = try_decode_strict(rest, TextEncodingName::Utf16Le) {
            return TextEncodingDetection {
                encoding: TextEncodingName::Utf16Le,
                confidence: EncodingConfidence::High,
                from_bom: true,
                is_binary: false,
                text: Some(decoded),
            };
        }
    }
    if let Some(rest) = bytes.strip_prefix(&[0xfe, 0xff]) {
        if let Some(decoded) = try_decode_strict(rest, TextEncodingName::Utf16Be) {
            return TextEncodingDetection {
                encoding: TextEncodingName::Utf16Be,
                confidence: EncodingConfidence::High,
                from_bom: true,
                is_binary: false,
                text: Some(decoded),
            };
        }
    }

    // 2. 二进制拒收
    if looks_binary(bytes) {
        return TextEncodingDetection {
            encoding: TextEncodingName::Binary,
            confidence: EncodingConfidence::High,
            from_bom: false,
            is_binary: true,
            text: None,
        };
    }

    // 3. UTF-8 严格模式
    if let Some(utf8_text) = try_decode_strict(bytes, TextEncodingName::Utf8) {
        return TextEncodingDetection {
            encoding: TextEncodingName::Utf8,
            confidence: EncodingConfidence::High,
            from_bom: false,
            is_binary: false,
            text: Some(utf8_text),
        };
    }

    // 4. GB18030 严格 vs Big5 严格
    let gb_text = try_decode_strict(bytes, TextEncodingName::Gb18030);
    let big5_text = try_decode_strict(bytes, TextEncodingName::Big5);

    match (gb_text, big5_text) {
        (Some(gb), Some(big5)) => {
            let gb_score = score_common_cjk(&gb);
            let big5_score = score_common_cjk(&big5);
            if big5_score > gb_score {
                let margin = big5_score - gb_score;
                let confidence = if bytes.len() < 24 || margin < 3 {
                    EncodingConfidence::Low
                } else if big5_score >= 6 && big5_score >= gb_score * 2 {
                    EncodingConfidence::High
                } else {
                    EncodingConfidence::Medium
                };
                TextEncodingDetection {
                    encoding: TextEncodingName::Big5,
                    confidence,
                    from_bom: false,
                    is_binary: false,
                    text: Some(big5),
                }
            } else {
                let margin = gb_score - big5_score;
                let confidence = if bytes.len() < 24 || margin < 3 {
                    EncodingConfidence::Low
                } else if gb_score >= 6 && gb_score >= big5_score * 2 {
                    EncodingConfidence::High
                } else {
                    EncodingConfidence::Medium
                };
                TextEncodingDetection {
                    encoding: TextEncodingName::Gb18030,
                    confidence,
                    from_bom: false,
                    is_binary: false,
                    text: Some(gb),
                }
            }
        }
        (Some(gb), None) => TextEncodingDetection {
            encoding: TextEncodingName::Gb18030,
            confidence: if has_at_least_non_ascii(bytes, 6) {
                EncodingConfidence::High
            } else {
                EncodingConfidence::Medium
            },
            from_bom: false,
            is_binary: false,
            text: Some(gb),
        },
        (None, Some(big5)) => TextEncodingDetection {
            encoding: TextEncodingName::Big5,
            confidence: if has_at_least_non_ascii(bytes, 6) {
                EncodingConfidence::High
            } else {
                EncodingConfidence::Medium
            },
            from_bom: false,
            is_binary: false,
            text: Some(big5),
        },
        (None, None) => TextEncodingDetection {
            encoding: TextEncodingName::Gb18030,
            confidence: EncodingConfidence::Low,
            from_bom: false,
            is_binary: false,
            text: decode_text_with_encoding(bytes, TextEncodingName::Gb18030),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/text-encoding-vectors.json");

    #[test]
    fn golden_locks_text_encoding_detection_across_engines() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        let vectors = golden["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 8, "编码探测向量地板不得缩水");
        for vector in vectors {
            let name = vector["name"].as_str().expect("name");
            let b64 = vector["bytesBase64"].as_str().expect("bytesBase64");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .expect("valid base64");
            let actual = serde_json::to_value(detect_and_decode_text(&bytes)).expect("serialize");
            assert_eq!(actual, vector["expected"], "编码探测漂移: {name}");
        }
    }
}
