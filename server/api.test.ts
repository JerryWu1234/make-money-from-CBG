import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  isCrawling: vi.fn(),
  crawlStatus: vi.fn(),
  captureAnalysisStatus: vi.fn(),
  clearCrawl: vi.fn(),
  startCrawl: vi.fn(),
  stopCrawl: vi.fn(),
  disableScanSchedule: vi.fn(),
  scanScheduleStatus: vi.fn(),
  enableScanSchedule: vi.fn(),
  checkCbgStatus: vi.fn(),
  record: vi.fn(),
  isAnalyzing: vi.fn(),
  analysisControllerImported: vi.fn(),
  resumeAnalysis: vi.fn(),
  prepareAnalysisClient: vi.fn(),
  startAnalysis: vi.fn(),
  confirmSchoolFormula: vi.fn(),
  analysisOverview: vi.fn(),
  savedRecords: vi.fn(),
  markRecommendationViewed: vi.fn(),
  aiProvider: vi.fn(),
  crawlDatabase: vi.fn(),
  accessRead: vi.fn(),
  resumeForUser: vi.fn(),
}));
vi.mock("./official-access", () => ({
  officialGovernor: () => ({ read: mocks.accessRead, resumeForUser: mocks.resumeForUser }),
}));
vi.mock("./crawler/controller", () => mocks);
vi.mock("./crawler/schedule", () => mocks);
vi.mock("./browser", () => mocks);
// Keep this mocked API suite independent of the user's running native extension.
vi.mock("./browser-settings", async (original) => ({
  ...(await original<typeof import("./browser-settings")>()),
  browserSettings: () => ({ mode: "dedicated", accessAdapter: "playwright" }),
}));
vi.mock("./analysis/controller", () => ({
  ...mocks,
  analysisOverviewAsync: mocks.analysisOverview,
}));
vi.mock("./ai-connection", () => mocks);
vi.mock("./diagnostics", () => ({ diagnostics: { record: mocks.record } }));

function request(pathname: string, body: Record<string, unknown> = {}) {
  return Object.assign(Readable.from([JSON.stringify(body)]), {
    url: pathname,
    method: "POST",
    headers: { host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173" },
  }) as IncomingMessage;
}

function response() {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    destroyed: false,
    setHeader: vi.fn(),
    end: vi.fn(),
  });
  return res as typeof res & ServerResponse;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.resetModules();
  vi.doMock("./analysis/controller", () => {
    mocks.analysisControllerImported();
    return { ...mocks, analysisOverviewAsync: mocks.analysisOverview };
  });
  mocks.isCrawling.mockReturnValue(false);
  mocks.accessRead.mockReturnValue({ state: "ready", revision: 0 });
  mocks.isAnalyzing.mockReturnValue(false);
  mocks.aiProvider.mockReturnValue("codex");
  mocks.scanScheduleStatus.mockReturnValue({ mode: "disabled" });
  mocks.enableScanSchedule.mockReturnValue({ mode: "enabled" });
  mocks.checkCbgStatus.mockResolvedValue({
    running: false,
    isLoggedIn: true,
    workflowStep: "completed",
  });
});

it.each(["complete", "tasks", "all"])("采集记录接口把 %s 范围传入服务端分页", async (scope) => {
  mocks.savedRecords.mockReturnValue({ total: 0, items: [] });
  const req = request(`/api/crawl/records?page=2&pageSize=20&scope=${scope}`);
  req.method = "GET";
  const res = response();
  await (await import("./api")).apiMiddleware(req, res, vi.fn());
  expect(res.statusCode).toBe(200);
  expect(mocks.savedRecords).toHaveBeenCalledWith(2, 20, scope);
});

it("正式商品分析接口转交完整范围，拒绝无效范围", async () => {
  const req = request("/api/analysis/status?scope=complete");
  req.method = "GET";
  await (await import("./api")).apiMiddleware(req, response(), vi.fn());
  expect(mocks.analysisOverview).toHaveBeenCalledWith(
    expect.objectContaining({ scope: "complete" }),
    expect.any(AbortSignal),
  );
  for (const path of ["/api/analysis/status", "/api/crawl/records"]) {
    const invalid = request(`${path}?scope=unknown`);
    invalid.method = "GET";
    const res = response();
    await (await import("./api")).apiMiddleware(invalid, res, vi.fn());
    expect(res.statusCode).toBe(400);
  }
});

it("分析状态接口等待异步汇总结果，不提前返回空Promise对象", async () => {
  let finish!: (value: unknown) => void;
  mocks.analysisOverview.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const req = request("/api/analysis/status");
  req.method = "GET";
  const res = response();
  const pending = (await import("./api")).apiMiddleware(req, res, vi.fn());
  while (!finish) await Promise.resolve();
  expect(res.end).not.toHaveBeenCalled();
  finish({ ranking: [], records: { total: 707 } });
  await pending;
  expect(JSON.parse(res.end.mock.calls[0][0])).toMatchObject({ records: { total: 707 } });
});

it("记录页明确跳过推荐榜，默认保留推荐计算，网页不能套用邮件去重条件", async () => {
  const api = await import("./api");
  for (const includeRanking of ["false", "true"]) {
    const req = request(
      `/api/analysis/status?includeRanking=${includeRanking}&unsentFor=recipient`,
    );
    req.method = "GET";
    await api.apiMiddleware(req, response(), vi.fn());
    const options = mocks.analysisOverview.mock.lastCall![0];
    expect(options).not.toHaveProperty("unsentFor");
    if (includeRanking === "false") expect(options).toMatchObject({ includeRanking: false });
    else expect(options).not.toHaveProperty("includeRanking");
  }
});

it("列表页签开关只接受明确的false，旧请求继续读取两种分页", async () => {
  const api = await import("./api");
  for (const value of ["false", "true", "0", ""]) {
    const req = request(
      `/api/analysis/status?includeRecords=${value}&includeResults=${value}&includeRunHistory=${value}`,
    );
    req.method = "GET";
    await api.apiMiddleware(req, response(), vi.fn());
    const options = mocks.analysisOverview.mock.lastCall![0];
    if (value === "false")
      expect(options).toMatchObject({
        includeRecords: false,
        includeResults: false,
        includeRunHistory: false,
      });
    else {
      expect(options).not.toHaveProperty("includeRecords");
      expect(options).not.toHaveProperty("includeResults");
      expect(options).not.toHaveProperty("includeRunHistory");
    }
  }
});

it("分析状态接口传递独立的推荐榜页码", async () => {
  const req = request("/api/analysis/status?page=1&rankingPage=3");
  req.method = "GET";
  await (await import("./api")).apiMiddleware(req, response(), vi.fn());
  expect(mocks.analysisOverview).toHaveBeenCalledWith(
    expect.objectContaining({ page: 1, rankingPage: 3 }),
    expect.any(AbortSignal),
  );
});

it("明确确认飞升公式只保存当前角色的确认，不启动或修改分析批次", async () => {
  const productKeys = ["159:one", "377:two"];
  mocks.confirmSchoolFormula.mockReturnValue({ confirmed: 2, productKeys });
  const res = response();
  await (
    await import("./api")
  ).apiMiddleware(
    request("/api/analysis/school-formula/confirm", { productKeys, confirmed: true }),
    res,
    vi.fn(),
  );
  expect(mocks.confirmSchoolFormula).toHaveBeenCalledWith(productKeys, true);
  expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ confirmed: 2, productKeys });
  expect(mocks.startAnalysis).not.toHaveBeenCalled();
  expect(mocks.resumeAnalysis).not.toHaveBeenCalled();
});

it("飞升公式未经明确确认时保留校验错误，不启动模型", async () => {
  mocks.confirmSchoolFormula.mockImplementation(() => {
    throw Object.assign(new Error("请明确确认沿用原公式"), {
      name: "SchoolFormulaConfirmationError",
    });
  });
  const res = response();
  await (
    await import("./api")
  ).apiMiddleware(
    request("/api/analysis/school-formula/confirm", { productKeys: ["159:one"] }),
    res,
    vi.fn(),
  );
  expect(res.statusCode).toBe(400);
  expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ error: "请明确确认沿用原公式" });
  expect(mocks.startAnalysis).not.toHaveBeenCalled();
});

describe("关键操作请求日志", () => {
  it("记录继续分析的到达和返回，关联同一次请求且不保存请求体", async () => {
    const res = response();
    await (
      await import("./api")
    ).apiMiddleware(
      request("/api/analysis/resume", { runId: "batch", secret: "private-value" }),
      res,
      vi.fn(),
    );
    res.emit("finish");
    res.emit("close");
    const received = mocks.record.mock.calls.find(([event]) => event === "api.control_received")!;
    expect(received[1]).toEqual({
      requestId: expect.any(String),
      route: "/api/analysis/resume",
      method: "POST",
    });
    expect(mocks.record).toHaveBeenCalledWith("api.control_finished", {
      requestId: received[1].requestId,
      route: "/api/analysis/resume",
      status: 200,
      durationMs: expect.any(Number),
    });
    expect(mocks.record).not.toHaveBeenCalledWith("api.control_closed", expect.anything());
    expect(JSON.stringify(mocks.record.mock.calls)).not.toContain("private-value");
  });

  it.each([403, 405])("在启动流程前拒绝请求时仍记录返回状态 %s", async (status) => {
    const req = request("/api/browser/open");
    if (status === 403) req.headers.origin = "http://other.local";
    else req.method = "GET";
    const res = response();
    await (await import("./api")).apiMiddleware(req, res, vi.fn());
    res.emit("finish");
    expect(mocks.record).toHaveBeenCalledWith("api.control_received", expect.anything());
    expect(mocks.record).toHaveBeenCalledWith(
      "api.control_finished",
      expect.objectContaining({ status, route: "/api/browser/open" }),
    );
    expect(mocks.checkCbgStatus).not.toHaveBeenCalled();
  });

  it("客户端提前断开时只记录一次关闭，状态轮询不产生操作日志", async () => {
    let resolve!: () => void;
    mocks.resumeAnalysis.mockReturnValue(
      new Promise<void>((done) => {
        resolve = done;
      }),
    );
    const res = response();
    const { apiMiddleware } = await import("./api");
    const pending = apiMiddleware(
      request("/api/analysis/resume", { runId: "batch" }),
      res,
      vi.fn(),
    );
    await vi.waitFor(() => expect(mocks.resumeAnalysis).toHaveBeenCalled());
    res.emit("close");
    resolve();
    await pending;
    res.emit("finish");
    expect(
      mocks.record.mock.calls.filter(([event]) => event === "api.control_closed"),
    ).toHaveLength(1);
    expect(mocks.record).not.toHaveBeenCalledWith("api.control_finished", expect.anything());
    mocks.record.mockClear();
    const req = request("/api/analysis/status");
    req.method = "GET";
    await apiMiddleware(req, response(), vi.fn());
    expect(mocks.record).not.toHaveBeenCalled();
  });
});

it.each([
  ["/api/crawl/settings", "GET"],
  ["/api/crawl/settings/save", "POST"],
  ["/api/analysis/equipment/check", "POST"],
  ["/api/analysis/pet/check", "POST"],
  ["/api/analysis/pet-gear/check", "POST"],
])("旧查价入口 %s 已下线，不加载分析、采集或浏览器", async (path, method) => {
  const req = request(path, { analyzeEquipment: true });
  req.method = method;
  const res = response();
  await (await import("./api")).apiMiddleware(req, res, vi.fn());
  expect(res.statusCode).toBe(410);
  expect(JSON.parse(res.end.mock.calls[0][0]).error).toContain("已移除");
  expect(mocks.analysisControllerImported).not.toHaveBeenCalled();
  expect(mocks.prepareAnalysisClient).not.toHaveBeenCalled();
  expect(mocks.checkCbgStatus).not.toHaveBeenCalled();
  expect(mocks.startCrawl).not.toHaveBeenCalled();
});

describe("分析并发设置", () => {
  it.each([undefined, 2])("开始分析传入并发数 %s，未设置时默认10", async (concurrency) => {
    const res = response();
    await (
      await import("./api")
    ).apiMiddleware(
      request("/api/analysis/start", { provider: "codex", concurrency }),
      res,
      vi.fn(),
    );
    expect(mocks.startAnalysis).toHaveBeenCalledWith(
      "codex",
      false,
      false,
      undefined,
      1,
      undefined,
      concurrency ?? 10,
    );
    expect(res.statusCode).toBe(200);
  });
  it.each(["resume", "retry"])("%s 保留批次或传入新的并发数", async (action) => {
    const { apiMiddleware } = await import("./api");
    for (const concurrency of [undefined, 2]) {
      await apiMiddleware(
        request(`/api/analysis/${action}`, { runId: "batch", concurrency }),
        response(),
        vi.fn(),
      );
      expect(mocks.resumeAnalysis).toHaveBeenLastCalledWith(
        "batch",
        action === "retry",
        concurrency,
      );
    }
  });
  it.each(["start", "resume", "retry"])("%s 拒绝无效并发配置", async (action) => {
    const { apiMiddleware } = await import("./api");
    for (const concurrency of [0, -1, 1.5, "3", null]) {
      const res = response();
      await apiMiddleware(
        request(`/api/analysis/${action}`, { provider: "codex", runId: "batch", concurrency }),
        res,
        vi.fn(),
      );
      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ error: "分析并发数必须是正整数" });
    }
    expect(mocks.startAnalysis).not.toHaveBeenCalled();
    expect(mocks.resumeAnalysis).not.toHaveBeenCalled();
  });
});

describe("指定商品试分析", () => {
  it("传递明确商品列表，不替换成列表第一件", async () => {
    const input = { provider: "codex", sample: true, sampleSize: 1, productKeys: ["462:target"] };
    mocks.startAnalysis.mockResolvedValue({ id: "selected-run", total: 1 });
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/analysis/start", input), res, vi.fn());
    expect(mocks.startAnalysis).toHaveBeenCalledWith(
      "codex",
      false,
      true,
      undefined,
      1,
      ["462:target"],
      10,
    );
    expect(res.statusCode).toBe(200);
  });

  it.each([
    { sample: false, productKeys: ["a"] },
    { sample: true, productKeys: [] },
    { sample: true, sampleSize: 2, productKeys: ["a", "a"] },
    { sample: true, productKeys: ["a", "b"] },
    { sample: true, productKeys: [" a "] },
    { sample: true, productKeys: [42] },
  ])("拒绝不明确的商品选择 %j，不开始分析", async (input) => {
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/analysis/start", input), res, vi.fn());
    expect(res.statusCode).toBe(500);
    expect(mocks.startAnalysis).not.toHaveBeenCalled();
  });
});

describe("采集接口与定时计划", () => {
  it("未登录或角色列表未就绪时拒绝启用计划", async () => {
    mocks.checkCbgStatus.mockResolvedValueOnce({
      running: true,
      isLoggedIn: false,
      workflowStep: "logging_in",
    });
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/scan/enable"), res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(mocks.enableScanSchedule).not.toHaveBeenCalled();

    mocks.checkCbgStatus.mockResolvedValueOnce({
      running: false,
      isLoggedIn: true,
      workflowStep: "role_list",
    });
    const unfinished = response();
    await apiMiddleware(request("/api/scan/enable"), unfinished, vi.fn());
    expect(unfinished.statusCode).toBe(409);
    expect(mocks.enableScanSchedule).not.toHaveBeenCalled();
  });

  it("已登录且角色列表就绪时可启用计划", async () => {
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/scan/enable"), res, vi.fn());
    expect(res.statusCode).toBe(200);
    expect(mocks.enableScanSchedule).toHaveBeenCalledTimes(1);
  });

  it("计划暂停后可在未登录时恢复，以便重新准备登录", async () => {
    mocks.scanScheduleStatus.mockReturnValue({ mode: "suspended" });
    const { apiMiddleware } = await import("./api");
    await apiMiddleware(request("/api/scan/enable"), response(), vi.fn());
    expect(mocks.checkCbgStatus).not.toHaveBeenCalled();
    expect(mocks.enableScanSchedule).toHaveBeenCalledTimes(1);
  });

  it("手动采集中拒绝启用计划", async () => {
    mocks.isCrawling.mockReturnValue(true);
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/scan/enable"), res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(mocks.enableScanSchedule).not.toHaveBeenCalled();
  });

  it("采集中拒绝清空，不清数据也不关闭计划", async () => {
    mocks.isCrawling.mockReturnValue(true);
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/crawl/clear"), res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(mocks.clearCrawl).not.toHaveBeenCalled();
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
  });

  // A second SQLite connection can still hold a lock after the in-process checks.
  it("底层清理拒绝或失败时不关闭计划，成功后才关闭", async () => {
    const { apiMiddleware } = await import("./api");
    mocks.clearCrawl.mockImplementationOnce(() => {
      throw new Error("采集任务仍持有锁，请先暂停再清空数据");
    });
    const refused = response();
    await apiMiddleware(request("/api/crawl/clear"), refused, vi.fn());
    expect(refused.statusCode).toBe(500);
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
    mocks.clearCrawl.mockReturnValueOnce({ running: false, totalSaved: 0 });
    const cleared = response();
    await apiMiddleware(request("/api/crawl/clear"), cleared, vi.fn());
    expect(cleared.statusCode).toBe(200);
    expect(mocks.disableScanSchedule).toHaveBeenCalledOnce();
    expect(mocks.clearCrawl.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.disableScanSchedule.mock.invocationCallOrder[0],
    );
  });

  it("手动采集真正启动后才关闭计划", async () => {
    const { apiMiddleware } = await import("./api");
    mocks.startCrawl.mockResolvedValueOnce({ status: { running: true }, started: false });
    await apiMiddleware(request("/api/crawl/start"), response(), vi.fn());
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
    mocks.startCrawl.mockResolvedValueOnce({ status: { running: true }, started: true });
    await apiMiddleware(request("/api/crawl/start"), response(), vi.fn());
    expect(mocks.disableScanSchedule).toHaveBeenCalledTimes(1);
  });
  it("连续目标停止请求必须交给正在运行的采集批次核验", async () => {
    const { apiMiddleware } = await import("./api");
    const expectedLease = { owner: "capture-run", fence: 1 };
    mocks.stopCrawl.mockImplementationOnce(() => {
      throw new Error("目标采集批次已变化");
    });
    const stale = response();
    await apiMiddleware(request("/api/crawl/stop", { expectedLease }), stale, vi.fn());
    expect(stale.statusCode).toBe(500);
    expect(mocks.stopCrawl).toHaveBeenCalledExactlyOnceWith("manual", expectedLease);
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
    const restarted = response();
    mocks.stopCrawl.mockReturnValueOnce({ running: false });
    await apiMiddleware(request("/api/crawl/stop", { expectedLease }), restarted, vi.fn());
    expect(restarted.statusCode).toBe(200);
    expect(mocks.disableScanSchedule).toHaveBeenCalledOnce();
  });
  it.each(["/api/crawl/start", "/api/crawl/backfill"])("%s 传入配置的并发数", async (pathname) => {
    const { apiMiddleware } = await import("./api");
    mocks.startCrawl.mockResolvedValue({
      status: { running: true, concurrency: 2 },
      started: true,
    });
    const res = response();
    await apiMiddleware(request(pathname, { concurrency: 2 }), res, vi.fn());
    expect(mocks.startCrawl).toHaveBeenCalledWith("manual", undefined, {
      backfillOnly: pathname.endsWith("backfill"),
      keys: undefined,
      concurrency: 2,
    });
    expect(res.statusCode).toBe(200);
  });
  it.each([0, -1, 33, 1.5, "3", null])("拒绝无效并发数 %j，不启动采集", async (concurrency) => {
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/crawl/start", { concurrency }), res, vi.fn());
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
      error: "并发数必须是1至32之间的整数",
    });
    expect(mocks.startCrawl).not.toHaveBeenCalled();
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
  });
  it("仅明确单商品补采可请求完整刷新", async () => {
    const { apiMiddleware } = await import("./api");
    const key = "33:target";
    mocks.startCrawl.mockResolvedValueOnce({ status: { running: true }, started: true });
    await apiMiddleware(
      request("/api/crawl/backfill", { keys: [key], refresh: true }),
      response(),
      vi.fn(),
    );
    expect(mocks.startCrawl).toHaveBeenCalledExactlyOnceWith("manual", undefined, {
      backfillOnly: true,
      keys: [key],
      refresh: true,
    });
  });
  it.each([
    ["/api/crawl/start", { keys: ["33:target"], refresh: true }],
    ["/api/crawl/backfill", { refresh: true }],
    ["/api/crawl/backfill", { keys: [], refresh: true }],
    ["/api/crawl/backfill", { keys: ["33:target", "34:other"], refresh: true }],
    ["/api/crawl/backfill", { keys: [" "], refresh: true }],
    ["/api/crawl/backfill", { keys: ["33:target "], refresh: true }],
    ["/api/crawl/backfill", { keys: ["33:target"], refresh: "true" }],
  ])("拒绝无单商品边界的刷新：%s %j", async (pathname, body) => {
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request(pathname, body), res, vi.fn());
    expect(res.statusCode).toBe(500);
    expect(mocks.startCrawl).not.toHaveBeenCalled();
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
  });
  it("分析仍在执行时拒绝清空，不删除数据也不关闭计划", async () => {
    mocks.isAnalyzing.mockReturnValue(true);
    const { apiMiddleware } = await import("./api");
    const res = response();
    await apiMiddleware(request("/api/crawl/clear"), res, vi.fn());
    expect(res.statusCode).toBe(409);
    expect(mocks.clearCrawl).not.toHaveBeenCalled();
    expect(mocks.disableScanSchedule).not.toHaveBeenCalled();
  });
});

// Failure cases: view requests reach analysis execution, GET defaults expose viewed
// products, or the show-viewed option is not forwarded to the ranking filter.
it("推荐查看接口仅保存标记，读取默认隐藏且支持显示已查看", async () => {
  const { apiMiddleware } = await import("./api");
  mocks.markRecommendationViewed.mockReturnValue({ key: "product", viewed: true });
  const res = response();
  await apiMiddleware(
    request("/api/analysis/recommendation/view", { key: "product" }),
    res,
    vi.fn(),
  );
  expect(mocks.markRecommendationViewed).toHaveBeenCalledWith("product");
  expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({ key: "product", viewed: true });
  for (const show of [false, true]) {
    const read = request("/api/analysis/status" + (show ? "?showViewed=true" : ""));
    read.method = "GET";
    mocks.analysisOverview.mockReturnValue({ ranking: [] });
    await apiMiddleware(read, response(), vi.fn());
    expect(mocks.analysisOverview).toHaveBeenLastCalledWith(
      expect.objectContaining({ showViewed: show }),
      expect.any(AbortSignal),
    );
  }
  expect(mocks.startAnalysis).not.toHaveBeenCalled();
});

it("轮询采集页只读分析状态，不触发采集或 AI 请求", async () => {
  mocks.crawlStatus.mockReturnValue({ running: true });
  mocks.captureAnalysisStatus.mockReturnValue("waiting_capture");
  const req = request("/api/crawl/status");
  req.method = "GET";
  const res = response();
  await (await import("./api")).apiMiddleware(req, res, vi.fn());
  expect(JSON.parse(res.end.mock.calls[0][0])).toEqual({
    running: true,
    analysis: "waiting_capture",
  });
  expect(mocks.startAnalysis).not.toHaveBeenCalled();
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect(mocks.prepareAnalysisClient).not.toHaveBeenCalled();
});
