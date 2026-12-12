import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { AccessGovernor } from "./access";

const mocks = vi.hoisted(() => ({
  gate: null as AccessGovernor | null,
  isCrawling: vi.fn(),
  isAnalyzing: vi.fn(),
  runAnalysis: vi.fn(),
  isBrowserWorkflowRunning: vi.fn(),
  startCrawl: vi.fn(),
  openCbg: vi.fn(),
  openRecovery: vi.fn(),
  recover: vi.fn(),
  disableScanSchedule: vi.fn(),
  adapter: "playwright" as "playwright" | "extension-native",
  focusNative: vi.fn(),
  assertFocus: vi.fn(),
  prepareNative: vi.fn(),
  completeNative: vi.fn(),
  abortNative: vi.fn(),
  nativeStatus: vi.fn(),
  nativeBrowserState: vi.fn(),
}));
vi.mock("./official-access", () => ({
  officialGovernor: () => mocks.gate!,
  openOfficialRecovery: mocks.openRecovery,
  recoverOfficialAccess: mocks.recover,
}));
vi.mock("./crawler/controller", () => ({
  crawlDatabase: () => mocks.gate!.db,
  isCrawling: mocks.isCrawling,
  startCrawl: mocks.startCrawl,
}));
vi.mock("./analysis/controller", () => ({
  isAnalyzing: mocks.isAnalyzing,
  startAnalysis: mocks.runAnalysis,
  resumeAnalysis: mocks.runAnalysis,
}));
vi.mock("./ai-connection", () => ({ aiProvider: () => "codex" }));
vi.mock("./cbg", () => ({ isBrowserWorkflowRunning: mocks.isBrowserWorkflowRunning }));
vi.mock("./browser", () => ({ openCbg: mocks.openCbg }));
vi.mock("./crawler/schedule", () => ({ disableScanSchedule: mocks.disableScanSchedule }));
vi.mock("./diagnostics", () => ({ diagnostics: { record: vi.fn() } }));
vi.mock("./browser-settings", async (original) => ({
  ...(await original<typeof import("./browser-settings")>()),
  browserSettings: () => ({ accessAdapter: mocks.adapter }),
}));
vi.mock("./native-access", () => ({
  nativeAccessStatus: mocks.nativeStatus,
  nativeBrowserState: mocks.nativeBrowserState,
  nativeAccess: async () => ({
    focusBoundPage: mocks.focusNative,
    assertFocusedPage: mocks.assertFocus,
    prepareManualRecovery: mocks.prepareNative,
    completeManualRecovery: mocks.completeNative,
    abortManualRecovery: mocks.abortNative,
  }),
}));
let db: DatabaseSync;
beforeEach(async () => {
  vi.clearAllMocks();
  db = new DatabaseSync(":memory:");
  mocks.gate = new AccessGovernor(db);
  mocks.adapter = "playwright";
  mocks.nativeStatus.mockReturnValue({
    connected: true,
    pageId: "page",
    stopped: true,
    idle: false,
  });
  mocks.nativeBrowserState.mockResolvedValue({
    running: false,
    workflowStep: "completed",
    isLoggedIn: true,
  });
  mocks.focusNative.mockResolvedValue({ id: "focus" });
  mocks.assertFocus.mockImplementation(() => {});
  mocks.abortNative.mockResolvedValue(undefined);
  mocks.prepareNative.mockImplementation(async () => ({ stopEpoch: mocks.gate!.read().stopEpoch }));
  mocks.completeNative.mockImplementation((ticket) => {
    expect(mocks.gate!.read()).toMatchObject({ state: "ready", stopEpoch: ticket.stopEpoch });
  });
  mocks.isCrawling.mockReturnValue(false);
  mocks.isAnalyzing.mockReturnValue(false);
  mocks.isBrowserWorkflowRunning.mockReturnValue(false);
  mocks.openCbg.mockReturnValue({ running: true, workflowStep: "connecting" });
  mocks.startCrawl.mockResolvedValue({ started: true, status: { running: true } });
  const { browserControl } = await import("./browser-settings");
  browserControl.pending = 0;
  browserControl.changing = false;
});
afterEach(() => db.close());
async function call(
  path: string,
  body: Record<string, unknown> = {},
  method = "POST",
  origin = "http://127.0.0.1:5173",
) {
  const request = Object.assign(Readable.from([JSON.stringify(body)]), {
    method,
    url: path,
    headers: { host: "127.0.0.1:5173", origin },
  }) as IncomingMessage;
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    destroyed: false,
    setHeader: vi.fn(),
    end: vi.fn(),
  });
  await (
    await import("./api")
  ).apiMiddleware(request, response as unknown as ServerResponse, vi.fn());
  return { status: response.statusCode, body: JSON.parse(response.end.mock.calls[0][0]) };
}
it("显式resume需要当前revision并只清soft，不打开页面或重放任务", async () => {
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  expect((await call("/api/access/resume", { revision: paused.revision })).body).toMatchObject({
    state: "ready",
    stopEpoch: paused.stopEpoch + 1,
  });
  expect(mocks.openCbg).not.toHaveBeenCalled();
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect((await call("/api/access/resume", { revision: paused.revision })).body.code).toBe(
    "stale_revision",
  );
});
it.each([{}, { revision: -1 }, { revision: "1" }])("缺少或非法revision%j不能继续", async (body) => {
  mocks.gate!.reportRisk({ reason: "manual_stop" });
  expect((await call("/api/access/resume", body)).status).toBe(409);
  expect(mocks.gate!.read().state).toBe("needs_action");
});
it.each(["/api/browser/open", "/api/crawl/start", "/api/crawl/backfill"])(
  "用户%s先恢复soft再启动原功能",
  async (route) => {
    mocks.gate!.reportRisk({ reason: "unknown_inflight" });
    mocks.gate!.reportRisk({ reason: "manual_stop" });
    mocks.gate!.reportRisk({ reason: "login" });
    expect((await call(route)).status).toBe(200);
    expect(mocks.gate!.read().state).toBe("ready");
    if (route === "/api/browser/open") expect(mocks.openCbg).toHaveBeenCalledOnce();
    else expect(mocks.startCrawl).toHaveBeenCalledWith("manual", undefined, expect.any(Object));
  },
);
it.each(["isCrawling", "isBrowserWorkflowRunning"] as const)("%s运行中不清soft", async (key) => {
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  mocks[key].mockReturnValue(true);
  expect((await call("/api/access/resume", { revision: paused.revision })).body.code).toBe(
    "inflight_action",
  );
  expect(mocks.gate!.read().revision).toBe(paused.revision);
});
it("验证码重试只打开固定恢复页，普通登录任务不启动，也不清保护", async () => {
  const paused = mocks.gate!.reportRisk({ reason: "verification" });
  mocks.openRecovery.mockResolvedValue(paused);
  const result = await call("/api/browser/open");
  expect(result.status).toBe(409);
  expect(result.body.error).toContain("已打开官网固定页面");
  expect(mocks.openRecovery).toHaveBeenCalledWith(paused.revision);
  expect(mocks.openCbg).not.toHaveBeenCalled();
  expect(mocks.gate!.read().reasons).toEqual(paused.reasons);
});
it("手动采集的硬原因必须交给现有真实页面核验，失败不启动", async () => {
  const paused = mocks.gate!.reportRisk({ reason: "http_403" });
  mocks.recover.mockRejectedValue(new Error("当前页面仍要求验证"));
  const result = await call("/api/crawl/start");
  expect(result.body.error).toContain("仍要求验证");
  expect(mocks.recover).toHaveBeenCalledWith(paused.revision, ["http_403"]);
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect(mocks.gate!.read().state).toBe("needs_action");
});
it("时钟等非页面原因不能凭登录重试或当前网页自动清除", async () => {
  mocks.gate!.reportRisk({ reason: "clock_anomaly" });
  for (const route of ["/api/browser/open", "/api/crawl/start"]) {
    const result = await call(route);
    expect(result.status).toBe(409);
    expect(result.body.error).toContain("clock_anomaly");
  }
  expect(mocks.openRecovery).not.toHaveBeenCalled();
  expect(mocks.recover).not.toHaveBeenCalled();
});
it("GET和跨站POST不能清状态", async () => {
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  expect((await call("/api/access/resume", {}, "GET")).status).toBe(405);
  expect(
    (
      await call(
        "/api/access/resume",
        { revision: paused.revision },
        "POST",
        "https://foreign.test",
      )
    ).status,
  ).toBe(403);
  expect(mocks.gate!.read().revision).toBe(paused.revision);
});
it("Native用户重试在新epoch仍暂停时真实prepare，再CAS ready并完成同epoch票据", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "unknown_inflight" });
  mocks.prepareNative.mockImplementation(async () => {
    const state = mocks.gate!.read();
    expect(state.state).toBe("needs_action");
    expect(state.stopEpoch).toBe(paused.stopEpoch + 1);
    return { stopEpoch: state.stopEpoch };
  });
  expect((await call("/api/access/resume", { revision: paused.revision })).status).toBe(200);
  expect(mocks.prepareNative).toHaveBeenCalledOnce();
  expect(mocks.completeNative).toHaveBeenCalledOnce();
  expect(mocks.abortNative).not.toHaveBeenCalled();
});
it("Native准备失败保持暂停，票据完成失败重新风险并abort", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  mocks.prepareNative.mockRejectedValueOnce(new Error("权限不满足"));
  expect((await call("/api/access/resume", { revision: paused.revision })).status).toBe(500);
  expect(mocks.gate!.read()).toMatchObject({
    state: "needs_action",
    stopEpoch: paused.stopEpoch + 1,
  });
  expect(mocks.completeNative).not.toHaveBeenCalled();
  expect(mocks.abortNative).toHaveBeenCalledOnce();
  mocks.completeNative.mockImplementationOnce(() => {
    throw new Error("票据已变化");
  });
  const current = mocks.gate!.read();
  expect((await call("/api/access/resume", { revision: current.revision })).status).toBe(500);
  expect(mocks.gate!.read().reasons.map((r) => r.code)).toContain(
    "native_recovery_activation_failed",
  );
  expect(mocks.abortNative).toHaveBeenCalledTimes(2);
});
it("Native准备中出现新风险不能被finish CAS清除", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  mocks.prepareNative.mockImplementationOnce(async () => {
    const epoch = mocks.gate!.read().stopEpoch;
    mocks.gate!.reportRisk({ reason: "verification" });
    return { stopEpoch: epoch };
  });
  expect((await call("/api/access/resume", { revision: paused.revision })).body.code).toBe(
    "stale_revision",
  );
  expect(mocks.completeNative).not.toHaveBeenCalled();
  expect(mocks.gate!.read().reasons.map((r) => r.code)).toContain("verification");
  expect(mocks.abortNative).toHaveBeenCalledOnce();
});
it("物理暂停仅Native普通重新尝试交已有恢复核验，不列soft清理或仅启动host", async () => {
  const paused = mocks.gate!.reportRisk({ reason: "native-activity-stopped" });
  expect((await call("/api/browser/open")).status).toBe(409);
  expect(mocks.recover).not.toHaveBeenCalled();
  mocks.adapter = "extension-native";
  mocks.recover.mockResolvedValueOnce({ state: "ready" });
  expect((await call("/api/browser/open")).status).toBe(200);
  expect(mocks.recover).toHaveBeenCalledWith(paused.revision, ["native-activity-stopped"], {
    id: "focus",
  });
  expect(mocks.openRecovery).not.toHaveBeenCalled();
  expect(mocks.nativeBrowserState).toHaveBeenCalledWith(true);
  expect(mocks.prepareNative).not.toHaveBeenCalled(); // The soft-resume path did not accept this reason.
  expect(mocks.gate!.read()).toMatchObject({ state: "needs_action", revision: paused.revision }); // Recovery is mocked; the API never cleared the risk itself.
});

it("native startup waits for automatic binding without preparing a recovery or clearing a pause", async () => {
  mocks.adapter = "extension-native";
  mocks.nativeStatus.mockReturnValue(undefined);
  const paused = mocks.gate!.reportRisk({ reason: "unknown_inflight" });
  const result = await call("/api/browser/open");
  expect(result.status).toBe(200);
  expect(mocks.prepareNative).not.toHaveBeenCalled();
  expect(mocks.gate!.read()).toMatchObject({
    state: "needs_action",
    revision: paused.revision,
    stopEpoch: paused.stopEpoch,
  });
  expect(mocks.openCbg).not.toHaveBeenCalled();
  const capture = await call("/api/crawl/start");
  expect(capture.status).toBe(409);
  expect(capture.body.code).toBe("native_binding_pending");
  expect(mocks.startCrawl).not.toHaveBeenCalled();
});

it("Native GET只读，不聚焦或恢复；显式采集才聚焦原绑定", async () => {
  mocks.adapter = "extension-native";
  mocks.gate!.reportRisk({ reason: "login" });
  await call("/api/browser/status", {}, "GET");
  expect(mocks.focusNative).not.toHaveBeenCalled();
  expect(mocks.prepareNative).not.toHaveBeenCalled();
  expect((await call("/api/crawl/start")).status).toBe(200);
  expect(mocks.focusNative).toHaveBeenCalledOnce();
  expect(mocks.prepareNative).toHaveBeenCalledWith({ id: "focus" });
  expect(mocks.startCrawl).toHaveBeenCalledOnce();
});
it("Native聚焦期间出现新暂停，旧点击不能恢复或启动", async () => {
  mocks.adapter = "extension-native";
  mocks.gate!.reportRisk({ reason: "login" });
  mocks.focusNative.mockImplementationOnce(async () => {
    mocks.gate!.reportRisk({ reason: "manual_stop" });
    return { id: "focus" };
  });
  const result = await call("/api/crawl/start");
  expect(result.status).toBe(409);
  expect(result.body.code).toBe("stale_revision");
  expect(mocks.prepareNative).not.toHaveBeenCalled();
  expect(mocks.startCrawl).not.toHaveBeenCalled();
});
it("Native忙碌和旧revision均在聚焦前拒绝", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  mocks.isBrowserWorkflowRunning.mockReturnValue(true);
  expect((await call("/api/crawl/start")).status).toBe(409);
  mocks.isBrowserWorkflowRunning.mockReturnValue(false);
  expect((await call("/api/access/resume", { revision: paused.revision - 1 })).status).toBe(409);
  expect(mocks.focusNative).not.toHaveBeenCalled();
});
it("Native ready入口仍聚焦，但不重复恢复或自动输入", async () => {
  mocks.adapter = "extension-native";
  mocks.nativeStatus.mockReturnValue({ connected: true, pageId: "page", stopped: false });
  expect((await call("/api/crawl/start")).status).toBe(200);
  expect(mocks.focusNative).toHaveBeenCalledOnce();
  expect(mocks.prepareNative).not.toHaveBeenCalled();
});

it("原生自动刷新打开仅后台绑定已有页面，不触发暂停恢复或抢焦点", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "native-action-unknown" });
  const result = await call("/api/browser/open", { auto: true });
  expect(result.status).toBe(200);
  expect(mocks.nativeBrowserState).toHaveBeenCalledWith(true, { focus: false });
  expect(mocks.prepareNative).not.toHaveBeenCalled();
  expect(mocks.gate!.read()).toMatchObject({ state: "needs_action", revision: paused.revision });
});

it("Native动作结果未知暂停在用户点击采集或重开时直接交恢复核验并继续", async () => {
  mocks.adapter = "extension-native";
  const paused = mocks.gate!.reportRisk({ reason: "native-action-unknown" });
  mocks.gate!.reportRisk({ reason: "unknown_inflight" });
  const current = mocks.gate!.read();
  expect(current.revision).toBe(paused.revision + 1);
  mocks.recover.mockResolvedValueOnce({ ...current, state: "ready", reasons: [] });
  expect((await call("/api/crawl/start")).status).toBe(200);
  expect(mocks.recover).toHaveBeenCalledWith(
    current.revision,
    ["native-action-unknown", "unknown_inflight"],
    { id: "focus" },
  );
  expect(mocks.startCrawl).toHaveBeenCalledOnce();
});

it("Native硬暂停恢复也透传聚焦凭据，供恢复内部跨await核验", async () => {
  mocks.adapter = "extension-native";
  const state = mocks.gate!.reportRisk({ reason: "http_403" });
  mocks.recover.mockResolvedValue(state);
  await call("/api/crawl/start");
  expect(mocks.recover).toHaveBeenCalledWith(state.revision, ["http_403"], { id: "focus" });
});

it.each(["/api/crawl/start", "/api/crawl/backfill"])(
  "等待资料或分析中也可启动 %s",
  async (route) => {
    mocks.adapter = "extension-native";
    mocks.nativeStatus.mockReturnValue({ connected: true, pageId: "page", stopped: false });
    mocks.isAnalyzing.mockReturnValue(true);
    expect((await call(route)).status).toBe(200);
    expect(mocks.focusNative).toHaveBeenCalledOnce();
    expect(mocks.startCrawl).toHaveBeenCalledOnce();
  },
);
it.each(["start", "resume", "retry"])(
  "分析 %s 请求尚未完成时，原生采集可同时启动",
  async (action) => {
    mocks.adapter = "extension-native";
    const { browserControl } = await import("./browser-settings");
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.runAnalysis.mockReturnValueOnce(hold.then(() => ({ id: "test" })));
    const request = call("/api/analysis/" + action, { provider: "codex", runId: "test" });
    try {
      await vi.waitFor(() => expect(mocks.runAnalysis).toHaveBeenCalledOnce());
      expect(browserControl.analysisPending).toBe(1);
      expect(browserControl.pending).toBe(0);
      expect((await call("/api/crawl/start")).status).toBe(200);
      expect(mocks.startCrawl).toHaveBeenCalledOnce();
    } finally {
      release();
      await request;
    }
    expect(browserControl.analysisPending).toBe(0);
  },
);
it("分析期间可手动恢复官网，但仍要核对页面且不能越过验证", async () => {
  mocks.adapter = "extension-native";
  mocks.isAnalyzing.mockReturnValue(true);
  const paused = mocks.gate!.reportRisk({ reason: "login" });
  expect((await call("/api/access/resume", { revision: paused.revision })).status).toBe(200);
  expect(mocks.prepareNative).toHaveBeenCalledOnce();
  const blocked = mocks.gate!.reportRisk({ reason: "verification" });
  expect((await call("/api/access/resume", { revision: blocked.revision })).status).toBe(409);
  expect(mocks.gate!.read().state).toBe("needs_action");
  expect(mocks.startCrawl).not.toHaveBeenCalled();
});
