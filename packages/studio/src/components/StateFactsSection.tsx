/**
 * R122 批一/1837 号：作者声明的时序事实——事实表（含「作者声明/第 N 章起」
 * 标记）与五项声明表单（主谓客/动作/生效章）。
 *
 * 语义（spec v20 §3.2）：增补自某章起生效（允许未来章——写第 10 章时第 20
 * 章声明的事实经 factsAt 生效门不可见）；替换关断同主谓开放事实到生效章的
 * 前一章；失效含当日有效。revision=客户端所见 state.chapter（乐观并发，
 * 409 STATE_REVISION_CONFLICT 时提示重取）。
 */

import { useCallback, useEffect, useState } from "react";
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";

type Fact = {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly validFromChapter: number;
  readonly validUntilChapter: number | null;
  readonly sourceChapter: number;
  readonly declaredBy?: string;
};

type FactsPayload = { readonly ok: true; readonly chapter: number; readonly facts: ReadonlyArray<Fact> };

const ACTIONS = ["declare", "replace", "expire"] as const;
type Action = (typeof ACTIONS)[number];

const ACTION_LABELS: Record<Action, string> = {
  declare: tr("增补（自生效章起成立）", "Declare (holds from the chapter)"),
  replace: tr("替换（旧事实到生效章前一章）", "Replace (old fact ends the chapter before)"),
  expire: tr("失效（生效章当日仍成立）", "Expire (still holds on the chapter)"),
};

export function StateFactsSection({ bookId }: { readonly bookId: string }) {
  const [chapter, setChapter] = useState(0);
  const [facts, setFacts] = useState<ReadonlyArray<Fact>>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [subject, setSubject] = useState("");
  const [predicate, setPredicate] = useState("");
  const [object, setObject] = useState("");
  const [action, setAction] = useState<Action>("declare");
  const [effectiveChapter, setEffectiveChapter] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ readonly text: string; readonly error: boolean } | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const result = await fetchJson<FactsPayload>(`/books/${bookId}/state/facts`);
      setChapter(result.chapter ?? 0);
      setFacts(result.facts ?? []);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, [bookId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const declare = useCallback(async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await fetchJson<{ ok: true; chapter: number; facts: ReadonlyArray<Fact> }>(
        `/books/${bookId}/state/declare`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            subject,
            predicate,
            object,
            action,
            effectiveChapter: Number(effectiveChapter),
            revision: chapter,
          }),
        },
      );
      setChapter(result.chapter);
      setFacts(result.facts);
      setNotice({ text: tr("声明已写入。", "Declaration saved."), error: false });
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : String(error),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }, [bookId, subject, predicate, object, action, effectiveChapter, chapter]);

  const revokeAuthorDeclaration = useCallback(
    async (fact: Fact): Promise<void> => {
      setBusy(true);
      setNotice(null);
      try {
        const result = await fetchJson<{ ok: true; chapter: number; facts: ReadonlyArray<Fact> }>(
          `/books/${bookId}/state/declare`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              subject: fact.subject,
              predicate: fact.predicate,
              object: fact.object,
              action: "expire",
              effectiveChapter: chapter,
              revision: chapter,
            }),
          },
        );
        setChapter(result.chapter);
        setFacts(result.facts);
        setNotice({ text: tr("已撤銷作者聲明。", "Author declaration revoked."), error: false });
      } catch (error) {
        setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
      } finally {
        setBusy(false);
      }
    },
    [bookId, chapter],
  );

  const inputReady =
    subject.trim().length > 0 && predicate.trim().length > 0 && object.trim().length > 0
    && Number.isInteger(Number(effectiveChapter)) && Number(effectiveChapter) >= 1;

  return (
    <section data-testid="state-facts-section" aria-label={tr("时序事实", "Timeline facts")}>
      <h3>{tr("时序事实（作者声明）", "Timeline facts (author declarations)")}</h3>
      {loadFailed && <p data-testid="state-facts-missing">{tr("状态文件缺失或不可读。", "State file missing or unreadable.")}</p>}
      <table data-testid="state-facts-table">
        <thead>
          <tr>
            <th>{tr("主体", "Subject")}</th>
            <th>{tr("关系 / 属性", "Predicate")}</th>
            <th>{tr("当前事实", "Object")}</th>
            <th>{tr("生效章节", "From")}</th>
            <th>{tr("失效章节", "Until")}</th>
            <th>{tr("标记", "Marker")}</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {facts.map((fact) => (
            <tr key={`${fact.subject}|${fact.predicate}|${fact.object}|${fact.validFromChapter}|${fact.validUntilChapter ?? "open"}`}>
              <td>{fact.subject}</td>
              <td>{fact.predicate}</td>
              <td>{fact.object}</td>
              <td>{fact.validFromChapter}</td>
              <td>{fact.validUntilChapter ?? ""}</td>
              <td>
                {fact.declaredBy === "author"
                  ? tr(`作者声明 · 第 ${fact.validFromChapter} 章起`, `Author · from chapter ${fact.validFromChapter}`)
                  : tr("结算", "Settled")}
              </td>
              <td>
                {fact.declaredBy === "author" && fact.validUntilChapter === null && (
                  <button
                    data-testid={`state-revoke-${fact.validFromChapter}`}
                    onClick={() => void revokeAuthorDeclaration(fact)}
                    disabled={busy}
                    className="text-xs text-gray-400 hover:text-red-500"
                  >
                    {tr("撤销", "Revoke")}
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <label>
        {tr("主体", "Subject")}
        <input data-testid="state-declare-subject" value={subject} onChange={(event) => setSubject(event.target.value)} />
      </label>
      <label>
        {tr("关系 / 属性", "Predicate")}
        <input data-testid="state-declare-predicate" value={predicate} onChange={(event) => setPredicate(event.target.value)} />
      </label>
      <label>
        {tr("当前事实", "Object")}
        <input data-testid="state-declare-object" value={object} onChange={(event) => setObject(event.target.value)} />
      </label>
      <label>
        {tr("动作", "Action")}
        <select data-testid="state-declare-action" value={action} onChange={(event) => setAction(event.target.value as Action)}>
          {ACTIONS.map((value) => (
            <option key={value} value={value}>{ACTION_LABELS[value]}</option>
          ))}
        </select>
      </label>
      <label>
        {tr("生效章", "Effective chapter")}
        <input
          data-testid="state-declare-chapter"
          type="number"
          min={1}
          value={effectiveChapter}
          onChange={(event) => setEffectiveChapter(event.target.value)}
          placeholder={chapter > 0 ? String(chapter + 1) : ""}
        />
      </label>
      <button
        data-testid="state-declare-submit"
        onClick={() => void declare()}
        disabled={busy || !inputReady}
      >
        {tr("写入声明", "Save declaration")}
      </button>
      {notice !== null && (
        <p data-testid={notice.error ? "state-declare-error" : "state-declare-ok"} className={notice.error ? "text-red-600" : "text-emerald-600"}>
          {notice.text}
        </p>
      )}
    </section>
  );
}
