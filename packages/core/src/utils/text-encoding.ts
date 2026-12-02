/**
 * R82（1750 号）：文本编码自动探测与解码——纯函数双端单源（Rust
 * `engine-rs/src/utils/text_encoding.rs` `encoding_rs` 逐值同构；共享 golden
 * `text-encoding-vectors.json` 双端同读）。
 *
 * 浏览器安全约束：仅使用 WHATWG 标准 `TextDecoder`，零 `node:*` 导入，供 Studio
 * 导入向导经子路径 `@actalk/inkos-core/utils/text-encoding` 直接消费。
 *
 * 探测顺序（对齐 v13 深化三 §3 R82）：
 * 1. 空字节 → `utf-8`（high）；
 * 2. BOM 优先：`EF BB BF`（utf-8）/ `FF FE`（utf-16le）/ `FE FF`（utf-16be）；
 * 3. 二进制拒收（前 8192 字节含 NUL 或非打印控制字节 > 10%）；
 * 4. UTF-8 严格模式；
 * 5. GB18030 严格 vs Big5 严格（同时通过时按短样本给 low 置信度提示人工确认）；
 * 6. 兜底宽松 GB18030 解码（low 置信度）。
 */

export type TextEncodingName =
  | "utf-8"
  | "utf-16le"
  | "utf-16be"
  | "gb18030"
  | "big5"
  | "binary";

export type DecodableTextEncoding = Exclude<TextEncodingName, "binary">;

export type EncodingConfidence = "high" | "medium" | "low";

export interface TextEncodingDetection {
  readonly encoding: TextEncodingName;
  readonly confidence: EncodingConfidence;
  readonly fromBom: boolean;
  readonly isBinary: boolean;
  readonly text: string | null;
}

export const SUPPORTED_TEXT_ENCODINGS: ReadonlyArray<DecodableTextEncoding> = [
  "utf-8",
  "gb18030",
  "big5",
  "utf-16le",
  "utf-16be",
];

const BINARY_SAMPLE_LIMIT = 8192;
const SCORE_CHAR_LIMIT = 4096;

/**
 * 常用简繁高频汉字与中文全角标点集合（双端逐字同表）：
 * WHATWG 中 GB18030 的双字节合法码域是 Big5 的严格超集，单靠严格解码无法区分
 * Big5 繁体文本与 GB18030；对两种解码结果做高频字+中文标点命中计分，真实语料
 * 区分度 > 30:1，且短样本（<24 字节或分差 <3）自动降为 `low` 触发人工确认。
 */
const COMMON_CJK_STR =
  "的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接必场件计管期市直德资命山金指克许统区保至队形社便空决治展马科司五基眼书非则听白却界达光放强即像难且权思王象完设式色路记南品住告类求据程北边死张该交规万取拉格望觉术领共确传师观清今切院让识候带导争运笑飞风步改收根干造言联持组每济车亲极林服快办议往元英士证近失转夫令准布始怎呢存未远叫台单影具罗字爱击流备兵连调深商算质团集百需价花党华城石级整浪易热曾错穿境窗章节卷這個人們來為國說時會對過發後裡經現當沒動還進樣開從實與長機點業兩間問應戰頭體見產話給門氣題變電數報結務場計統區決導運飛風寫讀書嗎吧啊雙眼睜處許遠燈動，。！？、：；“”‘’（）《》「」『』";

const COMMON_CJK_SET = new Set<string>(COMMON_CJK_STR);

function scoreCommonCjk(text: string): number {
  let score = 0;
  let count = 0;
  for (const ch of text) {
    if (COMMON_CJK_SET.has(ch)) score += 1;
    count += 1;
    if (count >= SCORE_CHAR_LIMIT) break;
  }
  return score;
}

function isDisallowedControlByte(byte: number): boolean {
  if (byte === 0x7f) return true;
  if (byte >= 0x20) return false;
  return (
    byte !== 0x09 &&
    byte !== 0x0a &&
    byte !== 0x0d &&
    byte !== 0x0c &&
    byte !== 0x1b
  );
}

function looksBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.length, BINARY_SAMPLE_LIMIT);
  if (sampleLen === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i]!;
    if (b === 0x00) return true;
    if (isDisallowedControlByte(b)) {
      controlCount += 1;
    }
  }
  return controlCount * 10 > sampleLen;
}

function tryDecodeStrict(
  bytes: Uint8Array,
  encoding: DecodableTextEncoding,
): string | null {
  if ((encoding === "utf-16le" || encoding === "utf-16be") && bytes.length % 2 !== 0) {
    return null;
  }
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function hasAtLeastNonAsciiBytes(bytes: Uint8Array, threshold: number): boolean {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i]! >= 0x80) {
      count += 1;
      if (count >= threshold) return true;
    }
  }
  return false;
}

/** 按指定编码显式解码（剥离对应 BOM；供导入界面手动切换编码刷新预览）。 */
export function decodeTextWithEncoding(
  bytes: Uint8Array,
  encoding: DecodableTextEncoding,
): string {
  let slice = bytes;
  if (
    encoding === "utf-8" &&
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    slice = bytes.subarray(3);
  } else if (
    encoding === "utf-16le" &&
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xfe
  ) {
    slice = bytes.subarray(2);
  } else if (
    encoding === "utf-16be" &&
    bytes.length >= 2 &&
    bytes[0] === 0xfe &&
    bytes[1] === 0xff
  ) {
    slice = bytes.subarray(2);
  }
  return new TextDecoder(encoding, { fatal: false, ignoreBOM: true }).decode(slice);
}

/** 自动探测字节序列编码并解码（与 Rust `detect_and_decode_text` 逐值同构）。 */
export function detectAndDecodeText(bytes: Uint8Array): TextEncodingDetection {
  if (bytes.length === 0) {
    return {
      encoding: "utf-8",
      confidence: "high",
      fromBom: false,
      isBinary: false,
      text: "",
    };
  }

  // 1. BOM 优先
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    const rest = bytes.subarray(3);
    const decoded = tryDecodeStrict(rest, "utf-8");
    if (decoded !== null) {
      return {
        encoding: "utf-8",
        confidence: "high",
        fromBom: true,
        isBinary: false,
        text: decoded,
      };
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const rest = bytes.subarray(2);
    const decoded = tryDecodeStrict(rest, "utf-16le");
    if (decoded !== null) {
      return {
        encoding: "utf-16le",
        confidence: "high",
        fromBom: true,
        isBinary: false,
        text: decoded,
      };
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const rest = bytes.subarray(2);
    const decoded = tryDecodeStrict(rest, "utf-16be");
    if (decoded !== null) {
      return {
        encoding: "utf-16be",
        confidence: "high",
        fromBom: true,
        isBinary: false,
        text: decoded,
      };
    }
  }

  // 2. 二进制拒收
  if (looksBinary(bytes)) {
    return {
      encoding: "binary",
      confidence: "high",
      fromBom: false,
      isBinary: true,
      text: null,
    };
  }

  // 3. UTF-8 严格模式
  const utf8Text = tryDecodeStrict(bytes, "utf-8");
  if (utf8Text !== null) {
    return {
      encoding: "utf-8",
      confidence: "high",
      fromBom: false,
      isBinary: false,
      text: utf8Text,
    };
  }

  // 4. GB18030 严格 vs Big5 严格（短文本互判给低置信度提醒人工确认）
  const gbText = tryDecodeStrict(bytes, "gb18030");
  const big5Text = tryDecodeStrict(bytes, "big5");

  if (gbText !== null && big5Text !== null) {
    const gbScore = scoreCommonCjk(gbText);
    const big5Score = scoreCommonCjk(big5Text);
    if (big5Score > gbScore) {
      const margin = big5Score - gbScore;
      const confidence: EncodingConfidence =
        bytes.length < 24 || margin < 3
          ? "low"
          : big5Score >= 6 && big5Score >= gbScore * 2
            ? "high"
            : "medium";
      return {
        encoding: "big5",
        confidence,
        fromBom: false,
        isBinary: false,
        text: big5Text,
      };
    }
    const margin = gbScore - big5Score;
    const confidence: EncodingConfidence =
      bytes.length < 24 || margin < 3
        ? "low"
        : gbScore >= 6 && gbScore >= big5Score * 2
          ? "high"
          : "medium";
    return {
      encoding: "gb18030",
      confidence,
      fromBom: false,
      isBinary: false,
      text: gbText,
    };
  }
  if (gbText !== null) {
    return {
      encoding: "gb18030",
      confidence: hasAtLeastNonAsciiBytes(bytes, 6) ? "high" : "medium",
      fromBom: false,
      isBinary: false,
      text: gbText,
    };
  }
  if (big5Text !== null) {
    return {
      encoding: "big5",
      confidence: hasAtLeastNonAsciiBytes(bytes, 6) ? "high" : "medium",
      fromBom: false,
      isBinary: false,
      text: big5Text,
    };
  }

  // 5. 兜底宽松 GB18030（低置信度，界面提示手动核对切换）
  return {
    encoding: "gb18030",
    confidence: "low",
    fromBom: false,
    isBinary: false,
    text: decodeTextWithEncoding(bytes, "gb18030"),
  };
}
