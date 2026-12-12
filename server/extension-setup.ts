import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createInstaller, type Installation } from "../native/cbg-access/installation.mjs";
import { browserBusyError, browserControl, browserSettings } from "./browser-settings";
import { nativeSetupStatus } from "./native-access";
import { openNativeCbgPage } from "./native-cbg-page";
import type { SetupCheck } from "./adapters/setup-probe";

const exec = promisify(execFile);
const installer = createInstaller();
export interface ExtensionSetupState {
  disk: Installation;
  enabled: boolean;
  busy: boolean;
  check?: SetupCheck;
}
export type SetupAction =
  | "install"
  | "open-folder"
  | "show-node"
  | "accessibility"
  | "monitoring"
  | "open-home";
const settings = {
  accessibility: "Privacy_Accessibility",
  monitoring: "Privacy_ListenEvent",
};

async function occupied() {
  const [workflow, crawl, analysis, session] = await Promise.all([
    import("./cbg"),
    import("./crawler/controller"),
    import("./analysis/controller"),
    import("./session"),
  ]);
  return () =>
    browserControl.changing ||
    browserControl.pending > 0 ||
    browserControl.analysisPending > 0 ||
    workflow.isBrowserWorkflowRunning() ||
    crawl.isCrawling() ||
    analysis.isAnalyzing() ||
    session.browserSessionSettings().busy;
}

export async function extensionSetupStatus(): Promise<ExtensionSetupState> {
  const busy = (await occupied())();
  const disk = installer.inspect();
  const enabled = browserSettings().accessAdapter === "extension-native";
  const check =
    enabled && !busy && disk.state === "current" ? await nativeSetupStatus(disk) : undefined;
  return { disk, enabled, busy, check };
}

export async function runSetupAction(input: Record<string, unknown>) {
  const { action, revision, confirmMigration } = input;
  if (
    !["install", "open-folder", "show-node", "accessibility", "monitoring", "open-home"].includes(
      String(action),
    ) ||
    typeof action !== "string" ||
    Object.keys(input).some(
      (key) =>
        key !== "action" &&
        (action !== "install" || !["revision", "confirmMigration"].includes(key)),
    ) ||
    (action === "install" &&
      (typeof revision !== "string" ||
        !/^[0-9a-f]{64}$/.test(revision) ||
        (confirmMigration !== undefined && typeof confirmMigration !== "boolean")))
  )
    throw new Error("扩展设置操作无效");
  if (process.platform !== "darwin") throw new Error("扩展通路仅支持 macOS");
  const busy = await occupied();
  if (busy()) throw browserBusyError("正在执行任务或修改浏览器设置，请稍后重试");
  if (action === "install") {
    browserControl.changing = true;
    try {
      await installer.install(String(revision), confirmMigration === true);
    } finally {
      browserControl.changing = false;
    }
    return;
  }
  const disk = installer.inspect();
  if (disk.state !== "current") throw new Error("请先安装或修复本地组件");
  if (action === "open-home") {
    if (browserSettings().accessAdapter !== "extension-native") throw new Error("请先启用扩展通路");
    await openNativeCbgPage();
    return;
  }
  if (action === "open-folder" || action === "show-node") {
    await exec("/usr/bin/open", ["-R", action === "show-node" ? disk.node : disk.extension], {
      timeout: 5000,
    });
    return;
  }
  if (action === "accessibility" || action === "monitoring") {
    try {
      await exec(
        "/usr/bin/open",
        ["x-apple.systempreferences:com.apple.preference.security?" + settings[action]],
        { timeout: 5000 },
      );
    } catch {
      throw new Error(
        "请手动打开系统设置 → 隐私与安全 → " +
          (action === "accessibility" ? "辅助功能（无障碍）" : "输入监控"),
      );
    }
  }
}
