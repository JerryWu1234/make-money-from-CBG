import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { analysisRecord } from "../../tests/fixtures/analysis";
import { pendingRecommendationEmail, shutdownAnalysis } from "../analysis/controller";
import { loadProfile } from "../analysis/profile";
import { AnalysisStore } from "../analysis/store";
import type { AnalysisItem } from "../analysis/types";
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
    .mockResolvedValue({ ranking: [item], markSent });
  const service = new EmailNotifications(async () => vault, send, read);
  return { vault, service, read, send, markSent };
}
afterEach(() => {
  vi.useRealTimers();
});

it("关闭时不查榜，开启时检查，Gmail 失败 5 分钟后再查，只在成功时记账", async () => {
  const { service, send, read, markSent } = setup();
  await service.update("save", { ...settings, enabled: false });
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
  read.mockResolvedValueOnce({ ranking: [], markSent });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledTimes(2);
  await service.stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(3);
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
    return { ranking: [], markSent };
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
      done = () => resolve({ ranking: [item], markSent });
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

it("后台使用实际推荐榜全部分页，过滤隐藏和不合格商品，按收件人跨重启去重，新增才发", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cbg-email-"));
  const file = join(directory, "fixture.sqlite");
  let crawl = new CrawlStore(file);
  const runtime = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const analysis = Symbol.for("cbg.analysis-service.v1");
  const read = (recipient = "hash-a") =>
    pendingRecommendationEmail(recipient, new AbortController().signal);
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
    const first = await read();
    expect(first.ranking).toHaveLength(50);
    expect(first.ranking[0].key).toBe("mail-03");
    expect((await read()).ranking[0].key).toBe("mail-03");
    first.markSent();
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
