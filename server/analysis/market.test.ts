import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  automaticMarketExpired,
  marketServers,
  parseMarketPages,
  refreshMarket,
  MARKET_URL,
  SERVER_DIRECTORY_URL,
} from "./market";
import { createProfile, DEFAULT_SETTINGS, loadProfile, PROMPT_FILE } from "./profile";
import { calculateValuation } from "./valuation-calculator";
import { valuationRecord } from "../../tests/fixtures/analysis";
const directory =
  'var server_data = {"1":[["北京1区",""],[[132,"西栅老街",0],[173,"逍遥城",0]]],"2":[["北京2区",""],[[132,"旧区别名",0]] ]};';
const heat =
  "<table><tr><td>#13</td><td>北京1区-西栅老街</td></tr><tr><td>#43</td><td>北京1区-逍遥城</td></tr></table>";
const gold =
  '<table><tr><td>#1</td><td><a href="/mhb/info/173">北京1区-逍遥城</a></td><td>3年外</td><td>￥210.00</td></tr><tr><td>#2</td><td><a href="/mhb/info/132">北京1区-西栅老街</a></td><td>3年外</td><td>218.29</td></tr></table>';
const parsed = () => parseMarketPages(directory, heat, gold, "older", "", new Date().toISOString());
function ageMarkets() {
  const pages = new Map([
    [
      SERVER_DIRECTORY_URL,
      'var server_data = {"1":[["A",""],[[132,"Old"],[982,"New"],[1041,"One"]]]};',
    ],
    ["/mhb/info/132", "每3000万两"],
    ["/mhb/info/982", "\\u6bcf3000\\u4e07\\u4e24"],
    ["/mhb/info/1041", "每3000万两"],
  ]);
  for (const [suffix, label, name, id, rank] of [
    ["", "3年外", "Old", 132, 8],
    ["/2", "3年内", "New", 982, 4],
    ["/1", "1年内", "One", 1041, 12],
  ] as const) {
    pages.set(
      "/hot" + suffix,
      `<h4>梦幻西游${label}服务器热度排行（本周）</h4><a href="/hot/1">一年内</a><a href="/hot/2">三年内</a>
      <tr><th>#${rank}</th><td>A-${name}</td></tr>`,
    );
    pages.set(
      "/mhb" + suffix,
      `<h4>梦幻西游${label}服务器金价排行</h4><a href="/mhb/1">一年内</a><a href="/mhb/2">三年内</a>
      <tr><th>#1</th><td><a href="/mhb/info/${id}">A-${name}</a></td><td>平转</td><td>¥${200 + rank}</td></tr>`,
    );
  }
  const fetcher = (async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const page = pages.get(url.replace(MARKET_URL, ""));
    return new Response(page, { status: page ? 200 : 503 });
  }) as typeof fetch;
  return { pages, fetcher };
}

describe("按服龄读取独立的热度、金价及报价单位", () => {
  it("合并超过 200 个区服的行情时仅对手动条目沿用原上限", () => {
    const sample = parsed()[0];
    const servers = Array.from({ length: 213 }, (_, i) => ({ ...sample, serverId: String(i + 1) }));
    const profile = createProfile("多服龄", { ...DEFAULT_SETTINGS, servers });
    expect(profile.settings.servers).toHaveLength(213);
    expect(() =>
      createProfile("手动", {
        ...DEFAULT_SETTINGS,
        servers: servers.map((row) => ({ ...row, source: "manual" })),
      }),
    ).toThrow("区服参数格式错误");
  });
  it("相同排名的金价行按各自热度榜与官方 ID 匹配", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const servers = await refreshMarket(db, true, ageMarkets().fetcher);
      expect(servers).toMatchObject([
        { serverId: "132", age: "older", rank: 8, goldPrice: 208 },
        { serverId: "982", age: "three", rank: 4, goldPrice: 204 },
        { serverId: "1041", age: "one", rank: 12, goldPrice: 212 },
      ]);
      expect(servers[1].sources).toContain(MARKET_URL + "/hot/2");
      expect(servers[2].sources).toContain(MARKET_URL + "/mhb/1");
      expect(marketServers(db)).toEqual(servers);
    } finally {
      db.close();
    }
  });
  it.each(["wrong-hot", "wrong-gold", "wrong-unit", "missing", "wrong-id"])(
    "三年内榜单异常时保留其他服龄的有效结果 %s",
    async (problem) => {
      const { pages, fetcher } = ageMarkets();
      if (problem === "wrong-hot")
        pages.set("/hot/2", pages.get("/hot/2")!.replace("3年内", "1年内"));
      if (problem === "wrong-gold")
        pages.set("/mhb/2", pages.get("/mhb/2")!.replace("3年内", "3年外"));
      if (problem === "wrong-unit") pages.set("/mhb/info/982", "每100万两");
      if (problem === "missing") pages.delete("/hot/2");
      if (problem === "wrong-id") pages.set("/mhb/2", pages.get("/mhb/2")!.replace("/982", "/132"));
      const db = new DatabaseSync(":memory:");
      try {
        expect((await refreshMarket(db, true, fetcher)).map((server) => server.serverId)).toEqual([
          "132",
          "1041",
        ]);
      } finally {
        db.close();
      }
    },
  );
});
describe("全服行情自动匹配", () => {
  it("冻结批次的自动行情也有24小时时效，刷新全局缓存不改变旧批次", () => {
    const profile = { ...createProfile("行情时效"), marketSources: parsed() };
    const fetchedAt = Date.parse(profile.marketSources[0].fetchedAt);
    expect(automaticMarketExpired(profile, fetchedAt + 24 * 3600000 - 1)).toBe(false);
    expect(automaticMarketExpired(profile, fetchedAt + 24 * 3600000)).toBe(true);
    expect(
      automaticMarketExpired({
        ...profile,
        marketSources: parsed().map((row) => ({ ...row, fetchedAt: "invalid" })),
      }),
    ).toBe(true);
    const manual = {
      ...profile,
      settings: {
        ...profile.settings,
        servers: profile.marketSources.map((row) => ({ ...row, source: "manual" as const })),
      },
    };
    expect(automaticMarketExpired(manual, fetchedAt + 48 * 3600000)).toBe(false);
    expect(automaticMarketExpired(createProfile("无自动行情"))).toBe(false);
  });
  it("以官方serverId及完整区服名交叉核对，热度排名不取金价排序", () => {
    const data = parsed();
    expect(data.find((row) => row.serverId === "132")).toMatchObject({
      rank: 13,
      goldPrice: 218.29,
      goldUnit: 30000000,
      age: "older",
      source: "auto",
    });
    expect(data.find((row) => row.serverId === "173")?.rank).toBe(43);
    expect(
      parseMarketPages(
        directory,
        heat,
        gold.replace("/mhb/info/132", "/mhb/info/999"),
        "older",
        "",
        new Date().toISOString(),
      ),
    ).toHaveLength(1);
  });
  it("只补已保存商品的区服，用户手动参数优先", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE listings(server_id TEXT); INSERT INTO listings VALUES('132'); CREATE TABLE analysis_market(id INTEGER PRIMARY KEY,snapshot_json TEXT); CREATE TABLE analysis_settings(id INTEGER PRIMARY KEY,settings_json TEXT)",
      );
      db.prepare("INSERT INTO analysis_market VALUES(1,?)").run(
        JSON.stringify({ fetchedAt: new Date().toISOString(), servers: parsed() }),
      );
      const profile = loadProfile(db);
      expect(profile.settings.servers).toHaveLength(1);
      expect(profile.settings.servers[0].rank).toBe(13);
      db.prepare("INSERT INTO analysis_settings VALUES(1,?)").run(
        JSON.stringify({
          ...DEFAULT_SETTINGS,
          settingsVersion: 2,
          servers: [{ ...parsed()[1], source: "manual", rank: 5 }],
        }),
      );
      expect(loadProfile(db).settings.servers[0].rank).toBe(5);
      expect(loadProfile(db).marketSources?.map((row) => row.serverId)).toEqual(["173"]);
      expect(profile.calculationCompatible).toBe(true);
      expect(profile.template).toBe(readFileSync(PROMPT_FILE, "utf8"));
    } finally {
      db.close();
    }
  });
  it("后采齐区服使用启动时的全服行情，手动设置仍优先，缺区服不借用其他服", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE listings(server_id TEXT); INSERT INTO listings VALUES('132'); CREATE TABLE analysis_market(id INTEGER PRIMARY KEY,snapshot_json TEXT)",
      );
      db.prepare("INSERT INTO analysis_market VALUES(1,?)").run(
        JSON.stringify({ fetchedAt: new Date().toISOString(), servers: parsed() }),
      );
      const frozen = loadProfile(db);
      const later = valuationRecord();
      later.listing.serverId = "173";
      later.listing.summary = {
        ...(later.listing.summary as Record<string, unknown>),
        iCash: 30000000,
      };
      const value = calculateValuation(later, frozen);
      expect(value.items.find((item) => item.name === "现金")).toMatchObject({
        confirmed: true,
        amount: 199.5,
      });
      const manuallyMissing = {
        ...frozen,
        settings: {
          ...frozen.settings,
          servers: [{ ...parsed()[0], source: "manual" as const, goldPrice: null }],
        },
      };
      expect(
        calculateValuation(later, manuallyMissing).items.find((item) => item.name === "现金")
          ?.confirmed,
      ).toBe(false);
      later.listing.serverId = "999";
      expect(
        calculateValuation(later, frozen).items.find((item) => item.name === "现金")?.confirmed,
      ).toBe(false);
    } finally {
      db.close();
    }
  });
  it("过期行情不继续当作当前值，失败刷新保留缓存且不能默认为零", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE analysis_market(id INTEGER PRIMARY KEY,snapshot_json TEXT)");
      const old = JSON.stringify({
        fetchedAt: new Date(Date.now() - 25 * 3600000).toISOString(),
        servers: parsed(),
      });
      db.prepare("INSERT INTO analysis_market VALUES(1,?)").run(old);
      expect(marketServers(db)).toEqual([]);
      const fetcher = vi.fn(async () => new Response("unavailable", { status: 503 }));
      await expect(refreshMarket(db, true, fetcher)).rejects.toThrow("503");
      expect(db.prepare("SELECT snapshot_json FROM analysis_market").get()?.snapshot_json).toBe(
        old,
      );
    } finally {
      db.close();
    }
  });
  it("必须核实3000万两报价单位再写入自动行情", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const fetcher = vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return new Response(
          url === SERVER_DIRECTORY_URL
            ? directory
            : url.endsWith("/hot")
              ? heat
              : url.endsWith("/mhb")
                ? gold
                : "每100万两",
        );
      }) as typeof fetch;
      await expect(refreshMarket(db, true, fetcher)).rejects.toThrow("报价单位未能确认");
      expect(marketServers(db)).toEqual([]);
    } finally {
      db.close();
    }
  });
});
