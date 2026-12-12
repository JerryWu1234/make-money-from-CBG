import { execFile } from "node:child_process";
import { bridgeAddress } from "./windows-bridge.mjs";
import { windowsRegistry } from "./windows-registration.mjs";
import {
  compiler,
  buildInput,
  chromeExecutable,
  runtimePath,
  ensureRuntime,
} from "../../scripts/windows.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HOST_FILES, nativeHostManifest } from "./install-plan.mjs";

const exec = promisify(execFile);
const hash = (data) => createHash("sha256").update(data).digest("hex");
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const extensionFiles = [
  "manifest.json",
  "service-worker.js",
  "isolated.js",
  "main.js",
  "market-config.js",
  "market-rules.js",
  "pet-product-observation.js",
];

// Chrome derives an unpacked extension's ID from its absolute path in the absence of a key.
export function unpackedId(directory, platform = process.platform) {
  // Chromium hashes the native FilePath bytes, uppercasing the Windows drive letter.
  const bytes =
    platform === "win32"
      ? Buffer.from(
          directory.replace(/^[a-z]:/, (drive) => drive.toUpperCase()),
          "utf16le",
        )
      : directory;
  return hash(bytes)
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}
function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (
    !stat.isFile() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    stat.size > 8 * 1024 * 1024
  )
    throw new Error("安装文件不是当前用户的常规文件，请检查 " + file);
  return fs.readFileSync(file);
}
function json(bytes) {
  try {
    return JSON.parse(bytes?.toString() || "null");
  } catch {
    return null;
  }
}
function directory(folder) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())))
    throw new Error("安装目录异常，请检查 " + folder);
}
function runnable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
async function compile(source, output) {
  try {
    await exec(
      "/usr/bin/clang",
      [
        "-fobjc-arc",
        "-fblocks",
        source,
        "-o",
        output,
        "-framework",
        "Cocoa",
        "-framework",
        "ApplicationServices",
      ],
      { timeout: 60000 },
    );
    await exec(output, ["--self-test"], { timeout: 10000 });
  } catch {
    throw new Error("本地输入程序编译或自检失败，请检查 Apple 命令行工具。旧版本已保留。");
  }
}

// Paths are fixed by the local process. No directory, ID or executable comes from HTTP.
export function createInstaller({
  project = process.cwd(),
  userHome = os.homedir(),
  node = process.execPath,
  platform = process.platform,
  local = process.env.LOCALAPPDATA ?? path.join(userHome, "AppData/Local"),
  registry = windowsRegistry,
  windowsLauncher,
  buildHelper = platform === "win32" ? buildInput : compile,
  replace = fs.renameSync,
  manual,
} = {}) {
  const windows = platform === "win32";
  const support = windows ? local : path.join(userHome, "Library/Application Support");
  const home = path.join(support, "CBGAccess");
  const extension = path.join(home, "extension");
  const registration = windows
    ? path.join(home, "com.cbg.access_bridge.json")
    : path.join(support, "Google/Chrome/NativeMessagingHosts/com.cbg.access_bridge.json");
  const host = path.join(home, "host.json");
  const launcher = windows
    ? (windowsLauncher ?? runtimePath(project, local))
    : path.join(home, "launch-host");
  const input = path.join(project, "native/cbg-access", windows ? "Input.cs" : "Input.m");
  const socketPath = manual?.socketPath ?? bridgeAddress(project, platform);
  const extensionId = manual?.extensionId ?? unpackedId(extension, platform);
  if (!(windows ? path.win32 : path).isAbsolute(socketPath))
    throw new Error("本地连接地址必须使用绝对路径");
  const script =
    "#!/bin/sh\nexec " + quote(node) + " " + quote(path.join(home, "host.mjs")) + ' "$@"\n';
  function plan() {
    for (const folder of [home, extension, path.dirname(registration)]) directory(folder);
    const ext = extensionFiles.map((name) => [
      name,
      fs.readFileSync(path.join(project, "extension/cbg-access", name)),
    ]);
    const manifest = json(ext[0][1]);
    if (!manifest?.version || manifest.key) throw new Error("无法确认扩展清单和目录对应的 ID");
    const extensionBuild =
      manifest.version + "-" + hash(Buffer.concat(ext.map(([, data]) => data))).slice(0, 16);
    ext[0][1] = Buffer.from(JSON.stringify({ ...manifest, version_name: extensionBuild }, null, 2));
    const inputHash = hash(fs.readFileSync(input));
    const binary = path.join(
      home,
      windows ? "cbg-input-" + inputHash.slice(0, 16) + ".exe" : "cbg-input",
    );
    const registeredPath = windows ? registry.read() : null;
    const modules = HOST_FILES.filter((f) => f.endsWith(".mjs")).map((name) => [
      name,
      fs.readFileSync(path.join(project, "native/cbg-access", name)),
    ]);
    const hostBuild = hash(
      JSON.stringify([
        inputHash,
        launcher,
        node,
        socketPath,
        extensionId,
        ...modules.map(([, b]) => hash(b)),
      ]),
    );
    const expected = new Map([
      ...(manual ? [] : ext.map(([name, bytes]) => [path.join(extension, name), bytes])),
      ...modules.map(([name, bytes]) => [path.join(home, name), bytes]),
      ...(windows ? [] : [[launcher, Buffer.from(script)]]),
      [
        registration,
        Buffer.from(
          JSON.stringify(
            nativeHostManifest(home, extensionId, windows ? launcher : undefined),
            null,
            2,
          ),
        ),
      ],
    ]);
    const current = new Map([...expected.keys(), host, binary].map((file) => [file, read(file)]));
    const config = json(current.get(host)),
      registered = json(current.get(registration));
    const origins = registered?.allowed_origins;
    const origin = "chrome-extension://" + extensionId + "/";
    const foreignRegistration = windows && !!registeredPath && registeredPath !== registration;
    const otherId =
      foreignRegistration ||
      (current.get(host) && config?.extensionId !== extensionId) ||
      (current.get(registration) &&
        (registered?.path !== launcher ||
          !Array.isArray(origins) ||
          origins.length !== 1 ||
          origins[0] !== origin));
    const previousSocket =
      typeof config?.socketPath === "string" &&
      (windows ? path.win32 : path).isAbsolute(config.socketPath) &&
      !config.socketPath.includes("\0")
        ? config.socketPath
        : null;
    const otherProject = !!previousSocket && previousSocket !== socketPath;
    const binaryValid =
      !!current.get(binary) &&
      config?.inputHash === inputHash &&
      config.binaryHash === hash(current.get(binary)) &&
      runnable(binary);
    const changes = [...expected].filter(
      ([file, bytes]) =>
        !current.get(file)?.equals(bytes) || (file === launcher && !runnable(file)),
    );
    const present = [...current.values()].some(Boolean);
    const differentExtension = changes.some(([file]) => path.dirname(file) === extension);
    const configValid =
      config?.version === 1 &&
      config.build === hostBuild &&
      config.extensionId === extensionId &&
      config.socketPath === socketPath &&
      (windows
        ? registeredPath === registration &&
          config.node === node &&
          config.helper === path.basename(binary) &&
          /^[0-9a-f]{64}$/.test(config.pipeKey) &&
          (!!windowsLauncher || runnable(launcher))
        : (fs.statSync(host).mode & 0o077) === 0);
    const revision = hash(
      JSON.stringify([
        hostBuild,
        extensionBuild,
        registeredPath,
        ...[...current.values()].map((b) => b && hash(b)),
      ]),
    );
    const state = !present
      ? "missing"
      : !changes.length && binaryValid && configValid
        ? "current"
        : differentExtension || (config?.inputHash && config.inputHash !== inputHash)
          ? "update"
          : "repair";
    const chrome = windows
      ? !!chromeExecutable()
      : [path.join(userHome, "Applications"), "/Applications"].some((folder) =>
          fs.existsSync(path.join(folder, "Google Chrome.app")),
        );
    const tools =
      buildHelper !== compile ||
      (fs.existsSync("/usr/bin/clang") &&
        (fs.existsSync("/Library/Developer/CommandLineTools/usr/bin/clang") ||
          fs.existsSync("/Applications/Xcode.app/Contents/Developer/usr/bin/clang") ||
          !!process.env.DEVELOPER_DIR));
    const blocked = windows
      ? process.arch !== "x64" && !windowsLauncher
        ? "扩展组件需要 Windows x64 版 Node。"
        : !windowsLauncher && !fs.existsSync(compiler())
          ? "请检查 Windows 的 .NET Framework 4.8 组件。"
          : null
      : platform !== "darwin"
        ? "扩展通路支持 macOS 和 Windows 11 x64。"
        : Buffer.byteLength(socketPath) > 100 ||
            socketPath.includes("\0") ||
            /[\r\n]/.test(socketPath)
          ? "项目路径过长或无效，请将项目移到较短路径后启动。"
          : otherProject && fs.lstatSync(previousSocket, { throwIfNoEntry: false })?.isSocket()
            ? "另一个项目的连接仍在使用，请先停止原服务并确认旧连接已关闭。"
            : !binaryValid && !tools
              ? "请先在终端运行 xcode-select --install 安装 Apple 命令行工具。"
              : null;
    return {
      changes,
      registeredPath,
      binary,
      binaryValid,
      inputHash,
      status: {
        windows,
        state,
        extension,
        extensionId,
        version: manifest.version,
        extensionBuild,
        hostBuild,
        revision,
        node,
        chrome,
        blocked,
        socketPath,
        otherId: !!otherId,
        previousSocket: otherProject ? previousSocket : null,
        previousId: otherId && typeof config?.extensionId === "string" ? config.extensionId : null,
      },
    };
  }

  async function install(revision, confirmMigration = false) {
    const { status, changes, binaryValid, inputHash, registeredPath, binary } = plan();
    if (status.revision !== revision) throw new Error("安装状态已变化，请重新检测后确认");
    if (status.blocked) throw new Error(status.blocked);
    if ((status.previousSocket || status.otherId) && !confirmMigration)
      throw new Error("请先确认迁移已有的扩展 ID 或项目连接");
    if (status.state === "current") return status;
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    if (windows) {
      if (!windowsLauncher) ensureRuntime(project);
    } else fs.chmodSync(home, 0o700);
    const stage = path.join(home, ".installing");
    try {
      fs.mkdirSync(stage, { mode: 0o700 });
    } catch {
      throw new Error("本地组件正在安装或目录不可写，请检查 " + stage);
    }
    let registryChanged = false;
    const backups = [];
    let keepBackups = false;
    const staged = [];
    const tempManifest = registration + "." + randomUUID() + ".tmp";
    try {
      const nextBinary = path.join(stage, path.basename(binary));
      if (!binaryValid) {
        await buildHelper(input, nextBinary);
        staged.push([nextBinary, binary]);
      }
      const config = {
        version: 1,
        ...(windows
          ? { node, helper: path.basename(binary), pipeKey: randomBytes(32).toString("hex") }
          : {}),
        extensionId,
        socketPath,
        build: status.hostBuild,
        inputHash,
        binaryHash: hash(fs.readFileSync(binaryValid ? binary : nextBinary)),
      };
      if (!manual) fs.mkdirSync(extension, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(registration), { recursive: true });
      // Commit registration last. Existing Chrome data, keys and unknown files are never replaced.
      changes.unshift([host, Buffer.from(JSON.stringify(config))]);
      for (const [file, data] of changes) {
        const temporary =
          file === registration ? tempManifest : path.join(stage, "next-" + staged.length);
        fs.writeFileSync(temporary, data, { flag: "wx", mode: file === launcher ? 0o700 : 0o600 });
        staged.push([temporary, file]);
      }
      const latest = plan().status;
      if (latest.revision !== revision || latest.blocked)
        throw new Error("安装期间文件或连接状态已变化，请重新检测");
      for (const [temporary, file] of staged) {
        const backup = fs.existsSync(file) ? path.join(stage, "previous-" + backups.length) : null;
        if (backup) fs.copyFileSync(file, backup);
        replace(temporary, file);
        backups.push([backup, file]);
      }
      if (windows && registeredPath !== registration) {
        registry.write(registration);
        registryChanged = true;
      }
      const result = plan().status;
      if (result.state !== "current") throw new Error("本地组件安装校验失败");
      return result;
    } catch (error) {
      if (registryChanged) {
        try {
          registry.write(registeredPath);
        } catch {
          keepBackups = true;
        }
      }
      for (const [backup, file] of backups.reverse()) {
        try {
          if (backup) fs.renameSync(backup, file);
          else fs.rmSync(file, { force: true });
        } catch {
          keepBackups = true;
        }
      }
      if (keepBackups) throw new Error("恢复旧版本时遇到错误，请检查保留的备份目录 " + stage);
      throw error;
    } finally {
      fs.rmSync(tempManifest, { force: true });
      if (!keepBackups) fs.rmSync(stage, { recursive: true, force: true });
    }
  }
  return { inspect: () => plan().status, install };
}
