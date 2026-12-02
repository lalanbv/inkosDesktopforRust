import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AiProvenanceReport,
  ChapterAiClassification,
} from "@actalk/inkos-core/state/ai-provenance";
import { fetchJson } from "../hooks/use-api";
import type { TFunction } from "../hooks/use-i18n";

/**
 * R84 批一（1745 号）：书级/章级 AI 参与度只读报告面板（折叠按需加载，
 * 不拖慢 BookDetail 首开；消费 GET /api/v1/books/:id/ai-provenance）。
 *
 * 合规边界（v13 §3 R84）：界面明确标注估算口径与免责提示，不作为法律意见。
 */
export function formatRatioPercent(ratio: number | null): string {
  if (ratio === null) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

function classificationKey(
  classification: ChapterAiClassification,
):
  | "provenance.label.human_only"
  | "provenance.label.ai_assisted"
  | "provenance.label.ai_generated"
  | "provenance.label.unknown" {
  switch (classification) {
    case "human_only":
      return "provenance.label.human_only";
    case "ai_assisted":
      return "provenance.label.ai_assisted";
    case "ai_generated":
      return "provenance.label.ai_generated";
    case "unknown":
      return "provenance.label.unknown";
  }
}

export function AiProvenancePanel({
  bookId,
  t,
}: {
  readonly bookId: string;
  readonly t: TFunction;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [report, setReport] = useState<AiProvenanceReport | null>(null);
  const seqRef = useRef(0);

  const loadReport = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(false);
    try {
      const data = await fetchJson<AiProvenanceReport>(
        `/books/${encodeURIComponent(bookId)}/ai-provenance`,
      );
      if (seq === seqRef.current) {
        setReport(data);
      }
    } catch {
      if (seq === seqRef.current) {
        setReport(null);
        setError(true);
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [bookId]);

  useEffect(() => {
    seqRef.current += 1;
    setReport(null);
    setError(false);
    setLoading(false);
    return () => {
      seqRef.current += 1;
    };
  }, [bookId]);

  useEffect(() => {
    if (expanded) {
      void loadReport();
    } else {
      seqRef.current += 1;
      setLoading(false);
    }
    return () => {
      seqRef.current += 1;
    };
  }, [expanded, loadReport]);

  return (
    <section
      className="rounded-2xl border border-border/60 bg-card/50 p-4 space-y-3"
      data-testid="ai-provenance-panel"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-foreground">{t("provenance.title")}</h3>
        <div className="flex items-center gap-2">
          {expanded && (
            <button
              type="button"
              data-testid="ai-provenance-refresh"
              onClick={() => void loadReport()}
              disabled={loading}
              className="px-2.5 py-1 text-xs rounded-lg border border-border/50 bg-secondary text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              {t("provenance.refresh")}
            </button>
          )}
          <button
            type="button"
            data-testid="ai-provenance-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            className="px-3 py-1 text-xs font-medium rounded-lg border border-border/50 bg-secondary text-muted-foreground hover:text-foreground"
          >
            {expanded ? t("provenance.collapse") : t("provenance.expand")}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-3">
          <p
            className="text-xs text-muted-foreground rounded-lg bg-muted/40 px-3 py-2"
            data-testid="ai-provenance-disclaimer"
          >
            {t("provenance.disclaimer")}
          </p>

          {loading && !report && (
            <div className="text-xs text-muted-foreground">{t("provenance.loading")}</div>
          )}

          {error && (
            <div className="text-xs text-destructive" data-testid="ai-provenance-error">
              {t("provenance.failed")}
            </div>
          )}

          {report && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div className="rounded-lg border border-border/40 bg-background/60 p-2.5">
                  <div className="text-muted-foreground">{t("provenance.stat.humanOnly")}</div>
                  <div className="text-base font-bold" data-testid="provenance-human-count">
                    {report.summary.humanOnlyChapters}
                  </div>
                </div>
                <div className="rounded-lg border border-border/40 bg-background/60 p-2.5">
                  <div className="text-muted-foreground">{t("provenance.stat.aiAssisted")}</div>
                  <div className="text-base font-bold" data-testid="provenance-assisted-count">
                    {report.summary.aiAssistedChapters}
                  </div>
                </div>
                <div className="rounded-lg border border-border/40 bg-background/60 p-2.5">
                  <div className="text-muted-foreground">{t("provenance.stat.aiGenerated")}</div>
                  <div className="text-base font-bold" data-testid="provenance-generated-count">
                    {report.summary.aiGeneratedChapters}
                  </div>
                </div>
                <div className="rounded-lg border border-border/40 bg-background/60 p-2.5">
                  <div className="text-muted-foreground">{t("provenance.stat.wordWeighted")}</div>
                  <div className="text-base font-bold" data-testid="provenance-word-ratio">
                    {formatRatioPercent(report.summary.estimatedAiWordRatio)}
                  </div>
                </div>
              </div>

              {report.chapters.length === 0 ? (
                <div className="text-xs text-muted-foreground" data-testid="ai-provenance-empty">
                  {t("provenance.empty")}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-border/50 text-left text-muted-foreground">
                        <th className="py-1.5 pr-2 font-medium">{t("provenance.col.chapter")}</th>
                        <th className="py-1.5 px-2 font-medium">{t("provenance.col.category")}</th>
                        <th className="py-1.5 px-2 font-medium">{t("provenance.col.events")}</th>
                        <th className="py-1.5 pl-2 text-right font-medium">
                          {t("provenance.col.ratio")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.chapters.map((chapter) => (
                        <tr
                          key={chapter.number}
                          className="border-b border-border/30 last:border-b-0"
                          data-testid={`provenance-chapter-${chapter.number}`}
                        >
                          <td className="py-1.5 pr-2 font-medium text-foreground">
                            #{chapter.number} {chapter.title}
                          </td>
                          <td className="py-1.5 px-2 text-muted-foreground">
                            {t(classificationKey(chapter.classification))}
                          </td>
                          <td className="py-1.5 px-2 font-mono text-muted-foreground">
                            {chapter.aiEvents} / {chapter.manualEvents}
                          </td>
                          <td className="py-1.5 pl-2 text-right font-mono">
                            {formatRatioPercent(chapter.aiRatio)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
