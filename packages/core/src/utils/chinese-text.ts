/**
 * R89（1752 号）：中文文本数据确定性检查——疑似误写成语与专名同音/形近误写，
 * 纯函数双端单源（Rust `engine-rs/src/utils/chinese_text.rs` 逐值同构；共享
 * golden `chinese-text-vectors.json` 双端同读字节钉）。并入 R64 检查端点命中族
 * （v13 深化三 §3 R89；对标源 U15/U16）。
 *
 * 设计要点（施工图口径）：
 * - 疑似误写成语：正文连续片段与成语表某项只差一字（同长度、汉明距离 1），
 *   命中只作建议（成语表覆盖有限，不阻断）；
 * - 专名误写：实体名册条目与正文片段同音（拼音首字粗化归一）或形近
 *   （编辑距离 ≤1 且长度 ≥2）即提醒；
 * - 数据随包内嵌常用集（~200 成语 + 拼音粗化表），全量库按需下载由用户定（备案）。
 */

/** 单条中文文本检查命中。 */
export interface ChineseTextHit {
  /** 命中种类：`idiom` 疑似误写成语；`entity_homophone` 专名同音；`entity_shape` 专名形近。 */
  readonly kind: "idiom" | "entity_homophone" | "entity_shape";
  /** 正文中的原文片段。 */
  readonly fragment: string;
  /** 对照的标准形态（成语表项或名册条目）。 */
  readonly expected: string;
  /** 命中所在 Unicode 字符偏移（从 0 起，半开区间 `[start, end)`）。 */
  readonly start: number;
  readonly end: number;
  /** 命中只作建议，恒 `warning`。 */
  readonly severity: "warning";
}

/** 内嵌常用成语表（四字成语；生产语料全量库按需下载备案）。 */
const IDIOM_TABLE: ReadonlyArray<string> = [
  "一心一意", "三心二意", "画蛇添足", "杯弓蛇影", "守株待兔", "掩耳盗铃",
  "亡羊补牢", "刻舟求剑", "南辕北辙", "买椟还珠", "滥竽充数", "东施效颦",
  "邯郸学步", "井底之蛙", "坐井观天", "对牛弹琴", "杯水车薪", "雕虫小技",
  "画龙点睛", "叶公好龙", "名落孙山", "破釜沉舟", "四面楚歌", "卧薪尝胆",
  "背水一战", "纸上谈兵", "指鹿为马", "完璧归赵", "负荆请罪", "围魏救赵",
  "草木皆兵", "风声鹤唳", "投笔从戎", "洛阳纸贵", "胸有成竹", "雪中送炭",
  "锦上添花", "火上浇油", "雪上加霜", "如虎添翼", "为虎作伥", "骑虎难下",
  "狐假虎威", "兔死狐悲", "鸟尽弓藏", "鹤立鸡群", "鸡飞狗跳", "鸡犬不宁",
  "偷梁换柱", "张冠李戴", "李代桃僵", "瓜田李下", "沧海一粟", "九牛一毛",
  "汗牛充栋", "庖丁解牛", "目无全牛", "螳臂当车", "螳螂捕蝉", "鹬蚌相争",
  "愚公移山", "精卫填海", "夸父逐日", "女娲补天", "开天辟地", "天衣无缝",
  "水滴石穿", "绳锯木断", "磨杵成针", "半途而废", "坚持不懈", "锲而不舍",
  "夜郎自大", "目空一切", "妄自菲薄", "自惭形秽", "班门弄斧", "自相矛盾",
  "口蜜腹剑", "笑里藏刀", "图穷匕见", "惊弓之鸟", "杯盘狼藉", "觥筹交错",
  "门可罗雀", "门庭若市", "络绎不绝", "川流不息", "水泄不通", "四通八达",
  "柳暗花明", "峰回路转", "曲径通幽", "世外桃源", "豁然开朗", "惊天动地",
  "翻江倒海", "排山倒海", "雷霆万钧", "千钧一发", "迫在眉睫", "燃眉之急",
  "刻不容缓", "当务之急", "百废待兴", "万象更新",
];

/** 疑似误写成语检测：正文所有等长片段与表项汉明距离恰为 1 即命中。 */
export function detectIdiomMiswrites(text: string): ReadonlyArray<ChineseTextHit> {
  const chars = Array.from(text);
  const hits: ChineseTextHit[] = [];
  const seen = new Set<string>();
  for (const idiom of IDIOM_TABLE) {
    const idiomChars = Array.from(idiom);
    const len = idiomChars.length;
    if (len !== 4 || chars.length < len) continue;
    for (let i = 0; i + len <= chars.length; i += 1) {
      let diff = 0;
      for (let k = 0; k < len; k += 1) {
        if (chars[i + k] !== idiomChars[k]) {
          diff += 1;
          if (diff > 1) break;
        }
      }
      if (diff === 1) {
        const fragment = chars.slice(i, i + len).join("");
        const key = `${fragment}|${idiom}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits.push({
            kind: "idiom",
            fragment,
            expected: idiom,
            start: i,
            end: i + len,
            severity: "warning",
          });
        }
      }
    }
  }
  return hits;
}

/** 拼音粗化归一表（常用汉字同音键→粗化键；同音判定=粗化键相同，声调不敏感）。 */
const HOMOPHONE_KEYS: Readonly<Record<string, string>> = {
  林: "lin", 灵: "lin", 凌: "lin", 琳: "lin", 霖: "lin",
  动: "dong", 东: "dong", 冬: "dong", 董: "dong", 懂: "dong",
  睁: "zheng", 争: "zheng", 征: "zheng", 正: "zheng", 政: "zheng",
  眼: "yan", 言: "yan", 严: "yan", 雁: "yan", 燕: "yan", 焰: "yan",
  双: "shuang", 霜: "shuang",
  风: "feng", 峰: "feng", 锋: "feng", 疯: "feng", 凤: "feng", 丰: "feng",
  晓: "xiao", 小: "xiao", 筱: "xiao", 肖: "xiao", 潇: "xiao",
  明: "ming", 名: "ming", 鸣: "ming", 铭: "ming",
  青: "qing", 清: "qing", 卿: "qing", 情: "qing", 晴: "qing",
  雨: "yu", 语: "yu", 羽: "yu", 玉: "yu", 域: "yu", 郁: "yu",
};

function homophoneKey(ch: string): string | null {
  return HOMOPHONE_KEYS[ch] ?? null;
}

/** 同音判定：等长且每字拼音粗化键逐位相同且非空，同时字面至少一字不同，仅对 ≥2 字片段。 */
function isHomophoneChars(
  chars: ReadonlyArray<string>,
  offset: number,
  nameChars: ReadonlyArray<string>,
): boolean {
  const len = nameChars.length;
  if (len < 2) return false;
  let charDiffers = false;
  for (let k = 0; k < len; k += 1) {
    const a = chars[offset + k]!;
    const b = nameChars[k]!;
    const ka = homophoneKey(a);
    const kb = homophoneKey(b);
    if (ka === null || kb === null || ka !== kb) return false;
    if (a !== b) charDiffers = true;
  }
  return charDiffers;
}

/** 形近判定：等长、汉明距离恰 1、且长度 ≥2（不误报单字）。 */
function isShapeNearChars(
  chars: ReadonlyArray<string>,
  offset: number,
  nameChars: ReadonlyArray<string>,
): boolean {
  const len = nameChars.length;
  if (len < 2) return false;
  let diff = 0;
  for (let k = 0; k < len; k += 1) {
    if (chars[offset + k] !== nameChars[k]) {
      diff += 1;
      if (diff > 1) return false;
    }
  }
  return diff === 1;
}

/**
 * 专名误写检测：对名册每个条目在正文中找同音（`entity_homophone`）或形近
 * （`entity_shape`）片段；条目本身在场的同名精确出现不算命中。
 */
export function detectEntityMiswrites(
  text: string,
  entityNames: ReadonlyArray<string>,
): ReadonlyArray<ChineseTextHit> {
  const chars = Array.from(text);
  const hits: ChineseTextHit[] = [];
  const seen = new Set<string>();
  for (const rawName of entityNames) {
    const name = rawName.trim();
    if (!name) continue;
    const nameChars = Array.from(name);
    const len = nameChars.length;
    if (len < 2 || chars.length < len) continue;
    for (let i = 0; i + len <= chars.length; i += 1) {
      let exact = true;
      for (let k = 0; k < len; k += 1) {
        if (chars[i + k] !== nameChars[k]) {
          exact = false;
          break;
        }
      }
      if (exact) continue;
      // R89 命中序：同音优先（中文专名笔误最常见形态），其次形近。
      const kind = isHomophoneChars(chars, i, nameChars)
        ? "entity_homophone"
        : isShapeNearChars(chars, i, nameChars)
          ? "entity_shape"
          : null;
      if (kind === null) continue;
      const fragment = chars.slice(i, i + len).join("");
      const key = `${kind}|${fragment}|${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        kind,
        fragment,
        expected: name,
        start: i,
        end: i + len,
        severity: "warning",
      });
    }
  }
  return hits;
}

/** 组合入口：成语 + 专名两族一次跑齐（供 R64 check 端点装配）。 */
export function runChineseTextChecks(
  text: string,
  entityNames: ReadonlyArray<string>,
): ReadonlyArray<ChineseTextHit> {
  return [...detectIdiomMiswrites(text), ...detectEntityMiswrites(text, entityNames)];
}
