import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireCodexRuntime } from "./codex-runtime.mjs";
import {
  buildInput,
  chromeExecutable,
  ensureRuntime,
  windowsCodex,
  windowsOpenFiles,
} from "./windows.mjs";
import { bridgeAddress, pipeServer, connectPipe } from "../native/cbg-access/windows-bridge.mjs";

export async function checkPipe(address) {
  const key = randomBytes(32);
  let accepted = 0;
  const server = pipeServer(
    address,
    (socket) => {
      accepted++;
      socket.on("error", () => socket.destroy());
      socket.once("data", (bytes) => socket.end(bytes));
    },
    () => key,
  );
  server.listen(address);
  await once(server, "listening");
  try {
    const probe = async (secret) => {
      const client = connectPipe(address, secret);
      client.setTimeout(4000, () => client.destroy(new Error("管道连接超时")));
      try {
        await once(client, "secureConnect");
        assert.equal(client.authorized, true);
        client.write("ping");
        const [bytes] = await once(client, "data");
        assert.equal(bytes.toString(), "ping");
      } finally {
        client.destroy();
      }
    };
    await assert.rejects(probe(randomBytes(32).toString("hex")));
    assert.equal(accepted, 0);
    await probe(key.toString("hex"));
    assert.equal(accepted, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function checkRuntime(root) {
  const projectRoot = join(root, "项目 A"),
    userHome = join(root, "用户");
  mkdirSync(projectRoot);
  mkdirSync(userHome);
  const options = { projectRoot, userHome };
  const lease = await acquireCodexRuntime(options);
  try {
    await lease.clean();
    await assert.rejects(acquireCodexRuntime(options), /已有服务/);
    const held = join(lease.directory, "test file.txt");
    const fd = openSync(held, "wx");
    try {
      assert.deepEqual(await windowsOpenFiles(lease.directory), [held]);
    } finally {
      closeSync(fd);
    }
    assert.deepEqual(await windowsOpenFiles(lease.directory), []);
  } finally {
    await lease.release();
  }
  await (await acquireCodexRuntime(options)).release();
  const stub = join(projectRoot, "mock cli.cjs");
  writeFileSync(
    stub,
    'process.stdout.write(JSON.stringify([process.argv.slice(2),require("fs").readFileSync(0,"utf8")]))',
  );
  const runner = windowsCodex(stub, process.env);
  const args = ['测试 "hello"', "末尾\\", "& % !"];
  const output = execFileSync(runner.executable, ["exec", ...args], {
    env: runner.env,
    windowsHide: true,
    encoding: "utf8",
    timeout: 10000,
    input: "输入",
  });
  assert.deepEqual(JSON.parse(output), [["exec", "--ephemeral", ...args], "输入"]);
  await buildInput(join(process.cwd(), "native/cbg-access/Input.cs"), join(root, "input.exe"));
  await checkPipe(bridgeAddress(root));
}

async function main() {
  assert.ok(
    process.platform === "win32" && process.arch === "x64",
    "请使用 Windows 11 x64 运行自检。",
  );
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cbg-check-")));
  try {
    const env = { ...process.env, CODEX_HOME: root, CODEX_SQLITE_HOME: root };
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"])
      delete env[key];
    const sdk = createRequire(import.meta.resolve("@openai/codex-sdk"));
    const cli = join(dirname(sdk.resolve("@openai/codex/package.json")), "bin/codex.js");
    const run = { timeout: 15000, windowsHide: true, env, encoding: "utf8" };
    execFileSync(ensureRuntime(), ["--self-test"], run);
    const version = execFileSync(process.execPath, [cli, "--version"], run);
    assert.match(version, /codex/i);
    assert.equal(typeof (await import("@napi-rs/keyring")).AsyncEntry, "function");
    if (!chromeExecutable()) console.warn("未找到 Google Chrome。采集前请安装正式版 Chrome。");
    if (!process.argv.includes("--startup")) await checkRuntime(root);
    console.log("本地组件自检通过。", version.trim());
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
