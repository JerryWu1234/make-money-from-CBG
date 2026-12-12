import { accessState } from "../fixtures/access-state";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { CrawlStore } from "../../server/crawler/store";
import { AnalysisStore } from "../../server/analysis/store";
import { AnalysisRunner } from "../../server/analysis/runner";
import { createProfile, PROMPT_FILE } from "../../server/analysis/profile";
import { valuationRecord } from "../fixtures/analysis";

test("历史查价失败批次只能查看，手动开始使用新裸号批次", async ({ page }) => {
  const crawl = new CrawlStore(":memory:");
  const records = ["stop-first", "stop-second"].map((key) => {
    const record = valuationRecord(key);
    record.detail!.equipmentCapture = {
      version: 1,
      collectedAt: record.detail!.collectedAt,
      complete: true,
      issues: [],
      emptyProof: "explicit-text",
    };
    record.detail!.tabs.push({
      name: "道具/法宝",
      text: "没有装备",
      fields: [],
      tables: [],
      elements: [],
      tooltips: [],
      items: [],
    });
    record.detail!.petCapture = { ...record.detail!.equipmentCapture };
    record.detail!.tabs.push({
      name: "召唤兽/孩子",
      text: "无召唤兽",
      fields: [],
      tables: [],
      elements: [],
      tooltips: [],
      petCount: 0,
      pets: [],
    });
    crawl.observe(record.listing);
    crawl.save(record.listing, record.detail!);
    return record;
  });
  const store = new AnalysisStore(crawl.db);
  const previous = createProfile(
    await readFile(PROMPT_FILE, "utf8"),
    { servers: [{ serverId: records[0].listing.serverId, age: "three", rank: 10 }] },
    true,
    true,
  );
  const legacyId = store.createRun("codex", "fixture-model", true, previous);
  crawl.db.prepare("UPDATE analysis_runs SET status='paused' WHERE id=?").run(legacyId);
  crawl.db
    .prepare("UPDATE analysis_tasks SET status='waiting_pricing' WHERE run_id=?")
    .run(legacyId);
  const profile = createProfile(previous.template, previous.settings, false);
  const actions: string[] = [];
  let aiCalls = 0;
  const runner = new AnalysisRunner(store, async () => ({
    model: "fixture-model",
    analyze: async () => {
      aiCalls++;
      return {
        text: JSON.stringify({
          decision: "BUY",
          reason: "模拟分析裸号。",
          extracted_facts: [],
        }),
      };
    },
  }));
  try {
    await page.context().route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/access/status") return route.fulfill({ json: accessState });
      if (url.origin !== "http://cbg-stop.test") return route.abort();
      if (url.pathname === "/api/runtime/settings")
        return route.fulfill({ json: { saveScreenshots: false } });
      if (url.pathname === "/api/browser/settings")
        return route.fulfill({ json: { mode: "daily", connected: true, busy: false } });
      if (url.pathname.startsWith("/api/")) {
        try {
          let body: unknown;
          if (route.request().method() === "POST") actions.push(url.pathname);
          const input = route.request().method() === "POST" ? route.request().postDataJSON() : {};
          switch (url.pathname) {
            case "/api/ai/status":
              body = {
                codex: { state: "configured", account: { plan: "Plus" } },
                deepseek: { state: "unconfigured" },
                deepseekModels: [],
              };
              break;
            case "/api/ai/models":
              body = {
                provider: "codex",
                defaultModel: "fixture-model",
                models: [{ id: "fixture-model", name: "测试模型" }],
              };
              break;
            case "/api/analysis/settings":
              body = { profile, promptFile: PROMPT_FILE, servers: [], market: [] };
              break;
            case "/api/analysis/progress":
            case "/api/analysis/status":
              body = { ...store.overview({ provider: "codex", currentProfile: profile }), profile };
              break;
            case "/api/analysis/start":
              body = store.run(
                await runner.start(
                  "codex",
                  true,
                  profile,
                  false,
                  undefined,
                  1,
                  undefined,
                  input.concurrency,
                ),
              );
              break;
            case "/api/analysis/detail":
              body = store.detail(url.searchParams.get("taskId")!, profile);
              break;
            default: {
              if (url.pathname === "/api/crawl/role-training-filter") {
                await route.fulfill({ json: { minTotal: null } });
                return;
              }
              throw new Error("未模拟接口：" + url.pathname);
            }
          }
          return route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
        } catch (error) {
          return route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
          });
        }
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
    await page.goto("http://cbg-stop.test/analysis-preview");
    for (let i = 0; i < 2; i++) {
      await expect(page.getByText(/旧查价批次仅供查看/)).toBeVisible();
      await expect(page.getByRole("button", { name: /重试失败|继续分析/ })).toHaveCount(0);
      if (i === 0) await page.reload();
    }
    expect(actions).toEqual([]);
    await page.getByRole("button", { name: "开始裸号分析", exact: true }).click();
    await expect.poll(() => store.activeRun()?.completed).toBe(2);
    expect(actions).toEqual(["/api/analysis/start"]);
    expect(aiCalls).toBe(2);
    expect(store.run(legacyId)).toMatchObject({
      status: "paused",
      waitingPricing: 2,
      legacyPricing: true,
    });
    expect(store.activeRun()).toMatchObject({ legacyPricing: false });
  } finally {
    await runner.shutdown();
    crawl.db.close();
  }
});
