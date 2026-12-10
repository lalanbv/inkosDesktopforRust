/**
 * 961 号：章节审计回执双形态归一。
 *
 * - Rust 引擎（默认后端）：`POST /books/:id/audit/:chapter` 返回 1.x `AuditResult`
 *   `{ passed, issues, summary, … }`。
 * - TS 2.0 回退端（上游 fb8c8e3e 起）：返回审阅观察 `{ summary, observations }`，
 *   无 passed/issues——上游自己的审计按钮仍读 passed/issues，回退端每次审计都显示
 *   「Audit failed: 0 issues」。
 *
 * 2.0 形态以 `assessment === "issue"` 的观察计问题数（与上游翻译回执「review
 * issue(s)」同口径），零问题即通过。
 */
export interface AuditOutcome {
  readonly passed: boolean;
  readonly issueCount: number;
}

export function summarizeAuditResult(raw: unknown): AuditOutcome {
  const result = (raw && typeof raw === "object" ? raw : {}) as {
    readonly passed?: unknown;
    readonly issues?: unknown;
    readonly observations?: unknown;
  };
  if (Array.isArray(result.observations)) {
    const issueCount = result.observations.filter(
      (observation) => (observation as { assessment?: unknown } | null)?.assessment === "issue",
    ).length;
    return { passed: issueCount === 0, issueCount };
  }
  return {
    passed: result.passed === true,
    issueCount: Array.isArray(result.issues) ? result.issues.length : 0,
  };
}

export function formatAuditOutcome(outcome: AuditOutcome): string {
  return outcome.passed ? "Audit passed" : `Audit failed: ${outcome.issueCount} issues`;
}

/** 审查发现项逐条视图（双形态归一；处置菜单数据源，R121 批一/1830 号）。 */
export interface AuditFindingView {
  readonly category?: string;
  readonly text: string;
}

function findingFrom(record: {
  readonly category?: unknown;
  readonly text?: unknown;
}): AuditFindingView | null {
  if (typeof record.text !== "string" || record.text.trim().length === 0) return null;
  return {
    ...(typeof record.category === "string" && record.category.length > 0
      ? { category: record.category }
      : {}),
    text: record.text,
  };
}

/**
 * 双形态归一为问题清单：Rust `{issues:[{category,description}]}` 全量；TS 2.0
 * `{observations:[…]}` 只取 assessment==="issue"（与 summarizeAuditResult 同口径）。
 */
export function extractAuditFindings(raw: unknown): AuditFindingView[] {
  const result = (raw && typeof raw === "object" ? raw : {}) as {
    readonly issues?: unknown;
    readonly observations?: unknown;
  };
  if (Array.isArray(result.observations)) {
    return result.observations.flatMap((observation) => {
      const record = (observation && typeof observation === "object" ? observation : {}) as {
        readonly assessment?: unknown;
        readonly category?: unknown;
        readonly summary?: unknown;
      };
      if (record.assessment !== "issue") return [];
      return findingFrom({ category: record.category, text: record.summary }) ?? [];
    });
  }
  if (!Array.isArray(result.issues)) return [];
  return result.issues.flatMap((issue) => {
    const record = (issue && typeof issue === "object" ? issue : {}) as {
      readonly category?: unknown;
      readonly description?: unknown;
    };
    return findingFrom({ category: record.category, text: record.description }) ?? [];
  });
}
