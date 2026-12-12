import { chromeExecutable } from "../scripts/windows.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

export const NATIVE_CBG_HOME_URL = "https://xyq.cbg.163.com/";

const execFileAsync = promisify(execFile);

export async function openNativeCbgPage() {
  if (process.platform === "win32") {
    const chrome = chromeExecutable();
    if (!chrome) throw new Error("未找到 Windows 版 Google Chrome，请先安装。");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(chrome, [NATIVE_CBG_HOME_URL], { stdio: "ignore", detached: true });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
    return;
  }
  if (process.platform !== "darwin") throw new Error("当前系统不支持扩展自动打开藏宝阁页面");
  await execFileAsync("/usr/bin/open", ["-a", "Google Chrome", NATIVE_CBG_HOME_URL], {
    timeout: 10_000,
  });
}
