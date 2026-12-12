import { crawlActivity, stopCrawl } from "./crawler/controller";
import { shutdownScanSchedule } from "./crawler/schedule";
import { shutdownEmailNotifications } from "./notifications/service";
import { shutdownAnalysis } from "./analysis/controller";
import { shutdownAiConnections, stopAiConnectionRequests } from "./ai-connection";
import { beginServiceShutdown } from "./service-lifecycle";
import { shutdownBrowserSession } from "./session";
import { finishBrowserWorkflow } from "./cbg";

export async function shutdownLocalService() {
  beginServiceShutdown();
  // Release pending login holds before analysis waits for its exclusive cleanup.
  // Start cancellation without awaiting it so analysis can abort in parallel.
  const cancellation = stopAiConnectionRequests();
  // 先禁止定时器发起新任务，再让采集和分析各自保存退出状态、释放租约。
  const schedule = shutdownScanSchedule();
  const email = shutdownEmailNotifications();
  const capture = crawlActivity();
  stopCrawl();
  const results = await Promise.allSettled([
    schedule,
    email,
    capture?.completion,
    shutdownAnalysis(),
    cancellation,
  ]);
  // 某一路退出失败时，也必须等待其他任务并关闭 AI 连接。
  results.push(...(await Promise.allSettled([shutdownAiConnections()])));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "本地服务未能完整关闭全部后台任务",
    );
}

export function createLocalServiceShutdown(requestsClosed: () => Promise<void>) {
  let closing: Promise<void> | undefined;
  return {
    get started() {
      return closing !== undefined;
    },
    close() {
      return (closing ??= (async () => {
        const results = await Promise.allSettled([shutdownLocalService()]);
        results.push(...(await Promise.allSettled([requestsClosed()])));
        // 已进入浏览器检查的启动请求可能晚于第一轮暂停创建任务；HTTP 排空后再收尾。
        results.push(...(await Promise.allSettled([shutdownLocalService()])));
        // Closing the owned work session also releases any background QR/login wait.
        results.push(...(await Promise.allSettled([shutdownBrowserSession()])));
        results.push(...(await Promise.allSettled([finishBrowserWorkflow()])));
        const failures = results.filter((result) => result.status === "rejected");
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            "本地服务关停失败",
          );
      })());
    },
  };
}
