import { randomUUID } from "node:crypto";
import { bridgeAddress } from "../native/cbg-access/windows-bridge.mjs";
import { ExtensionNativeRuntime } from "./adapters/extension-native";
import type { ActionPlan } from "./adapters/contracts";
import { officialGovernor } from "./official-access";
import { AccessGateError, type AccessContext, type OwnerFence } from "./access";
import type { DatabaseSync } from "node:sqlite";
import type { OpenCbgResult } from "./types";
import { nativeWorkflowScope } from "./adapters/native-workflow";
import { openNativeCbgPage } from "./native-cbg-page";

const key = Symbol.for("cbg.native-access.v1");
type Runtime = {
  adapter?: ExtensionNativeRuntime;
  owner: string;
  db?: DatabaseSync;
  heartbeat?: ReturnType<typeof setInterval>;
  governor?: ReturnType<typeof officialGovernor>;
  fence?: OwnerFence;
};
const global = globalThis as typeof globalThis & { [key]?: Runtime };
const cache = (global[key] ??= { owner: randomUUID() });

function hasActiveCrawlLock(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='crawl_lock'").get())
    return false;
  const row = db.prepare("SELECT expires_at FROM crawl_lock WHERE id=1").get() as
    | { expires_at?: number }
    | undefined;
  return Boolean(row && Number(row.expires_at) > Date.now());
}

// Re-acquire an expired owner fence after host sleep/wake only when no crawl or
// in-flight permit is outstanding; recoverExpiredInside runs first via read().
function activeFence(db: DatabaseSync, governor: ReturnType<typeof officialGovernor>): OwnerFence {
  if (!cache.fence) {
    cache.fence = governor.acquireOwner(cache.owner);
    return cache.fence;
  }
  try {
    cache.fence = governor.renewOwner(cache.fence);
    return cache.fence;
  } catch (error) {
    if (!(error instanceof AccessGateError) || error.code !== "stale_owner") throw error;
    const state = governor.read();
    if (
      state.state === "needs_action" ||
      nativeWorkflowScope()?.crawlLease ||
      hasActiveCrawlLock(db)
    )
      throw error;
    cache.fence = governor.acquireOwner(cache.owner);
    return cache.fence;
  }
}

export function nativeAccessStatus() {
  return cache.adapter?.status();
}
export function nativeSetupStatus(expected: {
  extensionId: string;
  extensionBuild: string;
  hostBuild: string;
}) {
  return cache.adapter?.setupStatus(expected);
}
export async function nativeAccess(db?: DatabaseSync) {
  if (!cache.adapter) {
    if (!db) db = (await import("./crawler/controller")).crawlDatabase();
    const governor = officialGovernor(db);
    cache.db = db;
    cache.governor = governor;
    cache.fence = governor.acquireOwner(cache.owner);
    cache.adapter = new ExtensionNativeRuntime({
      db,
      socketPath: bridgeAddress(process.cwd()),
      stopEpoch: () => governor.read().stopEpoch,
      detailReadBudgetMs: () => governor.read().policy.detailReadBudgetMs,
      accessReady: () => governor.read().state === "ready",
      onRisk: (reason, evidence) => {
        const event =
          evidence && typeof evidence === "object" ? (evidence as Record<string, unknown>) : {};
        governor.reportRisk({
          reason: reason === "busy" ? "frequency" : reason,
          evidence,
          retryAfter: typeof event.retryAfter === "string" ? event.retryAfter : undefined,
          idempotencyKey:
            typeof event.bridgeEventId === "string" ? `native:${event.bridgeEventId}` : undefined,
        });
      },
      runAction: async <T>(plan: ActionPlan, dispatch: () => Promise<T>, signal?: AbortSignal) => {
        const scope = nativeWorkflowScope();
        const queryContext = scope?.context(plan);
        const matches =
          queryContext &&
          queryContext.pageId === plan.pageId &&
          queryContext.pageGeneration === plan.pageGeneration &&
          queryContext.browserSessionEpoch === plan.browserSessionEpoch &&
          queryContext.stopEpoch === plan.stopEpoch;
        if (!matches && governor.read().state !== "ready")
          throw new Error("暂停中的跨页面原生动作不在诊断计划内");
        const owner = cache.fence ?? activeFence(db!, governor);
        const context: AccessContext = {
          ...(matches ? queryContext : {}),
          ...plan,
          ...owner,
          sourceKind: matches ? queryContext.sourceKind : "extension-native",
          ...(scope?.crawlLease ? { crawlLease: scope.crawlLease } : {}),
        };
        governor.renewOwner(owner);
        governor.registerPage(context);
        return governor.runAction(context, dispatch, signal);
      },
    });
    cache.heartbeat = setInterval(() => {
      try {
        activeFence(db!, governor);
        // The active workflow owns its diagnostic scope. A service heartbeat must
        // not replace that scope or read a resolver from an unrelated queued job.
        const state = governor.read();
        const status = cache.adapter?.status();
        const recovering = status?.recoveringStopEpoch === state.stopEpoch;
        // A stopped runtime already rejects input. Repeating stop here would
        // invalidate the extension's read-only initial binding handshake.
        if (
          ["cooldown", "needs_action"].includes(state.state) &&
          !recovering &&
          (!status?.stopped || status.recoveringStopEpoch !== undefined)
        )
          void cache.adapter?.stop("官网访问状态已暂停");
      } catch (error) {
        void cache.adapter?.stop(error instanceof Error ? error.message : "访问状态不可用");
      }
    }, 1000);
    cache.heartbeat.unref();
  } else if (cache.governor && cache.db) {
    activeFence(cache.db, cache.governor);
  }
  await cache.adapter.start();
  return cache.adapter;
}
export function nativeAccessOwner(): OwnerFence {
  if (!cache.fence) throw new Error("原生宿主尚未启动");
  return cache.fence;
}
export async function closeNativeAccess() {
  clearInterval(cache.heartbeat);
  try {
    if (cache.fence) cache.governor?.releaseOwner(cache.fence);
  } catch {
    // Best-effort owner lease cleanup during shutdown or test teardown.
  } finally {
    cache.fence = undefined;
    cache.governor = undefined;
    cache.db = undefined;
  }
  await cache.adapter?.close();
  cache.adapter = undefined;
}
export async function nativeBrowserState(
  start = false,
  options?: { focus?: boolean },
): Promise<OpenCbgResult> {
  // Selecting the native adapter and polling its status must be sufficient to
  // open the local listener. An explicit open request also opens the official
  // home page, but never starts a search, collection, or input workflow.
  const adapter = start || !cache.adapter ? await nativeAccess() : cache.adapter;
  if (start) {
    // Allow an already-running Chrome extension bridge a short moment to reconnect after server startup.
    if (adapter && !adapter.status().connected) {
      for (let i = 0; i < 8 && !adapter.status().connected; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const reused = await adapter?.openOrFocusCbgTab?.(options?.focus ?? true);
    if (!reused) await openNativeCbgPage();
  }
  const status = adapter?.status();
  let snapshot;
  try {
    snapshot = await adapter?.snapshot();
  } catch {
    /* Missing or stale observation is explicit. */
  }
  const loggedIn =
    status?.connected === true &&
    snapshot?.access === "normal" &&
    snapshot?.authenticated === true &&
    !snapshot?.loading;
  const ready = loggedIn && !!snapshot?.listing && snapshot?.listingCommitted === true;
  return {
    connected: status?.connected === true,
    title: snapshot?.title ?? "扩展与系统输入",
    url: snapshot?.url ?? "",
    serverName: "",
    isLoggedIn: loggedIn,
    loginStatus: loggedIn ? "logged_in" : snapshot?.access === "login" ? "logged_out" : "unknown",
    needLogin: snapshot?.access === "login",
    running: false,
    workflowStep: ready ? "completed" : "idle",
    message: ready
      ? status?.stopped
        ? "已自动识别角色列表，开始采集时将核验当前访问状态"
        : "扩展已自动连接角色列表，可开始采集"
      : loggedIn
        ? snapshot?.listing && !snapshot.listingCommitted
          ? "已读到角色列表，正在核验列表加载结果；核验完成后采集按钮会变为可用"
          : snapshot?.webSearch?.stage === "results"
            ? `已点击全服搜索并加载当前页结果（${snapshot.webSearch.resultCount} 条）；${snapshot.listing ? "可继续采集" : "当前扩展暂未适配新版表格采集"}`
            : "藏宝阁已登录。可直接点击下方「开始采集详情」自动全服搜索，或在官网手动进入角色列表"
        : status?.stopped && status.reason === "unexpected-navigation-rebind-required"
          ? "藏宝阁页面刚发生跳转，扩展正在等待重新绑定；请将藏宝阁标签切到前台并保持打开"
          : snapshot?.access === "login"
            ? "藏宝阁需要登录，请在官网完成登录；登录状态会显示在此页面"
            : snapshot?.loading
              ? "扩展已连接，正在读取官网页面和角色列表…"
              : snapshot && snapshot.authenticated !== true
                ? "扩展已连接藏宝阁页面，但当前页面没有可确认的登录信号；登录状态尚未回显"
                : snapshot && !snapshot.listing
                  ? "扩展已连接藏宝阁页面，但还没有识别到角色列表；请在官网手动完成全服搜索"
                  : status?.connected && status.reason === "bound-tab-closed"
                    ? "当前浏览器中的藏宝阁页面已关闭；可点击「打开藏宝阁页面」或在浏览器打开藏宝阁并登录"
                    : status?.connected
                      ? "未检测到已打开的藏宝阁页面；可点击「打开藏宝阁页面」或在浏览器打开并登录"
                      : "正在等待 CBG 扩展自动连接；请启用扩展并打开藏宝阁官网",
  };
}
export async function runNativeFullSearch(
  signal?: AbortSignal,
  options: { handoffToCapture?: boolean } = {},
): Promise<OpenCbgResult> {
  const adapter = await nativeAccess();
  const initial = await adapter.snapshot();
  if (initial.access !== "normal" || initial.authenticated !== true)
    throw new Error("请先在藏宝阁页面完成登录后再执行全服搜索");
  const focus = await adapter.focusBoundPage();
  const status = adapter.status();
  if (status.stopped || status.idle) {
    const ticket = await adapter.prepareManualRecovery(focus);
    try {
      adapter.completeManualRecovery(ticket);
    } catch (error) {
      await adapter.abortManualRecovery("全服搜索启用原生输入失败").catch(() => {});
      throw error;
    }
  }
  let completed = false;
  try {
    const webServerAges = ["3", "2", "1"] as const;
    let current = await adapter.snapshot();
    if (!current.webSearch) {
      await adapter.query({ kind: "query" }, { kind: "page", page: 1 }, signal);
    } else {
      if (
        current.webSearch.stage !== "results" ||
        !current.listingCommitted ||
        !current.listing ||
        !webServerAges.every((age) => current.webSearch?.serverAges?.includes(age))
      ) {
        if (!current.webSearch.hasSubmitButton)
          current = await adapter.query(
            { kind: "query", stage: "web-nav" },
            { kind: "changed" },
            signal,
          );
        if (!current.webSearch?.hasSubmitButton || !Array.isArray(current.webSearch.serverAges))
          throw new Error("未识别到新版角色搜索的三个服龄选项，请核对官网页面");
        for (const age of webServerAges) {
          if (current.webSearch?.serverAges?.includes(age)) continue;
          current = await adapter.query(
            { kind: "query", stage: "web-server-age", age },
            { kind: "changed" },
            signal,
          );
        }
        if (!webServerAges.every((age) => current.webSearch?.serverAges?.includes(age)))
          throw new Error("尚未确认三个服龄选项全部选中");
        await adapter.query({ kind: "query", stage: "web-submit" }, { kind: "changed" }, signal);
      }
    }
    completed = true;
  } finally {
    if (!options.handoffToCapture || !completed)
      await adapter.finishRun("全服搜索已完成").catch(() => {});
  }
  return nativeBrowserState(false);
}
