import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CrawlStore } from "../crawler/store";
import {
  analysisRecord,
  fixtureFieldEvidence,
  valuationRecord,
} from "../../tests/fixtures/analysis";
import { createProfile } from "./profile";
import { CAPTURE_VERSION } from "../crawler/compact";
import type { AnalysisClient } from "./runner";
import { buildProductDocument } from "./product-document";
import { valuationPrompt } from "./valuation-contract";
import { textHash } from "./contract";
import { beginServiceShutdown, resetServiceLifecycle } from "../service-lifecycle";
import { refreshMarket } from "./market";

const mocks = vi.hoisted(() => ({
  database: vi.fn(),
  connect: vi.fn(),
  profile: vi.fn(),
  retries: vi.fn(),
  startCrawl: vi.fn(),
  activity: vi.fn(),
  status: vi.fn(),
  crawling: vi.fn(),
  stopCrawl: vi.fn(),
}));
vi.mock("../crawler/controller", () => ({
  crawlDatabase: mocks.database,
  captureRetryItems: mocks.retries,
  startCrawl: mocks.startCrawl,
  crawlActivity: mocks.activity,
  crawlStatus: mocks.status,
  isCrawling: mocks.crawling,
  stopCrawl: mocks.stopCrawl,
}));
vi.mock("../ai-connection", () => ({ prepareAnalysisClient: mocks.connect }));
vi.mock("./market", async (original) => ({
  ...(await original<typeof import("./market")>()),
  refreshMarket: vi.fn(),
  marketServers: () => [],
}));
vi.mock("./profile", async (original) => ({
  ...(await original<typeof import("./profile")>()),
  loadProfile: mocks.profile,
}));
const serviceKey = Symbol.for("cbg.analysis-service.v1");
const runtime = globalThis as typeof globalThis & { [serviceKey]?: unknown };
let crawl: CrawlStore;
beforeEach(() => {
  resetServiceLifecycle();
  delete runtime[serviceKey];
  vi.resetModules();
  vi.clearAllMocks();
  crawl = new CrawlStore(":memory:");
  const record = analysisRecord("a");
  crawl.observe(record.listing);
  crawl.save(record.listing, record.detail!);
  mocks.database.mockReturnValue(crawl.db);
  mocks.profile.mockReturnValue(createProfile("reload test", undefined, false));
  mocks.retries.mockImplementation((keys?: string[]) => crawl.retryItems(keys));
  mocks.crawling.mockReturnValue(false);
  mocks.status.mockReturnValue(undefined);
});
it("行情等待期间开始关停，不会在返回后启动模型批次", async () => {
  vi.mocked(refreshMarket).mockImplementationOnce(async () => {
    beginServiceShutdown();
    return [];
  });
  const controller = await import("./controller");
  await expect(controller.startAnalysis("codex")).rejects.toThrow("正在关闭");
  expect(mocks.connect).not.toHaveBeenCalled();
  expect(crawl.db.prepare("SELECT count(*) AS n FROM analysis_runs").get()?.n).toBe(0);
});

it("整轮采集错误独立于单件失败数，分析页仍能读取暂停原因", async () => {
  crawl.observe(analysisRecord("pending").listing);
  mocks.status.mockReturnValue({
    running: false,
    phase: "error",
  });
  const controller = await import("./controller");
  expect(controller.analysisOverview({})).toMatchObject({
    captureActivity: { running: false, phase: "error" },
    counts: { pendingDetail: 1, failedDetail: 0 },
  });
});
afterEach(async () => {
  await (await import("./controller")).shutdownAnalysis();
  delete runtime[serviceKey];
  crawl.close();
});
it.each(["collecting", "retrying"])("分析概览在 %s 阶段单列真实详情在途数", async (phase) => {
  for (let i = 0; i < 5; i++) crawl.observe(analysisRecord(`pending-${i}`).listing);
  mocks.crawling.mockReturnValue(true);
  mocks.status.mockReturnValue({
    running: true,
    phase,
    newRunning: 3,
    oldRunning: 2,
  });
  const controller = await import("./controller");
  expect(controller.analysisOverview({})).toMatchObject({
    captureActivity: { inFlight: 5 },
    counts: { pendingDetail: 5, failedDetail: 0 },
  });
});
describe("分析服务刷新恢复", () => {
  it("过期批次在补采和连接AI之前拒绝恢复，保留旧批次", async () => {
    const { AnalysisStore } = await import("./store");
    const store = new AnalysisStore(crawl.db);
    const id = store.createRun("codex", "old-model");
    const profile = {
      ...createProfile("过期批次"),
      marketSources: [{ serverId: "367", source: "auto", fetchedAt: "2026-01-01T00:00:00Z" }],
    };
    crawl.db
      .prepare("UPDATE analysis_runs SET profile_json=?,status='paused' WHERE id=?")
      .run(JSON.stringify(profile), id);
    const controller = await import("./controller");
    await expect(controller.resumeAnalysis(id)).rejects.toThrow("区服行情已过期");
    expect(mocks.retries).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(store.run(id)?.status).toBe("paused");
    expect(crawl.count()).toBe(1);
  });
  it("模块重载保留执行中的队列；刷新状态不连接 AI，手动暂停不会自动重启", async () => {
    const analyze = vi.fn(
      (_prompt: string, _schema: unknown, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    mocks.connect.mockResolvedValue({ model: "reload-model", analyze });
    const controller = await import("./controller");
    const run = await controller.startAnalysis("codex");
    expect(analyze).toHaveBeenCalledOnce();
    vi.resetModules();
    const reloaded = await import("./controller");
    expect(reloaded.analysisOverview({}).activeRun).toMatchObject({
      id: run!.id,
      status: "running",
    });
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(analyze).toHaveBeenCalledOnce();
    await reloaded.pauseAnalysis(run!.id);
    vi.resetModules();
    const paused = await import("./controller");
    expect(paused.analysisOverview({})).toMatchObject({
      activeRun: null,
      run: { id: run!.id, status: "paused" },
    });
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(analyze).toHaveBeenCalledOnce();
  });
});

function captureFixture() {
  const record = valuationRecord("a");
  record.detail!.captureMode = "all";
  record.detail!.captureVersion = CAPTURE_VERSION;
  record.detail!.valuation = {
    version: 1,
    fields: [],
    issues: [],
    source: { ...record.detail!.valuation!.source },
  };
  record.detail!.equipmentCapture = {
    version: 1,
    collectedAt: "now",
    complete: true,
    issues: [],
    emptyProof: "explicit-text",
  };
  record.detail!.petCapture = { version: 1, collectedAt: "now", complete: true, issues: [] };
  record.detail!.tabs.push({
    name: "道具/法宝",
    text: "无装备",
    fields: [],
    tables: [],
    elements: [],
    tooltips: [],
    items: [],
  });
  record.detail!.tabs.push({
    name: "召唤兽/孩子",
    text: "无召唤兽",
    fields: [],
    tables: [],
    elements: [],
    tooltips: [],
    pets: [],
    petCount: 0,
  });
  const analyze = vi.fn<AnalysisClient["analyze"]>(
    (_prompt: string, _schema: unknown, signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  mocks.profile.mockReturnValue(createProfile("capture first"));
  mocks.connect.mockResolvedValue({
    model: "test-model",
    analyze,
  });
  record.detail!.sourceEvidence = fixtureFieldEvidence(record.detail!, record.listing);
  return { record, analyze };
}
it.each([false, true])(
  "普通分析可先等待首个完整角色，不抢占采集准备（正在采集：%s）",
  async (crawling) => {
    const { record, analyze } = captureFixture();
    crawl.clear();
    if (crawling) crawl.observe(record.listing);
    mocks.crawling.mockReturnValue(crawling);
    const controller = await import("./controller");
    const run = await controller.startAnalysis("codex");
    expect(run).toMatchObject({ status: "running", total: 0, phase: "waiting_capture" });
    expect(mocks.retries).not.toHaveBeenCalled();
    expect(mocks.startCrawl).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    expect(controller.analysisOverview({})).not.toHaveProperty("capturePreparation");
  },
);
it.each([false, true])(
  "资料未完成时分析只等待外部采集，不启动或接管采集（已有采集：%s）",
  async (crawling) => {
    const { record, analyze } = captureFixture();
    record.detail!.equipmentCapture!.complete = false;
    record.detail!.equipmentCapture!.issues = ["装备属性未完整读取"];
    crawl.save(record.listing, record.detail!);
    mocks.crawling.mockReturnValue(crawling);
    mocks.status.mockReturnValue({ running: crawling, phase: "retrying", retryCompleted: 8 });
    const controller = await import("./controller");
    const run = await controller.startAnalysis("codex");
    expect(run).toMatchObject({ total: 0, completed: 0, phase: "waiting_capture" });
    expect(mocks.startCrawl).not.toHaveBeenCalled();
    expect(mocks.activity).not.toHaveBeenCalled();
    expect(controller.analysisOverview({})).not.toHaveProperty("capturePreparation");
    expect(analyze).not.toHaveBeenCalled();
    record.detail!.equipmentCapture!.complete = true;
    record.detail!.equipmentCapture!.issues = [];
    crawl.save(record.listing, record.detail!);
    expect(controller.appendCapturedAnalysis()).toBe(1);
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce(), { timeout: 2000 });
    await controller.pauseAnalysis(run!.id);
    expect(mocks.stopCrawl).not.toHaveBeenCalled();
  },
);
it("试分析缺资料时明确拒绝，不能自动采集", async () => {
  const { record, analyze } = captureFixture();
  record.detail!.petCapture!.complete = false;
  record.detail!.petCapture!.issues = ["宝宝装备未完整读取"];
  crawl.save(record.listing, record.detail!);
  const controller = await import("./controller");
  await expect(controller.startAnalysis("codex", false, true)).rejects.toThrow(
    "暂无详情完整的商品",
  );
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect(mocks.connect).not.toHaveBeenCalled();
  expect(analyze).not.toHaveBeenCalled();
  expect(crawl.db.prepare("SELECT count(*) n FROM analysis_runs").get()!.n).toBe(0);
});
it("外部采集更新旧body断点后，分析读取已完成资料并保留裸号设置", async () => {
  const { record, analyze } = captureFixture();
  crawl.save(record.listing, record.detail!);
  const controller = await import("./controller");
  const run = (await controller.startAnalysis("codex"))!;
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
  await controller.pauseAnalysis(run.id);
  const originalProfile = String(
    crawl.db.prepare("SELECT profile_json FROM analysis_runs WHERE id=?").get(run.id)!.profile_json,
  );
  const incomplete = structuredClone(record.detail!);
  incomplete.captureMode = "body";
  delete incomplete.equipmentCapture;
  delete incomplete.petCapture;
  const oldRecord = { ...record, detail: incomplete };
  const oldDocument = buildProductDocument(oldRecord);
  const oldPrompt = valuationPrompt(oldDocument, oldRecord, JSON.parse(originalProfile));
  crawl.db
    .prepare(
      "UPDATE analysis_tasks SET source_detail_json=?,input_text=?,input_hash=?,prompt_text=?,prompt_hash=? WHERE run_id=?",
    )
    .run(
      JSON.stringify(incomplete),
      oldDocument.text,
      oldDocument.contentHash,
      oldPrompt,
      textHash(oldPrompt),
      run.id,
    );
  crawl.save(record.listing, incomplete);
  expect(
    crawl.db.prepare("SELECT status FROM listings WHERE key=?").get(record.listing.key)!.status,
  ).toBe("failed");
  expect(
    crawl.db.prepare("SELECT status FROM analysis_tasks WHERE run_id=?").get(run.id)!.status,
  ).toBe("queued");
  record.detail!.collectedAt = "2026-10-13T02:00:00Z";
  record.detail!.tabs[0].fields.push({ name: "采集验证", value: "本次新资料" });
  mocks.profile.mockReturnValue(createProfile("后改的设置不进入旧批次", undefined, false));
  crawl.save(record.listing, record.detail!);
  await controller.resumeAnalysis(run.id);
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(2));
  const task = crawl.db
    .prepare(
      "SELECT collected_at,input_text,prompt_text,source_detail_json FROM analysis_tasks WHERE run_id=?",
    )
    .get(run.id)!;
  expect(task.collected_at).toBe(record.detail!.collectedAt);
  expect(task.input_text).toContain("本次新资料");
  expect(JSON.parse(String(task.source_detail_json)).captureMode).toBe("all");
  expect(task.prompt_text).not.toContain(String(task.input_text));
  expect(task.source_detail_json).toBe(
    crawl.db.prepare("SELECT detail_json FROM listings WHERE key=?").get(record.listing.key)!
      .detail_json,
  );
  expect(
    crawl.db.prepare("SELECT profile_json FROM analysis_runs WHERE id=?").get(run.id)!.profile_json,
  ).toBe(originalProfile);
});
it.each([false, true])("继续或重试分析不启动补采，缺资料保留待办（重试：%s）", async (retry) => {
  const { record, analyze } = captureFixture();
  crawl.save(record.listing, record.detail!);
  const controller = await import("./controller");
  const run = (await controller.startAnalysis("codex"))!;
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
  await controller.pauseAnalysis(run.id);
  record.detail!.petCapture!.complete = false;
  record.detail!.petCapture!.issues = ["宝宝装备未完整读取"];
  crawl.save(record.listing, record.detail!);
  if (retry)
    crawl.db.prepare("UPDATE analysis_tasks SET status='failed' WHERE run_id=?").run(run.id);
  mocks.crawling.mockReturnValue(true);
  mocks.activity.mockReturnValue({ completion: new Promise(() => {}) });
  await controller.resumeAnalysis(run.id, retry);
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect(mocks.activity).not.toHaveBeenCalled();
  expect(analyze).toHaveBeenCalledOnce();
  expect(
    crawl.db.prepare("SELECT status FROM analysis_tasks WHERE run_id=?").get(run.id)!.status,
  ).toBe("queued");
  expect(controller.analysisOverview({})).not.toHaveProperty("capturePreparation");
  await controller.pauseAnalysis(run.id);
  expect(mocks.stopCrawl).not.toHaveBeenCalled();
});
it("等待中的旧任务在外部资料补齐后读取最新快照，不重采或分析旧输入", async () => {
  const { record, analyze } = captureFixture();
  crawl.save(record.listing, record.detail!);
  const controller = await import("./controller");
  const run = (await controller.startAnalysis("codex"))!;
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
  await controller.pauseAnalysis(run.id);
  const incomplete = structuredClone(record.detail!);
  incomplete.captureMode = "body";
  delete incomplete.equipmentCapture;
  delete incomplete.petCapture;
  crawl.save(record.listing, incomplete);
  await controller.resumeAnalysis(run.id);
  expect(analyze).toHaveBeenCalledOnce();
  record.detail!.collectedAt = "2026-10-27T00:00:00Z";
  record.detail!.tabs[0].fields.push({ name: "外部采集验证", value: "等待后更新的完整资料" });
  crawl.save(record.listing, record.detail!);
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledTimes(2), { timeout: 2000 });
  const task = crawl.db
    .prepare("SELECT collected_at,input_text,source_detail_json FROM analysis_tasks WHERE run_id=?")
    .get(run.id)!;
  expect(task.collected_at).toBe(record.detail!.collectedAt);
  expect(task.input_text).toContain("等待后更新的完整资料");
  expect(task.source_detail_json).toBe(
    crawl.db.prepare("SELECT detail_json FROM listings WHERE key=?").get(record.listing.key)!
      .detail_json,
  );
  expect(mocks.startCrawl).not.toHaveBeenCalled();
});
it("试分析默认一件只写回所选商品的已证实分类", async () => {
  const { record } = captureFixture();
  const gear = {
    index: 0,
    kind: "equipment" as const,
    name: "翠叶环",
    modelId: "27101",
    location: "role_using_equip_188",
    description: "等级60\n法术伤害13\n固定伤害7",
  };
  record.detail!.tabs.find((tab) => tab.name === "道具/法宝")!.items = [gear];
  record.detail!.sourceEvidence = fixtureFieldEvidence(record.detail!, record.listing);
  crawl.save(record.listing, record.detail!);
  const other = structuredClone(record);
  other.listing = {
    ...other.listing,
    key: "b",
    eid: "item-b",
    url: "https://xyq.cbg.163.com/equip?s=367&eid=item-b",
  };
  other.detail!.url = other.listing.url;
  other.detail!.valuation!.source.eid = "item-b";
  other.detail!.tabs.find((tab) => tab.name === "道具/法宝")!.items = [
    { ...gear, location: "store_equip_tips2" },
  ];
  other.detail!.sourceEvidence = fixtureFieldEvidence(other.detail!, other.listing);
  crawl.observe(other.listing);
  expect(crawl.save(other.listing, other.detail!)).toBe(true);
  const before = crawl.db.prepare("SELECT detail_json FROM listings WHERE key='b'").get()!;
  const controller = await import("./controller");
  const run = await controller.startAnalysis("codex", false, true);
  expect(run?.total).toBe(1);
  expect(
    crawl.db.prepare("SELECT detail_json FROM listings WHERE key='b'").get()!.detail_json,
  ).toBe(before.detail_json);
});
it("已采齐资料直接分析裸号，不生成装备或宝宝报价", async () => {
  const { record, analyze } = captureFixture();
  crawl.save(record.listing, record.detail!);
  analyze.mockResolvedValueOnce({
    text: JSON.stringify({
      decision: "NEED_INFO",
      reason: "模拟市场报价不足；角色采集资料已核验完整",
      extracted_facts: [],
    }),
  });
  const controller = await import("./controller");
  const run = (await controller.startAnalysis("codex"))!;
  await vi.waitFor(() =>
    expect(controller.analysisOverview({}).activeRun).toMatchObject({
      id: run.id,
      completed: 1,
      phase: "waiting_capture",
    }),
  );
  const task = crawl.db
    .prepare(
      "SELECT status,equipment_pricing_json,pet_pricing_json,result_json FROM analysis_tasks WHERE run_id=?",
    )
    .get(run.id)!;
  expect(task.status).toBe("completed");
  expect(task.equipment_pricing_json).toBeNull();
  expect(task.pet_pricing_json).toBeNull();
  expect(JSON.parse(String(task.result_json)).valuation.asset_scope).toBe("body");
  expect(task.result_json).not.toBeNull();
  expect(mocks.startCrawl).not.toHaveBeenCalled();
  expect(mocks.retries).not.toHaveBeenCalled();
  expect(analyze).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "普通分析先处理已采齐角色，保留后续补采（正在采集：%s）",
  async (crawling) => {
    const { record } = captureFixture();
    crawl.save(record.listing, record.detail!);
    crawl.observe(analysisRecord("pending-later").listing);
    mocks.crawling.mockReturnValue(crawling);
    mocks.activity.mockReturnValue({
      completion: new Promise(() => {}),
      origin: "manual",
      startedAt: Date.now(),
    });
    const controller = await import("./controller");
    const run = await controller.startAnalysis("codex");
    expect(run).toMatchObject({ total: 1, status: "running" });
    expect(mocks.startCrawl).not.toHaveBeenCalled();
    expect(mocks.retries).not.toHaveBeenCalled();
    expect(mocks.activity).not.toHaveBeenCalled();
    expect(controller.analysisOverview({})).not.toHaveProperty("capturePreparation");
    expect(controller.appendCapturedAnalysis()).toBe(0);
    expect(crawl.retryItems()).toHaveLength(1);
  },
);

it.each([false, true])("旧查价批次保留历史，拒绝继续或重试（重试 %s）", async (retry) => {
  const { AnalysisStore } = await import("./store");
  const store = new AnalysisStore(crawl.db);
  const legacy = createProfile("legacy", undefined, true, true);
  const id = store.createRun("codex", "model", true, legacy, true);
  crawl.db.prepare("UPDATE analysis_runs SET status='paused' WHERE id=?").run(id);
  const before = store.run(id);
  const controller = await import("./controller");
  expect(before?.legacyPricing).toBe(true);
  await expect(controller.resumeAnalysis(id, retry)).rejects.toThrow("旧查价批次仅供查看");
  expect(store.run(id)).toEqual(before);
  expect(mocks.connect).not.toHaveBeenCalled();
});

it("有限批次经controller恢复也只核验本批次区服，冻结行情不裁剪", async () => {
  const { record, analyze } = captureFixture();
  crawl.save(record.listing, record.detail!);
  const server = {
    serverId: record.listing.serverId,
    source: "manual" as const,
    age: "older" as const,
    rank: 10,
    goldPrice: 210,
    goldUnit: 30000000,
    baselineUnitConfirmed: true,
  };
  const profile = {
    ...createProfile("finite manual", { ...mocks.profile().settings, servers: [server] }, false),
    marketSources: [
      {
        ...server,
        serverId: "unused-server",
        serverName: "未参与本批次",
        source: "auto" as const,
        fetchedAt: new Date(Date.now() - 25 * 3600000).toISOString(),
        sources: [],
      },
    ],
  };
  const { AnalysisStore } = await import("./store");
  const store = new AnalysisStore(crawl.db);
  const id = store.createRun("codex", "fixture-model", true, profile, true);
  const frozen = crawl.db
    .prepare("SELECT profile_json FROM analysis_runs WHERE id=?")
    .get(id)!.profile_json;
  const controller = await import("./controller");
  expect(await controller.resumeAnalysis(id)).toMatchObject({
    status: "running",
    marketExpired: false,
  });
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce());
  expect(controller.analysisOverview({ runId: id }).run?.marketExpired).toBe(false);
  expect(
    crawl.db.prepare("SELECT profile_json FROM analysis_runs WHERE id=?").get(id)!.profile_json,
  ).toBe(frozen);
});

describe("随采集自动分析", () => {
  it("等到首个完整角色再分析，重复启动和保存不重复派单，手动暂停后不重启", async () => {
    const { record, analyze } = captureFixture();
    crawl.clear();
    crawl.observe(record.listing);
    const controller = await import("./controller");
    await controller.startAnalysisForCapture();
    expect(controller.captureAnalysisStatus()).toBe("waiting_capture");
    expect(mocks.connect).toHaveBeenCalledWith("codex", undefined);
    await controller.startAnalysisForCapture();
    expect(analyze).not.toHaveBeenCalled();
    crawl.save(record.listing, record.detail!);
    expect(controller.appendCapturedAnalysis()).toBe(1);
    expect(controller.appendCapturedAnalysis()).toBe(0);
    await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce(), { timeout: 2500 });
    expect(controller.captureAnalysisStatus()).toBe("running");
    await controller.pauseAnalysis();
    expect(controller.captureAnalysisStatus()).toBe("paused");
    expect(controller.appendCapturedAnalysis()).toBe(0);
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.stopCrawl).not.toHaveBeenCalled();
  });

  it("沿用最近普通裸号批次的服务、模型和并发数，忽略试分析与旧查价批次", async () => {
    captureFixture();
    const { AnalysisStore } = await import("./store");
    const store = new AnalysisStore(crawl.db);
    const bare = createProfile("bare", undefined, false);
    const legacy = createProfile("legacy", undefined, true);
    store.createRun("deepseek", "test-model", false, bare, false, 1, undefined, 3);
    store.createRun("codex", "sample", true, bare, true);
    store.createRun("codex", "legacy", false, legacy);
    crawl.db.exec("UPDATE analysis_runs SET status='paused'");
    const controller = await import("./controller");
    await controller.startAnalysisForCapture();
    expect(mocks.connect).toHaveBeenCalledWith("deepseek", "test-model");
    expect(controller.analysisProgress({}).activeRun).toMatchObject({
      provider: "deepseek",
      model: "test-model",
      concurrency: 3,
      legacyPricing: false,
    });
  });

  it("准备期间手动或重复启动都不会新增批次，暂停后即使连接完成也不派单", async () => {
    const { analyze } = captureFixture();
    let release!: () => void;
    mocks.connect.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { model: "test-model", analyze };
    });
    const controller = await import("./controller");
    const pending = controller.startAnalysisForCapture();
    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());
    expect(controller.isAnalyzing()).toBe(true);
    expect(controller.captureAnalysisStatus()).toBe("starting");
    await controller.startAnalysisForCapture();
    await expect(controller.startAnalysis("codex")).rejects.toThrow("正在启动");
    await controller.pauseAnalysis();
    release();
    await pending;
    expect(controller.isAnalyzing()).toBe(false);
    expect(controller.captureAnalysisStatus()).toBeUndefined();
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(analyze).not.toHaveBeenCalled();
    expect(crawl.db.prepare("SELECT count(*) AS n FROM analysis_runs").get()?.n).toBe(0);
  });

  it("自动连接失败不反复尝试，手动开始后恢复状态", async () => {
    captureFixture();
    mocks.connect.mockRejectedValueOnce(new Error("请登录"));
    const controller = await import("./controller");
    await expect(controller.startAnalysisForCapture()).rejects.toThrow("请登录");
    expect(controller.captureAnalysisStatus()).toBe("failed");
    expect(controller.appendCapturedAnalysis()).toBe(0);
    expect(mocks.connect).toHaveBeenCalledOnce();
    await controller.startAnalysis("codex");
    expect(controller.captureAnalysisStatus()).toBe("running");
    expect(controller.analysisProgress({}).autoStartFailed).toBe(false);
  });
});
