import { useEffect, useState } from "react";
import {
  CODEX_LIMITS,
  RELATIONSHIP_KIND_IDS,
  normalizeRelationshipKind,
  relationshipKindLabel,
  type RelationshipKind,
} from "@actalk/inkos-core/utils/entity-codex";
import { fetchJson } from "../hooks/use-api";
import { getAppLanguage, tr } from "../lib/app-language";
import { RelationshipGraph } from "./RelationshipGraph";

interface CodexCard {
  readonly name: string;
  readonly aliases: ReadonlyArray<string>;
  readonly kind: string;
  readonly summary: string;
  readonly facts: ReadonlyArray<string>;
  readonly relationships: ReadonlyArray<{ target: string; note: string; kind?: RelationshipKind }>;
  /** 其余键（firstChapter / Rust 回显的 id 等）原样保留。 */
  readonly [key: string]: unknown;
}

/** 关系编辑行：`original` 是落盘的原始条目（读后回写防丢键——未知键随保存保留）。 */
interface RelationshipDraft {
  readonly key: number;
  readonly original: Readonly<Record<string, unknown>>;
  readonly target: string;
  readonly kind: RelationshipKind | "";
  readonly note: string;
}

let draftKeySeed = 0;
const nextDraftKey = (): number => {
  draftKeySeed += 1;
  return draftKeySeed;
};

/** 卡片的关系字段 → 编辑行（非对象条目跳过；GET 回的是未归一化的原样卡片）。 */
function relationshipDraftsOf(card: CodexCard | undefined): RelationshipDraft[] {
  const source: ReadonlyArray<unknown> = card?.relationships ?? [];
  return source.flatMap((relation) => {
    if (!relation || typeof relation !== "object") return [];
    const record = relation as Record<string, unknown>;
    return [
      {
        key: nextDraftKey(),
        original: record,
        target: typeof record.target === "string" ? record.target : "",
        kind: normalizeRelationshipKind(record.kind) ?? "",
        note: typeof record.note === "string" ? record.note : "",
      },
    ];
  });
}

/** 编辑行 → 落盘关系：空白对象的行丢弃；立场未标注则不出键；其余键自原始条目保留。 */
function relationshipsOf(drafts: ReadonlyArray<RelationshipDraft>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const draft of drafts) {
    const target = draft.target.trim();
    if (!target) continue;
    const rest = { ...draft.original };
    delete rest.kind;
    const kind = normalizeRelationshipKind(draft.kind);
    out.push({
      ...rest,
      target,
      note: draft.note.trim().slice(0, CODEX_LIMITS.relationshipNote),
      ...(kind !== undefined ? { kind } : {}),
    });
  }
  return out.slice(0, CODEX_LIMITS.relationships);
}

/**
 * R10/377 号：实体卡编辑面板（书籍详情挂载）。
 * GET /codex（名册确认自动派生合并）→ 选中卡片编辑 summary/正典事实 →
 * PUT 全量保存（governance 同款全量表单模式）。
 *
 * R107/1826 号：卡片新增关系编辑（对方 · 立场 · 备注——此前关系没有任何界面写入
 * 面，只能手改 JSON），面板下方挂人物关系图谱（列表 / 矩阵，读同一份卡片）。
 */
export function CodexPanel({ bookId }: { bookId: string }) {
  const [cards, setCards] = useState<ReadonlyArray<CodexCard>>([]);
  const [selected, setSelected] = useState<string>("");
  const [summary, setSummary] = useState("");
  const [facts, setFacts] = useState("");
  const [relationshipDrafts, setRelationshipDrafts] = useState<ReadonlyArray<RelationshipDraft>>([]);
  const [notice, setNotice] = useState("");

  const load = async () => {
    try {
      const data = await fetchJson<{ cards: ReadonlyArray<CodexCard> }>(
        `/books/${encodeURIComponent(bookId)}/codex`,
      );
      setCards(data.cards);
      const next = data.cards.some((card) => card.name === selected)
        ? selected
        : (data.cards[0]?.name ?? "");
      if (next) setSelected(next);
      // 452 号：自动选中必须同步回填编辑字段（442 号 SeriesCanon 同款静默
      // 清空防御）——字段留空而卡片处于选中态时，保存会以空值覆盖原卡。
      const currentCard = data.cards.find((card) => card.name === next);
      setSummary(currentCard?.summary ?? "");
      setFacts((currentCard?.facts ?? []).join("\n"));
      setRelationshipDrafts(relationshipDraftsOf(currentCard));
    } catch {
      setCards([]);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  const current = cards.find((card) => card.name === selected);
  const english = getAppLanguage() !== "zh";

  const select = (name: string) => {
    setSelected(name);
    const card = cards.find((item) => item.name === name);
    setSummary(card?.summary ?? "");
    setFacts((card?.facts ?? []).join("\n"));
    setRelationshipDrafts(relationshipDraftsOf(card));
  };

  const updateRelationshipDraft = (
    key: number,
    patch: Partial<Pick<RelationshipDraft, "target" | "kind" | "note">>,
  ) => {
    setRelationshipDrafts((drafts) =>
      drafts.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)),
    );
  };
  const addRelationship = () => {
    setRelationshipDrafts((drafts) => [
      ...drafts,
      { key: nextDraftKey(), original: {}, target: "", kind: "", note: "" },
    ]);
  };
  const removeRelationship = (key: number) => {
    setRelationshipDrafts((drafts) => drafts.filter((draft) => draft.key !== key));
  };

  const save = async () => {
    if (!current) return;
    const next = cards.map((card) =>
      card.name === current.name
        ? {
            ...card,
            summary: summary.trim(),
            facts: facts.split("\n").map((line) => line.trim()).filter(Boolean),
            relationships: relationshipsOf(relationshipDrafts),
          }
        : card,
    );
    try {
      await fetchJson(`/books/${encodeURIComponent(bookId)}/codex`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cards: next }),
      });
      setNotice(tr("已保存", "Saved"));
      await load();
    } catch {
      setNotice(tr("保存失败", "Save failed"));
    }
  };

  return (
    <div className="rounded-lg border border-border/60 p-4 space-y-2">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
        {tr("实体卡", "Entity codex")}
      </h3>
      {cards.length === 0 ? (
        <p className="text-xs text-muted-foreground italic">
          {tr(
            "暂无实体——名册确认后会自动派生卡片。",
            "No entities yet — cards are derived automatically once the roster is confirmed.",
          )}
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1">
            {cards.map((card) => (
              <button
                key={card.name}
                onClick={() => select(card.name)}
                className={`px-2 py-1 text-[11px] rounded-md border ${
                  selected === card.name
                    ? "border-primary text-primary font-bold"
                    : "border-border text-muted-foreground"
                }`}
              >
                {card.name}
              </button>
            ))}
          </div>
          {current && (
            <div className="space-y-1">
              <textarea
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
                aria-label={tr("卡片摘要：谁/什么（≤300 字）", "Summary: who/what (≤300 chars)")}
                placeholder={tr("卡片摘要：谁/什么（≤300 字）", "Summary: who/what (≤300 chars)")}
                rows={2}
                className="w-full text-xs border border-border rounded-md px-2 py-1.5 bg-background"
              />
              <textarea
                value={facts}
                onChange={(event) => setFacts(event.target.value)}
                aria-label={tr("正典事实（每行一条，写作时注入）", "Canon facts (one per line, injected while writing)")}
                placeholder={tr("正典事实（每行一条，写作时注入）", "Canon facts (one per line, injected while writing)")}
                rows={3}
                className="w-full text-xs border border-border rounded-md px-2 py-1.5 bg-background"
              />
              <div className="space-y-1">
                <p className="text-[11px] font-medium text-muted-foreground">
                  {tr(
                    "关系（对方 · 立场 · 备注；立场 = 对方相对本卡人物）",
                    "Relationships (target · stance · note; stance = the other party relative to this character)",
                  )}
                </p>
                <datalist id="codex-relationship-targets">
                  {cards.map((card) => (
                    <option key={card.name} value={card.name} />
                  ))}
                </datalist>
                {relationshipDrafts.map((draft) => (
                  <div
                    key={draft.key}
                    className="flex flex-wrap items-center gap-1"
                    data-testid="codex-relationship-row"
                  >
                    <input
                      list="codex-relationship-targets"
                      value={draft.target}
                      onChange={(event) =>
                        updateRelationshipDraft(draft.key, { target: event.target.value })
                      }
                      aria-label={tr("关系对象", "Relationship target")}
                      placeholder={tr("对方（实体名）", "Target (entity name)")}
                      className="w-28 text-xs border border-border rounded-md px-2 py-1 bg-background"
                    />
                    <select
                      value={draft.kind}
                      onChange={(event) =>
                        updateRelationshipDraft(draft.key, {
                          kind: event.target.value as RelationshipKind | "",
                        })
                      }
                      aria-label={tr("关系立场", "Relationship stance")}
                      className="text-xs border border-border rounded-md px-1 py-1 bg-background"
                    >
                      <option value="">{tr("未标注", "Unlabeled")}</option>
                      {RELATIONSHIP_KIND_IDS.map((kind) => (
                        <option key={kind} value={kind}>
                          {relationshipKindLabel(kind, english ? "en" : "zh")}
                        </option>
                      ))}
                    </select>
                    <input
                      value={draft.note}
                      onChange={(event) =>
                        updateRelationshipDraft(draft.key, { note: event.target.value })
                      }
                      aria-label={tr("关系备注", "Relationship note")}
                      placeholder={tr("备注", "Note")}
                      className="min-w-32 flex-1 text-xs border border-border rounded-md px-2 py-1 bg-background"
                    />
                    <button
                      type="button"
                      onClick={() => removeRelationship(draft.key)}
                      aria-label={tr("删除这条关系", "Remove this relationship")}
                      className="px-2 py-1 text-xs rounded-md border border-border text-muted-foreground"
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={addRelationship}
                  disabled={relationshipDrafts.length >= CODEX_LIMITS.relationships}
                  className="px-2 py-1 text-xs rounded-md border border-border text-muted-foreground"
                >
                  {tr("添加关系", "Add relationship")}
                </button>
              </div>
              <button
                onClick={save}
                className="px-3 py-1.5 text-xs rounded-md bg-primary text-primary-foreground"
              >
                {tr("保存卡片", "Save card")}
              </button>
            </div>
          )}
          {notice && <p className="text-[11px] text-emerald-600">{notice}</p>}
          <RelationshipGraph cards={cards} />
        </div>
      )}
    </div>
  );
}
