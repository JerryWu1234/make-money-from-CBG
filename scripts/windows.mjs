import { execFileSync, execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

export function chromeExecutable(env = process.env, exists = existsSync) {
  return [env.LOCALAPPDATA, env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]
    .filter(Boolean)
    .map((base) => path.win32.join(base, "Google", "Chrome", "Application", "chrome.exe"))
    .find(exists);
}

const framework = () =>
  path.win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
  );
export const compiler = () => path.win32.join(framework(), "csc.exe");
export const runtimeSource = (project = process.cwd()) =>
  path.join(project, "scripts/windows/Runtime.cs");

export function compilerArgs(source, output, input) {
  const refs = ["System.Web.Extensions.dll"];
  if (input)
    refs.push(
      "System.Windows.Forms.dll",
      ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map((dll) =>
        path.win32.join(framework(), "WPF", dll + ".dll"),
      ),
    );
  return [
    "/nologo",
    "/optimize+",
    "/platform:x64",
    "/codepage:65001",
    "/target:exe",
    "/out:" + output,
    ...refs.map((ref) => "/reference:" + ref),
    source,
  ];
}

export async function buildInput(source, output) {
  const run = promisify(execFile);
  try {
    await run(compiler(), compilerArgs(source, output, true), {
      windowsHide: true,
      timeout: 60000,
    });
    await run(output, ["--self-test"], { windowsHide: true, timeout: 10000 });
  } catch {
    throw new Error(
      "Windows 输入程序编译或自检失败，请检查 .NET Framework 4.8 和 Windows 桌面组件。",
    );
  }
}

// Never execute a launcher from the source tree or from a shared temporary folder.
export function runtimePath(project = process.cwd(), local = process.env.LOCALAPPDATA) {
  const digest = createHash("sha256")
    .update(readFileSync(runtimeSource(project)))
    .digest("hex")
    .slice(0, 24);
  return path.join(local, "CBGHelper", "bin", "runtime-" + digest + ".exe");
}

let cached;
export function ensureRuntime(project = process.cwd()) {
  const file = runtimePath(project);
  if (cached === file && existsSync(file)) return file;
  const folder = path.dirname(file);
  mkdirSync(folder, { recursive: true });
  for (const directory of [path.dirname(folder), folder])
    if (!lstatSync(directory).isDirectory()) throw new Error("Windows 本地工具目录无效");
  if (!existsSync(file)) {
    const temp = path.join(folder, randomUUID() + ".exe");
    try {
      execFileSync(compiler(), compilerArgs(runtimeSource(project), temp, false), {
        timeout: 60000,
        windowsHide: true,
        stdio: "pipe",
      });
      execFileSync(temp, ["--self-test"], { timeout: 10000, windowsHide: true });
      try {
        renameSync(temp, file);
      } catch (error) {
        if (!existsSync(file)) throw error;
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }
  if (!lstatSync(file).isFile()) throw new Error("Windows 启动程序路径异常");
  cached = file;
  return file;
}

export async function windowsOpenFiles(directory, timeoutMs = 15000) {
  const { stdout } = await promisify(execFile)(ensureRuntime(), ["--writers", directory], {
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const names = JSON.parse(stdout);
  if (!Array.isArray(names) || names.some((file) => typeof file !== "string"))
    throw new Error("Windows 文件占用检查未完成");
  return names;
}

export function windowsCodex(cli, env) {
  return {
    executable: ensureRuntime(),
    env: { ...env, CBG_NODE: process.execPath, CBG_CODEX_ENTRY: cli },
  };
}
