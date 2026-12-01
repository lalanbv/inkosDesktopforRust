import { useState } from "react";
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
  onModeChange,
  onApply,
  t,
}: {
  readonly oldText: string;
  readonly newText: string;
  readonly frozenTerms?: ReadonlyArray<string>;
  readonly mode?: "line" | "sentence";
  readonly onModeChange?: (mode: "line" | "sentence") => void;
  readonly onApply: (merged: string, touchedTerms: ReadonlyArray<string>) => void;
  readonly t: TFunction;
}) {
  const [decisions, setDecisions] = useState<Readonly<Record<number, HunkDecision>>>({});
  const blocks =
    mode === "line"
      ? buildDiffHunks(oldText, newText)
      : buildSentenceDiffHunks(oldText, newText);
  const changeBlocks = blocks.filter(
    (block): block is Extract<DiffBlock, { kind: "change" }> => block.kind === "change",
  );

  const setDecision = (id: number, decision: HunkDecision) => {
    setDecisions((prev) => ({ ...prev, [id]: decision }));
  };

  const decideAll = (decision: HunkDecision) => {
    setDecisions(
      Object.fromEntries(changeBlocks.map((block) => [block.id, decision])),
    );
  };

  const touchedTerms = [
    ...new Set(
      changeBlocks.flatMap((block) =>
        detectTouchedFrozenTerms(
          block.removed.join(mode === "line" ? "\n" : ""),
          block.added.join(mode === "line" ? "\n" : ""),
          frozenTerms,
        ),
      ),
    ),
  ];

  const merged = applyDiffHunkDecisions(blocks, decisions, mode);

  return (
    <div className="space-y-3" data-testid="selective-diff-review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          {onModeChange && (
            <select
              aria-label={t("reader.blockGranularity")}
              data-testid="selective-diff-mode"
              value={mode}
              onChange={(event) => {
                setDecisions({});
                onModeChange(event.target.value as "line" | "sentence");
              }}
              className="rounded-lg border border-border bg-background px-2 py-1 text-xs"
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
            onClick={() => decideAll("accept")}
            className="rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-bold text-foreground hover:border-primary/40"
          >
            {t("reader.blockAcceptAll")}
          </button>
          <button
            type="button"
            data-testid="selective-diff-reject-all"
            onClick={() => decideAll("reject")}
            className="rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-bold text-foreground hover:border-primary/40"
          >
            {t("reader.blockRejectAll")}
          </button>
          <button
            type="button"
            data-testid="selective-diff-apply"
            onClick={() => onApply(merged, touchedTerms)}
            className="rounded-lg bg-primary px-3 py-1 text-xs font-bold text-primary-foreground"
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
                  onClick={() => setDecision(block.id, "accept")}
                  className={`rounded px-2 py-0.5 text-xs font-bold ${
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
                  onClick={() => setDecision(block.id, "reject")}
                  className={`rounded px-2 py-0.5 text-xs font-bold ${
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
