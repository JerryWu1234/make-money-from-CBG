import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { analysisRecord } from "../../tests/fixtures/analysis";
import { pendingRecommendationEmail, shutdownAnalysis } from "../analysis/controller";
import { loadProfile, PROMPT_FILE, saveProfile } from "../analysis/profile";
import { onRecommendationChange } from "../analysis/recommendation-events";
import { AnalysisStore } from "../analysis/store";
import type { AnalysisItem, ProductAnalysis } from "../analysis/types";
import { CrawlStore } from "../crawler/store";
import { rankingMessage, type sendGmail } from "./gmail";
import { EmailNotifications } from "./service";
import { EmailError } from "./settings";

const mocks = vi.hoisted(() => ({ database: vi.fn() }));
vi.mock("../crawler/controller", () => ({ crawlDatabase: mocks.database }));
const settings = {
  enabled: true,
  sender: "sender@gmail.com",
  senderName: "",
  recipient: "recipient@example.org",
  appPassword: "abcdefghijklmnop",
};
const item = {
  key: "367:example",
  name: "青云<测试>",
  server: "测试服",
  price: "1000",
  url: "https://xyq.cbg.163.com/equip?s=367&eid=example&token=secret",
  recommendation: { gap: -200 },
  valuation: { bare_role_value: 1200 },
  marketExpired: true,
} as AnalysisItem;

function setup() {
  vi.useFakeTimers();
  const vault = {
    getPassword: vi.fn().mockResolvedValue(null),
    setPassword: vi.fn(),
    deleteCredential: vi.fn(),
  };
  const send = vi.fn<typeof sendGmail>();
  const markSent = vi.fn();
  const read = vi
    .fn<typeof pendingRecommendationEmail>()
    .mockResolvedValue({ ranking: [item], markSent, hasMore: false });
  const service = new EmailNotifications(async () => vault, send, read);
  return { vault, service, read, send, markSent };
}
afterEach(() => {
  vi.useRealTimers();
});

it("关闭时不查榜，开启时检查，Gmail 失败 5 分钟后再查，只在成功时记账", async () => {
  const { service, send, read, markSent } = setup();
  await service.update("save", { ...settings, enabled: false });
  service.notify(["disabled"]);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(read).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new EmailError("认证失败", 502));
  await service.update("save", settings);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
  expect(markSent).not.toHaveBeenCalled();
  expect(await service.status()).toMatchObject({
    error: "认证失败",
    retryAt: Date.now() + 300_000,
  });
  await vi.advanceTimersByTimeAsync(299_999);
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(send).toHaveBeenCalledTimes(2);
  expect(markSent).toHaveBeenCalledOnce();
  expect((await service.status()).error).toBeUndefined();
  expect((await service.status()).lastSentCount).toBe(1);
  await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValueOnce({ ranking: [], markSent, hasMore: false });
  service.notify(["a", "a"]);
  service.notify(["b"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.at(-1)?.[2]).toEqual(["a", "b"]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledTimes(2);
  await service.stop();
  service.notify(["stopped"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("连续发完未通知的所有分页，发送中新增的商品不会丢失或触发并行发送", async () => {
  const { service, send, read, markSent } = setup();
  read.mockResolvedValueOnce({ ranking: Array(50).fill(item), markSent, hasMore: true });
  await service.update("save", settings);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(markSent).toHaveBeenCalledTimes(2);
  let done!: () => void;
  send.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
  service.notify(["a"]);
  await vi.advanceTimersByTimeAsync(0);
  service.notify(["b"]);
  service.notify(["c"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(3);
  done();
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.map((call) => call[2])).toEqual([undefined, undefined, ["a"], ["b", "c"]]);
  expect(markSent).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
  await service.stop();
});

it("失败后只重试受影响的商品，重试成功后不再唤醒", async () => {
  const { service, send, read, markSent } = setup();
  read.mockResolvedValueOnce({ ranking: [], markSent, hasMore: false });
  await service.update("save", settings);
  await vi.advanceTimersByTimeAsync(0);
  send.mockRejectedValueOnce(new EmailError("发送失败"));
  service.notify(["a"]);
  await vi.advanceTimersByTimeAsync(0);
  service.notify(["b"]);
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.map((call) => call[2])).toEqual([undefined, ["a"], ["a", "b"]]);
  expect(markSent).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await service.stop();
});

it("Gmail 接受邮件后 SQLite 写入失败时只补记发送记录", async () => {
  const { service, send, read, markSent } = setup();
  markSent.mockImplementationOnce(() => {
    throw new Error("SQLITE_BUSY");
  });
  await service.update("save", settings);
  await vi.advanceTimersByTimeAsync(0);
  expect((await service.status()).error).toContain("发送记录");
  read.mockImplementationOnce(async () => {
    expect(markSent).toHaveBeenCalledTimes(2);
    return { ranking: [], markSent, hasMore: false };
  });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(send).toHaveBeenCalledOnce();
  expect((await service.status()).error).toBeUndefined();
  await service.stop();
});

it("启动恢复时无需打开页面，发送不重叠，关闭通知后已交给 Gmail 的邮件仍记录", async () => {
  const { vault, service, send, read, markSent } = setup();
  vault.getPassword.mockResolvedValue(JSON.stringify(settings));
  let done!: () => void;
  send.mockReturnValueOnce(new Promise((resolve) => (done = resolve)));
  await service.status();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/);
  await service.update("save", { ...settings, enabled: false });
  done();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(markSent).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect((await service.status()).enabled).toBe(false);
  await service.stop();
});

it("查询尚未完成时关闭通知，不再发送旧结果", async () => {
  const { service, read, send, markSent } = setup();
  let done!: () => void;
  read.mockReturnValueOnce(
    new Promise((resolve) => {
      done = () => resolve({ ranking: [item], markSent, hasMore: false });
    }),
  );
  await service.update("save", settings);
  await vi.advanceTimersByTimeAsync(0);
  await service.update("clear", {});
  done();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(send).not.toHaveBeenCalled();
  expect(markSent).not.toHaveBeenCalled();
  await service.stop();
});

it("邮件包含价格与详情，转义角色名，去掉无关参数和非官网链接", () => {
  const message = rankingMessage([
    item,
    { ...item, url: "https://xyq.cbg.163.com/web/equip/367/example?token=secret" },
    { ...item, url: "https://example.org/secret" },
  ]);
  expect(message.subject).toContain("3 件新推荐");
  expect(message.text).toContain("挂牌 ¥1000 · 裸号估值 ¥1200 · 差额 ¥-200");
  expect(message.html).toContain("青云&lt;测试&gt;");
  expect(message.html).toContain("行情已过期");
  expect(message.html).toContain("equip?s=367&amp;eid=example");
  expect(message.html).toContain("/web/equip/367/example");
  expect(message.text).toContain("商品编号 367:example");
  expect(JSON.stringify(message)).not.toContain("secret");
});

it("服务启动沿用保存的账号和密码，分析落库立即发信，失败和回滚不触发，补采不重发", async () => {
  const crawl = new CrawlStore(":memory:");
  mocks.database.mockReturnValue(crawl.db);
  const runtime = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const key = Symbol.for("cbg.email-notifications.v1");
  const vault = {
    getPassword: vi.fn().mockResolvedValue(JSON.stringify(settings)),
    setPassword: vi.fn(),
    deleteCredential: vi.fn(),
  };
  const send = vi.fn<typeof sendGmail>();
  const read = vi.fn(pendingRecommendationEmail);
  const service = new EmailNotifications(async () => vault, send, read);
  runtime[key] = service;
  try {
    await service.status();
    await vi.waitFor(async () => expect((await service.status()).lastCheckedAt).toBeDefined());
    const store = new AnalysisStore(crawl.db);
    const record = analysisRecord("event-a");
    for (const data of [record, analysisRecord("event-b")]) {
      crawl.observe(data.listing);
      crawl.save(data.listing, data.detail!);
    }
    const run = store.createRun("codex", "test", true, loadProfile(crawl.db));
    expect(store.acquire("owner")).toBe(true);
    const task = store.next(run)!;
    const attempt = store.begin(task, "owner");
    const result = { valuation: { bare_role_value: 300, decision: "PASS" } } as ProductAnalysis;
    expect(() => store.finish(task, attempt, "stale", { state: "completed", result })).toThrow(
      "分析锁",
    );
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    store.finish(task, attempt, "owner", { state: "completed", result });
    const failed = store.next(run)!;
    store.finish(failed, store.begin(failed, "owner"), "owner", { state: "failed" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(read.mock.calls.map((call) => call[2])).toEqual([undefined, ["event-a"]]);
    expect(send.mock.calls[0][0]).toEqual(settings);
    expect(vault.setPassword).not.toHaveBeenCalled();
    expect(crawl.save(record.listing, record.detail!)).toBe(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await read.mock.results[2].value;
    expect(send).toHaveBeenCalledOnce();
  } finally {
    delete runtime[key];
    await service.stop();
    await shutdownAnalysis();
    delete runtime[Symbol.for("cbg.analysis-service.v1")];
    crawl.close();
  }
});

it("相同列表不唤醒，已有商品信息变化只处理对应商品，保存全局条件才核对全榜", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cbg-email-profile-"));
  const file = join(directory, "prompt.md");
  const crawl = new CrawlStore(":memory:");
  try {
    copyFileSync(PROMPT_FILE, file);
    const changed = vi.fn(() => expect(crawl.db.isTransaction).toBe(false));
    onRecommendationChange(crawl.db, changed);
    const record = analysisRecord("saved");
    crawl.observe(record.listing);
    crawl.save(record.listing, record.detail!);
    crawl.observe(record.listing);
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();
    crawl.observe({ ...record.listing, price: "1234" });
    await Promise.resolve();
    expect(changed).toHaveBeenCalledWith(["saved"]);
    const profile = loadProfile(crawl.db, file);
    const input = { template: profile.template, settings: profile.settings };
    expect(() => saveProfile(crawl.db, { ...input, baseHash: "stale" }, file)).toThrow("已被修改");
    await Promise.resolve();
    expect(changed).toHaveBeenCalledOnce();
    saveProfile(crawl.db, { ...input, baseHash: profile.hash }, file);
    await Promise.resolve();
    expect(changed).toHaveBeenLastCalledWith(undefined);
  } finally {
    crawl.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("后台使用实际推荐榜全部分页，过滤隐藏和不合格商品，按收件人跨重启去重，新增才发", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cbg-email-"));
  const file = join(directory, "fixture.sqlite");
  let crawl = new CrawlStore(file);
  const runtime = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const analysis = Symbol.for("cbg.analysis-service.v1");
  const read = (recipient = "hash-a", keys?: string[]) =>
    pendingRecommendationEmail(recipient, new AbortController().signal, keys);
  mocks.database.mockImplementation(() => crawl.db);
  try {
    for (let index = 0; index < 54; index++) {
      const record = analysisRecord(`mail-${String(index).padStart(2, "0")}`);
      crawl.observe(record.listing);
      expect(crawl.save(record.listing, record.detail!)).toBe(true);
    }
    const store = new AnalysisStore(crawl.db);
    store.createRun("codex", "test", true, loadProfile(crawl.db));
    crawl.db
      .prepare("UPDATE analysis_tasks SET status='completed',result_json=?")
      .run(JSON.stringify({ valuation: { bare_role_value: 300, decision: "PASS" } }));
    store.markRecommendationViewed("mail-00");
    crawl.db.exec("UPDATE analysis_tasks SET status='failed' WHERE listing_key='mail-01'");
    crawl.db.exec(
      "UPDATE analysis_tasks SET result_json=json_set(result_json,'$.valuation.decision','NEED_INFO') WHERE listing_key='mail-02'",
    );
    const scoped = await read("hash-a", ["mail-00", "mail-01", "mail-02", "mail-53", "missing"]);
    expect(scoped.ranking.map((entry) => entry.key)).toEqual(["mail-53"]);
    expect(scoped.hasMore).toBe(false);
    expect((await read("hash-a", [])).ranking).toEqual([]);
    const first = await read();
    expect(first.ranking).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.ranking[0].key).toBe("mail-03");
    expect((await read()).ranking[0].key).toBe("mail-03");
    first.markSent();
    expect((await read("hash-a", ["mail-03"])).ranking).toEqual([]);
    const second = await read();
    expect(second.ranking.map((entry) => entry.key)).toEqual(["mail-53"]);
    second.markSent();
    expect(store.overview().rankingPagination?.total).toBe(51);
    expect(store.overview().ranking).toHaveLength(20);
    await shutdownAnalysis();
    delete runtime[analysis];
    crawl.close();
    crawl = new CrawlStore(file);
    expect((await read()).ranking).toEqual([]);
    expect((await read("hash-b")).ranking).toHaveLength(50);
    crawl.db.exec("UPDATE analysis_tasks SET status='completed' WHERE listing_key='mail-01'");
    expect((await read()).ranking.map((entry) => entry.key)).toEqual(["mail-01"]);
    crawl.clear();
    expect(crawl.db.prepare("SELECT count(*) n FROM recommendation_email_sent").get()?.n).toBe(0);
  } finally {
    await shutdownAnalysis();
    delete runtime[analysis];
    crawl.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
