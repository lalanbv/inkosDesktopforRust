import { useEffect, useMemo, useState } from "react";
import {
  TOC_CSS,
  type ExportDraftManifest,
} from "@actalk/inkos-core/state/export-draft-manifest";
import { FOOTNOTE_CSS } from "@actalk/inkos-core/state/footnotes";
import { chapterToOutdraftHtml } from "../lib/paragraph-html";
import { fetchJson } from "../hooks/use-api";
import { OutdraftPreview, type PagedPreviewerLike } from "./OutdraftPreview";
import type { TFunction } from "../hooks/use-i18n";

/**
 * R96 批二（1741 号）：整书/按卷排版出稿面板——出稿清单
 * （GET /api/v1/books/:id/export-manifest，组织语义=projectVolumeGroups）
 * → TOC（锚点 href=#ch-{number}，Paged.js target-counter 回填页码）→
 * 逐章拉取正文段化拼整书 HTML（每章 section 章题 id 锚定+章首命名页）。
 * 按卷出稿=卷选择（缺省整书；单卷模式只拼该卷章）。
 *
 * 折叠包装：打开书籍详情不预拉全部章正文/不加载 Paged.js（200 章书=201
 * 次无效请求），点「整书出稿预览」才懒挂载面板。
 */
export function BookOutdraftSection({ bookId, t }: {
  readonly bookId: string;
  readonly t: TFunction;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-2">
      <button
        type="button"
        data-testid="book-outdraft-toggle"
        onClick={() => setOpen((openState) => !openState)}
        className="flex items-center gap-2 px-4 py-2 text-xs font-bold bg-secondary text-muted-foreground rounded-xl hover:text-foreground hover:bg-secondary/80 transition-all border border-border/50"
      >
        {open ? t("book.outdraftClose") : t("book.outdraftOpen")}
      </button>
      {open ? <BookOutdraftPanel bookId={bookId} t={t} /> : null}
    </div>
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * 整书 HTML 组装（纯函数：清单+逐章正文+目录标题 → TOC nav+章 section 序列）。
 * 章题用 `id="ch-{number}"` 供 TOC `href="#ch-{number}"` target-counter 回填页码；
 * 章容器带 `chapter-start` 类配合 PAGE_CSS 章首页样式（首章起新页）。
 */
export function assembleBookHtml(
  manifest: ExportDraftManifest,
  bodyByNumber: ReadonlyMap<number, string>,
  tocTitle: string,
): string {
  const tocItems = manifest.volumes
    .flatMap((volume) =>
      volume.chapters.map((chapter) => {
        const prefix = volume.title ? `${escapeHtml(volume.title)} · ` : "";
        return `<a href="#ch-${chapter.number}">${prefix}${escapeHtml(chapter.title)}</a>`;
      }),
    )
    .join("");
  const sections = manifest.volumes
    .flatMap((volume) =>
      volume.chapters.map((chapter) => {
        const body = bodyByNumber.get(chapter.number) ?? "";
        const volumeLabel = volume.title
          ? `<p class="chapter-volume">${escapeHtml(volume.title)}</p>`
          : "";
        return `<section class="chapter chapter-start"><h1 class="chapter-title" id="ch-${chapter.number}">${escapeHtml(chapter.title)}</h1>${volumeLabel}${body}</section>`;
      }),
    )
    .join("");
  return `<nav class="toc"><h1 class="toc-title">${escapeHtml(tocTitle)}</h1>${tocItems}</nav>${sections}`;
}

export function BookOutdraftPanel({
  bookId,
  t,
  previewer,
}: {
  readonly bookId: string;
  readonly t: TFunction;
  readonly previewer?: PagedPreviewerLike;
}) {
  const [manifest, setManifest] = useState<ExportDraftManifest | null>(null);
  const [selectedVolume, setSelectedVolume] = useState<string>("all");
  const [bookHtml, setBookHtml] = useState<string | null>(null);
  const [error, setError] = useState(false);
  // 1744 号修正：useI18n() 的 t 每次渲染新建函数引用，提取稳定字符串入 deps
  // 防父组件任何 re-render 触发整书 200 章重拉。
  const tocTitle = t("book.outdraftToc");

  useEffect(() => {
    let cancelled = false;
    setManifest(null);
    setSelectedVolume("all");
    setBookHtml(null);
    setError(false);
    void (async () => {
      try {
        const data = await fetchJson<ExportDraftManifest>(
          `/books/${encodeURIComponent(bookId)}/export-manifest`,
        );
        if (!cancelled) setManifest(data);
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  const scopedVolumes = useMemo(() => {
    if (!manifest) return [];
    return selectedVolume === "all"
      ? manifest.volumes
      : manifest.volumes.filter((volume) => volume.volumeId === selectedVolume);
  }, [manifest, selectedVolume]);

  const chapterNumbers = useMemo(
    () => scopedVolumes.flatMap((volume) => volume.chapters.map((chapter) => chapter.number)),
    [scopedVolumes],
  );

  useEffect(() => {
    let cancelled = false;
    setBookHtml(null);
    void (async () => {
      if (!manifest || chapterNumbers.length === 0) return;
      try {
        const bodies = new Map<number, string>();
        for (const number of chapterNumbers) {
          const chapter = await fetchJson<{ content: string }>(
            `/books/${encodeURIComponent(bookId)}/chapters/${number}`,
          );
          const lines = chapter.content.split("\n");
          const titleIndex = lines.findIndex((line) => line.startsWith("# "));
          const body = (
            titleIndex === -1 ? lines : [...lines.slice(0, titleIndex), ...lines.slice(titleIndex + 1)]
          )
            .join("\n")
            .trim();
          // 每章带独立脚注 ID 前缀，防整书多章 fn-1 碰撞错跳（1744）。
          bodies.set(number, chapterToOutdraftHtml(body, `ch-${number}-`));
          if (cancelled) return;
        }
        if (cancelled) return;
        const scoped: ExportDraftManifest = {
          bookTitle: manifest.bookTitle,
          volumes: scopedVolumes,
        };
        setBookHtml(assembleBookHtml(scoped, bodies, tocTitle));
      } catch {
        if (!cancelled) setError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [manifest, scopedVolumes, bookId, chapterNumbers, tocTitle]);

  if (error) {
    return (
      <div className="text-destructive text-sm" data-testid="book-outdraft-error">
        {t("book.outdraftFailed")}
      </div>
    );
  }
  if (!manifest) return null;

  return (
    <div className="space-y-3" data-testid="book-outdraft-panel">
      <div className="flex items-center gap-2 text-xs">
        <label className="text-muted-foreground" htmlFor="outdraft-volume">
          {t("book.outdraftScope")}
        </label>
        <select
          id="outdraft-volume"
          data-testid="book-outdraft-volume-select"
          className="rounded-lg border border-border/50 bg-background px-2 py-1 text-xs"
          value={selectedVolume}
          onChange={(event) => setSelectedVolume(event.target.value)}
        >
          <option value="all">{t("book.outdraftWholeBook")}</option>
          {manifest.volumes
            .filter((volume) => volume.volumeId !== null)
            .map((volume) => (
              <option key={volume.volumeId} value={volume.volumeId ?? ""}>
                {volume.title ?? volume.volumeId}
              </option>
            ))}
        </select>
      </div>
      {chapterNumbers.length === 0 ? (
        <div className="text-muted-foreground text-xs" data-testid="book-outdraft-empty">
          {t("book.outdraftEmpty")}
        </div>
      ) : bookHtml ? (
        <OutdraftPreview
          chapterTitle={manifest.bookTitle}
          html={bookHtml}
          extraCss={`${TOC_CSS}${FOOTNOTE_CSS}`}
          wrapChapter={false}
          previewer={previewer}
          t={t}
        />
      ) : (
        <div className="text-muted-foreground text-xs">{t("book.outdraftLoading")}</div>
      )}
    </div>
  );
}
