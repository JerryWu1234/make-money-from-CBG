import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { createPlaywrightRoleDiagnostic } from "./role-list-diagnostic-driver";
import type { QueryIdentity } from "../query-health/store";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
afterAll(async () => {
  await browser?.close();
});
const original: QueryIdentity = {
  schemaVersion: 1,
  category: "role",
  server: "all",
  serverAge: "1,2,3",
  browserSessionEpoch: "session",
  conditions: {
    server_type: "1,2,3",
    price_min: "100.50",
    price_max: "200",
    level_min: "69",
    level_max: "175",
  },
  page: 2,
  sort: "expire_time DESC",
};
async function fixture(priceAttributes = "", duplicate = false) {
  const page = await browser.newPage();
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<form>
    <input name="price_min" value="100.50" type="number" min="0" max="9999" step="0.01" ${priceAttributes}>
    ${duplicate ? '<input name="price_min" value="100.50">' : ""}
    <input name="price_max" value="200"><input name="level_min" value="69" type="number" min="1" max="175">
    <input name="level_max" value="175" type="number" min="1" max="175"></form>
    <div id="query_result">没有符合条件<div id="soldList"></div><div id="pager_bar">第 2 页</div></div>
    <script>window.QueryArgs=${JSON.stringify({ ...original.conditions, page: 2, order_by: original.sort })};window.QueryResult=[];</script>`,
    }),
  );
  await page.goto("https://xyq.cbg.163.com/cgi-bin/xyq_overall_search.py?act=role-search");
  return page;
}
const diagnostic = (page: Page) =>
  createPlaywrightRoleDiagnostic(page, original, {
    available: async () => {},
    observe: async () => {},
    wait: async () => {},
    clear: async () => {},
  });
async function bindNativeObserver(page: Page) {
  await page.evaluate(() => {
    const globals = window as unknown as Record<string, any>;
    globals.__snapshots = [];
    globals.chrome = {
      runtime: {
        id: "test-extension",
        sendMessage: async (message: unknown) => {
          globals.__snapshots.push(message);
        },
        onMessage: {
          addListener: (listener: unknown) => {
            globals.__observerListener = listener;
          },
        },
      },
    };
  });
  await page.addScriptTag({
    content: readFileSync(
      new URL("../../extension/cbg-access/isolated.js", import.meta.url),
      "utf8",
    ),
  });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        (window as unknown as Record<string, any>).__observerListener(
          { kind: "bind" },
          { id: "test-extension" },
          resolve,
        ),
      ),
  );
}
async function nativeControls(page: Page) {
  await bindNativeObserver(page);
  await page.waitForFunction(() =>
    (window as unknown as Record<string, any>).__snapshots.some(
      (entry: any) => entry.payload?.roleQueryControls,
    ),
  );
  return page.evaluate(
    () => (window as unknown as Record<string, any>).__snapshots.at(-1).payload.roleQueryControls,
  );
}
it("locates the current role search button when refreshing the same page", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: '<button stat="cid:overall_btn_search">全服搜索</button>',
      }),
    );
    await page.goto("https://xyq.cbg.163.com/web/advance/search?search_type=overall_search_role");
    await bindNativeObserver(page);
    const proof = await page.evaluate(() => {
      const globals = window as unknown as Record<string, any>;
      const { pageId, pageGeneration } = globals.__snapshots.at(-1).payload;
      return new Promise((resolve) =>
        globals.__observerListener(
          {
            kind: "locate",
            plan: { pageId, pageGeneration, target: { kind: "refresh-list", url: location.href } },
          },
          { id: "test-extension" },
          resolve,
        ),
      );
    });
    expect(proof).toMatchObject({ ok: true, location: { needsScroll: false } });
  } finally {
    await page.close();
  }
});
it("reads a skill level only from the visible row for that exact skill icon", async () => {
  const page = await browser.newPage();
  try {
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<div class="role-detail-info">
          <ul><li>人物/修炼</li><li class="on">技能</li><li>道具/法宝</li><li>召唤兽/孩子</li></ul>
          <div id="role_info_box">
          <div>${"技能说明".repeat(40)}</div>
          <ul>
            <li><img width="40" height="40" data_skill_type="school_skill" data_equip_name="阴风绝章"><p>150</p><h5>阴风绝章</h5></li>
          </ul>
          <table><tr>
            <td><img width="40" height="40" data_skill_type="life_skill_lists" data_equip_name="强身术"><p>134</p><h5>强身术</h5></td>
            <td><img width="40" height="40" data_skill_type="life_skill_lists" data_equip_name="养生之道"><p>120</p><h5>冥想</h5></td>
            <td><img width="40" height="40" data_skill_type="juqing_skill_lists" data_equip_name="丹青之道"><p hidden>15</p><h5>丹青之道</h5></td>
          </tr></table>
          </div>
        </div>`,
      }),
    );
    await page.goto("https://xyq.cbg.163.com/web/equip/1/fixture");
    await bindNativeObserver(page);
    const skills = await page.evaluate(() => {
      const globals = window as unknown as Record<string, any>;
      return (
        globals.__snapshots.at(-1).payload.detail.tabs[0].elements as Record<string, string>[]
      )
        .filter((item) => item.data_skill_type)
        .map((item) => [item.data_equip_name, item.data_visible_level ?? null]);
    });
    const active = await page.evaluate(
      () =>
        (window as unknown as Record<string, any>).__snapshots.at(-1).payload.detail.tabs[0].name,
    );
    expect(active).toBe("技能");
    expect(skills).toEqual([
      ["阴风绝章", "150"],
      ["强身术", "134"],
      ["养生之道", null],
      ["丹青之道", null],
    ]);
  } finally {
    await page.close();
  }
});
it("both production DOM observers read all four visible values and numeric constraints", async () => {
  const page = await fixture();
  try {
    const captured = await diagnostic(page).prepare!();
    expect(captured).toMatchObject({
      fields: { price_min: "100.50", price_max: "200", level_min: "69", level_max: "175" },
      controls: { price_min: { value: "100.50", min: "0", max: "9999", step: "0.01" } },
    });
    expect(await nativeControls(page)).toMatchObject({
      price_min: { value: "100.50", min: "0", max: "9999", step: "0.01" },
      level_max: { value: "175", step: "1" },
    });
  } finally {
    await page.close();
  }
});
it.each(["hidden", "readonly", "disabled", "duplicate"])(
  "both observers reject a %s numeric entry",
  async (scenario) => {
    const page = await fixture(
      scenario === "hidden" ? 'style="display:none"' : scenario === "duplicate" ? "" : scenario,
      scenario === "duplicate",
    );
    try {
      await expect(diagnostic(page).prepare!()).rejects.toMatchObject({
        code: "unsupported_condition",
        fields: ["price_min"],
      });
      expect((await nativeControls(page)).price_min).toBeUndefined();
    } finally {
      await page.close();
    }
  },
);

it("both observers detect a visible server-age form that disagrees with the committed query", async () => {
  const page = await fixture();
  try {
    await page.evaluate(() =>
      document.body.insertAdjacentHTML(
        "beforeend",
        '<ul id="server_type"><li>1年以内服</li><li>1到3年服</li><li class="on">3年以上服</li></ul>',
      ),
    );
    await expect(diagnostic(page).prepare!()).rejects.toMatchObject({
      code: "unsupported_condition",
      fields: ["server_type"],
    });
    await nativeControls(page);
    expect(
      await page.evaluate(
        () =>
          (window as unknown as Record<string, any>).__snapshots.at(-1).payload.roleQueryDimensions,
      ),
    ).toEqual({ server_type: "3" });
  } finally {
    await page.close();
  }
});
