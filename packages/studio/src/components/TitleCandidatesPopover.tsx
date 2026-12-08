import { useEffect, useRef, useState } from "react";
import { Sparkles, X, Loader2 } from "lucide-react";
import { localizeKnownRuntimeMessage } from "@actalk/inkos-core/llm/error-copy";
import { escapeForPrompt, type TitleCandidate } from "@actalk/inkos-core/utils/title-candidates";
import { fetchJson } from "../hooks/use-api";
import type { TFunction } from "../hooks/use-i18n";

interface GenreOption {
  readonly id: string;
  readonly name: string;
}

export interface TitleCandidatesPopoverProps {
  /** 选中某个候选书名后的回调（已清洗后的书名与定位）。 */
  readonly onSelectTitle: (title: string, positioning: string) => void;
  /** 打开面板时若前提输入框为空，用该文本预填。 */
  readonly initialPremise?: string;
  /** 预选题材 ID（如 BookDetail 中传入当前书籍题材）。 */
  readonly initialGenreId?: string;
  /** 触发按钮文案覆盖（缺省使用 titleCandidates.trigger）。 */
  readonly triggerLabel?: string;
  /** 面板弹出方向：up 适合底部输入栏上方，down 适合表单下方。 */
  readonly align?: "up" | "down";
  readonly disabled?: boolean;
  readonly t: TFunction;
  readonly isZh?: boolean;
}

/**
 * 将选定的候选书名安全嵌入建书对话草稿（施工图 v18 §3.3 风险对策）：
 * 候选书名若含引号或花括号，先经 `escapeForPrompt` 转义再拼入提示文本，
 * 避免破坏后续建书提示结构；普通中英文书名原样保持可读。
 */
export function buildBookCreateTitleDraft(
  title: string,
  positioning: string,
  existingInput: string,
  isZh: boolean,
): string {
  const safeTitle = escapeForPrompt(title);
  const safePositioning = positioning.trim() ? escapeForPrompt(positioning.trim()) : "";
  const trimmedExisting = existingInput.trim();
  const titleLine = isZh
    ? safePositioning
      ? `书名：《${safeTitle}》（${safePositioning}）`
      : `书名：《${safeTitle}》`
    : safePositioning
      ? `Title: "${safeTitle}" (${safePositioning})`
      : `Title: "${safeTitle}"`;
  if (!trimmedExisting) {
    return isZh
      ? `请帮我创建一本新书，${titleLine}`
      : `Please create a new book. ${titleLine}`;
  }
  return `${titleLine}\n${trimmedExisting}`;
}

/**
 * R118（1812 号）：AI 书名候选浮层组件。
 *
 * 复用于建书页（ChatPage `mode="book-create"`）与书籍设置改名行（BookDetail），
 * 调用不落盘的 `POST /api/v1/books/title-candidates`，点击候选即回填并关闭。
 */
export function TitleCandidatesPopover({
  onSelectTitle,
  initialPremise = "",
  initialGenreId = "",
  triggerLabel,
  align = "up",
  disabled = false,
  t,
  isZh = true,
}: TitleCandidatesPopoverProps) {
  const [open, setOpen] = useState(false);
  const [premise, setPremise] = useState(initialPremise);
  const [genreId, setGenreId] = useState(initialGenreId);
  const [genres, setGenres] = useState<ReadonlyArray<GenreOption>>([]);
  const [genresLoaded, setGenresLoaded] = useState(false);
  const [candidates, setCandidates] = useState<ReadonlyArray<TitleCandidate>>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    if (!premise.trim() && initialPremise.trim()) {
      setPremise(initialPremise.trim());
    }
    if (!genreId && initialGenreId) {
      setGenreId(initialGenreId);
    }
    if (!genresLoaded) {
      let cancelled = false;
      void fetchJson<{ genres?: GenreOption[] }>("/genres")
        .then((res) => {
          if (!cancelled) {
            setGenres(Array.isArray(res.genres) ? res.genres : []);
            setGenresLoaded(true);
          }
        })
        .catch(() => {
          if (!cancelled) setGenresLoaded(true);
        });
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [open, initialPremise, initialGenreId, genresLoaded, premise, genreId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        reqSeqRef.current += 1;
        setLoading(false);
        setOpen(false);
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        reqSeqRef.current += 1;
        setLoading(false);
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [open]);

  const handleToggle = () => {
    if (open) {
      reqSeqRef.current += 1;
      setLoading(false);
      setOpen(false);
      return;
    }
    setError(null);
    setOpen(true);
  };

  const handleGenerate = async () => {
    const trimmed = premise.trim();
    if (!trimmed || loading) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<{ candidates?: TitleCandidate[] }>("/books/title-candidates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          premise: trimmed,
          ...(genreId ? { genreId } : {}),
          count: 10,
        }),
      });
      if (reqSeqRef.current !== seq) return;
      const list = Array.isArray(res.candidates) ? res.candidates : [];
      setCandidates(list);
      if (list.length === 0) {
        setError(t("titleCandidates.emptyResult"));
      }
    } catch (err) {
      if (reqSeqRef.current !== seq) return;
      const rawMsg = err instanceof Error ? err.message : String(err);
      setError(localizeKnownRuntimeMessage(rawMsg, isZh ? "zh" : "en"));
    } finally {
      if (reqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  const handlePick = (candidate: TitleCandidate) => {
    reqSeqRef.current += 1;
    setLoading(false);
    setOpen(false);
    onSelectTitle(candidate.title, candidate.positioning);
  };

  const popoverPosition =
    align === "up"
      ? "bottom-full right-0 mb-2"
      : "top-full left-0 mt-2";

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        data-testid="title-candidates-trigger"
        disabled={disabled}
        onClick={handleToggle}
        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 cursor-pointer ${
          open
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-secondary/40 text-muted-foreground hover:border-primary/40 hover:text-primary"
        }`}
      >
        <Sparkles size={13} />
        <span>{triggerLabel ?? t("titleCandidates.trigger")}</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label={t("titleCandidates.title")}
          data-testid="title-candidates-panel"
          className={`absolute z-40 w-80 sm:w-96 rounded-xl border border-border/60 bg-card p-3.5 shadow-xl ${popoverPosition}`}
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-foreground">
              <Sparkles size={13} className="text-primary" />
              <span>{t("titleCandidates.title")}</span>
            </div>
            <button
              type="button"
              onClick={handleToggle}
              aria-label={t("titleCandidates.close")}
              className="rounded-md p-1 text-muted-foreground hover:bg-secondary/60 hover:text-foreground cursor-pointer"
            >
              <X size={13} />
            </button>
          </div>

          <div className="space-y-2">
            <textarea
              data-testid="title-candidates-premise"
              rows={2}
              value={premise}
              onChange={(e) => setPremise(e.target.value)}
              placeholder={t("titleCandidates.premisePlaceholder")}
              className="w-full resize-none rounded-lg border border-border/50 bg-secondary/30 px-2.5 py-1.5 text-xs leading-5 text-foreground outline-none focus:border-primary/50"
            />
            <div className="flex items-center gap-2">
              <select
                data-testid="title-candidates-genre"
                value={genreId}
                onChange={(e) => setGenreId(e.target.value)}
                aria-label={t("create.genre")}
                className="flex-1 rounded-lg border border-border/50 bg-secondary/30 px-2 py-1.5 text-xs text-foreground outline-none focus:border-primary/50"
              >
                <option value="">{t("titleCandidates.genreAny")}</option>
                {genres.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name || g.id}
                  </option>
                ))}
              </select>
              <button
                type="button"
                data-testid="title-candidates-generate"
                disabled={loading || !premise.trim()}
                onClick={() => void handleGenerate()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
              >
                {loading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                <span>{loading ? t("titleCandidates.generating") : t("titleCandidates.generate")}</span>
              </button>
            </div>
          </div>

          {error ? (
            <div
              role="alert"
              data-testid="title-candidates-error"
              className="mt-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          {candidates.length > 0 ? (
            <div
              data-testid="title-candidates-list"
              className="mt-2.5 max-h-60 space-y-1.5 overflow-y-auto pr-0.5"
            >
              <div className="text-[11px] text-muted-foreground">
                {t("titleCandidates.pickHint")}
              </div>
              {candidates.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  data-testid="title-candidate-item"
                  onClick={() => handlePick(item)}
                  className="w-full rounded-lg border border-border/40 bg-secondary/20 px-2.5 py-2 text-left transition-colors hover:border-primary/50 hover:bg-primary/5 cursor-pointer"
                >
                  <div className="text-xs font-semibold text-foreground">{item.title}</div>
                  {item.positioning ? (
                    <div className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                      {item.positioning}
                    </div>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
