import { useCallback, useEffect, useRef, useState } from "react";
import { pollingError } from "./request-error";
import { DEFAULT_CRAWL_CONCURRENCY, type CrawlStatus } from "../server/crawler/types";
import { RoleDetailDrawer } from "./RoleDetailDrawer";
import { SavedRoleList, displayTime } from "./SavedRoleList";
import { ScanSchedulePanel } from "./ScanSchedulePanel";
import { RunRecordSettings } from "./RunRecordSettings";
import { SqliteDataCleanup } from "./SqliteDataCleanup";
import { RoleTrainingFilter } from "./RoleTrainingFilter";
import { HeadRefreshSettings } from "./HeadRefreshSettings";
import { DEFAULT_LISTING_AGE_MINUTES, describeHeadRefresh } from "../server/crawler/head-refresh";
import { replaceSavedRecordKey, replaceSavedRecordsPage, savedRecordKey } from "./saved-view-state";

const analysisStatus = {
  starting: "正在启动裸号分析…",
  waiting_capture: "分析已启动，正在等待完整角色资料。",
  running: "正在分析已入库的角色。",
  paused: "分析已暂停，采集可以继续。",
  completed: "本批分析已完成。",
  failed: "自动分析未能启动。请检查 AI 登录和模型设置，再手动开始分析。采集不受影响。",
};
type Status = CrawlStatus & {
  analysis?: keyof typeof analysisStatus;
  recent?: { key: string; name: string; price: string; status: string; error?: string }[];
};
const CONCURRENCY_KEY = "cbg-crawl-concurrency";
const validConcurrency = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 32;
function savedConcurrency() {
  try {
    const value = Number(localStorage.getItem(CONCURRENCY_KEY));
    if (validConcurrency(value)) return String(value);
  } catch {
    /* Storage may be unavailable. */
  }
  return String(DEFAULT_CRAWL_CONCURRENCY);
}
export function CrawlPanel({
  ready,
  nativeMode = false,
  canPrepare = false,
  onRunning,
  onPrepare,
  preparationError,
}: {
  ready: boolean;
  nativeMode?: boolean;
  canPrepare?: boolean;
  onRunning: (running: boolean) => void;
  onPrepare?: () => Promise<void>;
  preparationError?: string | null;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [transportError, setTransportError] = useState("");
  const [busy, setBusy] = useState(false);
  const [waitingForReady, setWaitingForReady] = useState(false);
  const pendingStart = useRef(false);
  const [concurrency, setConcurrency] = useState(savedConcurrency);
  useEffect(() => {
    const value = Number(concurrency);
    if (!validConcurrency(value)) return;
    try {
      localStorage.setItem(CONCURRENCY_KEY, String(value));
    } catch {
      /* Keep the input usable when storage is unavailable. */
    }
  }, [concurrency]);
  const [scheduleBusy, setScheduleBusy] = useState(true);
  const [dataRevision, setDataRevision] = useState(0);
  const clearedVersion = useRef(0);
  const [selectedKey, setSelectedKey] = useState(savedRecordKey);
  const selectRecord = useCallback((key: string | null) => {
    setSelectedKey(key);
    replaceSavedRecordKey(key);
  }, []);
  const dataCleared = (next: CrawlStatus) => {
    clearedVersion.current++;
    setStatus(next);
    onRunning(false);
    setError("");
    setTransportError("");
    selectRecord(null);
    replaceSavedRecordsPage(1);
    setDataRevision((value) => value + 1);
  };
  useEffect(() => {
    let closed = false;
    const version = clearedVersion.current;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const response = await fetch("/api/crawl/status", {
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "无法读取采集进度");
        if (!closed && version === clearedVersion.current) {
          setStatus(data);
          if (!nativeMode && data.running && validConcurrency(data.concurrency))
            setConcurrency(String(data.concurrency));
          if (!data.running && data.totalSaved === 0 && !data.recent?.length) selectRecord(null);
          setTransportError("");
          onRunning(data.running);
        }
      } catch (e) {
        if (!closed && version === clearedVersion.current)
          setTransportError(pollingError(e, "读取采集进度"));
      } finally {
        if (!closed && version === clearedVersion.current)
          timer = setTimeout(() => void poll(), 1500);
      }
    };
    void poll();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [dataRevision, nativeMode, onRunning, selectRecord]);
  const action = useCallback(
    async (command: "start" | "stop") => {
      const count = nativeMode ? 1 : Number(concurrency);
      if (command === "start" && !validConcurrency(count)) {
        setError("并发数必须是1至32之间的整数");
        return;
      }
      setBusy(true);
      setError("");
      try {
        if (command === "stop" && pendingStart.current) {
          pendingStart.current = false;
          setWaitingForReady(false);
          return;
        }
        if (command === "start" && !ready) {
          if (!onPrepare) throw new Error("请先进入角色列表，再继续采集");
          pendingStart.current = true;
          setWaitingForReady(true);
          await onPrepare();
          return;
        }
        const response = await fetch(`/api/crawl/${command}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(command === "start" ? { concurrency: count } : {}),
          signal: AbortSignal.timeout(command === "start" ? 120000 : 15000),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "采集操作失败");
        setStatus(data);
        onRunning(data.running);
      } catch (e) {
        pendingStart.current = false;
        setWaitingForReady(false);
        setError(e instanceof Error ? e.message : "采集操作失败");
      } finally {
        setBusy(false);
      }
    },
    [concurrency, nativeMode, onPrepare, onRunning, ready],
  );
  useEffect(() => {
    if (!waitingForReady || !pendingStart.current) return;
    if (preparationError) {
      pendingStart.current = false;
      setWaitingForReady(false);
      setError(preparationError);
    } else if (ready) {
      pendingStart.current = false;
      setWaitingForReady(false);
      void action("start");
    }
  }, [action, preparationError, ready, waitingForReady]);
  return (
    <section className="crawl-panel" aria-label="详情采集">
      <div className="crawl-main">
        <h2>详情采集与续采</h2>
        <p className="status-note">
          开始采集后自动分析裸号。角色资料完整入库后加入队列，装备和宝宝资料保留，不查官网价格。
        </p>
        <div className="crawl-toolbar">
          <label className="crawl-concurrency">
            并发抓取数
            <input
              type="number"
              min="1"
              max="32"
              step="1"
              value={nativeMode ? "1" : concurrency}
              disabled={nativeMode || busy || waitingForReady || !!status?.running}
              onChange={(event) => setConcurrency(event.target.value)}
            />
          </label>
          <div className="crawl-actions">
            <button
              className="btn-primary"
              disabled={
                busy ||
                waitingForReady ||
                !!status?.running ||
                (!ready && !((canPrepare || status?.checkpoint) && onPrepare))
              }
              onClick={() => void action("start")}
            >
              {waitingForReady
                ? "正在恢复采集准备…"
                : status?.checkpoint
                  ? "继续采集 / 检查新增"
                  : "开始采集详情"}
            </button>
            <button
              className="btn-secondary"
              disabled={busy || (!status?.running && !waitingForReady)}
              onClick={() => void action("stop")}
            >
              {waitingForReady ? "取消继续采集" : "暂停采集"}
            </button>
          </div>
        </div>
        <HeadRefreshSettings />
        <RoleTrainingFilter />
        {waitingForReady && (
          <p role="status" className="status-note">
            正在恢复 Chrome 连接和角色列表；如需授权或扫码，请按页面提示完成，之后自动继续采集。
          </p>
        )}
        <p className="status-note">手动开始采集会关闭已启用的定时计划。</p>
        {error && (
          <p role="alert" className="error-message">
            {error}
          </p>
        )}
        {transportError && (
          <p role="status" className="error-message">
            {transportError}
          </p>
        )}
        {status && (
          <div className="crawl-status" aria-live="polite">
            <p
              role={status.phase === "error" ? "alert" : undefined}
              className={status.phase === "error" ? "error-message" : undefined}
            >
              {status.message}
            </p>
            {status.running && (
              <p>本轮并发上限：{status.concurrency ?? DEFAULT_CRAWL_CONCURRENCY} 个角色</p>
            )}
            {(status.captureStrategy === "new-first" ||
              status.newRunning !== undefined ||
              status.oldRunning !== undefined) && (
              <p aria-label="采集双队列状态">
                {status.phase === "retrying"
                  ? "已保存任务优先补采 · "
                  : !status.headRefresh && status.captureStrategy === "new-first"
                    ? "新号优先 · "
                    : ""}
                {status.headRefresh ? (
                  <>
                    上架范围 {status.headRefresh.listingAgeMinutes ?? DEFAULT_LISTING_AGE_MINUTES}{" "}
                    分钟 · 当前在途 {(status.newRunning ?? 0) + (status.oldRunning ?? 0)} 个 ·
                    范围内排队 {(status.newQueued ?? 0) + (status.oldQueued ?? 0)} 个
                  </>
                ) : (
                  <>
                    当前在途 {(status.newRunning ?? 0) + (status.oldRunning ?? 0)} 个 · 新号在途{" "}
                    {status.newRunning ?? 0} · 老号在途 {status.oldRunning ?? 0}
                    {` · 新号排队 ${status.newQueued ?? 0} · 老号排队 ${status.oldQueued ?? 0}`}
                  </>
                )}
              </p>
            )}
            {status.running && status.phase !== "retrying" && status.nextHeadCheckAt && (
              <p className="status-note">
                下次计划刷新：{displayTime(status.nextHeadCheckAt)}
                {` · 最近实际刷新：${status.lastHeadRefreshAt ? displayTime(status.lastHeadRefreshAt) : "尚未刷新"}`}
                {` · 当前检查第 ${status.page} 页`}
                {status.headRefresh
                  ? ` · 本轮设置：${describeHeadRefresh(status.headRefresh)}`
                  : ""}
                {status.headRefreshDelayMs
                  ? ` · 本次间隔：${status.headRefreshDelayMs / 1000}秒`
                  : ""}
              </p>
            )}
            <p>
              第 {status.page} / {status.totalPages} 页 · 本轮保存 {status.saved} · 跳过{" "}
              {status.skipped} · 四修不足跳过 {status.filteredTraining ?? 0} · 本轮待重试{" "}
              {status.failed || 0} · 库内完整商品 {status.totalSaved}
            </p>
            {status.phase === "retrying" && !!status.retryTotal && (
              <p>
                优先处理采集任务：{status.retryCompleted || 0} / {status.retryTotal} 条
              </p>
            )}
            {status.current && <p>当前商品：{status.current}</p>}
            {!!status.itemsOnPage && (
              <p>
                本页进度：{status.itemIndex || 0} / {status.itemsOnPage} 个角色
              </p>
            )}
            {status.running && status.detailProgress && (
              <p className="crawl-progress">{status.detailProgress}</p>
            )}
            {status.strategy && <p className="status-note">{status.strategy}</p>}
            {!!status.pageReviews?.length && (
              <p className="status-note">
                待复核列表页：{status.pageReviews.length} 页 ·{" "}
                {status.pageReviews
                  .slice(0, 12)
                  .map(
                    (review) =>
                      `${review.order === "selling_time DESC" ? "上架排序" : review.order === "expire_time DESC" ? "到期排序" : "其他排序"}第 ${review.page} 页`,
                  )
                  .join("、")}
                {status.pageReviews.length > 12 ? "等" : ""}
                。重复页已跳过，下轮经过对应页时复核；未核实的页会保留到续采。
              </p>
            )}
            {status.latestComplete && (
              <p className="status-note">
                最近完整采集：{displayTime(status.latestComplete.collectedAt)} · 商品{" "}
                {status.latestComplete.key}
              </p>
            )}
            {status.checkpoint && (
              <p className="status-note">
                历史扫描断点：{displayTime(status.checkpoint.savedAt)} · 商品{" "}
                {status.checkpoint.key} · 第 {status.checkpoint.page} 页
              </p>
            )}
            <p className="status-note">
              数据库：{status.database}
              。继续采集会先处理时间范围内已保存的任务；只有完整资料才能入商品库。遇到超出上架时间范围的商品后等待刷新。
            </p>
            {status.lastItemError && (
              <p className="status-note">最近待重试：{status.lastItemError}</p>
            )}
          </div>
        )}
        <SavedRoleList
          key={`records-${dataRevision}`}
          running={!!status?.running}
          selectedKey={selectedKey}
          onSelect={selectRecord}
        />
      </div>
      <aside className="crawl-settings" aria-label="采集设置与维护">
        <section className="crawl-options" aria-label="自动分析与采集说明">
          <strong>裸号分析</strong>
          <p className="status-note" role={status?.analysis === "failed" ? "alert" : "status"}>
            {status?.analysis
              ? analysisStatus[status.analysis]
              : "手动或定时开始采集时，自动启动分析。"}
          </p>
          <p className="status-note">
            优先使用上次常规分析的 AI、模型和并发数。你可以单独暂停或继续分析。
          </p>
          <a href="/analysis-preview">查看分析进度</a>
          <details>
            <summary>采集顺序与并发</summary>
            <p className="status-note">
              {nativeMode ? "扩展模式一次采集一个角色。" : "并发抓取数可设为 1 到 32。"}
              先补采未完成的角色，再优先采集新上架的角色。只在设定的上架时间范围内检查首页，修改设置后下次采集生效。
            </p>
          </details>
        </section>
        <section className="crawl-options" aria-label="运行记录与数据维护">
          <RunRecordSettings />
          <SqliteDataCleanup
            disabled={!status || !!status.running || busy || waitingForReady || scheduleBusy}
            onCleared={dataCleared}
          />
        </section>
      </aside>
      <ScanSchedulePanel
        key={`schedule-${dataRevision}`}
        ready={ready}
        running={!!status?.running}
        onBusy={setScheduleBusy}
      />

      {selectedKey && (
        <RoleDetailDrawer
          recordKey={selectedKey}
          running={!!status?.running}
          onClose={() => selectRecord(null)}
        />
      )}
    </section>
  );
}
