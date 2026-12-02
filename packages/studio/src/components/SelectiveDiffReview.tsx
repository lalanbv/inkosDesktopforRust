import { useEffect, useMemo, useState } from "react";
import {
  applyDiffHunkDecisions,
  buildDiffHunks,
  buildSentenceDiffHunks,
  detectTouchedFrozenTerms,
  type DiffBlock,
  type HunkDecision,
} from "@actalk/inkos-core/utils/text-diff";
import type { TFunction } from "../hooks/use-i18n";

/**
 * R83（1751 号）：修订逐块采纳面板——把「旧稿 → 修订稿」的差异块逐块
 * 呈现，每块可独立采纳（取新）或拒绝（留旧），支持全采/全拒与中文句读
 * 粒度切换（句读切块=单段多句精准采纳；中文无空格，句读切分更自然）。
 * 变更块触碰到设定专名/冻结词时高亮提醒（不阻断）。合并保存由消费方
 * （ChapterWorkspacePanel）通过 `onApply` 落盘并携带 R91 `baseHash` 防并发覆盖。
 */
export function SelectiveDiffReview({
  oldText,
  newText,
  frozenTerms = [],
  mode = "line",
  disabled = false,
  onModeChange,
  onApply,
  t,
}: {
  readonly oldText: string;
  readonly newText: string;
  readonly frozenTerms?: ReadonlyArray<string>;
  readonly mode?: "line" | "sentence";
  readonly disabled?: boolean;
  readonly onModeChange?: (mode: "line" | "sentence") => void;
  readonly onApply: (merged: string, touchedTerms: ReadonlyArray<string>) => void;
  readonly t: TFunction;
}) {
  const [decisions, setDecisions] = useState<Readonly<Record<number, HunkDecision>>>({});

  // 对比版本、当前正文或粒度变化时必须重置逐块决策，避免旧版本块 ID 决策串用到新版本。
  useEffect(() => {
    setDecisions({});
  }, [oldText, newText, mode]);

  const blocks = useMemo(
    () =>
      mode === "line"
        ? buildDiffHunks(oldText, newText)
        : buildSentenceDiffHunks(oldText, newText),
    [oldText, newText, mode],
  );
  const changeBlocks = useMemo(
    () =>
      blocks.filter(
        (block): block is Extract<DiffBlock, { kind: "change" }> => block.kind === "change",
      ),
    [blocks],
  );

  const setDecision = (id: number, decision: HunkDecision) => {
    setDecisions((prev) => ({ ...prev, [id]: decision }));
  };

  const decideAll = (decision: HunkDecision) => {
    setDecisions(
      Object.fromEntries(changeBlocks.map((block) => [block.id, decision])),
    );
  };

  const { blockFrozenTerms, touchedTerms } = useMemo(() => {
    const joiner = mode === "line" ? "\n" : "";
    const perBlock = new Map<number, ReadonlyArray<string>>();
    const all = new Set<string>();
    for (const block of changeBlocks) {
      const terms = detectTouchedFrozenTerms(
        block.removed.join(joiner),
        block.added.join(joiner),
        frozenTerms,
      );
      if (terms.length > 0) {
        perBlock.set(block.id, terms);
        for (const term of terms) all.add(term);
      }
    }
    return { blockFrozenTerms: perBlock, touchedTerms: [...all] };
  }, [changeBlocks, frozenTerms, mode]);

  const merged = useMemo(
    () => applyDiffHunkDecisions(blocks, decisions, mode),
    [blocks, decisions, mode],
  );

  return (
    <div className="space-y-3" data-testid="selective-diff-review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          {onModeChange && (
            <select
              aria-label={t("reader.blockGranularity")}
              data-testid="selective-diff-mode"
              value={mode}
              disabled={disabled}
              onChange={(event) => {
                setDecisions({});
                onModeChange(event.target.value as "line" | "sentence");
              }}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs disabled:opacity-50"
            >
              <option value="line">{t("reader.blockGranularityLine")}</option>
              <option value="sentence">{t("reader.blockGranularitySentence")}</option>
            </select>
          )}
          <span className="text-muted-foreground">
            {t("reader.blockSummary")
              .replace("{total}", String(changeBlocks.length))
              .replace(
                "{accepted}",
                String(changeBlocks.filter((block) => (decisions[block.id] ?? "accept") === "accept").length),
              )}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="selective-diff-accept-all"
            disabled={disabled || changeBlocks.length === 0}
            onClick={() => decideAll("accept")}
            className="rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-bold text-foreground hover:border-primary/40 disabled:opacity-50"
          >
            {t("reader.blockAcceptAll")}
          </button>
          <button
            type="button"
            data-testid="selective-diff-reject-all"
            disabled={disabled || changeBlocks.length === 0}
            onClick={() => decideAll("reject")}
            className="rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-bold text-foreground hover:border-primary/40 disabled:opacity-50"
          >
            {t("reader.blockRejectAll")}
          </button>
          <button
            type="button"
            data-testid="selective-diff-apply"
            disabled={disabled || changeBlocks.length === 0}
            onClick={() => onApply(merged, touchedTerms)}
            className="rounded-lg bg-primary px-3 py-1 text-xs font-bold text-primary-foreground disabled:opacity-50"
          >
            {t("reader.blockApply")}
          </button>
        </div>
      </div>

      {touchedTerms.length > 0 && (
        <div
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          data-testid="selective-diff-frozen-warning"
        >
          {t("reader.blockFrozenWarning")}: {touchedTerms.join("、")}
        </div>
      )}

      <div className="max-h-96 space-y-2 overflow-auto">
        {blocks.map((block, index) =>
          block.kind === "equal" ? (
            <div
              key={`equal-${index}`}
              className="rounded border border-border/30 bg-background/50 px-2 py-1 font-mono text-xs text-muted-foreground"
            >
              {block.units.map((unit, unitIndex) => (
                <div key={unitIndex}>  {unit}</div>
              ))}
            </div>
          ) : (
            <div
              key={`change-${block.id}`}
              data-testid={`selective-diff-block-${block.id}`}
              className="rounded border border-border/60 bg-background p-2 space-y-1"
            >
              {blockFrozenTerms.get(block.id) && (
                <div
                  className="rounded bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-700 dark:text-amber-300"
                  data-testid={`selective-diff-block-frozen-${block.id}`}
                >
                  {t("reader.blockFrozenWarning")}: {blockFrozenTerms.get(block.id)!.join("、")}
                </div>
              )}
              {block.removed.map((unit, unitIndex) => (
                <div
                  key={`r-${unitIndex}`}
                  className="rounded bg-destructive/10 px-2 font-mono text-xs text-destructive"
                >
                  − {unit}
                </div>
              ))}
              {block.added.map((unit, unitIndex) => (
                <div
                  key={`a-${unitIndex}`}
                  className="rounded bg-primary/10 px-2 font-mono text-xs text-primary"
                >
                  + {unit}
                </div>
              ))}
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  data-testid={`selective-diff-accept-${block.id}`}
                  disabled={disabled}
                  onClick={() => setDecision(block.id, "accept")}
                  className={`rounded px-2 py-0.5 text-xs font-bold disabled:opacity-50 ${
                    (decisions[block.id] ?? "accept") === "accept"
                      ? "bg-primary text-primary-foreground"
                      : "bg-secondary text-muted-foreground"
                  }`}
                >
                  {t("reader.blockAccept")}
                </button>
                <button
                  type="button"
                  data-testid={`selective-diff-reject-${block.id}`}
                  disabled={disabled}
                  onClick={() => setDecision(block.id, "reject")}
                  className={`rounded px-2 py-0.5 text-xs font-bold disabled:opacity-50 ${
                    (decisions[block.id] ?? "accept") === "reject"
                      ? "bg-secondary text-foreground"
                      : "bg-secondary text-muted-foreground"
                  }`}
                >
                  {t("reader.blockReject")}
                </button>
              </div>
            </div>
          ),
        )}
      </div>
    </div>
  );
}
