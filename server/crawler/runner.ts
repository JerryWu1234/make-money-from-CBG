import {
  DEFAULT_CRAWL_CONCURRENCY,
  crawlAccessFailure,
  ListingChangedError,
  ListingUnavailableError,
  SellingOrderUnavailableError,
  type Checkpoint,
  type CrawlSource,
  type CrawlStatus,
  type Listing,
  type PageReview,
} from "./types";
import type { CrawlStore } from "./store";
import { prepareCrawlPages } from "./resume";
import { CAPTURE_VERSION, hasUnconfirmedEmptyEquipment } from "./compact";
import { MAIN_TABS } from "./detail";
import { IncompleteCaptureError } from "./capture-readiness";
import { watchCrawl } from "./watch";
import {
  DEFAULT_HEAD_REFRESH,
  DEFAULT_LISTING_AGE_MINUTES,
  isRecentListing,
  validateHeadRefreshSettings,
  type HeadRefreshSettings,
} from "./head-refresh";
import { browserConnectionFailure } from "../browser-connection";
import { pageSignature, readPageReview, refreshRepeatedPage } from "./repeated-pages";
import { roleTrainingDecision } from "./role-training-filter";
import { validateRoleTrainingMinimum } from "./role-training-settings";
import { diagnostics } from "../diagnostics";
export interface CrawlOptions {
  minRoleTrainingTotal?: number | null;
  concurrency?: number;
  watch?: boolean;
  headIntervalMs?: number;
  headRefresh?: HeadRefreshSettings;
  backfillOnly?: boolean;
  keys?: string[];
  refresh?: boolean;
  newTaskQuota?: number;
}
export function validateCrawlOptions(options: CrawlOptions) {
  if (options.minRoleTrainingTotal !== undefined)
    if (validateRoleTrainingMinimum(options.minRoleTrainingTotal) !== options.minRoleTrainingTotal)
      throw new Error("四修总和下限必须为 null 或非负安全整数");
  if (
    options.newTaskQuota !== undefined &&
    (!Number.isSafeInteger(options.newTaskQuota) ||
      options.newTaskQuota < 1 ||
      options.newTaskQuota > 100)
  )
    throw new Error("连续新任务配额必须为1至100之间的整数");
  if (options.headRefresh !== undefined) validateHeadRefreshSettings(options.headRefresh);
  if (
    options.concurrency !== undefined &&
    (!Number.isSafeInteger(options.concurrency) ||
      options.concurrency < 1 ||
      options.concurrency > 32)
  )
    throw new Error("并发数必须是1至32之间的整数");
  if (
    options.headIntervalMs !== undefined &&
    (!Number.isSafeInteger(options.headIntervalMs) || options.headIntervalMs < 1)
  )
    throw new Error("首页检查间隔必须是正整数毫秒");
  if (
    options.refresh &&
    (!options.backfillOnly ||
      options.keys?.length !== 1 ||
      !options.keys[0]?.trim() ||
      options.keys[0] !== options.keys[0].trim())
  )
    throw new Error("刷新采集仅支持明确指定一个已保存商品");
}

async function captureConcurrently(
  items: Listing[],
  concurrency: number,
  signal: AbortSignal,
  capture: (item: Listing, index: number) => Promise<void>,
) {
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failure && !signal.aborted && next < items.length) {
        const index = next++;
        try {
          await capture(items[index], index);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  // 退出前等在途任务结束，避免释放采集锁后仍有页面操作或落库。
  signal.throwIfAborted();
  if (failure) throw failure.error;
}

export async function crawl(
  source: CrawlSource,
  store: CrawlStore,
  signal: AbortSignal,
  publish: (state: Partial<CrawlStatus>) => void,
  options: CrawlOptions = {},
) {
  signal.throwIfAborted();
  validateCrawlOptions(options);
  const concurrency = Math.min(
    options.concurrency ?? DEFAULT_CRAWL_CONCURRENCY,
    source.maxConcurrency ?? Infinity,
  );
  const minRoleTrainingTotal = options.minRoleTrainingTotal ?? null;
  options = { ...options, minRoleTrainingTotal };
  const filteredTrainingVersions = new Set<string>();
  publish({ concurrency, minRoleTrainingTotal, filteredTraining: 0 });
  let saved = 0,
    filteredTraining = 0,
    skipped = 0,
    failed = 0;
  const minutes =
    validateHeadRefreshSettings(options.headRefresh ?? DEFAULT_HEAD_REFRESH).listingAgeMinutes ??
    DEFAULT_LISTING_AGE_MINUTES;
  let retries = store
    .retryItems(options.keys, options.refresh)
    .filter((item) => !options.watch || isRecentListing(item.sellingTime, minutes));
  if (source.detailFromCurrentList && retries.length) {
    const current = await source.prepare();
    const versions = new Map(current.items.map((item) => [item.key, item.sellingTime]));
    retries = retries.filter((item) => versions.get(item.key) === item.sellingTime);
  }
  const retryFailed = new Set<string>();
  if (retries.length) {
    const retryRunning = { new: 0, old: 0 };
    const retryQueued = {
      new: retries.filter((item) => store.captureLane(item.key) === "new").length,
      old: retries.filter((item) => store.captureLane(item.key) === "old").length,
    };
    const reportRetries = () =>
      publish({
        newRunning: retryRunning.new,
        oldRunning: retryRunning.old,
        newQueued: retryQueued.new,
        oldQueued: retryQueued.old,
      });
    publish({
      phase: "retrying",
      page: 0,
      totalPages: 0,
      retryTotal: retries.length,
      retryCompleted: 0,
      captureStrategy: "new-first",
      message: `优先补采 ${retries.length} 条未完成详情，本轮最多同时 ${Math.min(retries.length, concurrency)} 条（并发上限 ${concurrency}）…`,
    });
    reportRetries();
    let retryCompleted = 0;
    // 已保存的补采优先于列表发现，不分新老占满整个池，清完后才开启新号发现。
    await captureConcurrently(retries, concurrency, signal, async (item, index) => {
      const lane = store.captureLane(item.key);
      if (minRoleTrainingTotal !== null)
        diagnostics.record("crawl.training_filter", {
          key: item.key,
          minTotal: minRoleTrainingTotal,
          ...roleTrainingDecision(item.attrs, minRoleTrainingTotal, false),
        });
      signal.throwIfAborted();
      retryQueued[lane]--;
      if (options.watch && !isRecentListing(item.sellingTime, minutes)) {
        skipped++;
        publish({ skipped, retryCompleted: ++retryCompleted });
        reportRetries();
        return;
      }
      store.beginRetry(item.key, options.refresh);
      retryRunning[lane]++;
      reportRetries();
      publish({
        current: item.name || item.eid,
        retryCompleted,
        detailProgress: `正在补采 ${index + 1}/${retries.length}：${source.detailFromCurrentList ? "定位当前列表头像" : "打开已保存商品链接"}…`,
      });
      let settled = false,
        browserInterrupted = false;
      try {
        if (options.refresh && !(await source.onShelf(item)))
          throw new Error("刷新前未确认商品仍在售，旧详情已保留");
        const detail = await source.detail(item);
        signal.throwIfAborted();
        if (options.refresh) {
          const asking = detail.valuation?.source.askingPrice;
          const askingText =
            typeof asking === "string" || typeof asking === "number" ? String(asking) : "";
          if (
            detail.captureVersion !== CAPTURE_VERSION ||
            !MAIN_TABS.every((name) => detail.tabs.some((tab) => tab.name === name)) ||
            !detail.equipmentCapture?.complete ||
            detail.equipmentCapture.issues.length ||
            hasUnconfirmedEmptyEquipment(detail) ||
            !detail.petCapture?.complete ||
            detail.petCapture.issues.length ||
            !detail.valuation ||
            detail.valuation.issues.length ||
            String(detail.valuation.source.eid) !== item.eid ||
            String(detail.valuation.source.serverId) !== item.serverId ||
            !/^\d+(?:\.\d{1,2})?$/.test(askingText) ||
            Number(askingText) <= 0
          ) {
            const error = new Error("刷新详情的标签、资产、商品身份或价格未核对完整，旧详情已保留");
            error.name = "IncompleteDetailError";
            throw error;
          }
          if (!(await source.onShelf(item)))
            throw new Error("刷新后未确认商品仍在售，旧详情已保留");
          signal.throwIfAborted();
        }
        // 补采旧记录只补详情，不改变正常列表续采的成功断点。
        const price = detail.valuation?.source.askingPrice;
        const complete = store.save(
          typeof price === "string" && /^\d+(?:\.\d+)?$/.test(price) ? { ...item, price } : item,
          detail,
        );
        if (!complete)
          throw Object.assign(new Error("采集完整性校验未通过，已保留本次资料供重读"), {
            name: "IncompleteDetailError",
          });
        saved++;
        settled = true;
        publish({ saved, retryCompleted: ++retryCompleted, totalSaved: store.count() });
      } catch (error) {
        if (signal.aborted && error instanceof IncompleteCaptureError && !options.refresh)
          store.savePartial(item, error.detail);
        signal.throwIfAborted();
        if (error instanceof ListingUnavailableError) {
          if (!store.markUnavailable(item.key, error.message, error.accessContext)) throw error;
          settled = true;
          skipped++;
          publish({
            skipped,
            retryCompleted: ++retryCompleted,
            current: item.name || item.eid,
            detailProgress: error.message,
            totalSaved: store.count(),
          });
          return;
        }
        if (error instanceof IncompleteCaptureError && !options.refresh)
          store.savePartial(item, error.detail);
        const connection = browserConnectionFailure(error);
        if (connection) {
          browserInterrupted = true;
          throw connection;
        }
        const message = error instanceof Error ? error.message : String(error);
        store.fail(item.key, message);
        settled = true;
        failed++;
        retryFailed.add(item.key);
        publish({
          failed,
          retryCompleted: ++retryCompleted,
          lastItemError: `商品 ${item.key}：${message}`,
          current: item.name || item.eid,
          detailProgress: `商品 ${item.name || item.eid} 详情未完整，已保留待重试：${message}`,
        });
        if (
          crawlAccessFailure(error) ||
          !(error instanceof Error && error.name === "IncompleteDetailError")
        )
          throw error;
      } finally {
        retryRunning[lane]--;
        if ((signal.aborted || browserInterrupted) && !settled) retryQueued[lane]++;
        reportRetries();
      }
    });
  }
  if (options.backfillOnly) {
    publish({
      phase: "completed",
      running: false,
      current: undefined,
      detailProgress: undefined,
      saved,
      skipped,
      failed,
      totalSaved: store.count(),
      message: `估值资料补采完成：更新 ${saved} 件，跳过 ${skipped} 件无法补齐商品，${failed} 件待重试。`,
    });
    return;
  }
  if (options.watch) {
    // 先用全部名额处理启动时已保存的未完成详情，再开启新号发现和双队列。
    // 失败版本本轮隔离；续采进度也不能在切换双队列或排序回退时归零。
    const seed = {
      saved,
      skipped,
      failed,
      failedItems: retries.filter((item) => retryFailed.has(item.key)),
      filteredTraining,
    };
    try {
      return await watchCrawl(source, store, signal, publish, options, undefined, seed);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof SellingOrderUnavailableError)) throw error;
      const notice = `网站没有上架时间排序入口：使用出售剩余时间排序，只采上架${minutes}分钟以内的商品，遇到超窗商品后等待刷新。`;
      publish({ phase: "locating", message: notice, strategy: notice });
      // 按用户指定的时间窗口停止，不再继续扫描后续历史页。
      return watchCrawl(source, store, signal, publish, options, "expire_time DESC", seed);
    }
  }
  const plan = await prepareCrawlPages(source, store, signal, publish);
  const { numbers, backfillComplete, fullScan } = plan;
  let end = plan.end;
  let previousSignature = "";
  let previousPage = 0;
  let reviewsScheduled = false;
  const tasks: { number: number; review?: PageReview }[] = numbers.map((number) => ({ number }));
  const queuedPages = new Set(numbers);
  const visitedPages = new Set<number>();
  const updateTotal = (total: number) => {
    if (!backfillComplete)
      for (let added = end + 1; added <= total; added++)
        if (!queuedPages.has(added) && !visitedPages.has(added)) {
          tasks.push({ number: added });
          queuedPages.add(added);
        }
    end = total;
  };
  for (let cursor = 0; ; cursor++) {
    if (cursor >= tasks.length) {
      if (reviewsScheduled) break;
      reviewsScheduled = true;
      // Append one bounded review pass. Unresolved entries remain durable for the next run.
      tasks.push(
        ...store
          .pageReviews(plan.order)
          .filter((review) => review.page <= end)
          .map((review) => ({ number: review.page, review })),
      );
      if (cursor >= tasks.length) break;
    }
    const { number, review } = tasks[cursor];
    const reviewing = !!review;
    signal.throwIfAborted();
    if (!reviewing) queuedPages.delete(number);
    // A smaller latest total does not resolve old reviews, but must not send us past the end.
    if (number > end) continue;
    const checked = review
      ? await readPageReview(source, store, review, signal, publish)
      : { page: await source.page(number), deferred: false };
    let page = checked.page;
    updateTotal(page.totalPages);
    if (checked.deferred) continue;
    if (page.page !== number)
      throw new Error(`翻页未生效：请求第 ${number} 页，返回第 ${page.page} 页`);
    if (!reviewing) {
      const refreshed = await refreshRepeatedPage(
        source,
        store,
        page,
        number === previousPage + 1 ? previousSignature : "",
        signal,
        publish,
      );
      page = refreshed.page;
      updateTotal(page.totalPages);
      previousSignature = pageSignature(page);
      previousPage = number;
      visitedPages.add(number);
      if (refreshed.deferred) continue;
    }
    publish({
      phase: "collecting",
      page: number,
      totalPages: end,
      itemsOnPage: page.items.length,
      itemIndex: 0,
      detailProgress: undefined,
      message: fullScan
        ? "正在逐页核对完整列表…"
        : backfillComplete
          ? "正在检查列表新增商品…"
          : "正在续采断点之后的商品…",
    });
    let items = page.items;
    const handled = new Set<string>();
    const pending: Listing[] = [];
    let changes = 0;
    while (true) {
      signal.throwIfAborted();
      const listed = items.find((item) => !handled.has(item.key));
      if (!listed) break;
      const itemIndex = Math.min(handled.size + 1, items.length);
      if (retryFailed.has(listed.key)) {
        handled.add(listed.key);
        publish({
          itemIndex,
          detailProgress: "该商品本轮补采未完成，保留待重试",
        });
        continue;
      }
      const training = roleTrainingDecision(listed.attrs, minRoleTrainingTotal);
      if (minRoleTrainingTotal !== null)
        diagnostics.record("crawl.training_filter", {
          key: listed.key,
          minTotal: minRoleTrainingTotal,
          ...training,
        });
      if (training.skip) {
        handled.add(listed.key);
        const version = JSON.stringify([listed.key, listed.sellingTime]);
        if (!filteredTrainingVersions.has(version)) {
          filteredTrainingVersions.add(version);
          filteredTraining++;
        }
        publish({
          filteredTraining,
          itemIndex,
          detailProgress: `四修总和 ${training.total} 低于下限 ${minRoleTrainingTotal}，本轮跳过`,
        });
        continue;
      }
      publish({ itemIndex, detailProgress: "正在悬停核对列表商品…" });
      let item: Listing;
      try {
        item = await source.hover(listed);
      } catch (error) {
        if (!(error instanceof ListingChangedError)) throw error;
        handled.add(listed.key);
        if (++changes > 3) throw new Error("当前页列表连续变化，已暂停以免漏采");
        const refreshed = await source.page(number);
        if (refreshed.page !== number)
          throw new Error(`翻页未生效：请求第 ${number} 页，返回第 ${refreshed.page} 页`);
        items = refreshed.items;
        publish({
          itemsOnPage: items.length,
          itemIndex: Math.min(handled.size, items.length),
          detailProgress: "列表已变化，跳过旧商品并继续匹配当前下一条",
        });
        continue;
      }
      handled.add(listed.key);
      publish({ current: item.name || item.eid });
      if (store.observe(item)) {
        skipped++;
        publish({
          skipped,
          detailProgress: store.unavailableReason(item.key) || "详情已完整保存，跳过重复采集",
        });
        continue;
      }
      pending.push(item);
    }
    let checkpointIndex = -1;
    let completed = Math.max(0, items.length - pending.length);
    publish({ itemIndex: completed });
    await captureConcurrently(pending, concurrency, signal, async (item, index) => {
      signal.throwIfAborted();
      store.beginRetry(item.key);
      publish({ current: item.name || item.eid });
      try {
        const detail = await source.detail(item);
        signal.throwIfAborted();
        const checkpoint: Checkpoint = {
          key: item.key,
          time: item.orderTime,
          order: page.order,
          page: number,
          savedAt: detail.collectedAt,
        };
        // 所有已核对商品先登记为 pending；乱序完成也能先补采，且成功断点不倒退。
        const advance = !reviewing && !store.pageReviews().length && index > checkpointIndex;
        if (!store.save(item, detail, advance ? checkpoint : undefined))
          throw Object.assign(new Error("采集完整性校验未通过，未推进成功断点"), {
            name: "IncompleteDetailError",
          });
        saved++;
        if (advance) checkpointIndex = index;
        publish({
          saved,
          totalSaved: store.count(),
          ...(advance ? { checkpoint } : {}),
        });
      } catch (error) {
        if (signal.aborted && error instanceof IncompleteCaptureError)
          store.savePartial(item, error.detail);
        signal.throwIfAborted();
        if (error instanceof ListingUnavailableError) {
          if (!store.markUnavailable(item.key, error.message, error.accessContext)) throw error;
          skipped++;
          publish({
            skipped,
            current: item.name || item.eid,
            detailProgress: error.message,
            totalSaved: store.count(),
          });
          return;
        }
        if (error instanceof IncompleteCaptureError) store.savePartial(item, error.detail);
        const connection = browserConnectionFailure(error);
        if (connection) throw connection;
        store.fail(item.key, error instanceof Error ? error.message : String(error));
        if (
          !crawlAccessFailure(error) &&
          error instanceof Error &&
          error.name === "IncompleteDetailError"
        ) {
          failed++;
          publish({
            failed,
            lastItemError: `商品 ${item.key}：${error.message}`,
            detailProgress: "该商品详情待重试，继续下一条",
          });
          return;
        }
        throw error;
      } finally {
        publish({ itemIndex: ++completed });
      }
    });
    if (review) {
      store.resolvePageReview(review.order, review.page);
      publish({ pageReviews: store.pageReviews() });
    }
  }
  store.markBackfillComplete();
  const pageReviews = store.pageReviews();
  publish({
    phase: "completed",
    running: false,
    current: undefined,
    detailProgress: undefined,
    message: `本轮扫描结束：新增或更新 ${saved} 条，跳过 ${skipped} 条已采集或无法补齐商品，${failed} 条详情待重试。${pageReviews.length ? `另有 ${pageReviews.length} 页待复核，已保留供下次补查。` : ""}`,
    pageReviews,
    saved,
    skipped,
    failed,
    filteredTraining,
    totalSaved: store.count(),
  });
}
