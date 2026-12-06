import { Clock } from "lucide-react";
import { tr } from "../lib/app-language";
import { stallCopy, taskStallView, type TaskProgressState } from "../lib/task-progress";
import { useHeartbeatMs } from "../hooks/use-heartbeat";

// R109/1795 号：长任务无进展等待行——只陈述观察到的事实（判据表与三态
// 文案在 lib/task-progress.ts 单源）；阈值由调用面给（聊天任务卡 15 秒、
// 书籍页 45 秒，批二统一 15 秒）。

export function StallWaitLine({
  state,
  thresholdMs,
}: {
  readonly state: TaskProgressState | null | undefined;
  readonly thresholdMs: number;
}) {
  const now = useHeartbeatMs();
  if (!state || state.terminal) return null;
  const view = taskStallView(state, now, thresholdMs);
  if (!view.show) return null;
  const copy = stallCopy(view);
  return (
    <div className="flex items-center gap-1.5 px-3 py-1 text-[12px] text-amber-600 dark:text-amber-400">
      <Clock size={12} className="shrink-0" aria-hidden />
      <span>{tr(copy.zh, copy.en)}</span>
    </div>
  );
}
