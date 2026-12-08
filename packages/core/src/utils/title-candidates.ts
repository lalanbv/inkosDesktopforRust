/**
 * R118（1812 号）：书名候选纯函数——提示词转义、双语结构化提示构建与双层解析
 * （JSON 结构化提取 + 逐行回退 + 规范化去重 + Unicode 标量值长度上限）。
 *
 * 与 `engine-rs/src/utils/title_candidates.rs` 逐值同构，共享 golden
 * `packages/core/src/__tests__/golden/title-candidates-vectors.json` 双端锁死。
 * 零 `node:*` 依赖，浏览器端与服务端均可安全导入。
 */

export const DEFAULT_TITLE_CANDIDATE_COUNT = 10;
export const MAX_TITLE_CANDIDATE_COUNT = 20;
export const MAX_TITLE_LENGTH = 40;
export const MAX_POSITIONING_LENGTH = 120;
export const MAX_PREMISE_PROMPT_LENGTH = 2000;

export interface TitleCandidate {
  readonly title: string;
  readonly positioning: string;
}

export interface TitleCandidatesPromptInput {
  readonly premise: string;
  readonly genreLabel?: string;
  readonly count: number;
  readonly language: "zh" | "en";
}

export interface TitleCandidatesPrompt {
  readonly system: string;
  readonly user: string;
}

/** 校验题材 ID 不含路径分隔符、NUL 或上级跳转，防止拼接盘路径越界。 */
export function isSafeGenreId(genreId: string): boolean {
  const trimmed = genreId.trim();
  if (!trimmed) return false;
  if (/[/\\\0]/.test(trimmed)) return false;
  if (trimmed.includes("..")) return false;
  return true;
}

/** 按 Unicode 标量值（code point）截断，零数组分配且与 Rust `.chars().take(n)` 等价。 */
function truncateCodePoints(raw: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  let count = 0;
  let utf16End = 0;
  for (const ch of raw) {
    if (count >= maxChars) {
      return raw.slice(0, utf16End);
    }
    count += 1;
    utf16End += ch.length;
  }
  return raw;
}

/**
 * 入提示前转义（施工图 v18 §3.3 风险对策）：
 * 对反斜杠、引号、花括号做确定性转义，空白控制符折为单空格、其余控制符剥离。
 * 同样可用于将用户选中的候选书名安全嵌入后续建书/地基修订提示。
 */
export function escapeForPrompt(raw: string): string {
  let needsEscape = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x5c || // \
      code === 0x22 || // "
      code === 0x27 || // '
      code === 0x7b || // {
      code === 0x7d // }
    ) {
      needsEscape = true;
      break;
    }
  }
  if (!needsEscape) return raw;

  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0d) {
      // \r\n 合并为单个空格
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
        i += 1;
      }
      out += " ";
    } else if (code === 0x0a || code === 0x09) {
      out += " ";
    } else if (code < 0x20 || code === 0x7f) {
      // 跳过其他 ASCII 控制字符
    } else if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x27) {
      out += "\\'";
    } else if (code === 0x7b) {
      out += "\\{";
    } else if (code === 0x7d) {
      out += "\\}";
    } else {
      out += raw[i];
    }
  }
  return out;
}

const SYSTEM_PROMPT_ZH = [
  "你是网文与出版图书的书名策划编辑。",
  "根据故事前提与题材，给出风格各异、有吸引力的候选书名，并为每个书名配一句定位。",
  "只输出一个合法的 JSON 对象，不要输出任何额外说明或正文：",
  '{"candidates":[{"title":"简洁书名","positioning":"一句核心定位与卖点"}]}',
  "规则：",
  "- 所有书名不得重复，简洁醒目（不超过 40 字），不带书名号或外层引号。",
  "- 每句定位为一句简明卖点说明（不超过 120 字）。",
  "- 书名与定位均使用中文，贴合所给题材气质。",
].join("\n");

const SYSTEM_PROMPT_EN = [
  "You are a commercial fiction title strategist.",
  "Generate distinct, compelling book title candidates with a one-sentence positioning hook for each.",
  "Output ONLY a valid JSON object matching this exact schema (no markdown explanation, no extra text):",
  '{"candidates":[{"title":"Concise Book Title","positioning":"One-sentence market positioning and hook."}]}',
  "Rules:",
  "- Every title must be unique, concise (at most 40 characters), and free of surrounding quotes or brackets.",
  "- Every positioning must be a single clear sentence (at most 120 characters).",
  "- Match the requested language and genre tone.",
].join("\n");

/**
 * 构建双语书名候选提示词。
 * 系统段保持纯静态（不含前提/题材/数量），保护 R80 提示缓存前缀稳定性。
 */
export function buildTitleCandidatesPrompt(input: TitleCandidatesPromptInput): TitleCandidatesPrompt {
  const clampedCount = Math.max(1, Math.min(MAX_TITLE_CANDIDATE_COUNT, Math.trunc(input.count)));
  const safePremise = escapeForPrompt(
    truncateCodePoints(input.premise.trim(), MAX_PREMISE_PROMPT_LENGTH),
  );
  const rawGenre = input.genreLabel?.trim() ?? "";
  const safeGenre = rawGenre ? escapeForPrompt(truncateCodePoints(rawGenre, 80)) : "";

  if (input.language === "en") {
    const userLines = [`Generate ${clampedCount} book title candidates for the following story.`];
    if (safeGenre) userLines.push(`Genre: ${safeGenre}`);
    userLines.push(`Premise: ${safePremise}`);
    return { system: SYSTEM_PROMPT_EN, user: userLines.join("\n") };
  }

  const userLines = [`请为以下故事生成 ${clampedCount} 个候选书名与对应的一句定位。`];
  if (safeGenre) userLines.push(`题材：${safeGenre}`);
  userLines.push(`故事前提：${safePremise}`);
  return { system: SYSTEM_PROMPT_ZH, user: userLines.join("\n") };
}

const WRAP_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["**", "**"],
  ["*", "*"],
  ["《", "》"],
  ["〈", "〉"],
  ["「", "」"],
  ["『", "』"],
  ["【", "】"],
  ["“", "”"],
  ["‘", "’"],
  ['"', '"'],
  ["'", "'"],
];

const POSITIONING_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["“", "”"],
];

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function stripWrappingPairs(raw: string): string {
  let current = raw;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of WRAP_PAIRS) {
      if (
        current.length > open.length + close.length &&
        current.startsWith(open) &&
        current.endsWith(close)
      ) {
        const inner = current.slice(open.length, current.length - close.length).trim();
        if (inner.length > 0) {
          current = inner;
          changed = true;
          break;
        }
      }
    }
  }
  return current;
}

function cleanTitle(raw: string): string | null {
  const collapsed = collapseWhitespace(raw);
  if (!collapsed) return null;
  const unwrapped = stripWrappingPairs(collapsed);
  const capped = truncateCodePoints(unwrapped, MAX_TITLE_LENGTH).trim();
  return capped.length > 0 ? capped : null;
}

function cleanPositioning(raw: string): string {
  let current = collapseWhitespace(raw);
  for (const [open, close] of POSITIONING_QUOTE_PAIRS) {
    if (
      current.length > open.length + close.length &&
      current.startsWith(open) &&
      current.endsWith(close)
    ) {
      const inner = current.slice(open.length, current.length - close.length).trim();
      if (inner.length > 0) {
        current = inner;
        break;
      }
    }
  }
  return truncateCodePoints(current, MAX_POSITIONING_LENGTH).trim();
}

const DEDUP_SKIP_PUNCT = new Set([
  "《", "》", "〈", "〉", "「", "」", "『", "』", "【", "】",
  '"', "'", "“", "”", "‘", "’",
  ".", ",", "!", "?", ";", ":", "(", ")", "[", "]", "{", "}",
  "—", "–", "-", "·", "•", "、", "，", "。", "！", "？", "；", "：", "（", "）",
  "*", "=", "~", "#", "_",
]);

function dedupKey(title: string): string {
  let out = "";
  for (const ch of title) {
    if (/\s/.test(ch) || DEDUP_SKIP_PUNCT.has(ch)) continue;
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32);
    } else {
      out += ch;
    }
  }
  return out;
}

function pushCandidate(
  out: TitleCandidate[],
  seen: Set<string>,
  rawTitle: string,
  rawPositioning: string,
  limit: number,
): boolean {
  if (out.length >= limit) return false;
  const title = cleanTitle(rawTitle);
  if (!title) return false;
  const key = dedupKey(title);
  // E1（1814 号）：纯标点/分隔线（"---" / "***" / "《 》" 等）去重键为空，绝非有效书名。
  if (key.length === 0) return false;
  if (seen.has(key)) return false;
  seen.add(key);
  out.push({ title, positioning: cleanPositioning(rawPositioning) });
  return true;
}

function extractFencedBlock(raw: string): string | null {
  const start = raw.indexOf("```");
  if (start < 0) return null;
  const afterTicks = raw.indexOf("\n", start + 3);
  if (afterTicks < 0) return null;
  const end = raw.indexOf("```", afterTicks + 1);
  if (end < 0) return null;
  const inner = raw.slice(afterTicks + 1, end).trim();
  return inner.length > 0 ? inner : null;
}

function extractDelimitedSlice(raw: string, open: string, close: string): string | null {
  const start = raw.indexOf(open);
  const end = raw.lastIndexOf(close);
  if (start < 0 || end <= start) return null;
  return raw.slice(start, end + 1);
}

function parseJsonValue(raw: string): unknown | null {
  const attempts: string[] = [];
  const fenced = extractFencedBlock(raw);
  if (fenced) attempts.push(fenced);
  const trimmed = raw.trim();
  if (trimmed) attempts.push(trimmed);

  const objStart = raw.indexOf("{");
  const arrStart = raw.indexOf("[");
  const firstObj = objStart >= 0 && (arrStart < 0 || objStart < arrStart);
  const objSlice = extractDelimitedSlice(raw, "{", "}");
  const arrSlice = extractDelimitedSlice(raw, "[", "]");
  if (firstObj) {
    if (objSlice) attempts.push(objSlice);
    if (arrSlice) attempts.push(arrSlice);
  } else {
    if (arrSlice) attempts.push(arrSlice);
    if (objSlice) attempts.push(objSlice);
  }

  for (const snippet of attempts) {
    try {
      return JSON.parse(snippet);
    } catch {
      // 尝试下一候选片段
    }
  }
  return null;
}

function parseFromJson(raw: string, limit: number): TitleCandidate[] {
  const parsed = parseJsonValue(raw);
  if (parsed === null || typeof parsed !== "object") return [];

  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.candidates)) items = obj.candidates;
    else if (Array.isArray(obj.titles)) items = obj.titles;
    else if (Array.isArray(obj.items)) items = obj.items;
  }
  if (!items) return [];

  const out: TitleCandidate[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    if (out.length >= limit) break;
    if (typeof entry === "string") {
      pushCandidate(out, seen, entry, "", limit);
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const rawTitle = typeof rec.title === "string"
        ? rec.title
        : typeof rec.name === "string"
          ? rec.name
          : "";
      const rawPos =
        typeof rec.positioning === "string" ? rec.positioning
          : typeof rec.tagline === "string" ? rec.tagline
            : typeof rec.hook === "string" ? rec.hook
              : typeof rec.description === "string" ? rec.description
                : typeof rec.reason === "string" ? rec.reason
                  : "";
      pushCandidate(out, seen, rawTitle, rawPos, limit);
    }
  }
  return out;
}

function isJsonNoiseLine(line: string): boolean {
  if (/^[\s{}\[\],:]+$/.test(line)) return true;
  if (line.startsWith('"') && (line.endsWith("[") || line.endsWith("{"))) return true;
  return false;
}

function stripListPrefix(line: string): string {
  // 括号编号：(1) / （1） / [1]
  const wrappedNum = line.match(/^(?:[（(\[])\d{1,3}[）)\]]\s*(.*)$/);
  if (wrappedNum) return wrappedNum[1].trimStart();
  // 数字序号：1. / 1、 / 1) / 1） / 1]（不伤及 "1984纪元" 等数字开头书名）
  const bareNum = line.match(/^\d{1,3}[.、)）\]]\s*(.*)$/);
  if (bareNum) return bareNum[1].trimStart();
  // 列表符号："- " / "* " 须后跟空白（不伤及 "**书名**"）；"•" / "·" 任意后缀均可
  const dashOrStar = line.match(/^[-*]\s+(.*)$/);
  if (dashOrStar) return dashOrStar[1].trimStart();
  const bullet = line.match(/^[•·]\s*(.*)$/);
  if (bullet) return bullet[1].trimStart();
  return line;
}

const LINE_SEPARATORS: ReadonlyArray<string> = [
  " —— ",
  "——",
  " — ",
  "—",
  " - ",
  " – ",
  " | ",
  "｜",
  "：",
  ": ",
];

function splitTitleAndPositioning(line: string): readonly [string, string] {
  for (const sep of LINE_SEPARATORS) {
    const idx = line.indexOf(sep);
    if (idx > 0) {
      const left = line.slice(0, idx).trim();
      const right = line.slice(idx + sep.length).trim();
      if (left.length > 0 && right.length > 0) {
        return [left, right];
      }
    }
  }
  return [line, ""];
}

function isIntroPromptLine(stripped: string, hadPrefix: boolean): boolean {
  if (hadPrefix) return false;
  const unwrapped = stripWrappingPairs(stripped);
  return unwrapped.endsWith("：") || unwrapped.endsWith(":");
}

function parseFromLines(raw: string, limit: number): TitleCandidate[] {
  const out: TitleCandidate[] = [];
  const seen = new Set<string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    if (out.length >= limit) break;
    const line = rawLine.trim();
    if (!line || line.startsWith("```") || isJsonNoiseLine(line)) continue;
    const stripped = stripListPrefix(line).trim();
    if (!stripped) continue;
    const hadPrefix = stripped !== line;
    if (isIntroPromptLine(stripped, hadPrefix)) continue;
    const [rawTitle, rawPos] = splitTitleAndPositioning(stripped);
    pushCandidate(out, seen, rawTitle, rawPos, limit);
  }
  return out;
}

/**
 * 解析模型输出为去重、限长、限数的书名候选列表：
 * 优先解析结构化 JSON（含围栏与顶层数组），失败或空结果时自动退化到逐行解析。
 */
export function parseTitleCandidates(
  raw: string,
  maxCount: number = DEFAULT_TITLE_CANDIDATE_COUNT,
): TitleCandidate[] {
  const limit = Math.max(0, Math.min(MAX_TITLE_CANDIDATE_COUNT, Math.trunc(maxCount)));
  if (limit === 0 || !raw.trim()) return [];
  const fromJson = parseFromJson(raw, limit);
  if (fromJson.length > 0) return fromJson;
  return parseFromLines(raw, limit);
}
