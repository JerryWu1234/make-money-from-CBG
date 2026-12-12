import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { AnalysisStore } from "../../server/analysis/store";
import type { ProductAnalysis } from "../../server/analysis/types";
import { onRecommendationChange } from "../../server/analysis/recommendation-events";
import { CrawlStore } from "../../server/crawler/store";
import { EmailNotifications } from "../../server/notifications/service";
import { EmailError } from "../../server/notifications/settings";
import { accessState } from "../fixtures/access-state";
import { analysisRecord } from "../fixtures/analysis";

// Real form, settings validation, events and SQLite ranking. No OS keychain or outgoing mail.
test("邮件通知可先测试再开启，重开密码留空，支持手机布局和删除设置", async ({ page }, testInfo) => {
  const crawl = new CrawlStore(":memory:");
  const record = analysisRecord("notice");
  crawl.observe(record.listing);
  crawl.save(record.listing, record.detail!);
  const store = new AnalysisStore(crawl.db);
  const run = store.createRun("codex", "fixture", true);
  const result = { valuation: { bare_role_value: 300, decision: "PASS" } } as ProductAnalysis;
  crawl.db
    .prepare("UPDATE analysis_tasks SET status='completed',result_json=?")
    .run(JSON.stringify(result));
  const deliveries: string[] = [];
  let saved: string | null = null;
  const notifications = new EmailNotifications(
    async () => ({
      getPassword: async () => saved,
      setPassword: async (value) => {
        saved = value;
      },
      deleteCredential: async () => {
        saved = null;
        return true;
      },
    }),
    async (settings, message) => {
      expect(settings.senderName).toBe("角色提醒");
      expect(settings.appPassword).toBe("abcdefghijklmnop");
      deliveries.push(message.subject);
    },
    async (unsentFor, signal, keys) => {
      const { ranking, rankingPagination } = await store.emailRanking({ unsentFor, keys }, signal);
      return {
        ranking,
        hasMore: (rankingPagination?.total ?? 0) > ranking.length,
        markSent: () =>
          store.markRecommendationsEmailed(
            unsentFor,
            ranking.map((row) => row.key),
          ),
      };
    },
  );
  onRecommendationChange(crawl.db, (keys) => notifications.notify(keys));
  const origin = "http://cbg-notifications.test";
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/notifications/email")) {
      try {
        if (req.method() === "GET") return route.fulfill({ json: await notifications.status() });
        const action = url.pathname.split("/").at(-1);
        if (action !== "save" && action !== "test" && action !== "clear")
          throw new Error("意外操作");
        const json = await notifications.update(action, req.postDataJSON());
        return route.fulfill({ json });
      } catch (error) {
        if (!(error instanceof EmailError)) throw error;
        return route.fulfill({ status: error.status, json: { error: error.message } });
      }
    }
    if (url.pathname.startsWith("/api/")) {
      const responses: Record<string, unknown> = {
        "/api/access/status": accessState,
        "/api/ai/status": {
          codex: { state: "connected", model: "fixture", response: "READY" },
          deepseek: { state: "unconfigured" },
        },
        "/api/ai/models": {
          provider: "codex",
          defaultModel: "fixture",
          models: [{ id: "fixture", name: "测试模型" }],
        },
        "/api/analysis/status": store.overview(),
        "/api/analysis/progress": store.progress(),
        "/api/runtime/settings": { saveScreenshots: false },
        "/api/browser/settings": { mode: "dedicated", connected: true, busy: false },
        "/api/crawl/role-training-filter": { minTotal: null },
      };
      if (!(url.pathname in responses)) throw new Error("未模拟接口 " + url.pathname);
      return route.fulfill({ json: responses[url.pathname] });
    }
    const file = path.join(
      "dist",
      url.pathname === "/analysis-preview" ? "index.html" : url.pathname,
    );
    return route.fulfill({
      contentType: file.endsWith(".js")
        ? "application/javascript"
        : file.endsWith(".css")
          ? "text/css"
          : "text/html",
      body: await readFile(file),
    });
  });
  try {
    await page.goto(origin + "/analysis-preview");
    const open = page.getByRole("button", { name: "邮件通知", exact: true });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "推荐榜邮件通知" });
    const password = dialog.getByLabel("Google 应用专用密码");
    const enabled = dialog.getByRole("checkbox");
    await expect(enabled).not.toBeChecked();
    await dialog.getByLabel("发件邮箱").fill("sender@gmail.com");
    await dialog.getByLabel("发件人名称").fill("角色提醒");
    await dialog.getByLabel("收件邮箱").fill("receiver@example.org");
    await dialog.getByText("发送测试邮件").click();
    await expect(dialog.getByRole("alert")).toContainText("16 位");
    await password.fill("abcd efgh ijkl mnop");
    await dialog.getByText("发送测试邮件").click();
    await expect(dialog.getByRole("status")).toContainText("Gmail 已接受");
    expect(saved).toBeNull();
    expect(deliveries).toEqual(["藏宝阁助手 · 邮件通知测试"]);
    await enabled.check();
    await dialog.getByText("保存设置", { exact: true }).click();
    await expect(dialog.getByRole("status")).toContainText("已开启");
    await expect(password).toHaveValue("");
    await expect
      .poll(() => deliveries)
      .toEqual(["藏宝阁助手 · 邮件通知测试", "藏宝阁推荐榜 · 1 件新推荐"]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    // No open settings dialog or status refresh while collection adds a new role.
    const next = analysisRecord("new-notice");
    crawl.observe(next.listing, "new");
    crawl.save(next.listing, next.detail!);
    expect(store.acquire("collector")).toBe(true);
    expect(store.appendCaptured(run, "collector")).toBe(1);
    const task = store.next(run)!;
    expect(deliveries).toHaveLength(2);
    store.finish(task, store.begin(task, "collector"), "collector", { state: "completed", result });
    store.release("collector");
    await expect
      .poll(() => deliveries)
      .toEqual([
        "藏宝阁助手 · 邮件通知测试",
        "藏宝阁推荐榜 · 1 件新推荐",
        "藏宝阁推荐榜 · 1 件新推荐",
      ]);
    await page.reload();
    await open.click();
    await expect(enabled).toBeChecked();
    await expect(dialog.getByLabel("发件邮箱")).toHaveValue("sender@gmail.com");
    await expect(dialog.getByLabel("发件人名称")).toHaveValue("角色提醒");
    await expect(dialog.getByLabel("收件邮箱")).toHaveValue("receiver@example.org");
    await expect(password).toHaveValue("");
    await expect(password).toHaveAttribute("placeholder", /留空沿用/);
    await expect(dialog.getByText(/符合推荐条件后立即发信/)).toBeVisible();
    await expect(dialog.getByText(/默认使用本机已保存/)).toBeVisible();
    await expect(dialog.getByText(/上次发送/)).toBeVisible();
    const refresh = dialog.getByRole("button", { name: "刷新状态" });
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("email-settings.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("email-settings-mobile.png") });
    await dialog.getByText("发送测试邮件").click();
    await expect(dialog.getByRole("status")).toContainText("Gmail 已接受");
    expect(deliveries).toHaveLength(4);
    await enabled.uncheck();
    await dialog.getByText("保存设置", { exact: true }).click();
    await expect(dialog.getByRole("status")).toContainText("自动通知已关闭");
    page.once("dialog", async (confirmation) => confirmation.accept());
    await dialog.getByRole("button", { name: "删除设置" }).click();
    await expect(dialog.getByLabel("发件邮箱")).toHaveValue("");
    expect(saved).toBeNull();
  } finally {
    await notifications.stop();
    crawl.close();
  }
});
