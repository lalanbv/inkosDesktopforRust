import { useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../lib/app-language";

interface ChapterRow {
  readonly number: number;
  readonly title?: string;
  readonly status?: string;
}

type ExportFormatChoice = "txt" | "md" | "epub" | "md-zip" | "docx";

const FORMATS: ReadonlyArray<{ id: ExportFormatChoice; labelZh: string; labelEn: string }> = [
  { id: "md-zip", labelZh: "Markdown 打包（zip）", labelEn: "Markdown bundle (zip)" },
  { id: "docx", labelZh: "Word 文档（docx）", labelEn: "Word document (docx)" },
  { id: "md", labelZh: "Markdown 单文件", labelEn: "Markdown (single)" },
  { id: "txt", labelZh: "纯文本", labelEn: "Plain text" },
  { id: "epub", labelZh: "EPUB", labelEn: "EPUB" },
];

/**
 * R50/1645 号：导出预览面（Scrivener Compile 语义子集）——格式选择 +
 * 章节勾选子集（缺省全选）+ GET /export 回流下载（chapters CSV 参数）。
 * approved-only 语义由既有 approvedOnly 参数承接。
 */
export function ExportPreviewCard({
  bookId,
  chapters,
}: {
  bookId: string;
  chapters: ReadonlyArray<ChapterRow>;
}) {
  const [format, setFormat] = useState<ExportFormatChoice>("md-zip");
  // R49 后审查修复（1646 号）：勾选语义反转——存「已取消集」而非「已选集」。
  // 此前 selected 惰性初始化只取 mount 时 chapters（异步到时为空）→ 数据到达
  // 后新章全部不选，「缺省全选」破坏。反转后新章默认入选、用户取消态保留。
  const [deselected, setDeselected] = useState<ReadonlySet<number>>(new Set());
  // R84 批二/1749 号：可选写入生成合成内容元数据（缺省关闭，导出字节零变化）。
  const [includeAiDisclosure, setIncludeAiDisclosure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const exportSeqRef = useRef(0);
  const pendingRevokesRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const triggerBlobDownload = (blob: Blob, downloadName: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = downloadName;
    anchor.click();
    // 延迟释放 Blob URL，避免 WKWebView/Safari 在异步拉起下载前同步 revoke 导致下载丢失。
    const timer = setTimeout(() => {
      URL.revokeObjectURL(url);
      pendingRevokesRef.current.delete(url);
    }, 1000);
    pendingRevokesRef.current.set(url, timer);
  };

  useEffect(() => {
    exportSeqRef.current += 1;
    setDeselected(new Set());
    setNotice("");
    setBusy(false);
  }, [bookId]);

  useEffect(() => {
    return () => {
      exportSeqRef.current += 1;
      for (const [url, timer] of pendingRevokesRef.current) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      pendingRevokesRef.current.clear();
    };
  }, []);

  const ordered = useMemo(
    () => [...chapters].sort((a, b) => a.number - b.number),
    [chapters],
  );
  const selected = useMemo(
    () => new Set(ordered.map((chapter) => chapter.number).filter((n) => !deselected.has(n))),
    [ordered, deselected],
  );
  const selectedCount = selected.size;

  const toggle = (number: number) => {
    setDeselected((prev) => {
      const next = new Set(prev);
      if (next.has(number)) next.delete(number);
      else next.add(number);
      return next;
    });
  };

  const exportBook = async () => {
    if (selectedCount === 0) {
      setNotice(tr("请至少勾选一章。", "Select at least one chapter."));
      return;
    }
    const seq = ++exportSeqRef.current;
    setBusy(true);
    setNotice("");
    try {
      const query = new URLSearchParams({ format });
      query.set("chapters", [...selected].sort((a, b) => a - b).join(","));
      if (includeAiDisclosure) {
        query.set("includeAiDisclosure", "true");
      }
      const response = await fetch(`/api/v1/books/${encodeURIComponent(bookId)}/export?${query.toString()}`);
      if (seq !== exportSeqRef.current) return;
      if (!response.ok) {
        // 409（index 与源文件不一致）错误体含 details——透传而非笼统失败。
        const errorBody = (await response.json().catch(() => null)) as { error?: string } | null;
        if (seq !== exportSeqRef.current) return;
        setNotice(errorBody?.error ?? tr("导出失败", "Export failed"));
        return;
      }
      const blob = await response.blob();
      if (seq !== exportSeqRef.current) return;
      const disposition = response.headers.get("Content-Disposition") ?? "";
      const starMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
      const plainMatch = disposition.match(/filename="?([^";]+)"?/i);
      const fileName = starMatch
        ? decodeURIComponent(starMatch[1]!)
        : (plainMatch?.[1] ?? `${bookId}-export`);
      triggerBlobDownload(blob, fileName);
      // R84 批二/1749 号：txt 模式开启合规开关时伴随下载 `.ai-disclosure.json` 清单。
      const companionHeader = response.headers.get("X-Inkos-Ai-Disclosure");
      if (companionHeader) {
        try {
          const binary = atob(companionHeader);
          const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
          const companionBlob = new Blob([bytes], { type: "application/json; charset=utf-8" });
          triggerBlobDownload(companionBlob, `${fileName}.ai-disclosure.json`);
        } catch {
          // 伴随清单解码失败不影响主文件下载
        }
      }
      setNotice(tr("已下载", "Downloaded"));
    } catch (error) {
      if (seq === exportSeqRef.current) {
        setNotice(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (seq === exportSeqRef.current) {
        setBusy(false);
      }
    }
  };

  return (
    <div className="rounded-lg border border-border/60 p-4 space-y-2">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
        {tr("导出", "Export")}
      </h3>
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={tr("导出格式", "Export format")}>
        {FORMATS.map((entry) => (
          <button
            key={entry.id}
            role="radio"
            aria-checked={format === entry.id}
            onClick={() => setFormat(entry.id)}
            className={`rounded-full px-2.5 py-0.5 text-xs transition-colors ${
              format === entry.id
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-muted-foreground hover:text-foreground"
            }`}
          >
            {tr(entry.labelZh, entry.labelEn)}
          </button>
        ))}
      </div>
      <div className="max-h-48 overflow-y-auto rounded-lg border border-border/40 divide-y divide-border/30">
        {ordered.map((chapter) => (
          <label
            key={chapter.number}
            className="flex items-center gap-2 px-2 py-1 text-xs hover:bg-secondary/40 cursor-pointer"
          >
            <input
              type="checkbox"
              checked={selected.has(chapter.number)}
              onChange={() => toggle(chapter.number)}
              data-testid={`export-chapter-${chapter.number}`}
            />
            <span className="font-mono text-muted-foreground">{String(chapter.number).padStart(2, "0")}</span>
            <span className="truncate">
              {chapter.title?.trim() ? chapter.title : tr(`第 ${chapter.number} 章`, `Chapter ${chapter.number}`)}
            </span>
          </label>
        ))}
      </div>
      <div className="rounded-lg border border-border/40 bg-muted/30 px-2.5 py-2 space-y-1">
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input
            type="checkbox"
            checked={includeAiDisclosure}
            onChange={(event) => setIncludeAiDisclosure(event.target.checked)}
            data-testid="export-include-ai-disclosure"
          />
          <span className="font-medium text-foreground">
            {tr("写入生成合成内容元数据", "Embed AI-generated content disclosure metadata")}
          </span>
        </label>
        <p
          className="text-[11px] text-muted-foreground leading-relaxed"
          data-testid="export-ai-disclosure-hint"
        >
          {tr(
            "发布平台可能要求主动声明生成合成内容；勾选后将在 Markdown/EPUB/DOCX/ZIP 内写入估算元数据，纯文本格式附带 .ai-disclosure.json 伴随清单（仅供参考，不构成法律意见）。",
            "Publishing platforms may require proactive disclosure of AI-generated content; when enabled, estimated metadata is embedded in Markdown/EPUB/DOCX/ZIP or provided as a companion .ai-disclosure.json for plain text (informational only, not legal advice).",
          )}
        </p>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {tr(`已选 ${selectedCount}/${ordered.length} 章`, `${selectedCount}/${ordered.length} selected`)}
        </span>
        <button
          onClick={() => void exportBook()}
          disabled={busy}
          className="rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-50"
          data-testid="export-run"
        >
          {busy ? tr("导出中…", "Exporting…") : tr("导出下载", "Export")}
        </button>
      </div>
      {notice ? <p className="text-xs text-muted-foreground">{notice}</p> : null}
    </div>
  );
}
