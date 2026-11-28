/**
 * R69：响应体 → 浏览器下载通道（fetch blob + `<a download>`）。
 *
 * 背景：壳内 `window.open` 会被导航/新窗口处理器拒绝（外部 http(s) 转系统
 * 浏览器、回环不创建窗口——shell_nav.rs 首版策略），回环 API 面的导出下载
 * 改走本通道（与 ExportPreviewCard 的导出下载同机制）。浏览器直连形态不变
 * （`<a download>` 本就是浏览器默认行为）。
 *
 * Content-Disposition 文件名解析抽为纯函数 [`fileNameFromDisposition`]
 * （studio 测试面是 renderToString 风格、无 jsdom 交互基建——可测面抽纯函数，
 * DOM 面保持薄）。
 */

/**
 * Content-Disposition 文件名解析：`filename*=UTF-8''` 优先（RFC 5987）、
 * plain quoted 次之、fallbackName 兜底——与 ExportPreviewCard 的解析次序
 * 一致。String.match 而非 .exec（954 号：`.exec(` 触发静态扫描误报）。
 */
export function fileNameFromDisposition(
  disposition: string,
  fallbackName: string,
): string {
  const starMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
  return starMatch
    ? decodeURIComponent(starMatch[1]!)
    : (plainMatch?.[1] ?? fallbackName);
}

export async function downloadResponseAsFile(
  response: Response,
  fallbackName: string,
): Promise<void> {
  const blob = await response.blob();
  const fileName = fileNameFromDisposition(
    response.headers.get("Content-Disposition") ?? "",
    fallbackName,
  );
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}
