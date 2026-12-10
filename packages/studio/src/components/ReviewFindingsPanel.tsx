import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";
import { findingLedgerKey, type FindingLedgerKey } from "@actalk/inkos-core/utils/review-ledger-text";
import type { AuditFindingView } from "../lib/audit-outcome";

/** 账本条目读面视图（GET 响应 entries 元素：条目 + 派生 stale）。 */
interface LedgerEntryView {
  readonly id: string;
  readonly chapter: number;
  readonly category: string;
  readonly normalizedText: string;
  readonly status: string;
  readonly reason?: string;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stale: boolean;
  /** 证据锚（批二/1841；处置携带引文时服务端定位落盘）。 */
  readonly evidence?: {
    readonly paragraph: number;
    readonly start: number;
    readonly end: number;
    readonly quote: string;
  };
  /** 三段说明（批二/1841；缺省=未给）。 */
  readonly alternativeExplanation?: string;
  readonly readerImpact?: string;
  readonly fixSuggestion?: string;
}

interface LedgerResponse {
  readonly ok?: boolean;
  readonly revision?: number;
  readonly entries?: ReadonlyArray<LedgerEntryView>;
}

const DISPOSITIONS = ["verified", "author-intent", "planned", "ignored"] as const;
type DispositionStatus = (typeof DISPOSITIONS)[number];

function dispositionLabel(status: DispositionStatus): string {
  switch (status) {
    case "verified": return tr("已核实", "Verified");
    case "author-intent": return tr("作者意图", "Author intent");
    case "planned": return tr("计划中", "Planned");
    case "ignored": return tr("已忽略", "Ignored");
  }
}

function ledgerStatusLabel(status: string): string {
  if (status === "candidate") return tr("候选", "Candidate");
  return (DISPOSITIONS as readonly string[]).includes(status)
    ? dispositionLabel(status as DispositionStatus)
    : status;
}

const STATUS_STYLE: Record<string, string> = {
  candidate: "bg-slate-500/10 text-slate-600",
  verified: "bg-emerald-500/10 text-emerald-600",
  "author-intent": "bg-sky-500/10 text-sky-600",
  planned: "bg-amber-500/10 text-amber-600",
  ignored: "bg-slate-500/10 text-slate-500",
};

/**
 * R121 批一/1830 号：审查结果面板（处置账本消费面）。
 *
 * 上半=本轮审查发现项逐条列表：每条四种处置（已核实/作者意图/计划中/已忽略，
 * 可附理由）；命中「已核实」处置的行带徽标（复跑仍列出）。
 * 下半=账本折叠列表：全部处置条目（含正文已变的「待确认」stale 徽标与撤销）。
 * 处置带修订号，409 冲突自动重拉并提示（1638 风险对策同款）。
 */
export function ReviewFindingsPanel({
  bookId,
  chapter,
  findings,
}: {
  bookId: string;
  chapter: number;
  findings: ReadonlyArray<AuditFindingView>;
}) {
  const [ledger, setLedger] = useState<LedgerResponse | null>(null);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [busyText, setBusyText] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  const [reasonDraft, setReasonDraft] = useState("");

  const refreshLedger = useCallback(async () => {
    try {
      const data = await fetchJson<LedgerResponse>(
        `/books/${encodeURIComponent(bookId)}/review-ledger`,
      );
      setLedger(data);
    } catch {
      setLedger({ entries: [] });
    }
  }, [bookId]);

  useEffect(() => {
    void refreshLedger();
  }, [refreshLedger]);

  const runAction = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusyText("…");
      setError(null);
      setConflict(false);
      try {
        await action();
        await refreshLedger();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (message.includes("revision conflict")) {
          setConflict(true);
          await refreshLedger();
        } else {
          setError(message);
        }
      } finally {
        setBusyText(null);
      }
    },
    [refreshLedger],
  );

  const dispose = useCallback(
    (finding: AuditFindingView, status: DispositionStatus, reason?: string) => {
      const revision = ledger?.revision;
      void runAction(async () => {
        await fetchJson(`/books/${encodeURIComponent(bookId)}/review-ledger/dispositions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chapter,
            ...(finding.category === undefined ? {} : { category: finding.category }),
            text: finding.text,
            status,
            revision,
            ...(reason === undefined || reason.length === 0 ? {} : { reason }),
            // 批二/1841：证据引文（TS 观察形态带 sourceRefs 首条）与修复建议
            // （Rust issue.suggestion 形态）随处置上报；缺省=保留既有。
            ...(finding.quote === undefined ? {} : { evidenceQuote: finding.quote }),
            ...(finding.suggestion === undefined ? {} : { fixSuggestion: finding.suggestion }),
          }),
        });
        setReasonFor(null);
        setReasonDraft("");
      });
    },
    [bookId, chapter, ledger?.revision, runAction],
  );

  const revoke = useCallback(
    (entryId: string) => {
      const revision = ledger?.revision;
      void runAction(async () => {
        await fetchJson(`/books/${encodeURIComponent(bookId)}/review-ledger/revoke`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: entryId, revision }),
        });
      });
    },
    [bookId, ledger?.revision, runAction],
  );

  const entries = ledger?.entries ?? [];
  const verifiedKeys = new Set<string>(
    entries
      .filter((entry) => entry.status === "verified" && !entry.stale)
      .map((entry) => `${entry.category}\u0000${entry.normalizedText}`),
  );

  if (findings.length === 0 && entries.length === 0) return null;

  return (
    <div className="mt-2 rounded border border-[var(--ink-border,theme(colors.neutral.200))] p-2 text-sm">
      {conflict && (
        <div className="mb-2 rounded bg-amber-500/10 px-2 py-1 text-amber-700">
          {tr("账本已在别处更新，已重新加载，请重试。", "The ledger changed elsewhere. Reloaded; please retry.")}
        </div>
      )}
      {error && (
        <div className="mb-2 rounded bg-red-500/10 px-2 py-1 text-red-600">{error}</div>
      )}
      {findings.length > 0 && (
        <ul className="space-y-1">
          {findings.map((finding, index) => {
            const key: FindingLedgerKey = findingLedgerKey({ chapter, category: finding.category, text: finding.text });
            const verified = verifiedKeys.has(`${key.category}\u0000${key.normalizedText}`);
            return (
              <li key={index} className="rounded bg-[var(--ink-bg-soft,theme(colors.neutral.50))] px-2 py-1">
                <div className="flex flex-wrap items-center gap-1">
                  {finding.category !== undefined && (
                    <span className="rounded bg-[var(--ink-bg,theme(colors.white))] px-1 text-xs opacity-70">
                      {finding.category}
                    </span>
                  )}
                  <span className="flex-1 break-words">{finding.text}</span>
                  {verified && (
                    <span className="rounded bg-emerald-500/10 px-1 text-xs text-emerald-600">
                      {tr("已核实", "Verified")}
                    </span>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
                  {DISPOSITIONS.map((status) => (
                    <button
                      key={status}
                      type="button"
                      className="rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1.5 py-0.5 hover:bg-[var(--ink-bg-soft,theme(colors.neutral.100))] disabled:opacity-50"
                      disabled={busyText !== null}
                      onClick={() => {
                        if (status === "ignored" || status === "author-intent") {
                          setReasonFor(reasonFor === `${index}:${status}` ? null : `${index}:${status}`);
                          setReasonDraft("");
                        } else {
                          dispose(finding, status);
                        }
                      }}
                    >
                      {dispositionLabel(status)}
                    </button>
                  ))}
                  {busyText !== null && <Loader2 size={12} className="animate-spin" />}
                </div>
                {reasonFor === `${index}:ignored` && (
                  <div className="mt-1 flex gap-1">
                    <input
                      className="flex-1 rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1 py-0.5 text-xs"
                      placeholder={tr("理由（可空）", "Reason (optional)")}
                      value={reasonDraft}
                      onChange={(event) => setReasonDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      className="rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1.5 py-0.5 text-xs"
                      disabled={busyText !== null}
                      onClick={() => dispose(finding, "ignored", reasonDraft)}
                    >
                      {tr("确认忽略", "Confirm ignore")}
                    </button>
                  </div>
                )}
                {reasonFor === `${index}:author-intent` && (
                  <div className="mt-1 flex gap-1">
                    <input
                      className="flex-1 rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1 py-0.5 text-xs"
                      placeholder={tr("理由（可空）", "Reason (optional)")}
                      value={reasonDraft}
                      onChange={(event) => setReasonDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      className="rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1.5 py-0.5 text-xs"
                      disabled={busyText !== null}
                      onClick={() => dispose(finding, "author-intent", reasonDraft)}
                    >
                      {tr("确认为作者意图", "Confirm author intent")}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {entries.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            className="flex items-center gap-1 text-xs opacity-70"
            onClick={() => setLedgerOpen((open) => !open)}
          >
            {ledgerOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {tr("处置账本", "Disposition ledger")}（{entries.length}）
          </button>
          {ledgerOpen && (
            <ul className="mt-1 space-y-1">
              {entries.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-center gap-1 rounded px-1 py-0.5 text-xs">
                  <span className="opacity-50">{entry.id}</span>
                  <span className="opacity-50">Ch{entry.chapter}</span>
                  <span className={`rounded px-1 ${STATUS_STYLE[entry.status] ?? ""}`}>
                    {ledgerStatusLabel(entry.status)}
                  </span>
                  {entry.stale && (
                    <span className="rounded bg-amber-500/10 px-1 text-amber-600">
                      {tr("待确认", "Stale")}
                    </span>
                  )}
                  <span className="flex-1 break-words opacity-80">{entry.normalizedText}</span>
                  {entry.reason !== undefined && (
                    <span className="opacity-60">{tr("理由", "Reason")}：{entry.reason}</span>
                  )}
                  {entry.evidence !== undefined && (
                    <span className="rounded bg-[var(--ink-bg,theme(colors.white))] px-1 opacity-70">
                      {tr(`第 ${entry.evidence.paragraph} 段`, `para ${entry.evidence.paragraph}`)}
                    </span>
                  )}
                  <span className="opacity-60">
                    {tr(
                      `备选解释：${entry.alternativeExplanation ?? "未给"}`,
                      `Alt explanation: ${entry.alternativeExplanation ?? "not given"}`,
                    )}
                  </span>
                  <span className="opacity-60">
                    {tr(
                      `读者影响：${entry.readerImpact ?? "未给"}`,
                      `Reader impact: ${entry.readerImpact ?? "not given"}`,
                    )}
                  </span>
                  <span className="opacity-60">
                    {tr(
                      `修复建议：${entry.fixSuggestion ?? "未给"}`,
                      `Fix suggestion: ${entry.fixSuggestion ?? "not given"}`,
                    )}
                  </span>
                  <button
                    type="button"
                    className="rounded border border-[var(--ink-border,theme(colors.neutral.300))] px-1 py-0.5 disabled:opacity-50"
                    disabled={busyText !== null}
                    onClick={() => revoke(entry.id)}
                  >
                    {tr("撤销", "Revoke")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
