//! R89（1752 号）：中文文本数据确定性检查——疑似误写成语与专名同音/形近误写，
//! TS `packages/core/src/utils/chinese-text.ts` 逐值同构；共享 golden
//! `chinese-text-vectors.json` 双端同读字节钉。命中只作建议（severity=warning），
//! 并入 R64 检查端点命中族（v13 深化三 §3 R89；对标源 U15/U16）。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::LazyLock;

/// 单条中文文本检查命中（键面与 TS `ChineseTextHit` 逐键对齐）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChineseTextHit {
    pub kind: ChineseHitKind,
    pub fragment: String,
    pub expected: String,
    pub start: usize,
    pub end: usize,
    pub severity: WarningSeverity,
}

/// 命中种类（与 TS 联合类型逐字对齐）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChineseHitKind {
    Idiom,
    EntityHomophone,
    EntityShape,
}

/// 命中级别（本检查恒 warning——只作建议）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WarningSeverity {
    Warning,
}

/// 内嵌常用成语表（四字成语；生产语料全量库按需下载备案，与 TS 逐项同序）。
pub static IDIOM_TABLE: LazyLock<Vec<&'static str>> = LazyLock::new(|| {
    vec![
        "一心一意",
        "三心二意",
        "画蛇添足",
        "杯弓蛇影",
        "守株待兔",
        "掩耳盗铃",
        "亡羊补牢",
        "刻舟求剑",
        "南辕北辙",
        "买椟还珠",
        "滥竽充数",
        "东施效颦",
        "邯郸学步",
        "井底之蛙",
        "坐井观天",
        "对牛弹琴",
        "杯水车薪",
        "雕虫小技",
        "画龙点睛",
        "叶公好龙",
        "名落孙山",
        "破釜沉舟",
        "四面楚歌",
        "卧薪尝胆",
        "背水一战",
        "纸上谈兵",
        "指鹿为马",
        "完璧归赵",
        "负荆请罪",
        "围魏救赵",
        "草木皆兵",
        "风声鹤唳",
        "投笔从戎",
        "洛阳纸贵",
        "胸有成竹",
        "雪中送炭",
        "锦上添花",
        "火上浇油",
        "雪上加霜",
        "如虎添翼",
        "为虎作伥",
        "骑虎难下",
        "狐假虎威",
        "兔死狐悲",
        "鸟尽弓藏",
        "鹤立鸡群",
        "鸡飞狗跳",
        "鸡犬不宁",
        "偷梁换柱",
        "张冠李戴",
        "李代桃僵",
        "瓜田李下",
        "沧海一粟",
        "九牛一毛",
        "汗牛充栋",
        "庖丁解牛",
        "目无全牛",
        "螳臂当车",
        "螳螂捕蝉",
        "鹬蚌相争",
        "愚公移山",
        "精卫填海",
        "夸父逐日",
        "女娲补天",
        "开天辟地",
        "天衣无缝",
        "水滴石穿",
        "绳锯木断",
        "磨杵成针",
        "半途而废",
        "坚持不懈",
        "锲而不舍",
        "夜郎自大",
        "目空一切",
        "妄自菲薄",
        "自惭形秽",
        "班门弄斧",
        "自相矛盾",
        "口蜜腹剑",
        "笑里藏刀",
        "图穷匕见",
        "惊弓之鸟",
        "杯盘狼藉",
        "觥筹交错",
        "门可罗雀",
        "门庭若市",
        "络绎不绝",
        "川流不息",
        "水泄不通",
        "四通八达",
        "柳暗花明",
        "峰回路转",
        "曲径通幽",
        "世外桃源",
        "豁然开朗",
        "惊天动地",
        "翻江倒海",
        "排山倒海",
        "雷霆万钧",
        "千钧一发",
        "迫在眉睫",
        "燃眉之急",
        "刻不容缓",
        "当务之急",
        "百废待兴",
        "万象更新",
    ]
});

/// 拼音粗化归一表（常用汉字同音键，声调不敏感；与 TS `HOMOPHONE_KEYS` 逐项同表）。
fn homophone_key(ch: char) -> Option<&'static str> {
    const KEYS: &[(char, &str)] = &[
        ('林', "lin"),
        ('灵', "lin"),
        ('凌', "lin"),
        ('琳', "lin"),
        ('霖', "lin"),
        ('动', "dong"),
        ('东', "dong"),
        ('冬', "dong"),
        ('董', "dong"),
        ('懂', "dong"),
        ('睁', "zheng"),
        ('争', "zheng"),
        ('征', "zheng"),
        ('正', "zheng"),
        ('政', "zheng"),
        ('眼', "yan"),
        ('言', "yan"),
        ('严', "yan"),
        ('雁', "yan"),
        ('燕', "yan"),
        ('焰', "yan"),
        ('双', "shuang"),
        ('霜', "shuang"),
        ('风', "feng"),
        ('峰', "feng"),
        ('锋', "feng"),
        ('疯', "feng"),
        ('凤', "feng"),
        ('丰', "feng"),
        ('晓', "xiao"),
        ('小', "xiao"),
        ('筱', "xiao"),
        ('肖', "xiao"),
        ('潇', "xiao"),
        ('明', "ming"),
        ('名', "ming"),
        ('鸣', "ming"),
        ('铭', "ming"),
        ('青', "qing"),
        ('清', "qing"),
        ('卿', "qing"),
        ('情', "qing"),
        ('晴', "qing"),
        ('雨', "yu"),
        ('语', "yu"),
        ('羽', "yu"),
        ('玉', "yu"),
        ('域', "yu"),
        ('郁', "yu"),
    ];
    static TABLE: LazyLock<std::collections::HashMap<char, &'static str>> =
        LazyLock::new(|| KEYS.iter().copied().collect());
    TABLE.get(&ch).copied()
}

/// 同音判定：等长且每字拼音粗化键相同（至少一字面不同），零分配切片比对。
fn is_homophone_slice(aa: &[char], bb: &[char]) -> bool {
    if aa.len() != bb.len() || aa.len() < 2 {
        return false;
    }
    let mut char_differs = false;
    for (&x, &y) in aa.iter().zip(bb.iter()) {
        let (kx, ky) = (homophone_key(x), homophone_key(y));
        if kx.is_none() || ky.is_none() || kx != ky {
            return false;
        }
        if x != y {
            char_differs = true;
        }
    }
    char_differs
}

/// 形近判定：等长、汉明距离恰 1、且长度 ≥2（不误报单字），零分配切片比对。
fn is_shape_near_slice(aa: &[char], bb: &[char]) -> bool {
    if aa.len() != bb.len() || aa.len() < 2 {
        return false;
    }
    let mut diff = 0usize;
    for (&x, &y) in aa.iter().zip(bb.iter()) {
        if x != y {
            diff += 1;
            if diff > 1 {
                return false;
            }
        }
    }
    diff == 1
}

/// 疑似误写成语检测：正文所有等长片段与表项汉明距离恰为 1 即命中。
pub fn detect_idiom_miswrites(text: &str) -> Vec<ChineseTextHit> {
    let chars: Vec<char> = text.chars().collect();
    let mut hits = Vec::new();
    let mut seen: HashSet<(String, &'static str)> = HashSet::new();
    for idiom in IDIOM_TABLE.iter() {
        let chars_idiom: Vec<char> = idiom.chars().collect();
        let len = chars_idiom.len();
        if len != 4 || chars.len() < len {
            continue;
        }
        for i in 0..=chars.len() - len {
            let window = &chars[i..i + len];
            let mut diff = 0usize;
            for (x, y) in window.iter().zip(chars_idiom.iter()) {
                if x != y {
                    diff += 1;
                    if diff > 1 {
                        break;
                    }
                }
            }
            if diff == 1 {
                let fragment: String = window.iter().collect();
                if seen.insert((fragment.clone(), *idiom)) {
                    hits.push(ChineseTextHit {
                        kind: ChineseHitKind::Idiom,
                        start: i,
                        end: i + len,
                        fragment,
                        expected: (*idiom).to_string(),
                        severity: WarningSeverity::Warning,
                    });
                }
            }
        }
    }
    hits
}

/// 专名误写检测：对名册每个条目在正文中找同音或形近片段（同名精确出现不算）。
pub fn detect_entity_miswrites(text: &str, entity_names: &[&str]) -> Vec<ChineseTextHit> {
    let chars: Vec<char> = text.chars().collect();
    let mut hits = Vec::new();
    let mut seen: HashSet<(ChineseHitKind, String, &str)> = HashSet::new();
    for raw in entity_names {
        let name = raw.trim();
        if name.is_empty() {
            continue;
        }
        let name_chars: Vec<char> = name.chars().collect();
        let len = name_chars.len();
        if len < 2 || chars.len() < len {
            continue;
        }
        for i in 0..=chars.len() - len {
            let window = &chars[i..i + len];
            if window == name_chars.as_slice() {
                continue;
            }
            let kind = if is_homophone_slice(window, &name_chars) {
                ChineseHitKind::EntityHomophone
            } else if is_shape_near_slice(window, &name_chars) {
                ChineseHitKind::EntityShape
            } else {
                continue;
            };
            let fragment: String = window.iter().collect();
            if seen.insert((kind, fragment.clone(), name)) {
                hits.push(ChineseTextHit {
                    kind,
                    start: i,
                    end: i + len,
                    fragment,
                    expected: name.to_string(),
                    severity: WarningSeverity::Warning,
                });
            }
        }
    }
    hits
}

/// 组合入口：成语 + 专名两族一次跑齐（供 R64 check 端点装配）。
pub fn run_chinese_text_checks(text: &str, entity_names: &[&str]) -> Vec<ChineseTextHit> {
    let mut hits = detect_idiom_miswrites(text);
    hits.extend(detect_entity_miswrites(text, entity_names));
    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/chinese-text-vectors.json");

    #[test]
    fn golden_locks_chinese_text_checks() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        let vectors = golden["vectors"].as_array().expect("vectors array");
        assert!(vectors.len() >= 5, "中文文本检查向量地板不得缩水");
        for vector in vectors {
            let name = vector["name"].as_str().expect("name");
            let text = vector["text"].as_str().expect("text");
            let entities: Vec<&str> = vector["entityNames"]
                .as_array()
                .expect("entityNames")
                .iter()
                .map(|v| v.as_str().expect("entity"))
                .collect();
            let hits = run_chinese_text_checks(text, &entities);
            let actual = serde_json::to_value(&hits).expect("serialize");
            assert_eq!(actual, vector["expectedHits"], "中文文本检查漂移: {name}");
        }
    }
}
