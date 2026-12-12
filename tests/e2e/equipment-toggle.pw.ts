import { accessState } from "../fixtures/access-state";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { browserStatus, crawlStatus } from "../fixtures/saved-role";

test("采集只发一次启动请求，自动显示裸号分析状态，保持手动分析入口", async ({ page }, testInfo) => {
  let running = false;
  let analysis: string | undefined;
  const starts: string[] = [];
  const deprecated: string[] = [];
  await page.context().route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/crawl/role-training-filter")
      return route.fulfill({ json: { minTotal: null } });
    if (url.pathname === "/api/access/status") return route.fulfill({ json: accessState });
    if (url.origin !== "http://cbg-ui.test") return route.abort();
    if (url.pathname === "/api/runtime/settings")
      return route.fulfill({ json: { saveScreenshots: false } });
    if (url.pathname === "/api/browser/settings")
      return route.fulfill({ json: { mode: "daily", connected: true, busy: false } });
    if (url.pathname.startsWith("/api/")) {
      let body: unknown;
      switch (url.pathname) {
        case "/api/crawl/head-refresh":
          body = { intervalSeconds: 60, random: false };
          break;
        case "/api/crawl/settings":
        case "/api/crawl/settings/save":
        case "/api/analysis/start":
          deprecated.push(url.pathname);
          return route.fulfill({ status: 410, json: { error: "不应调用" } });
        case "/api/crawl/start":
          starts.push(url.pathname);
          running = true;
          analysis = "waiting_capture";
          body = { ...crawlStatus(running, true), analysis };
          break;
        case "/api/browser/status":
          body = browserStatus;
          break;
        case "/api/crawl/status":
          body = { ...crawlStatus(running, true), analysis };
          break;
        case "/api/crawl/records":
          body = { page: 1, total: 0, totalPages: 1, items: [] };
          break;
        case "/api/scan/status":
          body = {
            config: {
              scheduleType: "daily",
              daily: { startTime: "09:00" },
              days: [],
              maxDurationMinutes: null,
            },
            mode: "disabled",
            state: "disabled",
            message: "定时计划未启用。",
            timezone: "Asia/Shanghai",
          };
          break;
        default:
          throw new Error("未模拟接口：" + url.pathname);
      }
      return route.fulfill({ json: body });
    }
    const filename = path.join("dist", url.pathname === "/" ? "index.html" : url.pathname);
    return route.fulfill({
      contentType: filename.endsWith(".js")
        ? "application/javascript"
        : filename.endsWith(".css")
          ? "text/css"
          : "text/html",
      body: await readFile(filename),
    });
  });
  await page.goto("http://cbg-ui.test");
  const section = page.getByRole("region", { name: "自动分析与采集说明" });
  await expect(page.getByRole("checkbox", { name: "分析装备" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /开始分析|同时启动/ })).toHaveCount(0);
  await expect(section.getByRole("link", { name: "查看分析进度" })).toHaveAttribute(
    "href",
    "/analysis-preview",
  );
  await page.getByRole("button", { name: "开始采集详情" }).click();
  await expect(section).toContainText("正在等待完整角色资料");
  analysis = "running";
  await expect(section).toContainText("正在分析已入库的角色");
  analysis = "paused";
  await expect(section).toContainText("分析已暂停");
  await expect(page.getByRole("button", { name: "暂停采集" })).toBeEnabled();
  analysis = "failed";
  await expect(section.getByRole("alert")).toContainText("自动分析未能启动");
  await page.reload();
  await expect(section.getByRole("alert")).toContainText("采集不受影响");
  expect(starts).toEqual(["/api/crawl/start"]);
  expect(deprecated).toEqual([]);
  await page
    .getByRole("region", { name: "详情采集" })
    .screenshot({ path: testInfo.outputPath("bare-role-default.png") });
});
