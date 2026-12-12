import { accessState } from "../fixtures/access-state";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { browserStatus, crawlStatus } from "../fixtures/saved-role";
import type { BrowserMode } from "../../src/BrowserSettings";

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function mount(
  page: Page,
  options: {
    mode?: BrowserMode;
    accessAdapter?: "playwright" | "extension-native";
    showWorkPages?: boolean;
    modes?: BrowserMode[];
    ready?: boolean;
    checkpoint?: boolean;
    busy?: boolean;
    queryRunning?: boolean;
    crawlRunning?: boolean;
    readFailures?: number;
  } = {},
) {
  const state = {
    mode: options.mode ?? ("dedicated" as BrowserMode),
    accessAdapter: options.accessAdapter ?? "playwright",
    showWorkPages: options.showWorkPages ?? false,
    modes: options.modes ?? [options.mode ?? "dedicated"],
    ready: options.ready ?? false,
    checkpoint: options.checkpoint ?? true,
    busy: options.busy ?? false,
    queryRunning: options.queryRunning ?? false,
    crawlRunning: options.crawlRunning ?? false,
    readFailures: options.readFailures ?? 0,
    browserStates: undefined as unknown[] | undefined,
    statusOverride: undefined as Record<string, unknown> | undefined,
    saveError: "",
    settingsReads: 0,
    statusReads: 0,
    statusFailures: 0,
    opens: 0,
    captureStarts: 0,
    captureConcurrency: undefined as number | undefined,
    analysisStarts: 0,
    saves: [] as BrowserMode[][],
    visibilitySaves: [] as boolean[],
    saveGate: undefined as Promise<void> | undefined,
    staleStatusGate: undefined as Promise<void> | undefined,
    staleStatusPending: false,
    staleStatusDelivered: false,
  };
  const idle = {
    ...browserStatus,
    connected: false,
    isLoggedIn: false,
    loginStatus: "unknown",
    workflowStep: "idle",
    message: "请重新开始查询",
  };
  const settings = () => ({
    mode: state.mode,
    accessAdapter: state.accessAdapter,
    showWorkPages: state.showWorkPages,
    modes: state.modes,
    connected: state.ready,
    busy: state.busy || state.queryRunning || state.crawlRunning,
  });
  await page.context().route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/crawl/role-training-filter")
      return route.fulfill({ json: { minTotal: null } });
    if (url.pathname === "/api/access/status") return route.fulfill({ json: accessState });
    // Built assets and all API responses are fixtures; never reach 5173 or daily Chrome.
    if (url.origin !== "http://browser-settings.test") return route.abort();
    if (url.pathname.startsWith("/api/")) {
      let body: unknown;
      switch (url.pathname) {
        case "/api/browser/settings":
          state.settingsReads++;
          if (state.readFailures > 0) {
            state.readFailures--;
            return route.fulfill({ status: 500, json: { error: "模拟浏览器设置读取失败" } });
          }
          body = settings();
          break;
        case "/api/browser/settings/save": {
          const input = route.request().postDataJSON();
          const modes = [input.mode] as BrowserMode[];
          state.saves.push(modes);
          state.visibilitySaves.push(input.showWorkPages);
          if (state.saveGate) await state.saveGate;
          if (state.saveError)
            return route.fulfill({ status: 409, json: { error: state.saveError } });
          state.modes = modes;
          state.mode = modes[0];
          state.showWorkPages = input.showWorkPages;
          state.accessAdapter = input.accessAdapter ?? state.accessAdapter;
          state.ready = false;
          body = settings();
          break;
        }
        case "/api/browser/status": {
          state.statusReads++;
          if (state.statusFailures > 0) {
            state.statusFailures--;
            return route.fulfill({ status: 500, json: { error: "模拟扩展状态读取失败" } });
          }
          if (state.staleStatusGate) {
            const gate = state.staleStatusGate;
            state.staleStatusGate = undefined;
            state.staleStatusPending = true;
            await gate;
            await route.fulfill({ json: browserStatus });
            state.staleStatusDelivered = true;
            return;
          }
          body = state.queryRunning
            ? { ...idle, running: true, workflowStep: "connecting" }
            : state.ready
              ? browserStatus
              : idle;
          if (state.statusOverride) body = { ...(body as object), ...state.statusOverride };
          if (state.browserStates) body = { ...(body as object), browsers: state.browserStates };
          break;
        }
        case "/api/browser/open":
          state.opens++;
          state.queryRunning = true;
          body = { ...idle, running: true, workflowStep: "connecting" };
          break;
        case "/api/crawl/status":
          body = {
            ...crawlStatus(state.crawlRunning, true),
            checkpoint: state.checkpoint
              ? {
                  key: "fixture:saved",
                  time: "2026-10-24T00:00:00Z",
                  order: "expire_time DESC",
                  page: 1,
                  savedAt: "2026-10-24T00:00:00Z",
                }
              : undefined,
          };
          break;
        case "/api/analysis/start":
          state.analysisStarts++;
          return route.fulfill({ status: 400, json: { error: "采集页不应单独启动分析" } });
        case "/api/crawl/start":
          state.captureConcurrency = route.request().postDataJSON().concurrency;
          state.captureStarts++;
          state.crawlRunning = true;
          body = crawlStatus(true, true);
          break;
        case "/api/crawl/head-refresh":
          body = { intervalSeconds: 60, random: false };
          break;
        case "/api/crawl/settings":
          body = { analyzeEquipment: false };
          break;
        case "/api/runtime/settings":
          body = { saveScreenshots: false };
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
            message: "未启用",
            timezone: "Asia/Shanghai",
          };
          break;
        default:
          throw new Error("未模拟接口：" + url.pathname);
      }
      return route.fulfill({ json: body });
    }
    const file = path.join("dist", url.pathname === "/" ? "index.html" : url.pathname);
    return route.fulfill({
      contentType: file.endsWith(".js")
        ? "application/javascript"
        : file.endsWith(".css")
          ? "text/css"
          : "text/html",
      body: await readFile(file),
    });
  });
  await page.goto("http://browser-settings.test");
  return state;
}

const cdpOption = (page: Page) => page.getByRole("checkbox", { name: /^使用日常 Chrome/ });
test("扩展安装、系统授权复查、暂停与更新均不启动采集", async ({ page }, testInfo) => {
  const state = await mount(page);
  const actions: string[] = [];
  const disk = {
    state: "missing",
    version: "1.2.0",
    revision: "1".repeat(64),
    extensionId: "a".repeat(32),
    chrome: true,
    extension: "/Users/example/Library/Application Support/CBGAccess/extension",
    node: "/Users/example/.vite-plus/js_runtime/node/26.15.0/bin/node",
    socketPath: "/Users/example/project/data/cbg-access.sock",
    previousSocket: "",
    otherId: false,
  };
  const check = {
    connection: "offline",
    page: undefined as string | undefined,
    permissions: { accessibility: true, inputMonitoring: false, inputMonitorActive: false },
  };
  let busy = false;
  await page.route("**/api/browser/extension-setup**", (route) => {
    const req = route.request();
    expect(req.headers()["x-cbg-setup"]).toBe("1");
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      actions.push(body.action);
      if (body.action === "install") {
        expect(body.revision).toBe(disk.revision);
        if (disk.previousSocket) expect(body.confirmMigration).toBe(true);
        disk.state = "current";
        disk.previousSocket = "";
      }
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        disk,
        enabled: state.accessAdapter === "extension-native",
        busy,
        check: state.accessAdapter === "extension-native" && !busy ? check : undefined,
      },
    });
  });
  const dialog = page.getByRole("dialog", { name: "扩展安装与权限" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const refresh = () => button("重新检测").click();
  await page.getByRole("button", { name: "扩展安装与权限" }).click();
  await button("准备安装").click();
  expect(actions).toEqual([]);
  await button("确认安装").click();
  await expect(button("启用扩展通路并检测")).toBeVisible();
  expect(state.saves).toHaveLength(0);
  await dialog.screenshot({ path: testInfo.outputPath("installation.png") });
  check.connection = "monitor-failed";
  await button("启用扩展通路并检测").click();
  await expect(button("前往输入监控")).toBeEnabled();
  expect(state.opens).toBe(0);
  await dialog.screenshot({ path: testInfo.outputPath("permissions.png") });
  await button("前往输入监控").click();
  await expect(dialog.getByText("待授权", { exact: true })).toBeVisible();
  await expect(button("重新检测")).toBeEnabled();
  check.connection = "online";
  check.page = "paused";
  check.permissions.inputMonitoring = true;
  check.permissions.inputMonitorActive = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dialog.getByText("已手动暂停", { exact: true })).toBeVisible();
  check.page = "refresh";
  await refresh();
  await expect(dialog.getByText("待刷新", { exact: true })).toBeVisible();
  check.page = "logged-in";
  state.ready = true;
  await refresh();
  await expect(dialog.getByText(/扩展已就绪/)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "扩展已就绪 · 管理" }).click();
  disk.state = "update";
  disk.previousSocket = "/Users/example/old-project/data/cbg-access.sock";
  busy = true;
  await refresh();
  await expect(button("更新组件")).toBeDisabled();
  busy = false;
  await refresh();
  await button("更新组件").click();
  await expect(dialog.getByText(disk.previousSocket)).toBeVisible();
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await button("确认迁移并安装").click();
  await expect(dialog.getByText(/扩展已就绪/)).toBeVisible();
  expect(actions).toEqual(["install", "monitoring", "install"]);
  expect(state.opens).toBe(0);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
});

test("从分析页进入扩展面板时只检查状态，关闭后不会补开官网", async ({ page }) => {
  const state = await mount(page, { accessAdapter: "extension-native" });
  await page.route("**/api/browser/extension-setup**", (route) => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({
      json: {
        enabled: true,
        busy: false,
        disk: { state: "current", revision: "1".repeat(64), chrome: true, version: "1.2.0" },
        check: { connection: "online", page: "closed" },
      },
    });
  });
  state.statusOverride = { connected: true, url: "", isLoggedIn: false };
  await page.goto("http://browser-settings.test/?setup=extension");
  const dialog = page.getByRole("dialog", { name: "扩展安装与权限" });
  await expect(dialog.getByRole("button", { name: "打开藏宝阁" })).toBeVisible();
  await dialog.getByRole("button", { name: "关闭扩展设置" }).click();
  await expect(page).toHaveURL("http://browser-settings.test/");
  const before = state.statusReads;
  await expect.poll(() => state.statusReads).toBeGreaterThan(before);
  expect(state.opens).toBe(0);
  expect(state.saves).toHaveLength(0);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
});

const previewOption = (page: Page) => page.getByRole("checkbox", { name: /^显示操作过程/ });

for (const mode of ["dedicated", "daily"] as const) {
  test(`${mode} 显示操作过程默认关闭，保存及刷新保留选择且不自动连接`, async ({
    page,
  }, testInfo) => {
    const state = await mount(page, { mode, ready: true });
    const preview = previewOption(page);
    await expect(preview).not.toBeChecked();
    await expect(page.locator(".status-header-row strong")).toHaveText("角色列表已就绪");
    await preview.click();
    await expect(preview).toBeChecked();
    await expect(page.locator("#open-cbg-btn")).toHaveText("开始查询角色");
    await expect(page.locator(".status-header-row strong")).toHaveText("准备就绪");
    expect(state.opens).toBe(0);
    await page.reload();
    await expect(preview).toBeChecked();
    await cdpOption(page).click();
    await expect(cdpOption(page)).toBeChecked({ checked: mode !== "daily" });
    await expect(preview).toBeChecked();
    await page
      .getByRole("region", { name: "浏览器运行方式" })
      .screenshot({ path: testInfo.outputPath("operation-preview.png") });
    await preview.click();
    await expect(preview).not.toBeChecked();
    expect(state.visibilitySaves).toEqual([true, true, false]);
    expect(state.opens).toBe(0);
  });
}

test("显示开关保存失败保留旧选择和就绪状态，忙时禁止修改", async ({ page }) => {
  const state = await mount(page, { ready: true, showWorkPages: true });
  const preview = previewOption(page);
  await expect(preview).toBeChecked();
  state.saveError = "模拟显示设置保存失败";
  await preview.click();
  await expect(page.getByRole("alert")).toContainText(state.saveError);
  await expect(preview).toBeChecked();
  await expect(page.locator(".status-header-row strong")).toHaveText("角色列表已就绪");
  expect(state.showWorkPages).toBe(true);
  state.saveError = "";
  state.busy = true;
  await page.reload();
  await expect(preview).toBeDisabled();
  state.busy = false;
  await expect(preview).toBeEnabled();
});

test("CDP 默认不勾选；选择和刷新只保存配置，不请求浏览器授权", async ({ page }, testInfo) => {
  const state = await mount(page);
  const cdp = cdpOption(page);
  await expect(cdp).not.toBeChecked();
  await expect(
    page.getByRole("region", { name: "浏览器运行方式" }).getByRole("checkbox"),
  ).toHaveCount(2);
  await expect(page.getByRole("region", { name: "浏览器运行方式" }).getByRole("radio")).toHaveCount(
    0,
  );
  await expect(page.locator(".badge")).toHaveText("项目专用浏览器 · 保存登录状态");
  await expect(page.getByRole("region", { name: "浏览器运行方式" })).toContainText(
    "无需日常 Chrome 调试授权",
  );
  await cdp.click();
  await expect(cdp).toBeChecked();
  await page.reload();
  await expect(cdp).toBeChecked();
  expect(state.saves).toEqual([["daily"]]);
  expect(state.opens).toBe(0);
  await cdp.click();
  await expect(cdp).not.toBeChecked();
  expect(state.saves).toEqual([["daily"], ["dedicated"]]);
  expect(state.opens).toBe(0);
  await page
    .getByRole("region", { name: "浏览器运行方式" })
    .screenshot({ path: testInfo.outputPath("cdp-opt-in.png") });
});

test("保存期间禁用查询及采集准备，切换后清空旧 ready 并忽略迟到状态", async ({ page }) => {
  const state = await mount(page, { mode: "daily", ready: true });
  const old = deferred();
  const save = deferred();
  const cdp = cdpOption(page);
  const query = page.locator("#open-cbg-btn");
  const resume = page.getByRole("button", { name: "继续采集 / 检查新增", exact: true });
  const header = page.locator(".status-header-row strong");
  await expect(header).toHaveText("角色列表已就绪");
  await expect(cdp).toBeEnabled();
  await expect(resume).toBeEnabled();
  state.staleStatusGate = old.promise;
  await expect.poll(() => state.staleStatusPending).toBe(true);
  state.saveGate = save.promise;
  await cdp.click();
  await expect(cdp).toBeDisabled();
  await expect(query).toBeDisabled();
  await expect(resume).toBeDisabled();
  expect(state.saves).toEqual([["dedicated"]]);
  expect(state.opens).toBe(0);
  expect(state.captureStarts).toBe(0);
  save.release();
  await expect(cdp).not.toBeChecked();
  await expect(query).toHaveText("开始查询角色");
  old.release();
  await expect.poll(() => state.staleStatusDelivered).toBe(true);
  await expect(header).toHaveText("准备就绪");
  await expect(query).toBeEnabled();
  await query.click();
  await expect.poll(() => state.opens).toBe(1);
  await expect(page.getByText("正在启动或连接项目专用浏览器…", { exact: true })).toBeVisible();
});

test("模式保存失败保留原选择和 ready，显示实际原因后可重试", async ({ page }) => {
  const state = await mount(page, { mode: "daily", ready: true });
  const cdp = cdpOption(page);
  await expect(cdp).toBeChecked();
  state.saveError = "模拟分析任务正在运行，暂不能切换";
  await cdp.click();
  await expect(page.getByRole("alert")).toContainText(state.saveError);
  await expect(cdp).toBeChecked();
  await expect(page.locator(".status-header-row strong")).toHaveText("角色列表已就绪");
  state.saveError = "";
  await cdp.click();
  await expect(cdp).not.toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.saves).toEqual([["dedicated"], ["dedicated"]]);
});

test("后台 busy 禁止切换，业务结束后只读刷新恢复", async ({ page }) => {
  const state = await mount(page, { busy: true });
  await expect(cdpOption(page)).not.toBeChecked();
  await expect(cdpOption(page)).toBeDisabled();
  state.busy = false;
  await expect(cdpOption(page)).toBeEnabled();
  expect(state.saves).toEqual([]);
});

for (const activity of ["queryRunning", "crawlRunning"] as const) {
  test(`${activity} 运行时禁止切换，结束后恢复`, async ({ page }) => {
    const state = await mount(page, { [activity]: true });
    await expect(cdpOption(page)).toBeDisabled();
    await expect(previewOption(page)).toBeDisabled();
    state[activity] = false;
    await expect(cdpOption(page)).toBeEnabled();
    expect(state.saves).toEqual([]);
  });
}

test("设置读取失败禁止启动，重新读取不会自动连接 Chrome", async ({ page }) => {
  const state = await mount(page, { readFailures: 1 });
  await expect(page.getByRole("alert")).toContainText("模拟浏览器设置读取失败");
  await expect(cdpOption(page)).toBeDisabled();
  await expect(page.locator("#open-cbg-btn")).toBeDisabled();
  await page.getByRole("button", { name: "重新读取设置" }).click();
  await expect(cdpOption(page)).not.toBeChecked();
  await expect(cdpOption(page)).toBeEnabled();
  expect(state.opens).toBe(0);
});

test("仅在主动勾选 CDP 并点击开始后连接一次日常 Chrome", async ({ page }) => {
  const state = await mount(page);
  await expect(cdpOption(page)).toBeEnabled();
  await cdpOption(page).click();
  await expect(cdpOption(page)).toBeChecked();
  expect(state.opens).toBe(0);
  await page.locator("#open-cbg-btn").click();
  await expect.poll(() => state.opens).toBe(1);
  expect(state.modes).toEqual(["daily"]);
});

const loginQr = (mode: BrowserMode) => ({
  ...browserStatus,
  mode,
  activeBrowserMode: mode,
  running: true,
  workflowStep: "logging_in",
  loginStatus: "logged_out",
  isLoggedIn: false,
  needLogin: true,
  message: `${mode}等待扫码`,
  qrCodeUrl:
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><text x="10" y="90">${mode}</text></svg>`,
    ),
});

for (const mode of ["dedicated", "daily"] as const) {
  test(`${mode} 只有一个扫码入口，无浏览器切换和第二轮二维码`, async ({ page }) => {
    const state = await mount(page, { mode, queryRunning: true });
    state.statusOverride = loginQr(mode);
    state.browserStates = [loginQr("dedicated"), loginQr("daily")];
    const login = page.getByRole("region", { name: "扫码登录", exact: true });
    await expect(login.getByRole("img", { name: "登录二维码", exact: true })).toHaveAttribute(
      "src",
      loginQr(mode).qrCodeUrl,
    );
    await expect(page.getByRole("img", { name: /登录二维码/ })).toHaveCount(1);
    await expect(page.getByRole("group", { name: "选择登录浏览器" })).toHaveCount(0);
    state.statusOverride = {
      ...browserStatus,
      needLogin: false,
      qrCodeUrl: loginQr(mode).qrCodeUrl,
    };
    await expect(login).toHaveCount(0);
    expect(state.opens).toBe(0);
    expect(state.saves).toEqual([]);
  });
}

test("扩展连接不触发采集或分析，点击采集时只发送一次并发为 1 的采集请求", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("cbg-crawl-concurrency", "8"));
  const state = await mount(page, {
    mode: "daily",
    accessAdapter: "extension-native",
    ready: false,
    checkpoint: false,
  });
  await expect(page.getByRole("heading", { name: "藏宝阁角色采集", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "角色查询流程" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: /使用日常 Chrome/ })).toHaveCount(0);
  await expect(page.getByText("无需点击扩展或开始查询。", { exact: false })).toBeVisible();
  const capture = page.getByRole("button", { name: "开始采集详情", exact: true });
  await expect(capture).toBeDisabled();
  await expect(page.locator("#open-cbg-btn")).toHaveCount(0);
  expect(state.opens).toBe(0);
  state.statusOverride = { connected: true, url: "", isLoggedIn: false };
  await expect.poll(() => state.opens).toBe(1);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
  const count = page.getByRole("spinbutton", { name: "并发抓取数" });
  await expect(count).toHaveValue("1");
  await expect(count).toBeDisabled();
  state.ready = true;
  state.queryRunning = false;
  state.statusOverride = { url: "http://browser-settings.test/role" };
  await expect(capture).toBeEnabled();
  await expect(page.locator("#open-cbg-btn")).toHaveCount(0);
  expect(state.captureStarts).toBe(0);
  await capture.click();
  await expect.poll(() => state.captureStarts).toBe(1);
  expect(state.captureConcurrency).toBe(1);
  expect(state.opens).toBe(1);
  expect(state.analysisStarts).toBe(0);
  expect(await page.evaluate(() => localStorage.getItem("cbg-crawl-concurrency"))).toBe("8");
});

test("切到离线扩展后旧浏览器就绪状态失效，恢复登录后不自动采集或分析", async ({ page }) => {
  const state = await mount(page, { mode: "daily", ready: true, checkpoint: false });
  const capture = page.getByRole("button", { name: "开始采集详情", exact: true });
  await expect(capture).toBeEnabled();
  await page
    .getByRole("combobox", { name: "官网交互通路", exact: true })
    .selectOption("extension-native");
  await expect(page.getByRole("heading", { name: "藏宝阁角色采集", exact: true })).toBeVisible();
  await expect(capture).toBeDisabled();
  await expect(page.locator("#open-cbg-btn")).toHaveCount(0);
  expect(state.opens).toBe(0);
  expect(state.captureStarts).toBe(0);
  state.ready = true;
  await expect(capture).toBeEnabled();
  expect(state.opens).toBe(0);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
});

test("开启设置会取消等待中的采集准备，登录后仍需明确开始", async ({ page }) => {
  const state = await mount(page, { accessAdapter: "extension-native", checkpoint: false });
  state.statusOverride = { connected: true, url: "https://xyq.cbg.163.com/", isLoggedIn: false };
  const start = page.getByRole("button", { name: "开始采集详情", exact: true });
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page.getByRole("button", { name: "取消继续采集" })).toBeVisible();
  state.queryRunning = false;
  await page.route("**/api/browser/extension-setup**", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        busy: false,
        disk: { state: "missing", chrome: true, revision: "1".repeat(64) },
      },
    }),
  );
  await page.getByRole("button", { name: "扩展安装与权限" }).click();
  await page.getByRole("button", { name: "关闭扩展设置" }).click();
  state.statusOverride = {
    connected: true,
    url: "https://xyq.cbg.163.com/",
    isLoggedIn: true,
    loginStatus: "logged_in",
  };
  await expect(page.getByText("已登录，可直接开始采集", { exact: true })).toBeVisible();
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
  await start.click();
  await expect.poll(() => state.captureStarts).toBe(1);
  expect(state.analysisStarts).toBe(0);
});

test("扩展连接检查只读取状态，不发起恢复或业务查询", async ({ page }) => {
  const state = await mount(page, {
    mode: "daily",
    accessAdapter: "extension-native",
    ready: false,
    checkpoint: false,
  });
  state.statusFailures = 5;
  const check = page.getByRole("button", { name: "重新检查连接", exact: true });
  await expect(check).toBeVisible();
  const before = state.statusReads;
  state.statusFailures = 0;
  await check.click();
  await expect.poll(() => state.statusReads).toBeGreaterThan(before);
  expect(state.opens).toBe(0);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
});

test("扩展状态轮询从断开中恢复，不重复开页或启动采集和分析", async ({ page }) => {
  const state = await mount(page, {
    mode: "daily",
    accessAdapter: "extension-native",
    ready: false,
    checkpoint: false,
  });
  state.statusOverride = { connected: true, url: "", isLoggedIn: false };
  await expect.poll(() => state.opens).toBe(1);
  state.statusFailures = 5;
  await expect(page.getByText("模拟扩展状态读取失败", { exact: false })).toBeVisible();
  const before = state.statusReads;
  state.statusFailures = 0;
  state.queryRunning = false;
  state.ready = true;
  state.statusOverride = undefined;
  await expect.poll(() => state.statusReads).toBeGreaterThan(before);
  await expect(page.getByRole("button", { name: "开始采集详情", exact: true })).toBeEnabled();
  expect(state.opens).toBe(1);
  expect(state.captureStarts).toBe(0);
  expect(state.analysisStarts).toBe(0);
});
