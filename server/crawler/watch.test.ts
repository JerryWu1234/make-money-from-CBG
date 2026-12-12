import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CrawlStore } from "./store";
import { crawl as runCrawl, type CrawlOptions } from "./runner";
import { watchCrawl as runWatchCrawl } from "./watch";
import { CAPTURE_VERSION } from "./compact";
import { collectCompleteCapture, IncompleteCaptureError } from "./capture-readiness";
import {
  CrawlAccessError,
  ListingChangedError,
  ListingDisappearedError,
  ListingUnavailableError,
  SellingOrderUnavailableError,
  type CrawlStatus,
  type CrawlSource,
  type Listing,
  type ListingPage,
  type RoleDetail,
  type SavedRoleRecord,
} from "./types";

// Existing priority scenarios explicitly exercise the configurable high new-task quota.
const watchCrawl: typeof runWatchCrawl = (source, store, signal, publish, options, ...rest) =>
  runWatchCrawl(source, store, signal, publish, { newTaskQuota: 100, ...options }, ...rest);
const crawl: typeof runCrawl = (source, store, signal, publish, options?: CrawlOptions) =>
  runCrawl(source, store, signal, publish, { newTaskQuota: 100, ...options });

// 失败方式：超出总并发、新号排队时先派老、空位未补满、抢占旧在途、详情阻挡头扫、同秒跨页漏采、
// 水位早于 pending 落库、新号覆盖历史断点、旧失败阻挡新号、异常或暂停未等在途退出。
const stores: CrawlStore[] = [];
const memory = () => {
  const store = new CrawlStore(":memory:");
  stores.push(store);
  return store;
};
const readSaved = (store: CrawlStore, key: string) => store.detail(key) as SavedRoleRecord | null;
const listingTimeBase = Date.now() - 100_000;
const item = (id: number, second = 1000 - id): Listing => {
  const time = new Date(listingTimeBase + second * 100).toISOString();
  return {
    key: `1:${id}`,
    serverId: "1",
    eid: String(id),
    ordersn: String(id),
    url: `https://xyq.cbg.163.com/equip?s=1&eid=${id}`,
    sellingTime: time,
    createdTime: time,
    orderTime: time,
    name: String(id),
    price: "100",
    attrs: {},
    summary: null,
  };
};
const detail = (row: Listing): RoleDetail => ({
  captureVersion: CAPTURE_VERSION,
  url: row.url,
  collectedAt: new Date().toISOString(),
  tabs: [],
  raw: {},
  equipmentCapture: {
    version: 1,
    collectedAt: new Date().toISOString(),
    complete: true,
    issues: [],
    emptyProof: "official-containers",
  },
  petCapture: {
    version: 1,
    collectedAt: new Date().toISOString(),
    complete: true,
    issues: [],
  },
});
const source = (pages: Listing[][]): CrawlSource => {
  const read = (number: number): ListingPage => ({
    page: number,
    totalPages: pages.length,
    order: "selling_time DESC",
    items: pages[number - 1]!,
  });
  return {
    prepare: vi.fn(async () => read(1)),
    page: vi.fn(async (number) => read(number)),
    onShelf: vi.fn(async () => true),
    hover: vi.fn(async (row) => row),
    detail: vi.fn(async (row) => detail(row)),
  };
};
async function flush() {
  for (let index = 0; index < 80; index++) await Promise.resolve();
}
function holdDetails(src: CrawlSource) {
  const active = new Map<string, () => void>();
  src.detail = vi.fn(async (row) => {
    await new Promise<void>((resolve) => active.set(row.key, resolve));
    active.delete(row.key);
    return detail(row);
  });
  return active;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
});

describe("持续发现新号和历史详情共享采集池", () => {
  it.each([true, false])(
    "恢复时当前列表全部超窗只立即刷新一次，刷新后有新角色 %s",
    async (hasNewRole) => {
      vi.useFakeTimers();
      const db = memory();
      const stale = item(1, -4000);
      const fresh = item(2);
      const src = source([[stale]]);
      src.detailFromCurrentList = true;
      const page = await src.prepare();
      src.refresh = vi.fn(async () => ({ ...page, items: hasNewRole ? [fresh] : [stale] }));
      const control = new AbortController();
      const run = watchCrawl(src, db, control.signal, vi.fn(), {
        concurrency: 1,
        headRefresh: { intervalSeconds: 180, random: false, listingAgeMinutes: 5 },
      }).catch((error: unknown) => error);
      try {
        await flush();
        expect(src.refresh).toHaveBeenCalledExactlyOnceWith("selling_time DESC");
        expect(readSaved(db, stale.key)).toBeNull();
        expect(readSaved(db, fresh.key)?.status).toBe(hasNewRole ? "complete" : undefined);
        await vi.advanceTimersByTimeAsync(179_999);
        expect(src.refresh).toHaveBeenCalledTimes(1);
      } finally {
        control.abort(new Error("暂停"));
        await run;
      }
    },
  );

  it("从已打开的第二页恢复时先提交首页刷新，再采集新的列表", async () => {
    const db = memory(),
      fresh = item(1),
      older = item(2, -4_000),
      src = source([[fresh], [older]]),
      control = new AbortController();
    const [second, first] = await Promise.all([src.page(2), src.page(1)]);
    src.prepare = vi.fn(async () => second);
    src.refresh = vi.fn(async () => first);
    const outcome = watchCrawl(src, db, control.signal, vi.fn(), {
      concurrency: 1,
      headRefresh: { intervalSeconds: 60, random: false, listingAgeMinutes: 5 },
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(src.refresh).toHaveBeenCalledExactlyOnceWith("selling_time DESC");
      expect(readSaved(db, fresh.key)?.status).toBe("complete");
      expect(readSaved(db, older.key)).toBeNull();
    } finally {
      control.abort(new Error("暂停"));
      await outcome;
    }
  });

  it("共用当前列表时等在途详情完成再刷新，并从新列表选下一条", async () => {
    vi.useFakeTimers();
    const db = memory();
    const first = item(1),
      old = item(2),
      fresh = item(3, 1100);
    const src = source([[first, old]]);
    src.detailFromCurrentList = true;
    const page = await src.prepare();
    src.refresh = vi.fn(async () => ({ ...page, items: [fresh] }));
    const active = holdDetails(src);
    const control = new AbortController();
    const outcome = watchCrawl(src, db, control.signal, vi.fn(), {
      concurrency: 1,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect([...active.keys()]).toEqual([first.key]);
      expect(readSaved(db, old.key)?.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(src.refresh).not.toHaveBeenCalled();
      active.get(first.key)!();
      await flush();
      expect(readSaved(db, first.key)?.status).toBe("complete");
      expect(src.refresh).toHaveBeenCalledOnce();
      expect([...active.keys()]).toEqual([fresh.key]);
      expect(readSaved(db, old.key)?.status).toBe("pending");
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it.each(["complete", "pending", "failed", "unavailable"] as const)(
    "URL 已登记为 %s 时跳过悬停，保留原资料及未完成任务",
    async (status) => {
      const db = memory(),
        original = item(1),
        duplicate = { ...item(1, 2000), price: "200", ordersn: "changed" },
        src = source([[duplicate]]),
        active = holdDetails(src),
        control = new AbortController();
      db.observe(original, "old");
      if (status === "complete") db.save(original, detail(original));
      if (status === "failed") db.fail(original.key, "原失败原因");
      if (status === "unavailable") db.markUnavailable(original.key, "官方确认下架");
      const before = db.db.prepare("SELECT * FROM listings WHERE key=?").get(original.key);
      const outcome = watchCrawl(src, db, control.signal, vi.fn(), { concurrency: 2 }, undefined, {
        saved: 0,
        failed: status === "failed" ? 1 : 0,
        failedItems: status === "failed" ? [original] : [],
      }).catch((error: unknown) => error);
      try {
        await flush();
        expect(src.hover).not.toHaveBeenCalled();
        expect(readSaved(db, original.key)).toMatchObject({ status, listing: original });
        expect(db.captureLane(original.key)).toBe("old");
        if (status === "pending") {
          expect(src.detail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(original));
          active.get(original.key)!();
          await flush();
          expect(readSaved(db, original.key)?.status).toBe("complete");
        } else {
          expect(src.detail).not.toHaveBeenCalled();
          expect(db.db.prepare("SELECT * FROM listings WHERE key=?").get(original.key)).toEqual(
            before,
          );
        }
      } finally {
        control.abort(new Error("暂停"));
        active.forEach((release) => release());
        await outcome;
      }
    },
  );

  it("跨页重现的在途 URL 直接跳过，新 URL 仍核验并采集", async () => {
    const db = memory(),
      original = item(1),
      fresh = item(2),
      duplicate = { ...original, price: "200", ordersn: "changed" },
      src = source([[original], [duplicate, fresh]]),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 2 }).catch(
      (error: unknown) => error,
    );
    try {
      await flush();
      expect(vi.mocked(src.hover).mock.calls.map(([row]) => row.key)).toEqual([
        original.key,
        fresh.key,
      ]);
      expect([...active.keys()]).toEqual([original.key, fresh.key]);
      active.forEach((release) => release());
      await flush();
      expect(db.count()).toBe(2);
      expect(readSaved(db, original.key)?.listing).toMatchObject(original);
      expect(src.detail).toHaveBeenCalledTimes(2);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });
  it.each([false, true])(
    "首页按%s随机设置排期，每次完成后重抽且在等待期间不重抽",
    async (random) => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const draw = vi
        .spyOn(Math, "random")
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0.5)
        .mockReturnValue(0.99999);
      const src = source([[]]),
        control = new AbortController();
      const settings = { intervalSeconds: 10, random };
      const states: Partial<CrawlStatus>[] = [];
      let runError: unknown;
      const finished = crawl(src, memory(), control.signal, (state) => states.push(state), {
        watch: true,
        headRefresh: settings,
      }).catch((error: unknown) => {
        runError = error;
        return error;
      });
      try {
        await flush();
        expect(runError).toBeUndefined();
        expect(src.prepare).toHaveBeenCalledTimes(1);
        const first = random ? 1000 : 10_000;
        expect(
          states.filter((state) => state.headRefreshDelayMs !== undefined).at(-1)
            ?.headRefreshDelayMs,
        ).toBe(first);
        settings.intervalSeconds = 1; // 运行中的配置快照不随外部修改变化。
        await vi.advanceTimersByTimeAsync(first - 1);
        expect(src.prepare).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await flush();
        expect(src.prepare).toHaveBeenCalledTimes(2);
        const second = random ? 6000 : 10_000;
        expect(
          states.filter((state) => state.headRefreshDelayMs !== undefined).at(-1)
            ?.headRefreshDelayMs,
        ).toBe(second);
        await vi.advanceTimersByTimeAsync(second);
        await flush();
        expect(src.prepare).toHaveBeenCalledTimes(3);
        expect(draw).toHaveBeenCalledTimes(random ? 3 : 0);
      } finally {
        control.abort(new Error("结束测试"));
        await finished;
      }
    },
  );
  it("浏览器断连不把在途角色记为单品失败，部分资料留待补采且不推进断点", async () => {
    const db = memory(),
      fresh = [item(1), item(2), item(3), item(4), item(5)];
    const src = source([fresh]);
    const failure = Object.assign(new Error("Chrome 调试连接已断开，采集已暂停"), {
      name: "BrowserConnectionError",
      kind: "disconnected",
    });
    const blocked: Array<() => void> = [];
    src.hover = vi.fn(async (row) => {
      if (row.key === fresh[4].key) throw failure;
      return row;
    });
    src.detail = vi.fn(
      async (row) =>
        new Promise<RoleDetail>((_resolve, reject) =>
          blocked.push(() =>
            reject(
              new IncompleteCaptureError(
                "断连中断读取",
                { ...detail(row), petCapture: undefined },
                failure,
              ),
            ),
          ),
        ),
    );
    const control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (e: unknown) => e,
    );
    await flush();
    expect(blocked).toHaveLength(4);
    blocked.forEach((release) => release());
    expect(await outcome).toBe(failure);
    for (const row of fresh.slice(0, 4)) {
      expect(readSaved(db, row.key)).toMatchObject({ status: "pending" });
      expect(readSaved(db, row.key)?.detail).not.toBeNull();
    }
    expect(db.checkpoint()).toBeUndefined();
    expect(db.count()).toBe(0);
  });
  it("列表失败后收尾最多15秒，取消慢详情并保留部分资料及每件失败原因", async () => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = [item(1), item(2), item(3), item(4), item(5)];
    const src = source([fresh]);
    const blocked = new Map<string, (reason: Error) => void>();
    const error = Object.assign(new Error("page.waitForFunction: Timeout 45000ms exceeded."), {
      name: "TimeoutError",
    });
    src.hover = vi.fn(async (row) => {
      if (row.key === fresh[4].key) throw error;
      return row;
    });
    src.detail = vi.fn(
      async (row) =>
        new Promise<RoleDetail>((_resolve, reject) => {
          blocked.set(row.key, (reason) =>
            reject(
              new IncompleteCaptureError(
                "详情收尾中断",
                { ...detail(row), petCapture: undefined },
                reason,
              ),
            ),
          );
        }),
    );
    const cancel = vi.fn(async (reason: Error) => {
      blocked.forEach((reject) => reject(reason));
    });
    Object.assign(src, { cancelDetails: cancel });
    const control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (e: unknown) => e,
    );
    try {
      await flush();
      expect(blocked.size).toBe(4);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await outcome).toBe(error);
      expect(db.count()).toBe(0);
      for (const row of fresh.slice(0, 4)) {
        expect(readSaved(db, row.key)).toMatchObject({
          status: "failed",
          error: expect.stringContaining("收尾"),
        });
        expect(readSaved(db, row.key)?.detail).not.toBeNull();
      }
      expect(db.checkpoint()).toBeUndefined();
      const before = db.db.prepare("SELECT total_changes() n").get()!.n;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(db.db.prepare("SELECT total_changes() n").get()!.n).toBe(before);
    } finally {
      control.abort(new Error("cleanup"));
      blocked.forEach((reject) => reject(new Error("cleanup")));
      await outcome;
    }
  });
  it.each([false, true])("登录暂停时保留其它有效在途资料，版本变更=%s", async (changed) => {
    const db = memory(),
      bad = item(1),
      good = item(2),
      anchor = item(20);
    db.observe(anchor);
    const point = {
      key: anchor.key,
      time: anchor.orderTime,
      order: "selling_time DESC",
      page: 2,
      savedAt: "before",
    };
    db.save(anchor, detail(anchor), point);
    const src = source([[bad, good]]);
    let rejectBad!: (error: Error) => void;
    let finishGood!: () => void;
    src.detail = vi.fn(async (row) => {
      if (row.key === bad.key)
        await new Promise<void>((_resolve, reject) => {
          rejectBad = reject;
        });
      else
        await new Promise<void>((resolve) => {
          finishGood = resolve;
        });
      return detail(row);
    });
    const control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(src.detail).toHaveBeenCalledTimes(2);
    rejectBad(new CrawlAccessError("login"));
    await flush();
    if (changed) db.observe({ ...good, price: "200" });
    finishGood();
    const error = await outcome;
    expect(error).toMatchObject({ name: "CrawlAccessError", kind: "login" });
    expect(readSaved(db, bad.key)?.status).toBe("failed");
    expect(readSaved(db, good.key)?.status).toBe(changed ? "pending" : "complete");
    expect(db.checkpoint()).toEqual(point);
    expect(src.detail).toHaveBeenCalledTimes(2);
  });

  it("登录中断时已读部分资料留为待补齐，不成为完整商品，也不再派发", async () => {
    const db = memory(),
      bad = item(1),
      src = source([[bad]]);
    const partial = { ...detail(bad), tabs: [], petCapture: undefined };
    src.detail = vi
      .fn()
      .mockRejectedValue(
        new IncompleteCaptureError("读取中断：登录", partial, new CrawlAccessError("login")),
      );
    const error = await crawl(src, db, new AbortController().signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(IncompleteCaptureError);
    expect(readSaved(db, bad.key)?.status).toBe("failed");
    expect(readSaved(db, bad.key)?.detail?.petCapture).toBeUndefined();
    expect(db.count()).toBe(0);
    expect(src.detail).toHaveBeenCalledOnce();
  });

  it("持续扫描期间只在启动时核对旧完整资料，后续派发不再全库检查", async () => {
    const db = memory(),
      src = source([[item(1), item(2), item(3)]]),
      control = new AbortController();
    const legacy = vi.spyOn(db, "retryItems"),
      pending = vi.spyOn(db, "pendingItems");
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(db.count()).toBe(3);
    // beginRetry validates one dispatched key; unscoped full validation runs once.
    expect(legacy.mock.calls.filter(([keys]) => keys === undefined)).toHaveLength(1);
    expect(pending).toHaveBeenCalled();
    control.abort(new Error("暂停"));
    await outcome;
  });

  it("首个登录异常之后，另一在途任务的部分资料仍按当前版本保留", async () => {
    const db = memory(),
      first = item(1),
      second = item(2),
      src = source([[first, second]]);
    let finishSecond!: () => void;
    const partial = { ...detail(second), petCapture: undefined };
    src.detail = vi.fn(async (row) => {
      if (row.key === first.key) throw new CrawlAccessError("login");
      await new Promise<void>((resolve) => {
        finishSecond = resolve;
      });
      throw new IncompleteCaptureError(
        "部分资料：登录中断",
        partial,
        new CrawlAccessError("login"),
      );
    });
    const outcome = crawl(src, db, new AbortController().signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    await flush();
    finishSecond();
    await outcome;
    expect(readSaved(db, second.key)).toMatchObject({
      status: "pending",
      detail: { url: second.url },
    });
    expect(db.count()).toBe(0);
    expect(src.detail).toHaveBeenCalledTimes(2);
  });

  it("队列满时到点刷新，保留在途老任务，新增优先派发且两侧队列有界", async () => {
    vi.useFakeTimers();
    const db = memory(),
      known = item(10, 1000),
      fresh = Array.from({ length: 6 }, (_, index) => item(index + 1, 2000 - index)),
      old = Array.from({ length: 8 }, (_, index) => item(20 + index)),
      pages: Listing[][] = [[known], old],
      src = source(pages),
      active = holdDetails(src),
      control = new AbortController();
    db.observe(known);
    db.save(known, detail(known));
    let maximumPending = 0;
    const publish = vi.fn((_state: Partial<CrawlStatus>) => {
      maximumPending = Math.max(maximumPending, db.retryItems().length);
    });
    const outcome = crawl(src, db, control.signal, publish, {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    try {
      await flush();
      await flush();
      expect(active.size).toBe(4);
      expect(db.retryItems()).toHaveLength(8);
      pages[0] = fresh;
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(src.prepare).toHaveBeenCalledTimes(2);
      expect(fresh.slice(0, 4).every((row) => readSaved(db, row.key)?.status === "pending")).toBe(
        true,
      );
      expect(db.detail(fresh[4]!.key)).toBeNull();
      expect([...active.keys()]).toEqual(old.slice(0, 4).map((row) => row.key));
      for (let index = 0; index < 4; index++) {
        active.get(old[index]!.key)!();
        await flush();
        expect(active.has(fresh[index]!.key)).toBe(true);
        expect(old.slice(index + 1, 4).every((row) => active.has(row.key))).toBe(true);
        expect(old.slice(4).every((row) => !active.has(row.key))).toBe(true);
        expect(active.size).toBe(4);
      }
      active.get(fresh[0]!.key)!();
      active.get(fresh[1]!.key)!();
      await flush();
      expect(active.has(fresh[4]!.key)).toBe(true);
      expect(active.has(fresh[5]!.key)).toBe(true);
      expect([...active.keys()].every((key) => db.captureLane(key) === "new")).toBe(true);
      active.get(fresh[2]!.key)!();
      await flush();
      // 首轮已登记任务在新号排队清空后继续，原队列分类保留。
      expect(active.has(old[4]!.key)).toBe(true);
      expect(db.captureLane(old[4]!.key)).toBe("old");
      expect(readSaved(db, old[4]!.key)?.status).toBe("pending");
      expect(active.size).toBe(4);
      expect(maximumPending).toBe(12);
      expect(
        publish.mock.calls.every(
          ([state]) =>
            (state.newQueued ?? 0) <= 4 &&
            (state.oldQueued ?? 0) <= 4 &&
            (state.newRunning ?? 0) + (state.oldRunning ?? 0) <= 4,
        ),
      ).toBe(true);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });
  it("官网确证不存在的详情在持续采集中只跳过一次，重现不再派发且其它商品继续保存", async () => {
    const db = memory(),
      gone = item(1),
      good = item(2),
      src = source([[gone, good]]),
      control = new AbortController(),
      publish = vi.fn();
    src.detail = vi.fn(async (row) => {
      if (row.key === gone.key) throw new ListingUnavailableError("目标详情返回 HTTP 404");
      return detail(row);
    });
    const outcome = crawl(src, db, control.signal, publish, {
      watch: true,
      headIntervalMs: 1000,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(readSaved(db, gone.key)).toMatchObject({ status: "unavailable" });
      expect(readSaved(db, good.key)).toMatchObject({ status: "complete" });
      expect(db.retryItems()).toEqual([]);
      expect(db.observe(gone)).toBe(true);
      await flush();
      expect(vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === gone.key)).toHaveLength(
        1,
      );
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          skipped: 1,
          detailProgress: expect.stringContaining("无法补齐"),
        }),
      );
      expect(publish.mock.calls.every(([state]) => !state.failed)).toBe(true);
      expect(db.checkpoint()?.key).not.toBe(gone.key);
    } finally {
      control.abort(new Error("验证停止"));
      await outcome;
    }
  });
  it("旧库目标不限制采集，外部中止后不继续保存在途详情", async () => {
    const db = memory(),
      src = source([Array.from({ length: 6 }, (_, i) => item(i + 1))]),
      active = holdDetails(src),
      control = new AbortController();
    db.db.exec(
      "ALTER TABLE crawl_state ADD COLUMN role_limit INTEGER; INSERT INTO crawl_state(id,role_limit) VALUES(1,1)",
    );
    const outcome = crawl(
      src,
      db,
      control.signal,
      (status) => {
        if (status.saved === 3) control.abort(new Error("外部验证任务停止采集"));
      },
      { watch: true, concurrency: 4 },
    ).catch((error: unknown) => error);
    await flush();
    expect(active.size).toBe(4);
    [...active.values()].forEach((release) => release());
    await flush();
    try {
      expect(db.count()).toBe(3);
    } finally {
      control.abort(new Error("结束测试"));
      active.forEach((release) => release());
      await outcome;
    }
  });
  it("详情较慢时限制排队量，不把后续整页持续堆进未完成记录", async () => {
    const db = memory(),
      fresh = Array.from({ length: 8 }, (_, i) => item(i + 1)),
      old = Array.from({ length: 12 }, (_, i) => item(i + 20)),
      src = source([fresh, old]),
      active = holdDetails(src),
      control = new AbortController();
    let maximumPending = 0;
    const outcome = crawl(
      src,
      db,
      control.signal,
      () => {
        maximumPending = Math.max(maximumPending, db.retryItems().length);
      },
      { watch: true, concurrency: 4 },
    ).catch((error: unknown) => error);
    try {
      await flush();
      expect(active.size).toBe(4);
      expect(db.retryItems().length).toBeLessThanOrEqual(8);
      for (let round = 0; round < 20 && db.count() < 20; round++) {
        [...active.values()].forEach((release) => release());
        await flush();
      }
      expect(db.count()).toBe(20);
      expect(maximumPending).toBeLessThanOrEqual(8);
      expect(src.detail).toHaveBeenCalledTimes(20);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });
  it("续采先用全部10个名额混合补齐已保存详情，再开始列表发现", async () => {
    const db = memory(),
      old = Array.from({ length: 12 }, (_, i) => item(i + 20)),
      fresh = item(1),
      src = source([[fresh]]),
      control = new AbortController(),
      publish = vi.fn();
    old.forEach((row, i) => db.observe(row, i % 2 ? "new" : "old"));
    const active = holdDetails(src);
    const outcome = crawl(src, db, control.signal, publish, { watch: true, concurrency: 10 }).catch(
      (error: unknown) => error,
    );
    try {
      await flush();
      expect(active.size).toBe(10);
      expect([...active.keys()].filter((key) => db.captureLane(key) === "new")).toHaveLength(5);
      expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(5);
      expect(src.prepare).not.toHaveBeenCalled();
      expect(src.hover).not.toHaveBeenCalled();
      [...active.values()].forEach((release) => release());
      await flush();
      expect(active.size).toBe(2);
      expect(db.count()).toBe(10);
      expect([...active.keys()].filter((key) => db.captureLane(key) === "new")).toHaveLength(1);
      expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(1);
      expect(src.prepare).not.toHaveBeenCalled();
      [...active.values()].forEach((release) => release());
      await flush();
      expect(db.count()).toBe(12);
      expect(src.prepare).toHaveBeenCalledOnce();
      expect([...active.keys()]).toEqual([fresh.key]);
      active.get(fresh.key)!();
      await flush();
      expect(db.count()).toBe(13);
      const saved = publish.mock.calls.flatMap(([state]) =>
        typeof state.saved === "number" ? [state.saved] : [],
      );
      expect(saved.at(-1)).toBe(13);
      expect(saved).toEqual([...saved].sort((a, b) => a - b));
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it.each([false, true])(
    "优先补采失败本轮隔离，排序回退：%s，同版本不清除失败或占用名额",
    async (unordered) => {
      const db = memory(),
        bad = item(20),
        good = item(21),
        fresh = item(1),
        src = source([[fresh, bad]]),
        control = new AbortController(),
        publish = vi.fn();
      db.observe(bad, "old");
      db.observe(good, "old");
      let attemptsBeforeDiscovery: unknown;
      const prepare = src.prepare;
      src.prepare = vi.fn(async (order) => {
        attemptsBeforeDiscovery = db.db
          .prepare("SELECT attempt_count FROM listings WHERE key=?")
          .get(bad.key)?.attempt_count;
        if (unordered && order === "selling_time DESC") throw new SellingOrderUnavailableError();
        const result = await prepare(order);
        return { ...result, order: unordered ? "expire_time DESC" : result.order };
      });
      if (unordered)
        src.page = vi.fn(async () => ({
          page: 1,
          totalPages: 1,
          order: "expire_time DESC",
          items: [fresh, bad],
        }));
      src.detail = vi.fn(async (row) => {
        if (row.key === bad.key)
          throw Object.assign(new Error("资料缺项"), { name: "IncompleteDetailError" });
        return detail(row);
      });
      const outcome = crawl(src, db, control.signal, publish, {
        watch: true,
        concurrency: 10,
      }).catch((error: unknown) => error);
      try {
        await flush();
        expect(
          vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === bad.key),
        ).toHaveLength(1);
        expect(readSaved(db, bad.key)).toMatchObject({ status: "failed", error: "资料缺项" });
        expect(db.count()).toBe(2);
        expect(
          db.db.prepare("SELECT attempt_count FROM listings WHERE key=?").get(bad.key)
            ?.attempt_count,
        ).toBe(attemptsBeforeDiscovery);
        expect(publish).toHaveBeenCalledWith(expect.objectContaining({ saved: 2, failed: 1 }));
        const patches = publish.mock.calls.map(([patch]) => patch as Partial<CrawlStatus>);
        const failedAt = patches.findIndex((patch) => patch.lastItemError?.includes(bad.key));
        expect(patches[failedAt]).toMatchObject({ current: bad.name });
        const discovery = patches.slice(failedAt + 1).find((patch) => patch.phase === "collecting");
        expect(discovery).toHaveProperty("detailProgress", undefined);
        expect(discovery).toHaveProperty("current", undefined);
        expect(db.checkpoint()?.key).not.toBe(good.key);
      } finally {
        control.abort(new Error("暂停"));
        await outcome;
      }
    },
  );

  it("优先补采中暂停会等在途结束，不开始发现或推进原断点", async () => {
    const db = memory(),
      saved = item(30),
      old = [item(20), item(21), item(22)],
      src = source([[item(1)]]),
      control = new AbortController();
    db.observe(saved);
    const point = {
      key: saved.key,
      time: saved.orderTime,
      order: "selling_time DESC",
      page: 3,
      savedAt: "2026-10-23T00:00:00.000Z",
    };
    db.save(saved, detail(saved), point);
    old.forEach((row) => db.observe(row));
    const active = holdDetails(src);
    let settled = false;
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 2 })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await flush();
      expect(active.size).toBe(2);
      control.abort(new Error("暂停"));
      await flush();
      expect(settled).toBe(false);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
    expect(src.prepare).not.toHaveBeenCalled();
    expect(src.detail).toHaveBeenCalledTimes(2);
    expect(db.count()).toBe(1);
    expect(db.checkpoint()).toEqual(point);
    expect(db.retryItems()).toHaveLength(3);
  });

  it("到期排序允许范围内上架时间混排，已登记商品去重", async () => {
    vi.useFakeTimers();
    const db = memory(),
      saved = item(20),
      older = item(1, 80),
      newer = item(2, 2000);
    db.observe(saved);
    db.save(saved, detail(saved), {
      key: saved.key,
      time: saved.orderTime,
      order: "selling_time DESC",
      page: 2,
      savedAt: "2026-10-23T00:00:00.000Z",
    });
    db.markBackfillComplete();
    const pages = [[older], [saved, newer]].map((rows, index) => ({
      page: index + 1,
      totalPages: 2,
      order: "expire_time DESC",
      items: rows.map((row) => ({ ...row, orderTime: null })),
    }));
    const src = source([]);
    src.prepare = vi.fn(async (order) => {
      if (order === "selling_time DESC") throw new SellingOrderUnavailableError();
      return pages[0];
    });
    src.page = vi.fn(async (number) => pages[number - 1]!);
    const publish = vi.fn();
    const control = new AbortController();
    const outcome = crawl(src, db, control.signal, publish, {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    await flush();
    expect(src.prepare).toHaveBeenNthCalledWith(1, "selling_time DESC");
    expect(src.prepare).toHaveBeenLastCalledWith("expire_time DESC");
    expect(src.page).not.toHaveBeenCalledWith(1);
    expect(src.page).toHaveBeenCalledWith(2);
    expect(src.detail).toHaveBeenCalledTimes(2);
    expect(db.count()).toBe(3);
    expect(readSaved(db, saved.key)?.status).toBe("complete");
    expect(db.headCheckpoint()).toEqual({
      time: newer.sellingTime,
      keys: [newer.key],
      mode: "latest-only",
    });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ strategy: expect.stringContaining("上架10分钟") }),
    );
    const added = item(3, 1);
    pages[1].items.push({ ...added, orderTime: null });
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(src.prepare).toHaveBeenCalledTimes(3);
    expect(db.hasListing(added.key)).toBe(true);
    expect(db.count()).toBe(4);
    control.abort(new Error("暂停"));
    expect(await outcome).toMatchObject({ message: "暂停" });
  });

  it.each([3, 4, 6, 8, 10])(
    "无上架排序时 %s 并发（默认1）新号排队优先，排队清空后老号补满空位",
    async (concurrency) => {
      vi.useFakeTimers();
      const db = memory(),
        pool = concurrency ?? 1,
        fresh = Array.from({ length: pool + 2 }, (_, i) => item(i + 1)),
        old = Array.from({ length: pool }, (_, i) => item(i + 20));
      const src = source([fresh, old]);
      const read = (page: number): ListingPage => ({
        page,
        totalPages: 2,
        order: "expire_time DESC",
        items: page === 1 ? fresh : old,
      });
      src.prepare = vi.fn(async (order) => {
        if (order === "selling_time DESC") throw new SellingOrderUnavailableError();
        // 启动补采结束后登记老号，验证稳态新号优先而非启动补采排序。
        old.forEach((row) => db.observe(row, "old"));
        return read(1);
      });
      src.page = vi.fn(async (number) => read(number));
      const active = holdDetails(src),
        control = new AbortController(),
        publish = vi.fn();
      const outcome = crawl(src, db, control.signal, publish, {
        watch: true,
        concurrency,
        headIntervalMs: 100,
      }).catch((error: unknown) => error);
      try {
        await flush();
        expect(active.size).toBe(pool);
        expect([...active.keys()].every((key) => db.captureLane(key) === "new")).toBe(true);
        const added = item(0, 2000);
        fresh.unshift(added);
        await vi.advanceTimersByTimeAsync(100);
        await flush();
        expect(db.hasListing(added.key)).toBe(true);
        expect(src.detail).toHaveBeenCalledTimes(pool);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({
            captureStrategy: "new-first",
            newRunning: pool,
            oldRunning: 0,
          }),
        );
        [...active.values()].forEach((release) => release());
        await flush();
        expect(active.size).toBe(pool);
        const remainingNew = [...active.keys()].filter((key) => db.captureLane(key) === "new");
        expect(remainingNew).toHaveLength(3);
        expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(
          pool - 3,
        );
        expect(db.hasListing(added.key)).toBe(true);
        active.get(remainingNew[0]!)!();
        await flush();
        expect(active.has(added.key)).toBe(true);
        active.get(remainingNew[1]!)!();
        await flush();
        expect(active.size).toBe(pool);
        expect([...active.keys()].filter((key) => db.captureLane(key) === "new")).toHaveLength(1);
        expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(
          pool - 1,
        );
        active.get(added.key)!();
        await flush();
        expect([...active.keys()].sort()).toEqual(old.map((row) => row.key).sort());
        expect(db.count()).toBe(pool + 3);
      } finally {
        control.abort(new Error("暂停"));
        active.forEach((release) => release());
        await outcome;
      }
    },
  );

  it.each(["网站登录已失效", "网站要求安全验证", "网站繁忙"])(
    "%s 时保留错误，不切换采集方式继续访问",
    async (message) => {
      const db = memory(),
        src = source([]);
      src.prepare = vi.fn().mockRejectedValue(new Error(message));
      await expect(
        crawl(src, db, new AbortController().signal, vi.fn(), { watch: true, concurrency: 4 }),
      ).rejects.toThrow(message);
      expect(src.prepare).toHaveBeenCalledTimes(1);
      expect(src.detail).not.toHaveBeenCalled();
    },
  );

  it("新号排队时全部四个名额给新号，排队清空后不等在途清空就由老号补满", async () => {
    const db = memory(),
      fresh = [item(1), item(2), item(3), item(4), item(5)],
      old = [item(20), item(21), item(22), item(23)];
    const src = source([fresh]),
      active = holdDetails(src),
      control = new AbortController(),
      publish = vi.fn();
    const prepare = src.prepare;
    src.prepare = vi.fn(async (order) => {
      old.forEach((row) => db.observe(row, "old"));
      return prepare(order);
    });
    const outcome = crawl(src, db, control.signal, publish, { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    try {
      await flush();
      expect(active.size).toBe(4);
      expect([...active.keys()].every((key) => db.captureLane(key) === "new")).toBe(true);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ captureStrategy: "new-first", newRunning: 4, oldRunning: 0 }),
      );
      [...active.values()].forEach((release) => release());
      await flush();
      expect(active.has(fresh[4]!.key)).toBe(true);
      expect(active.size).toBe(4);
      expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(3);
      expect(src.detail).toHaveBeenCalledTimes(8);
      expect(db.retryItems().filter((row) => db.captureLane(row.key) === "old")).toHaveLength(4);
      active.get(fresh[4]!.key)!();
      await flush();
      expect([...active.keys()].sort()).toEqual(old.map((row) => row.key).sort());
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it("新号在途时头扫和有界历史发现继续，新号排队优先占用下一个空位", async () => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = [item(1), item(2), item(3), item(4)],
      old = [item(20), item(21)];
    const pages = [fresh, old],
      src = source(pages),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(active.size).toBe(4);
      expect(src.page).toHaveBeenCalledWith(2);
      expect(db.detail(old[0]!.key)).not.toBeNull();
      const added = item(0, 1001);
      pages[0] = [added, ...fresh];
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(src.prepare).toHaveBeenCalledTimes(2);
      expect(src.prepare).toHaveBeenLastCalledWith("selling_time DESC");
      expect(db.retryItems().some((row) => row.key === added.key)).toBe(true);
      expect(src.detail).toHaveBeenCalledTimes(4);
      active.get(fresh[0]!.key)!();
      await flush();
      expect(active.has(added.key)).toBe(true);
      expect(active.size).toBe(4);
      expect([...active.keys()].every((key) => db.captureLane(key) === "new")).toBe(true);
      active.get(fresh[1]!.key)!();
      await flush();
      expect([...active.keys()].filter((key) => db.captureLane(key) === "old")).toHaveLength(1);
      expect(active.has(added.key)).toBe(true);
      expect(active.size).toBe(4);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it("顺扫覆盖同秒及旧水位之后的商品，全轮登记后记录首页水位", async () => {
    const db = memory(),
      known = item(1, 100),
      sameSecond = item(2, 100),
      newer = item(3, 101),
      older = item(4, 99);
    db.setHeadCheckpoint({ time: known.sellingTime!, keys: [known.key] });
    db.markBackfillComplete();
    const src = source([[newer, known], [sameSecond], [older]]),
      active = holdDetails(src),
      control = new AbortController();
    const setPoint = vi.spyOn(db, "setHeadCheckpoint").mockImplementation((point) => {
      expect(db.retryItems().map((row) => row.key)).toEqual(
        expect.arrayContaining([newer.key, known.key, sameSecond.key]),
      );
      expect(point).toEqual({ time: newer.sellingTime, keys: [newer.key], mode: "latest-only" });
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(src.page).toHaveBeenCalledWith(2);
    expect(src.page).toHaveBeenCalledWith(3);
    expect(setPoint).toHaveBeenCalledTimes(1);
    expect(readSaved(db, older.key)?.status).toBe("pending");
    control.abort(new Error("暂停"));
    active.forEach((release) => release());
    await outcome;
  });

  it("已补齐的旧库也从首页顺扫，不再在旧 selling 断点截止", async () => {
    const db = memory(),
      old = item(20, 80),
      sameSecond = item(21, 80),
      first = item(1, 100),
      between = item(2, 90),
      older = item(22, 79);
    db.observe(old);
    const point = {
      key: old.key,
      time: old.sellingTime,
      order: "selling_time DESC",
      page: 3,
      savedAt: "2026-10-23T00:00:00.000Z",
    };
    db.save(old, detail(old), point);
    db.markBackfillComplete();
    const src = source([[first], [between], [old, sameSecond, older]]),
      active = holdDetails(src),
      control = new AbortController(),
      setPoint = vi.spyOn(db, "setHeadCheckpoint");
    setPoint.mockImplementation((head) => {
      expect(db.retryItems().map((row) => row.key)).toEqual(
        expect.arrayContaining([first.key, between.key, sameSecond.key]),
      );
      expect(head).toEqual({ time: first.sellingTime, keys: [first.key], mode: "latest-only" });
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(src.page).toHaveBeenCalledWith(3);
    expect(readSaved(db, older.key)?.status).toBe("pending");
    expect(db.captureLane(between.key)).toBe("new");
    expect(setPoint).toHaveBeenCalledTimes(1);
    expect(db.checkpoint()).toEqual(point);
    control.abort(new Error("暂停"));
    active.forEach((release) => release());
    await outcome;
  });

  it.each(["expire_time DESC", undefined])(
    "旧库无可靠 selling 边界（%s）时先扫到尾，再建立头水位",
    async (order) => {
      const db = memory(),
        first = item(1, 100),
        older = item(2, 90);
      if (order) {
        const old = item(20, 80);
        db.observe(old);
        db.save(old, detail(old), {
          key: old.key,
          time: old.sellingTime,
          order,
          page: 2,
          savedAt: "2026-10-23T00:00:00.000Z",
        });
      }
      db.markBackfillComplete();
      const src = source([[first], [older]]),
        active = holdDetails(src),
        control = new AbortController();
      const outcome = crawl(src, db, control.signal, vi.fn(), {
        watch: true,
        concurrency: 4,
      }).catch((error: unknown) => error);
      await flush();
      expect(src.page).toHaveBeenCalledWith(2);
      expect(db.captureLane(older.key)).toBe("new");
      expect(db.headCheckpoint()).toEqual({
        time: first.sellingTime,
        keys: [first.key],
        mode: "latest-only",
      });
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    },
  );

  it("新号成功不改旧断点，也不把仍有历史在途的任务标为补齐", async () => {
    const db = memory(),
      saved = item(20, 80),
      old = item(21, 79),
      fresh = item(1, 100);
    db.observe(saved);
    const point = {
      key: saved.key,
      time: saved.orderTime,
      order: "selling_time DESC",
      page: 2,
      savedAt: "2026-10-23T00:00:00.000Z",
    };
    db.save(saved, detail(saved), point);
    const src = source([[fresh], [saved, old]]),
      control = new AbortController();
    let releaseOld = () => {};
    src.detail = vi.fn(async (row) => {
      if (row.key === old.key) await new Promise<void>((resolve) => (releaseOld = resolve));
      return detail(row);
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(readSaved(db, fresh.key)?.status).toBe("complete");
    expect(db.checkpoint()).toEqual(point);
    expect(db.backfillComplete()).toBe(false);
    expect(src.onShelf).not.toHaveBeenCalled();
    control.abort(new Error("暂停"));
    releaseOld();
    await outcome;
  });

  it("旧号完整性失败本轮不反复重试，仍按时发现新号", async () => {
    vi.useFakeTimers();
    const db = memory(),
      old = item(20),
      fresh = item(1),
      pages = [[fresh]],
      src = source(pages),
      control = new AbortController();
    db.observe(old, "old");
    src.detail = vi.fn(async (row) => {
      if (row.key === old.key)
        throw Object.assign(new Error("资料缺项"), { name: "IncompleteDetailError" });
      return detail(row);
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    await flush();
    const added = item(0, 1001);
    pages[0] = [added, fresh];
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(readSaved(db, added.key)?.status).toBe("complete");
    expect(vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === old.key)).toHaveLength(1);
    expect(readSaved(db, old.key)?.status).toBe("failed");
    expect(db.backfillComplete()).toBe(false);
    control.abort(new Error("暂停"));
    await outcome;
  });

  it.each(["同URL导航中断", "导航网络变化"])(
    "单件%s耗尽仅隔离该角色，其他完整详情仍保存并继续发现新号",
    async (kind) => {
      vi.useFakeTimers();
      const db = memory(),
        fresh = [item(1), item(2), item(3)],
        pages = [fresh],
        src = source(pages),
        control = new AbortController();
      const broken = fresh[1];
      const read = vi.fn(async () => {
        throw new Error(
          kind === "导航网络变化"
            ? `page.goto: net::ERR_NETWORK_CHANGED at ${broken.url}`
            : `page.goto: Navigation to "${broken.url}" is interrupted by another navigation to "${broken.url}"`,
        );
      });
      src.detail = vi.fn(async (row) =>
        row.key === broken.key
          ? collectCompleteCapture(read, control.signal, vi.fn())
          : detail(row),
      );
      const outcome = crawl(src, db, control.signal, vi.fn(), {
        watch: true,
        concurrency: 4,
        headIntervalMs: 100,
      }).catch((error: unknown) => error);
      await flush();
      expect(read).toHaveBeenCalledTimes(3);
      expect(readSaved(db, broken.key)?.status).toBe("failed");
      expect(db.count()).toBe(2);
      const added = item(0, 1001);
      pages[0] = [added, ...fresh];
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(readSaved(db, added.key)?.status).toBe("complete");
      expect(read).toHaveBeenCalledTimes(3);
      control.abort(new Error("暂停"));
      await outcome;
    },
  );
  it("单件缺项只处理一次并保留快照，其他商品及后续新号继续入库", async () => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = [item(1), item(2), item(3)],
      pages = [fresh],
      src = source(pages),
      control = new AbortController();
    const broken = fresh[1],
      partial = detail(broken);
    partial.tabs = [
      {
        name: "人物/修炼",
        text: "已完整读取的原文",
        fields: [],
        tables: [],
        elements: [],
        tooltips: [],
      },
    ];
    const read = vi.fn().mockResolvedValue(partial);
    src.detail = vi.fn(async (row) =>
      row.key === broken.key ? collectCompleteCapture(read, control.signal, vi.fn()) : detail(row),
    );
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    await flush();
    expect(read).toHaveBeenCalledOnce();
    expect(readSaved(db, broken.key)?.status).toBe("failed");
    expect(readSaved(db, broken.key)?.detail?.tabs[0].text).toBe("已完整读取的原文");
    expect(db.count()).toBe(2);
    const added = item(0, 1001);
    pages[0] = [added, ...fresh];
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(readSaved(db, added.key)?.status).toBe("complete");
    expect(read).toHaveBeenCalledOnce();
    control.abort(new Error("暂停"));
    await outcome;
  });

  it("新号待采池已满时有界等待，释放名额后继续头扫", async () => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = Array.from({ length: 8 }, (_, index) => item(index + 1)),
      old = Array.from({ length: 7 }, (_, index) => item(20 + index)),
      pages = [fresh, old, [item(40)]],
      src = source(pages),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(active.size).toBe(4);
      expect(db.retryItems()).toHaveLength(8);
      expect(src.page).not.toHaveBeenCalledWith(2);
      pages[0] = [item(0, 1001), ...fresh];
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(src.prepare).toHaveBeenCalledTimes(2);
      expect(db.detail("1:0")).toBeNull();
      // 首页已刷新；新号队列仍有界，释放名额后登记刚出现的角色。
      active.values().next().value!();
      await flush();
      expect(src.prepare).toHaveBeenCalledTimes(2);
      expect(db.detail("1:0")).not.toBeNull();
      // 在途4个＋新号排队最多4个＋首轮保留队列最多4个。
      expect(db.retryItems().length).toBeLessThanOrEqual(12);
      for (let round = 0; round < 8 && db.count() < 17; round++) {
        active.forEach((release) => release());
        await flush();
      }
      expect(db.count()).toBe(17);
      expect(src.page).toHaveBeenCalledWith(2);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  // 失败方式：正常整页上新使历史页后移，却被跨首页刷新保留的签名误判成重复页。
  it.each([false, true])("首页整页上新后历史重叠去重继续（同秒跨页=%s）", async (sameSecond) => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = [1, 2, 3, 4].map((id) => item(id, sameSecond ? 1000 : undefined)),
      old = [item(20), item(21), item(22), item(23)],
      tail = item(40),
      pages = [fresh, old, [tail]],
      src = source(pages),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(src.page).toHaveBeenCalledWith(2);
      expect(src.page).toHaveBeenCalledWith(3);
      // 给首轮登记尾部留出一个名额；详情仍可在途，刷新不必等待详情全部完成。
      active.get(fresh[0]!.key)!();
      await flush();
      const added = sameSecond
        ? [100, 101, 102, 103].map((id) => item(id, 1000))
        : [item(0, 1004), item(100, 1003), item(101, 1002), item(102, 1001)];
      if (sameSecond) pages.splice(1, 0, added);
      else pages.unshift(added);
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(src.prepare).toHaveBeenCalledTimes(2);
      expect(added.every((row) => readSaved(db, row.key)?.status === "pending")).toBe(true);
      // 同秒商品也按顺序覆盖；整轮未扫完，不提前推进首页水位。
      if (sameSecond) expect(db.headCheckpoint()?.keys).toHaveLength(4);
      active.forEach((release) => release());
      await flush();
      expect([...active.keys()].sort()).toEqual(added.map((row) => row.key).sort());
      added.slice(0, 2).forEach((row) => active.get(row.key)!());
      await flush();
      expect(added.slice(2).every((row) => active.has(row.key))).toBe(true);
      expect(src.page).toHaveBeenCalledWith(3);
      expect(src.page).toHaveBeenCalledWith(4);
      expect(db.detail(tail.key)).not.toBeNull();
      if (sameSecond) expect(db.headCheckpoint()?.keys).toHaveLength(8);
      for (let round = 0; round < 8 && db.count() < 13; round++) {
        active.forEach((release) => release());
        await flush();
      }
      expect(db.count()).toBe(13);
      expect(src.detail).toHaveBeenCalledTimes(13);
      expect(src.hover).toHaveBeenCalledTimes(13);
      expect(
        vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === old[0]!.key),
      ).toHaveLength(1);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it("重复历史页强制重读后恢复，补采真实商品且不重复打开完整详情", async () => {
    vi.useFakeTimers();
    const db = memory(),
      old = item(20),
      missing = item(30),
      tail = item(40),
      src = source([[item(1)], [old], [missing], [tail]]),
      readPage = src.page,
      control = new AbortController();
    src.page = vi.fn(async (number, refresh) => {
      const page = await readPage(number, refresh);
      return number === 3 && !refresh ? { ...page, items: [old] } : page;
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(src.page).toHaveBeenCalledWith(3, true);
      expect(src.page).toHaveBeenCalledWith(4);
      expect(db.pageReviews()).toEqual([]);
      expect(db.count()).toBe(4);
      expect(db.backfillComplete()).toBe(true);
      expect(vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === old.key)).toHaveLength(
        1,
      );
      expect(readSaved(db, missing.key)?.status).toBe("complete");
    } finally {
      control.abort(new Error("暂停"));
      expect(await outcome).toMatchObject({ message: "暂停" });
    }
  });

  it.each(["selling_time DESC", "expire_time DESC"])(
    "%s 的重复页刷新后仍相同则继续后页，本轮不回跳补查并保留待复核",
    async (order) => {
      vi.useFakeTimers();
      const db = memory(),
        old = item(20),
        tail = item(40),
        src = source([[item(1)], [old], [old], [tail]]),
        readPage = src.page,
        publish = vi.fn(),
        control = new AbortController();
      src.prepare = vi.fn(async (requested) => {
        if (order === "expire_time DESC" && requested === "selling_time DESC")
          throw new SellingOrderUnavailableError();
        return { ...(await readPage(1)), order };
      });
      src.page = vi.fn(async (number, refresh) => ({
        ...(await readPage(number, refresh)),
        order,
      }));
      const outcome = crawl(src, db, control.signal, publish, {
        watch: true,
        concurrency: 4,
      }).catch((error: unknown) => error);
      try {
        await flush();
        expect(src.page).toHaveBeenCalledWith(4);
        expect(vi.mocked(src.page).mock.calls.filter(([number]) => number === 3)).toHaveLength(2);
        expect(db.pageReviews()).toEqual([
          expect.objectContaining({ order, page: 3, signature: old.key }),
        ]);
        expect(readSaved(db, tail.key)?.status).toBe("complete");
        expect(db.count()).toBe(3);
        expect(db.checkpoint()?.page ?? 0).toBeLessThan(3);
        expect(db.backfillComplete()).toBe(false);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({ pageReviews: [expect.objectContaining({ page: 3 })] }),
        );
        const calls = vi.mocked(src.page).mock.calls.length;
        await flush();
        expect(src.page).toHaveBeenCalledTimes(calls);
      } finally {
        control.abort(new Error("暂停"));
        expect(await outcome).toMatchObject({ message: "暂停" });
      }
    },
  );

  it("重复页下一轮顺扫恢复后补采缺失商品并清除待复核，不倒退成功断点", async () => {
    vi.useFakeTimers();
    const db = memory(),
      old = item(20),
      missing = item(30),
      tail = item(40),
      src = source([[item(1)], [old], [missing], [tail]]),
      readPage = src.page,
      control = new AbortController();
    let refreshes = 0;
    src.page = vi.fn(async (number, refresh) => {
      const page = await readPage(number, refresh);
      if (number === 3 && (!refresh ? refreshes === 0 : ++refreshes === 1))
        return { ...page, items: [old] };
      return page;
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(refreshes).toBe(1);
      expect(db.pageReviews()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await flush();
      expect(db.pageReviews()).toEqual([]);
      expect(db.count()).toBe(4);
      expect(readSaved(db, missing.key)?.status).toBe("complete");
      expect(db.checkpoint()?.page ?? 0).toBeLessThanOrEqual(4);
      expect(db.backfillComplete()).toBe(true);
    } finally {
      control.abort(new Error("暂停"));
      expect(await outcome).toMatchObject({ message: "暂停" });
    }
  });

  it.each([
    ["首次刷新", 1, false],
    ["首次刷新", 1, true],
    ["下轮复核", 2, false],
    ["下轮复核", 2, true],
  ] as const)(
    "重复页%s第 %i 次强制读取发现总页数增加时继续采集尾页，重复解除=%s",
    async (_where, at, recovered) => {
      vi.useFakeTimers();
      const db = memory(),
        old = item(20),
        missing = item(30),
        tail = item(40),
        src = source([[item(1)], [old], [missing], [tail]]),
        readPage = src.page,
        control = new AbortController();
      let refreshes = 0,
        totalPages = 3;
      src.prepare = vi.fn(async () => ({ ...(await readPage(1)), totalPages }));
      src.page = vi.fn(async (number, refresh) => {
        if (number === 3 && refresh && ++refreshes >= at) totalPages = 4;
        const page = { ...(await readPage(number, refresh)), totalPages };
        if (number === 3 && (!recovered || refreshes < at)) return { ...page, items: [old] };
        return page;
      });
      const outcome = crawl(src, db, control.signal, vi.fn(), {
        watch: true,
        concurrency: 4,
      }).catch((error: unknown) => error);
      try {
        await flush();
        if (at === 2) {
          expect(src.page).not.toHaveBeenCalledWith(4);
          await vi.advanceTimersByTimeAsync(60_000);
          await flush();
        }
        expect(src.page).toHaveBeenCalledWith(4);
        expect(readSaved(db, tail.key)?.status).toBe("complete");
        expect(db.pageReviews()).toHaveLength(recovered ? 0 : 1);
        expect(db.backfillComplete()).toBe(recovered);
      } finally {
        control.abort(new Error("暂停"));
        expect(await outcome).toMatchObject({ message: "暂停" });
      }
    },
  );

  it("持续采集总页数缩小时保留范围外待复核，不越界读取或误标补齐", async () => {
    vi.useFakeTimers();
    const db = memory(),
      src = source([[item(1)], [item(20)], [item(30)]]),
      control = new AbortController();
    db.deferPageReview("selling_time DESC", 4, item(30).key);
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(src.page).not.toHaveBeenCalledWith(4);
      expect(src.page).not.toHaveBeenCalledWith(4, true);
      expect(db.pageReviews()).toEqual([expect.objectContaining({ page: 4 })]);
      expect(db.backfillComplete()).toBe(false);
      expect(db.count()).toBe(3);
    } finally {
      control.abort(new Error("暂停"));
      expect(await outcome).toMatchObject({ message: "暂停" });
    }
  });

  it("跳过重复页不会中止已在途的完整详情", async () => {
    vi.useFakeTimers();
    const db = memory(),
      fresh = item(1),
      old = item(20),
      tail = item(40),
      src = source([[fresh], [old], [old], [tail]]),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(db.pageReviews()).toEqual([expect.objectContaining({ page: 3 })]);
      expect([...active.keys()].sort()).toEqual([fresh.key, old.key, tail.key].sort());
      active.forEach((release) => release());
      await flush();
      expect(db.count()).toBe(3);
      expect(db.retryItems()).toEqual([]);
      expect(db.backfillComplete()).toBe(false);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      expect(await outcome).toMatchObject({ message: "暂停" });
    }
  });

  // 失败方式：旧复核队列在刷新后触发远距离回跳，或刷新清掉尚未核验的记录。
  it.each(["selling_time DESC", "expire_time DESC"])(
    "%s 短间隔在当前翻页动作后刷新，未检查的复核页保留且不推进边界",
    async (order) => {
      vi.useFakeTimers();
      const db = memory(),
        old = item(20),
        tail = item(40),
        src = source([[item(1), item(2)], [old], [old], [tail], [tail]]),
        readPage = src.page,
        control = new AbortController();
      src.prepare = vi.fn(async (requested) => {
        if (order === "expire_time DESC" && requested === "selling_time DESC")
          throw new SellingOrderUnavailableError();
        return { ...(await readPage(1)), order };
      });
      src.page = vi.fn(async (number, refresh) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 110));
        return { ...(await readPage(number, refresh)), order };
      });
      db.deferPageReview(order, 3, old.key);
      db.deferPageReview(order, 5, tail.key);
      let failure: unknown;
      const outcome = crawl(src, db, control.signal, vi.fn(), {
        watch: true,
        concurrency: 4,
        headIntervalMs: 100,
      }).catch((error: unknown) => {
        failure = error;
        return error;
      });
      try {
        await flush();
        await vi.advanceTimersByTimeAsync(1500);
        await flush();
        expect(failure).toBeUndefined();
        expect(db.pageReviews()).toEqual([
          expect.objectContaining({ page: 3 }),
          expect.objectContaining({ page: 5 }),
        ]);
        expect(db.backfillComplete()).toBe(false);
        expect(vi.mocked(src.prepare).mock.calls.length).toBeGreaterThan(1);
        expect(vi.mocked(src.page).mock.calls.every(([number]) => number >= 2 && number <= 5)).toBe(
          true,
        );
        expect(vi.mocked(src.page).mock.calls.every(([number]) => number === 2)).toBe(true);
        expect(src.page).not.toHaveBeenCalledWith(4);
        expect(db.detail(tail.key)).toBeNull();
        expect(db.headCheckpoint()).toBeUndefined();
      } finally {
        control.abort(new Error("暂停"));
        await vi.runOnlyPendingTimersAsync();
        await outcome;
      }
    },
  );

  it("首页发现跨页重复时继续发现后页，但不越过待复核页推进头水位", async () => {
    vi.useFakeTimers();
    const db = memory(),
      previous = { time: item(99, 900).sellingTime!, keys: ["1:99"] },
      fresh = item(1, 1000),
      tail = item(20, 950),
      src = source([[fresh], [fresh], [tail]]),
      control = new AbortController();
    db.setHeadCheckpoint(previous);
    db.markBackfillComplete();
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    try {
      await flush();
      expect(src.page).toHaveBeenCalledWith(2, true);
      expect(src.page).toHaveBeenCalledWith(3);
      expect(readSaved(db, tail.key)?.status).toBe("complete");
      expect(db.pageReviews()).toEqual([expect.objectContaining({ page: 2 })]);
      expect(db.headCheckpoint()).toEqual(previous);
      expect(db.backfillComplete()).toBe(false);
      expect(src.detail).toHaveBeenCalledTimes(2);
    } finally {
      control.abort(new Error("暂停"));
      expect(await outcome).toMatchObject({ message: "暂停" });
    }
  });

  it("列表重现不改写失败任务，同 URL 改价或时间均不触发重试，新 eid 正常采集", async () => {
    vi.useFakeTimers();
    const db = memory(),
      old = item(20, 999),
      fresh = item(1),
      pages = [[fresh]],
      src = source(pages),
      control = new AbortController();
    db.observe(old, "old");
    src.detail = vi.fn(async (row) => {
      if (row.key === old.key && row.sellingTime === old.sellingTime)
        throw Object.assign(new Error("资料缺项"), { name: "IncompleteDetailError" });
      return detail(row);
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), {
      watch: true,
      concurrency: 4,
      headIntervalMs: 100,
    }).catch((error: unknown) => error);
    await flush();
    expect(db.backfillComplete()).toBe(false);
    pages[0] = [fresh, { ...old, price: "200" }];
    await vi.advanceTimersByTimeAsync(200);
    await flush();
    expect(vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === old.key)).toHaveLength(1);
    expect(readSaved(db, old.key)?.listing.price).toBe("100");
    pages[0] = [{ ...item(20, 1001), price: "200" }, fresh];
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(readSaved(db, old.key)).toMatchObject({ status: "failed", listing: old });
    expect(vi.mocked(src.detail).mock.calls.filter(([row]) => row.key === old.key)).toHaveLength(1);
    const relisted = { ...item(21, 1002), price: "200" };
    pages[0] = [relisted, fresh];
    await vi.advanceTimersByTimeAsync(100);
    expect(readSaved(db, relisted.key)?.status).toBe("complete");
    expect(vi.mocked(src.hover).mock.calls.map(([row]) => row.key)).toEqual([
      fresh.key,
      relisted.key,
    ]);
    expect(db.backfillComplete()).toBe(false);
    control.abort(new Error("暂停"));
    expect(await outcome).toMatchObject({ message: "暂停" });
  });

  it("旧库缺上架时间的任务保留但不自动派发，正常列表继续采集", async () => {
    const db = memory(),
      old = item(20),
      src = source([[item(1)]]),
      control = new AbortController();
    db.observe(old, "old");
    db.db
      .prepare(
        "UPDATE listings SET selling_time=NULL,listing_json=json_remove(listing_json,'$.sellingTime') WHERE key=?",
      )
      .run(old.key);
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(src.detail).not.toHaveBeenCalledWith(expect.objectContaining({ key: old.key }));
    expect(readSaved(db, old.key)?.status).toBe("pending");
    control.abort(new Error("暂停"));
    expect(await outcome).toMatchObject({ message: "暂停" });
  });

  it("跨页时间倒序失效时保留旧头水位并等在途结束", async () => {
    const db = memory(),
      oldPoint = { time: item(1, 100).sellingTime!, keys: ["1:1"] },
      src = source([
        [item(2, 102), item(3, 101)],
        [item(4, 103), item(5, 100)],
      ]),
      active = holdDetails(src);
    db.setHeadCheckpoint(oldPoint);
    db.markBackfillComplete();
    const outcome = crawl(src, db, new AbortController().signal, vi.fn(), {
      watch: true,
      concurrency: 4,
    }).catch((error: unknown) => error);
    await flush();
    expect(db.headCheckpoint()).toEqual(oldPoint);
    active.forEach((release) => release());
    expect(await outcome).toMatchObject({
      message: "相邻列表页未保持上架时间倒序，已暂停以免漏采",
    });
    expect(src.detail).toHaveBeenCalledTimes(2);
  });

  it("历史详情乱序成功时断点保持在更老的已完成商品", async () => {
    const db = memory(),
      fresh = item(1, 100),
      old = [item(2, 90), item(3, 89), item(4, 88)],
      src = source([[fresh], old]),
      active = holdDetails(src),
      control = new AbortController();
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    try {
      await flush();
      expect(active.has(fresh.key)).toBe(true);
      active.get(fresh.key)!();
      await flush();
      expect([...active.keys()].sort()).toEqual(old.map((row) => row.key).sort());
      for (const row of [...old].reverse()) {
        active.get(row.key)!();
        await flush();
        expect(db.checkpoint()?.key).toBe(old[2]!.key);
      }
      expect(db.backfillComplete()).toBe(true);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it.each(["head", "history"])("%s 商品消失时重读当前页，保留已发现项且继续采集", async (where) => {
    const db = memory();
    const pages =
      where === "head" ? [[item(1), item(2), item(3)]] : [[item(1)], [item(2), item(3)]];
    const src = source(pages);
    const control = new AbortController();
    let changed = false;
    src.hover = vi.fn(async (row) => {
      if (!changed && row.key === "1:2") {
        changed = true;
        pages[where === "head" ? 0 : 1] =
          where === "head" ? [item(1), item(3), item(4)] : [item(3), item(4)];
        throw new ListingDisappearedError();
      }
      return row;
    });
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => error,
    );
    await flush();
    expect(db.count()).toBe(3);
    expect(
      vi
        .mocked(src.detail)
        .mock.calls.map(([row]) => row.key)
        .sort(),
    ).toEqual(["1:1", "1:3", "1:4"]);
    expect(db.detail("1:2")).toBeNull();
    control.abort(new Error("暂停"));
    expect(await outcome).toMatchObject({ message: "暂停" });
  });

  it("重读后商品仍连续消失时停止，不无限重试或推进头水位", async () => {
    const db = memory();
    const src = source([[item(1)]]);
    src.hover = vi.fn(async () => {
      throw new ListingDisappearedError();
    });
    await expect(
      crawl(src, db, new AbortController().signal, vi.fn(), { watch: true }),
    ).rejects.toBeInstanceOf(ListingDisappearedError);
    expect(src.prepare).toHaveBeenCalledTimes(1);
    expect(src.page).toHaveBeenCalledWith(1);
    expect(src.hover).toHaveBeenCalledTimes(2);
    expect(src.detail).not.toHaveBeenCalled();
    expect(db.headCheckpoint()).toBeUndefined();
  });

  it("列表变化停止派发，等全部在途退出后才返回错误", async () => {
    const db = memory(),
      fresh = [item(1), item(2), item(3), item(4), item(5)],
      src = source([fresh, [item(20)]]),
      active = holdDetails(src),
      control = new AbortController();
    src.hover = vi.fn(async (row) => {
      if (row.key === fresh[4]!.key) throw new ListingChangedError();
      return row;
    });
    let settled = false;
    const outcome = crawl(src, db, control.signal, vi.fn(), { watch: true, concurrency: 4 }).catch(
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await flush();
      expect(settled).toBe(false);
      expect(src.detail).toHaveBeenCalledTimes(4);
      active.forEach((release) => release());
      expect(await outcome).toBeInstanceOf(ListingChangedError);
      expect(src.detail).toHaveBeenCalledTimes(4);
      expect(db.count()).toBe(0);
      expect(db.backfillComplete()).toBe(false);
    } finally {
      control.abort(new Error("暂停"));
      active.forEach((release) => release());
      await outcome;
    }
  });

  it.each([null, "price", "sellingTime"] as const)(
    "列表悬停超时后保留匹配版本的在途完整详情，已更新字段：%s",
    async (changed) => {
      const db = memory(),
        fresh = [item(1), item(2), item(3), item(4), item(5)],
        src = source([fresh, [item(20)]]),
        active = holdDetails(src),
        publish = vi.fn(),
        control = new AbortController();
      const error = Object.assign(new Error("locator.hover: Timeout 5000ms exceeded"), {
        name: "TimeoutError",
      });
      src.hover = vi.fn(async (row) => {
        if (row.key === fresh[4]!.key) throw error;
        return row;
      });
      const outcome = crawl(src, db, control.signal, publish, {
        watch: true,
        concurrency: 4,
      }).catch((failure: unknown) => failure);
      try {
        await flush();
        expect(active.size).toBe(4);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining("已停止派发") }),
        );
        if (changed)
          db.observe({
            ...fresh[0],
            ...(changed === "price"
              ? { price: "200" }
              : { sellingTime: item(1, 2000).sellingTime }),
          });
        active.forEach((release) => release());
        expect(await outcome).toBe(error);
        expect(db.count()).toBe(changed ? 3 : 4);
        expect(src.detail).toHaveBeenCalledTimes(4);
        expect(readSaved(db, fresh[4].key)).toMatchObject({
          status: "failed",
          error: error.message,
        });
        expect(db.retryItems().some((row) => row.key === fresh[4].key)).toBe(true);
        expect(readSaved(db, fresh[0].key)?.status).toBe(changed ? "pending" : "complete");
        expect(db.checkpoint()).toBeUndefined();
        expect(db.backfillComplete()).toBe(false);
      } finally {
        control.abort(new Error("暂停"));
        active.forEach((release) => release());
        await outcome;
      }
    },
  );

  it.each(["sellingTime", "price"] as const)(
    "同 URL 在途期间列表 %s 改变时不再悬停，原任务正常完成",
    async (field) => {
      vi.useFakeTimers();
      const db = memory(),
        original = item(1),
        pages = [[original]],
        src = source(pages),
        active = holdDetails(src),
        control = new AbortController();
      const outcome = crawl(src, db, control.signal, vi.fn(), {
        watch: true,
        concurrency: 4,
        headIntervalMs: 100,
      }).catch((error: unknown) => error);
      await flush();
      pages[0] = [
        field === "price"
          ? { ...original, price: "200" }
          : {
              ...original,
              sellingTime: item(2, 1001).sellingTime,
              orderTime: item(2, 1001).orderTime,
            },
      ];
      await vi.advanceTimersByTimeAsync(100);
      await flush();
      expect(db.count()).toBe(0);
      expect(src.hover).toHaveBeenCalledTimes(1);
      active.forEach((release) => release());
      await flush();
      expect(db.count()).toBe(1);
      expect(db.checkpoint()).toBeUndefined();
      expect(readSaved(db, original.key)).toMatchObject({ status: "complete", listing: original });
      control.abort(new Error("暂停"));
      expect(await outcome).toMatchObject({ message: "暂停" });
    },
  );

  it.each(["expire_time DESC", "selling_time ASC"])(
    "排序为 %s 时不拿到期时间建头水位",
    async (order) => {
      const db = memory(),
        src = source([[item(1)]]);
      src.prepare = vi.fn(async () => ({ page: 1, totalPages: 1, order, items: [item(1)] }));
      await expect(
        crawl(src, db, new AbortController().signal, vi.fn(), { watch: true, concurrency: 4 }),
      ).rejects.toThrow("上架时间倒序");
      expect(src.detail).not.toHaveBeenCalled();
      expect(db.headCheckpoint()).toBeUndefined();
    },
  );
});

it("单交互池连续三个新任务后旧任务取得下一次机会", async () => {
  const db = memory(),
    old = item(90),
    fresh = [item(1), item(2), item(3), item(4), item(5)];
  const src = source([fresh]);
  src.prepare = vi.fn(async () => {
    db.observe(old, "old");
    return { page: 1, totalPages: 1, order: "selling_time DESC", items: fresh };
  });
  const active = holdDetails(src),
    control = new AbortController();
  const outcome = runWatchCrawl(src, db, control.signal, vi.fn(), {
    concurrency: 1,
    newTaskQuota: 3,
    headIntervalMs: 60000,
  }).catch((error) => error);
  try {
    await flush();
    for (const row of fresh.slice(0, 3)) {
      expect(active.has(row.key)).toBe(true);
      active.get(row.key)!();
      await flush();
    }
    expect(active.has(old.key)).toBe(true);
    expect(
      vi
        .mocked(src.detail)
        .mock.calls.slice(0, 4)
        .map(([row]) => row.key),
    ).toEqual([...fresh.slice(0, 3).map((row) => row.key), old.key]);
  } finally {
    control.abort(new Error("暂停"));
    active.forEach((release) => release());
    await outcome;
  }
});
