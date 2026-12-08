import { useEffect, useState } from "react";
import { fetchJson } from "../../hooks/use-api";
import { useChatStore } from "../../store/chat";
import { SidebarCard } from "./SidebarCard";
import { cn } from "../../lib/utils";

interface ChapterMeta {
  number: number;
  title: string;
  wordCount: number;
  // 706 号：observations 是上游 2.0 加法字段（fork 引擎章节索引无此键，
  // 直解引用让书详情侧栏整页崩溃）——可选化 + 兜底空数组。
  observations?: ReadonlyArray<unknown>;
}

interface ChaptersSectionProps {
  readonly bookId: string;
  readonly isZh: boolean;
}

export function ChaptersSection({ bookId, isZh }: ChaptersSectionProps) {
  const [chapters, setChapters] = useState<ReadonlyArray<ChapterMeta>>([]);
  const bookDataVersion = useChatStore((s) => s.bookDataVersion);

  useEffect(() => {
    // 1008 号：响应竞态守卫——deps 在 dock 挂载中 in-place 变化（Sidebar 换书
    // 不卸载 ContextDock + SSE bump bookDataVersion），旧响应晚到不得覆盖
    // 新列表；旧请求失败晚到不得清空已到手的好数据。
    let cancelled = false;
    fetchJson<{ chapters: ChapterMeta[] }>(`/books/${bookId}`)
      .then((data) => {
        if (!cancelled) setChapters(data.chapters);
      })
      .catch(() => {
        if (!cancelled) setChapters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, bookDataVersion]);

  return (
    <SidebarCard title={isZh ? "章节" : "Chapters"}>
      {chapters.length === 0 ? (
        <p className="text-[15px] leading-6 text-muted-foreground/50 italic">
          {isZh ? "暂无章节" : "No chapters"}
        </p>
      ) : (
        <ul className="space-y-1 max-h-52 overflow-y-auto overflow-x-hidden">
          {chapters.map((ch) => {
            const ind = (ch.observations?.length ?? 0) > 0
              ? { symbol: "◆", color: "text-amber-500" }
              : { symbol: "●", color: "text-emerald-500" };
            return (
              <li
                key={`${ch.number}-${ch.title ?? ""}`}
                onClick={() => useChatStore.getState().openChapterArtifact(ch.number, bookId)}
                className="flex items-center gap-2 py-1 text-[15px] leading-6 text-muted-foreground cursor-pointer hover:text-foreground transition-colors rounded px-1 -mx-1 hover:bg-secondary/50">
                <span className={cn("text-[13px] shrink-0", ind.color)}>{ind.symbol}</span>
                <span className="truncate flex-1">
                  {String(ch.number).padStart(2, "0")} {ch.title || (isZh ? `第${ch.number}章` : `Chapter ${ch.number}`)}
                </span>
                {/* text-foreground/70（872 号 axe 审计）：原 muted-foreground/50
                    对比度 2.58 < 4.5（color-contrast, serious） */}
                <span className="tabular-nums text-[13px] text-foreground/70 shrink-0">
                  {(ch.wordCount ?? 0).toLocaleString()}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </SidebarCard>
  );
}
