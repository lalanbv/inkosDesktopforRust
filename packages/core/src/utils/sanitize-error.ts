/**
 * R92（1724 号）：错误与日志脱敏纯函数（与 engine-rs/src/utils/sanitize_error.rs
 * 逐字符同构，共享 golden `sanitize-error-vectors.json` 双向锁死）。
 *
 * 规则顺序（四步确定性管线，只动「值」不动有用诊断信息）：
 * 1. 显式传入的当前密钥（长度 ≥ 6 字符，按长度降序，含原值与 encodeURIComponent 形态）精确替换；
 * 2. 查询串敏感参数（前导 `?`/`&`，大小写不敏感 `key|api_key|apikey|token|access_token|signature`）的值替换；
 * 3. `Bearer <val>` 与 `x-goog-api-key` 请求头/JSON 字段值替换；
 * 4. 可选超长截断（按 Unicode 标量值计数，超过 `maxChars` 截断并追加 `…`；日志通道传 `null` 不截断）。
 */

export const REDACTED = "[REDACTED]";
export const DEFAULT_MAX_ERROR_CHARS = 2000;
const MIN_EXACT_SECRET_CHARS = 6;

const QUERY_SECRET_RE =
  /([?&](?:api_key|apikey|access_token|token|signature|key)=)([^&#\s"'`,}\])>]+)/giu;

const BEARER_SECRET_RE =
  /(^|[^A-Za-z0-9_])(Bearer[ \t]+)([^\s"'`,}\])>]+)/giu;

const GOOG_HEADER_SECRET_RE =
  /(x-goog-api-key["']?\s*:\s*["']?)([^\s"'`,}\])>]+)/giu;

export function sanitizeErrorText(
  text: string,
  secrets: readonly string[] = [],
  maxChars: number | null = DEFAULT_MAX_ERROR_CHARS,
): string {
  let out = text;

  // 1. 精确密钥替换（长串优先，含原值与 URL 编码形态）
  if (secrets.length > 0) {
    const needles = new Set<string>();
    for (const raw of secrets) {
      const trimmed = raw.trim();
      if (Array.from(trimmed).length < MIN_EXACT_SECRET_CHARS) continue;
      needles.add(trimmed);
      try {
        const encoded = encodeURIComponent(trimmed);
        if (encoded !== trimmed && Array.from(encoded).length >= MIN_EXACT_SECRET_CHARS) {
          needles.add(encoded);
        }
      } catch {
        // 忽略孤立代理项编码失败
      }
    }
    const sorted = Array.from(needles).sort((a, b) => {
      const aBytes = Buffer.byteLength(a, "utf-8");
      const bBytes = Buffer.byteLength(b, "utf-8");
      return bBytes - aBytes || b.length - a.length;
    });
    for (const needle of sorted) {
      if (out.includes(needle)) {
        out = out.split(needle).join(REDACTED);
      }
    }
  }

  // 2. 查询串敏感参数值
  out = out.replace(QUERY_SECRET_RE, `$1${REDACTED}`);

  // 3. Bearer 与 x-goog-api-key 值
  out = out.replace(BEARER_SECRET_RE, `$1$2${REDACTED}`);
  out = out.replace(GOOG_HEADER_SECRET_RE, `$1${REDACTED}`);

  // 4. 可选按码点截断
  if (maxChars !== null && maxChars >= 0) {
    const chars = Array.from(out);
    if (chars.length > maxChars) {
      out = `${chars.slice(0, maxChars).join("")}…`;
    }
  }

  return out;
}
