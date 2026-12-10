/**
 * R123 批一（1833 号）：每书备份到用户目录——手动「立即备份」+ 归档清单与
 * 占用 + 恢复入口（恢复要求书位已空，书位被占时端点 409 并提示先删除）。
 *
 * R123 批二（1840 号）：定时自动备份设置——intervalHours（0=关）持久化到项目
 * 配置 backup 段（GET/PUT /api/v1/project/backup-settings，两腿同契约），目录
 * 与 keepPerBook 一并接设置持久化；显示定时状态与上次备份时间（归档清单最新
 * 档的毫秒戳；失败面在引擎诊断日志，本面板零新增状态面）。
 *
 * 端点族（两腿同契约）：POST /books/:id/backup、GET /books/:id/backups、
 * POST /books/:id/backup-restore、GET/PUT /api/v1/project/backup-settings。
 * 默认关：不填目录即不动作。
 */

import { useCallback, useEffect, useState } from "react";
import { fetchJson } from "../hooks/use-api";
import { tr } from "../lib/app-language";

type ArchiveItem = { readonly name: string; readonly size: number; readonly millis: number };

type BackupSettings = {
  readonly directory: string;
  readonly keepPerBook: number | null;
  readonly intervalHours: number;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatArchiveTime(millis: number): string {
  const date = new Date(millis);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function BookBackupSection({ bookId }: { readonly bookId: string }) {
  const [directory, setDirectory] = useState("");
  const [keepPerBook, setKeepPerBook] = useState(2);
  const [intervalHours, setIntervalHours] = useState(0);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [archives, setArchives] = useState<ReadonlyArray<ArchiveItem>>([]);
  const [totalBytes, setTotalBytes] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ readonly text: string; readonly error: boolean } | null>(null);

  // 批二：项目配置回填（一次性；此后输入为本地编辑态，点「保存设置」才落盘）。
  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const settings = await fetchJson<BackupSettings>("/project/backup-settings");
        if (cancelled) return;
        if (settings.directory) setDirectory(settings.directory);
        if (settings.keepPerBook !== null) setKeepPerBook(settings.keepPerBook);
        setIntervalHours(settings.intervalHours);
        setSettingsLoaded(true);
      } catch {
        if (!cancelled) setSettingsLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (directory.trim().length === 0) {
      setArchives([]);
      setTotalBytes(0);
      return;
    }
    try {
      const result = await fetchJson<{ archives?: ReadonlyArray<ArchiveItem>; totalBytes?: number }>(
        `/books/${bookId}/backups?directory=${encodeURIComponent(directory)}`,
      );
      setArchives(result.archives ?? []);
      setTotalBytes(result.totalBytes ?? 0);
    } catch {
      setArchives([]);
      setTotalBytes(0);
    }
  }, [bookId, directory]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveSettings = useCallback(async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const saved = await fetchJson<BackupSettings>("/project/backup-settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory, keepPerBook, intervalHours }),
      });
      setIntervalHours(saved.intervalHours);
      setNotice({
        text: tr(
          saved.intervalHours > 0
            ? `设置已保存：定时已开，每 ${saved.intervalHours} 小时`
            : "设置已保存：定时关闭",
          saved.intervalHours > 0
            ? `Settings saved: auto backup every ${saved.intervalHours}h`
            : "Settings saved: schedule off",
        ),
        error: false,
      });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(false);
    }
  }, [directory, keepPerBook, intervalHours]);

  const backupNow = useCallback(async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await fetchJson<{ ok: true; name: string; rotated: ReadonlyArray<string> }>(
        `/books/${bookId}/backup`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ directory, keepPerBook }),
        },
      );
      const rotated = result.rotated.length > 0
        ? tr(`，轮换 ${result.rotated.length} 份旧档`, `, rotated ${result.rotated.length}`)
        : "";
      setNotice({ text: tr(`备份完成：${result.name}${rotated}`, `Backup done: ${result.name}${rotated}`), error: false });
      await refresh();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(false);
    }
  }, [bookId, directory, keepPerBook, refresh]);

  const restoreArchive = useCallback(
    async (name: string): Promise<void> => {
      setBusy(true);
      setNotice(null);
      try {
        const result = await fetchJson<{ ok: true; restored: number }>(`/books/${bookId}/backup-restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ directory, name }),
        });
        setNotice({
          text: tr(`已恢复 ${result.restored} 个文件（书位须为空；如被占请先删除该书）`, `Restored ${result.restored} files`),
          error: false,
        });
      } catch (error) {
        setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
      } finally {
        setBusy(false);
      }
    },
    [bookId, directory],
  );

  const newest = archives[0] ?? null;

  return (
    <section data-testid="book-backup-section" aria-label={tr("每书备份", "Book backup")}>
      <h3>{tr("每书备份", "Book backup")}</h3>
      <p>{tr(
        "备份到本机目录（默认关）。定时备份按间隔小时数自动执行，错过的时间点在服务启动时补做；轮换只删本功能生成的归档，目录内其他文件不碰；恢复前逐文件校验，且要求书位为空。",
        "Backup to a local directory (off by default). Scheduled backups run by interval, with missed windows caught up at service start; rotation only removes archives created here; restores verify checksums and require the book slot to be empty.",
      )}</p>
      <label>
        {tr("备份目录", "Backup directory")}
        <input
          data-testid="book-backup-directory"
          value={directory}
          onChange={(event) => setDirectory(event.target.value)}
          placeholder={tr("例如 D:\\inkos-backups 或 /Users/me/inkos-backups", "e.g. /Users/me/inkos-backups")}
        />
      </label>
      <label>
        {tr("每书保留份数", "Keep per book")}
        <input
          data-testid="book-backup-keep"
          type="number"
          min={1}
          max={52}
          value={keepPerBook}
          onChange={(event) => setKeepPerBook(Number(event.target.value))}
        />
      </label>
      <label>
        {tr("定时间隔（小时，0=关）", "Schedule interval (hours, 0=off)")}
        <input
          data-testid="book-backup-interval"
          type="number"
          min={0}
          max={8760}
          value={intervalHours}
          onChange={(event) => setIntervalHours(Number(event.target.value))}
        />
      </label>
      <button
        data-testid="book-backup-save-settings"
        onClick={() => void saveSettings()}
        disabled={busy || !settingsLoaded}
      >
        {tr("保存设置", "Save settings")}
      </button>{" "}
      <button data-testid="book-backup-now" onClick={() => void backupNow()} disabled={busy || directory.trim().length === 0}>
        {tr("立即备份", "Back up now")}
      </button>
      {newest !== null && (
        <p data-testid="book-backup-last">
          {tr(`上次备份：${formatArchiveTime(newest.millis)}`, `Last backup: ${formatArchiveTime(newest.millis)}`)}
        </p>
      )}
      {notice !== null && (
        <p data-testid={notice.error ? "book-backup-error" : "book-backup-ok"} className={notice.error ? "text-red-600" : "text-emerald-600"}>
          {notice.text}
        </p>
      )}
      {archives.length > 0 && (
        <div data-testid="book-backup-archives">
          <p>
            {tr(`共 ${archives.length} 份归档，占用 ${formatBytes(totalBytes)}`, `${archives.length} archive(s), ${formatBytes(totalBytes)}`)}
          </p>
          <ul>
            {archives.map((archive) => (
              <li key={archive.name}>
                <span>{archive.name}</span>
                <span>{formatBytes(archive.size)}</span>
                <button
                  data-testid={`book-backup-restore-${archive.name}`}
                  onClick={() => void restoreArchive(archive.name)}
                  disabled={busy}
                >
                  {tr("恢复", "Restore")}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
