import { useEffect, useRef, useState } from "react";
import { fetchJson, invalidateApiPaths, useApi, postApi } from "../hooks/use-api";
import type { Theme } from "../hooks/use-theme";
import type { TFunction } from "../hooks/use-i18n";
import { useI18n } from "../hooks/use-i18n";
import { useColors } from "../hooks/use-colors";
import { tr } from "../lib/app-language";
import { FileInput, BookCopy, Feather, BookMarked, Upload, Wand2 } from "lucide-react";
import { SeriesBackfillPanel } from "./SeriesBackfillPanel";
import { waitForStudioBookReady } from "../lib/book-ready";
import {
  decodeTextWithEncoding,
  detectAndDecodeText,
  SUPPORTED_TEXT_ENCODINGS,
  type DecodableTextEncoding,
  type TextEncodingDetection,
} from "@actalk/inkos-core/utils/text-encoding";

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") {
    return new Uint8Array(await file.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsArrayBuffer(file);
  });
}

interface BookSummary {
  readonly id: string;
  readonly title: string;
}

interface Nav { toDashboard: () => void; toBook: (bookId: string) => void }

type Tab = "chapters" | "canon" | "fanfic" | "spinoff" | "imitation" | "backfill";

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export function ImportManager({ nav, theme, t, initialTab }: { nav: Nav; theme: Theme; t: TFunction; initialTab?: Tab }) {
  const c = useColors(theme);
  const { lang } = useI18n();
  const { data: booksData } = useApi<{ books: ReadonlyArray<BookSummary> }>("/books");
  const [tab, setTab] = useState<Tab>(initialTab ?? "chapters");
  const [status, setStatus] = useState<{ readonly tone: "info" | "success" | "error"; readonly message: string } | null>(null);
  const [loading, setLoading] = useState(false);

  // Chapters state
  const [chText, setChText] = useState("");
  const [chBookId, setChBookId] = useState("");
  const [chSplitRegex, setChSplitRegex] = useState("");
  // R82/1750 号：章节文件导入与编码探测态（保留原始字节支持手动切换编码实时重解码）。
  const [chFileName, setChFileName] = useState<string | null>(null);
  const [chFileBytes, setChFileBytes] = useState<Uint8Array | null>(null);
  const [chDetection, setChDetection] = useState<TextEncodingDetection | null>(null);
  const [chManualEncoding, setChManualEncoding] = useState<DecodableTextEncoding>("utf-8");
  const chFileSeqRef = useRef(0);

  // Canon state
  const [canonTarget, setCanonTarget] = useState("");
  const [canonFrom, setCanonFrom] = useState("");
  const [canonSourceType, setCanonSourceType] = useState<"book" | "file">("book");
  const [canonFile, setCanonFile] = useState<File | null>(null);

  // Fanfic state
  const [ffTitle, setFfTitle] = useState("");
  const [ffText, setFfText] = useState("");
  const [ffMode, setFfMode] = useState("canon");
  const [ffGenre, setFfGenre] = useState("other");
  const [ffLang, setFfLang] = useState(lang);

  // Spinoff (番外) state
  const [spTitle, setSpTitle] = useState("");
  const [spParent, setSpParent] = useState("");
  const [spDirection, setSpDirection] = useState("");

  // Imitation (仿写) state
  const [imTitle, setImTitle] = useState("");
  const [imRef, setImRef] = useState("");
  const [imIdea, setImIdea] = useState("");
  const [imGenre, setImGenre] = useState("other");
  const [imLang, setImLang] = useState(lang);

  useEffect(() => {
    if (initialTab) {
      setTab(initialTab);
      setStatus(null);
    }
  }, [initialTab]);

  useEffect(() => {
    return () => {
      chFileSeqRef.current += 1;
    };
  }, []);

  const handleChapterFileSelected = async (file: File | null) => {
    if (!file) return;
    const seq = ++chFileSeqRef.current;
    setStatus(null);
    try {
      const bytes = await readFileBytes(file);
      if (seq !== chFileSeqRef.current) return;
      const detected = detectAndDecodeText(bytes);
      if (detected.isBinary || detected.text === null || detected.encoding === "binary") {
        setChFileName(file.name);
        setChFileBytes(null);
        setChDetection(detected);
        // 拒收二进制文件时清空前次文本残留，避免误导入旧文件内容。
        setChText("");
        setStatus({
          tone: "error",
          message: tr(
            `文件「${file.name}」检测到二进制字节，暂不支持作为纯文本导入。`,
            `File "${file.name}" appears to be binary and cannot be imported as plain text.`,
          ),
        });
        return;
      }
      setChFileName(file.name);
      setChFileBytes(bytes);
      setChDetection(detected);
      setChManualEncoding(detected.encoding);
      setChText(detected.text);
    } catch (e) {
      if (seq === chFileSeqRef.current) {
        setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
      }
    }
  };

  const handleManualEncodingChange = (nextEncoding: DecodableTextEncoding) => {
    setChManualEncoding(nextEncoding);
    if (chFileBytes) {
      setChText(decodeTextWithEncoding(chFileBytes, nextEncoding));
    }
  };

  const handleImportChapters = async () => {
    if (!chText.trim() || !chBookId) return;
    setLoading(true);
    setStatus(null);
    try {
      const data = await fetchJson<{ importedCount?: number }>(`/books/${chBookId}/import/chapters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: chText, splitRegex: chSplitRegex || undefined }),
      });
      // 导入成功后释放大文件原始字节缓存，避免持续驻留内存。
      setChFileBytes(null);
      setChFileName(null);
      setChDetection(null);
      setStatus({ tone: "success", message: `Imported ${data.importedCount} chapters` });
    } catch (e) {
      setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    }
    setLoading(false);
  };

  const handleImportCanon = async () => {
    if (!canonTarget || (canonSourceType === "book" ? !canonFrom : !canonFile)) return;
    setLoading(true);
    setStatus(null);
    try {
      if (canonSourceType === "book") {
        await postApi(`/books/${canonTarget}/import/canon`, { fromBookId: canonFrom });
      } else if (canonFile) {
        const uploaded = await fetchJson<{ storedPath: string }>("/import/canon/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: canonFile.name, dataUrl: await fileToDataUrl(canonFile) }),
        });
        await postApi(`/books/${canonTarget}/import/canon-file`, {
          filePath: uploaded.storedPath,
          filename: canonFile.name,
        });
      }
      setStatus({ tone: "success", message: tr("母本导入成功", "Canon imported successfully") });
    } catch (e) {
      setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    }
    setLoading(false);
  };

  const handleFanficInit = async () => {
    if (!ffTitle.trim() || !ffText.trim()) return;
    setLoading(true);
    setStatus(null);
    try {
      const data = await fetchJson<{ bookId?: string }>("/fanfic/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: ffTitle, sourceText: ffText, mode: ffMode,
          genre: ffGenre, language: ffLang,
        }),
      });
      if (data.bookId) {
        setStatus({ tone: "info", message: `${t("import.creating")}: ${data.bookId}` });
        await waitForStudioBookReady(data.bookId);
        setStatus({ tone: "success", message: `${t("import.fanficDone")}: ${data.bookId}` });
        invalidateApiPaths(["/api/v1/books", `/api/v1/books/${data.bookId}`]);
        nav.toBook(data.bookId);
      }
    } catch (e) {
      setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    }
    setLoading(false);
  };

  const handleSpinoffInit = async () => {
    if (!spTitle.trim() || !spParent) return;
    setLoading(true);
    setStatus(null);
    try {
      const data = await postApi<{ bookId?: string }>("/spinoff/init", { title: spTitle, parentBookId: spParent, direction: spDirection || undefined });
      if (data.bookId) {
        setStatus({ tone: "info", message: `${t("import.creating")}: ${data.bookId}` });
        await waitForStudioBookReady(data.bookId);
        setStatus({ tone: "success", message: `${t("import.spinoffDone")}: ${data.bookId}` });
        invalidateApiPaths(["/api/v1/books", `/api/v1/books/${data.bookId}`]);
        nav.toBook(data.bookId);
      }
    } catch (e) {
      setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    }
    setLoading(false);
  };

  const handleImitationInit = async () => {
    if (!imTitle.trim() || !imRef.trim() || !imIdea.trim()) return;
    setLoading(true);
    setStatus(null);
    try {
      const data = await postApi<{ bookId?: string }>("/imitation/init", { title: imTitle, referenceText: imRef, storyIdea: imIdea, genre: imGenre, language: imLang });
      if (data.bookId) {
        setStatus({ tone: "info", message: `${t("import.creating")}: ${data.bookId}` });
        await waitForStudioBookReady(data.bookId);
        setStatus({ tone: "success", message: `${t("import.imitationDone")}: ${data.bookId}` });
        invalidateApiPaths(["/api/v1/books", `/api/v1/books/${data.bookId}`]);
        nav.toBook(data.bookId);
      }
    } catch (e) {
      setStatus({ tone: "error", message: e instanceof Error ? e.message : String(e) });
    }
    setLoading(false);
  };

  const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: "chapters", label: t("import.chapters"), icon: <FileInput size={14} /> },
    { id: "canon", label: t("import.canon"), icon: <BookCopy size={14} /> },
    { id: "fanfic", label: t("import.fanfic"), icon: <Feather size={14} /> },
    { id: "spinoff", label: t("import.spinoff"), icon: <BookMarked size={14} /> },
    { id: "imitation", label: t("import.imitation"), icon: <Wand2 size={14} /> },
    { id: "backfill", label: t("nav.import.backfill"), icon: <BookCopy size={14} /> },
  ];

  return (
    <div className="space-y-8">
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <button onClick={nav.toDashboard} className={c.link}>{t("bread.home")}</button>
        <span className="text-border">/</span>
        <span>{t("nav.import")}</span>
      </div>

      <h1 className="font-serif text-3xl flex items-center gap-3">
        <FileInput size={28} className="text-primary" />
        {t("import.title")}
      </h1>

      {/* Tabs */}
      <div className="flex gap-1 bg-secondary/30 rounded-lg p-1 w-fit">
        {tabs.map((tb) => (
          <button
            key={tb.id}
            onClick={() => { setTab(tb.id); setStatus(null); }}
            className={`px-4 py-2 rounded-md text-sm font-medium flex items-center gap-2 transition-all ${
              tab === tb.id ? "bg-card shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {tb.icon} {tb.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className={`border ${c.cardStatic} rounded-lg p-6 space-y-4`}>
        {tab === "chapters" && (
          <>
            <select value={chBookId} onChange={(e) => setChBookId(e.target.value)}
              aria-label={t("import.selectTarget")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
              <option value="">{t("import.selectTarget")}</option>
              {booksData?.books.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
            </select>
            <input
              type="text" value={chSplitRegex} onChange={(e) => setChSplitRegex(e.target.value)}
              placeholder={t("import.splitRegex")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm font-mono"
            />
            <div className="rounded-lg border border-border/60 bg-secondary/20 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
                  <Upload size={14} className="text-primary" />
                  <span>{tr("选择本地文件（.txt / .md，自动探测编码）", "Choose local file (.txt / .md, auto-detect encoding)")}</span>
                  <input
                    type="file"
                    accept=".txt,.md,text/plain,text/markdown"
                    data-testid="import-chapters-file"
                    onChange={(e) => {
                      const chosen = e.target.files?.[0] ?? null;
                      // 清空 input 值确保用户重选同名文件时仍能触发 onChange。
                      e.currentTarget.value = "";
                      void handleChapterFileSelected(chosen);
                    }}
                    className="sr-only"
                  />
                </label>
                {chFileBytes && chDetection && !chDetection.isBinary && (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-muted-foreground" data-testid="import-encoding-summary">
                      {chFileName} · {chDetection.encoding.toUpperCase()}
                      {chDetection.fromBom ? " (BOM)" : ""} ·{" "}
                      {chDetection.confidence === "high"
                        ? tr("高置信", "High confidence")
                        : chDetection.confidence === "medium"
                          ? tr("中置信", "Medium confidence")
                          : tr("低置信", "Low confidence")}
                    </span>
                    <select
                      aria-label={tr("手动切换编码", "Override encoding")}
                      data-testid="import-encoding-select"
                      value={chManualEncoding}
                      onChange={(e) => handleManualEncodingChange(e.target.value as DecodableTextEncoding)}
                      className="rounded border border-border bg-background px-2 py-0.5 text-xs font-mono"
                    >
                      {SUPPORTED_TEXT_ENCODINGS.map((enc) => (
                        <option key={enc} value={enc}>{enc.toUpperCase()}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
              {chDetection && !chDetection.isBinary && chDetection.confidence === "low" && (
                <p
                  className="text-xs text-amber-600 dark:text-amber-400"
                  data-testid="import-encoding-low-warning"
                >
                  {tr(
                    "短文本或编码置信度偏低，请核对下方开头预览，如有乱码请手动切换编码后再导入。",
                    "Short sample or low confidence — check the preview below and override encoding if garbled.",
                  )}
                </p>
              )}
              {chFileBytes && chDetection && !chDetection.isBinary && (
                <pre
                  className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded bg-background/80 p-2 text-xs font-mono text-muted-foreground border border-border/40"
                  data-testid="import-encoding-preview"
                >
                  {chText.slice(0, 240)}
                </pre>
              )}
            </div>
            <textarea value={chText} onChange={(e) => setChText(e.target.value)} rows={10}
              placeholder={t("import.pasteChapters")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm resize-none font-mono"
            />
            <button onClick={handleImportChapters} disabled={loading || !chBookId || !chText.trim()}
              className={`px-4 py-2 text-sm rounded-lg ${c.btnPrimary} disabled:opacity-30`}>
              {loading ? t("import.importing") : t("import.chapters")}
            </button>
          </>
        )}

        {tab === "canon" && (
          <>
            <p className="text-sm text-muted-foreground">
              {tr("母本可以来自已有 InkOS 书籍，也可以直接上传外部 TXT、Markdown 或 PDF 小说。", "Use an existing InkOS book or upload an external TXT, Markdown, or PDF novel as canon.")}
            </p>
            <div className="inline-flex rounded-lg border border-border bg-secondary/20 p-1">
              {(["book", "file"] as const).map((sourceType) => (
                <button
                  key={sourceType}
                  type="button"
                  onClick={() => setCanonSourceType(sourceType)}
                  className={`rounded-md px-3 py-1.5 text-sm ${canonSourceType === sourceType ? "bg-card text-foreground shadow-sm" : "text-muted-foreground"}`}
                >
                  {sourceType === "book" ? tr("已有书籍", "Existing book") : tr("上传外部母本", "Upload external canon")}
                </button>
              ))}
            </div>
            {canonSourceType === "book" ? (
              <select value={canonFrom} onChange={(e) => setCanonFrom(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="">{t("import.selectSource")}</option>
                {booksData?.books.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
              </select>
            ) : (
              <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed border-border bg-secondary/20 px-4 py-4 text-sm hover:bg-secondary/30">
                <Upload size={18} className="text-primary" />
                <span className="min-w-0 flex-1 truncate">
                  {canonFile?.name ?? tr("选择 TXT、Markdown 或 PDF 文件", "Choose a TXT, Markdown, or PDF file")}
                </span>
                <input
                  type="file"
                  accept=".txt,.md,.markdown,.pdf,text/plain,text/markdown,application/pdf"
                  className="sr-only"
                  onChange={(event) => setCanonFile(event.target.files?.[0] ?? null)}
                />
              </label>
            )}
            <select value={canonTarget} onChange={(e) => setCanonTarget(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
              <option value="">{t("import.selectDerivative")}</option>
              {booksData?.books.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
            </select>
            <button onClick={handleImportCanon} disabled={loading || !canonTarget || (canonSourceType === "book" ? !canonFrom : !canonFile)}
              className={`px-4 py-2 text-sm rounded-lg ${c.btnPrimary} disabled:opacity-30`}>
              {loading ? t("import.importing") : t("import.canon")}
            </button>
          </>
        )}

        {tab === "fanfic" && (
          <>
            <input type="text" value={ffTitle} onChange={(e) => setFfTitle(e.target.value)}
              placeholder={t("import.fanficTitle")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm"
            />
            <div className="grid grid-cols-3 gap-3">
              <select value={ffMode} onChange={(e) => setFfMode(e.target.value)}
                className="px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="canon">{tr("原著向", "Canon-compliant")}</option>
                <option value="au">{tr("架空 AU", "Alternate Universe (AU)")}</option>
                <option value="ooc">{tr("性格偏离 OOC", "Out of Character (OOC)")}</option>
                <option value="cp">{tr("配对 CP", "Pairing (CP)")}</option>
              </select>
              <select value={ffGenre} onChange={(e) => setFfGenre(e.target.value)}
                className="px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="other">{tr("其他", "Other")}</option>
                <option value="xuanhuan">{tr("玄幻", "Xuanhuan Fantasy")}</option>
                <option value="urban">{tr("都市", "Urban")}</option>
                <option value="xianxia">{tr("仙侠", "Xianxia")}</option>
              </select>
              <select value={ffLang} onChange={(e) => setFfLang(e.target.value as "zh" | "en")}
                className="px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="zh">{tr("中文", "Chinese")}</option>
                <option value="en">English</option>
              </select>
            </div>
            <textarea value={ffText} onChange={(e) => setFfText(e.target.value)} rows={10}
              placeholder={t("import.pasteMaterial")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm resize-none font-mono"
            />
            <button onClick={handleFanficInit} disabled={loading || !ffTitle.trim() || !ffText.trim()}
              className={`px-4 py-2 text-sm rounded-lg ${c.btnPrimary} disabled:opacity-30`}>
              {loading ? t("import.creating") : t("import.fanfic")}
            </button>
          </>
        )}

        {tab === "spinoff" && (
          <>
            <p className="text-xs text-muted-foreground">{t("import.spinoffHint")}</p>
            <input type="text" value={spTitle} onChange={(e) => setSpTitle(e.target.value)}
              placeholder={t("import.spinoffTitle")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm"
            />
            <select value={spParent} onChange={(e) => setSpParent(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
              <option value="">{t("import.selectParent")}</option>
              {booksData?.books.map((b) => <option key={b.id} value={b.id}>{b.title}</option>)}
            </select>
            <textarea value={spDirection} onChange={(e) => setSpDirection(e.target.value)} rows={5}
              placeholder={t("import.spinoffDirection")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm resize-none"
            />
            <button onClick={handleSpinoffInit} disabled={loading || !spTitle.trim() || !spParent}
              className={`px-4 py-2 text-sm rounded-lg ${c.btnPrimary} disabled:opacity-30`}>
              {loading ? t("import.creating") : t("import.spinoff")}
            </button>
          </>
        )}

        {tab === "imitation" && (
          <>
            <p className="text-xs text-muted-foreground">{t("import.imitationHint")}</p>
            <input type="text" value={imTitle} onChange={(e) => setImTitle(e.target.value)}
              placeholder={t("import.imitationTitle")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm"
            />
            <div className="grid grid-cols-2 gap-3">
              <select value={imGenre} onChange={(e) => setImGenre(e.target.value)}
                className="px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="other">{tr("其他", "Other")}</option>
                <option value="xuanhuan">{tr("玄幻", "Xuanhuan Fantasy")}</option>
                <option value="urban">{tr("都市", "Urban")}</option>
                <option value="xianxia">{tr("仙侠", "Xianxia")}</option>
              </select>
              <select value={imLang} onChange={(e) => setImLang(e.target.value as "zh" | "en")}
                className="px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm">
                <option value="zh">{tr("中文", "Chinese")}</option>
                <option value="en">English</option>
              </select>
            </div>
            <textarea value={imIdea} onChange={(e) => setImIdea(e.target.value)} rows={4}
              placeholder={t("import.imitationIdea")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm resize-none"
            />
            <textarea value={imRef} onChange={(e) => setImRef(e.target.value)} rows={8}
              placeholder={t("import.imitationRef")}
              className="w-full px-3 py-2 rounded-lg bg-secondary/30 border border-border text-sm resize-none font-mono"
            />
            <button onClick={handleImitationInit} disabled={loading || !imTitle.trim() || !imRef.trim() || !imIdea.trim()}
              className={`px-4 py-2 text-sm rounded-lg ${c.btnPrimary} disabled:opacity-30`}>
              {loading ? t("import.creating") : t("import.imitation")}
            </button>
          </>
        )}

        {tab === "backfill" && <SeriesBackfillPanel t={t} />}

        {status && (
          <div className={`text-sm px-3 py-2 rounded-lg ${status.tone === "error" ? "bg-destructive/10 text-destructive" : status.tone === "info" ? "bg-secondary text-muted-foreground" : "bg-emerald-500/10 text-emerald-600"}`}>
            {status.message}
          </div>
        )}
      </div>
    </div>
  );
}
