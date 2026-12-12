import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInstaller, unpackedId } from "../native/cbg-access/installation.mjs";
import { bridgeAddress, registeredKey } from "../native/cbg-access/windows-bridge.mjs";
import { chromeDataDirectory } from "../server/chrome.ts";
import { chromeExecutable, compilerArgs } from "./windows.mjs";
import { checkPipe } from "./windows-check.mjs";
import { sealEmail, unsealEmail, transfer } from "./email-transfer.mjs";

function temporary(t) {
  const root = mkdtempSync(path.join(tmpdir(), "cbg-win-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

void test("Chrome paths, drive normalization, compiler arguments and project isolation", () => {
  const env = { LOCALAPPDATA: "C:\\本地 数据", ProgramFiles: "C:\\Program Files" };
  assert.equal(chromeDataDirectory("win32", env), "C:\\本地 数据\\Google\\Chrome\\User Data");
  assert.equal(
    chromeDataDirectory("win32", { CBG_CHROME_USER_DATA_DIR: "D:\\Other" }),
    "D:\\Other",
  );
  assert.equal(
    chromeExecutable(env, (file) => file.startsWith(env.ProgramFiles)),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  );
  assert.equal(unpackedId("c:\\测试\\CBG Access", "win32"), "cgapodkknoaffefeopopoighenhbifih");
  const address = bridgeAddress("D:\\Work\\仓库", "win32");
  assert.match(address, /^\\\\\.\\pipe\\cbg-access-[a-f0-9]{32}$/);
  assert.equal(address, bridgeAddress("d:/work/仓库", "win32"));
  assert.notEqual(address, bridgeAddress("D:\\Other", "win32"));
  assert.ok(
    compilerArgs("D:\\测试 文件.cs", "D:\\输出 1.exe", true).includes("/out:D:\\输出 1.exe"),
  );
});

function fixture(t) {
  const local = temporary(t);
  const registry = {
    value: null,
    read() {
      return this.value;
    },
    write(value) {
      this.value = value;
    },
  };
  const windowsLauncher = "C:\\CBG Helper\\launcher.exe";
  const installer = createInstaller({
    platform: "win32",
    local,
    registry,
    windowsLauncher,
    buildHelper: async (source, file) => {
      assert.equal(path.basename(source), "Input.cs");
      writeFileSync(file, "test-helper", { mode: 0o700 });
    },
  });
  return { local, registry, installer, windowsLauncher };
}

void test("Windows install registers a single origin, protects its key and rejects stale revisions", async (t) => {
  const { local, registry, installer, windowsLauncher } = fixture(t);
  const start = installer.inspect();
  assert.equal(start.state, "missing");
  const ready = await installer.install(start.revision);
  assert.equal(ready.state, "current");
  const manifest = JSON.parse(readFileSync(registry.value, "utf8"));
  assert.equal(manifest.path, windowsLauncher);
  assert.deepEqual(manifest.allowed_origins, ["chrome-extension://" + ready.extensionId + "/"]);
  const key = registeredKey(ready.socketPath, local);
  assert.equal(key.length, 32);
  assert.ok(!JSON.stringify(ready).includes(key.toString("hex")));
  assert.equal(registeredKey(ready.socketPath + "x", local), null);
  await assert.rejects(installer.install(start.revision), /状态已变化/);
  registry.value = "C:\\foreign.json";
  const conflict = installer.inspect();
  assert.ok(conflict.otherId);
  await assert.rejects(installer.install(conflict.revision), /确认迁移/);
  assert.equal(registry.value, "C:\\foreign.json");
  await installer.install(conflict.revision, true);
  assert.equal(installer.inspect().state, "current");
  assert.ok(!registeredKey(ready.socketPath, local).equals(key));
});

void test("a failed Windows registration rolls back staged files", async (t) => {
  const { local, registry, installer } = fixture(t);
  registry.write = () => {
    throw new Error("registry unavailable");
  };
  const start = installer.inspect();
  await assert.rejects(installer.install(start.revision), /registry unavailable/);
  assert.equal(installer.inspect().state, "missing");
  assert.equal(registeredKey(start.socketPath, local), null);
});

void test(
  "only the matching bridge key can reach the message handler",
  { timeout: 12000 },
  async (t) => {
    const root = temporary(t);
    await checkPipe(
      process.platform === "win32" ? bridgeAddress(root) : path.join(root, "test.sock"),
    );
  },
);

const email = {
  enabled: true,
  sender: "example@gmail.com",
  recipient: "recipient@example.com",
  senderName: "通知",
  appPassword: "abcdefghijklmnop",
};
const passphrase = "test passphrase for transfer";
void test("authenticated, randomized export contains only the email settings", () => {
  const bytes = sealEmail(
    { ...email, cookies: "do-not-transfer", database: "excluded" },
    passphrase,
  );
  assert.ok(!bytes.includes(email.appPassword) && !bytes.includes(email.sender));
  assert.ok(!bytes.equals(sealEmail(email, passphrase)));
  assert.deepEqual(unsealEmail(bytes, passphrase), email);
  assert.throws(() => unsealEmail(bytes, "wrong passphrase"), /口令不正确/);
  bytes[bytes.length - 1] ^= 1;
  assert.throws(() => unsealEmail(bytes, passphrase), /文件已损坏/);
  assert.throws(() => sealEmail(email, "short"), /12/);
  assert.throws(() => unsealEmail(Buffer.alloc(9000), passphrase), /导出/);
});

void test("transfer never overwrites a file or an existing credential without consent", async (t) => {
  const file = path.join(temporary(t), "CBG-email.cbgmail");
  let current = JSON.stringify(email),
    writes = 0;
  const vault = {
    async getPassword() {
      return current;
    },
    async setPassword(value) {
      current = value;
      writes++;
    },
  };
  const ask = async () => passphrase;
  await transfer("export", file, vault, ask);
  await assert.rejects(transfer("export", file, vault, ask), /文件已存在/);
  await assert.rejects(transfer("import", file, vault, ask), /已取消/);
  await assert.rejects(
    transfer("import", file, vault, async () => "incorrect password"),
    /口令不正确/,
  );
  assert.equal(writes, 0);
  current = null;
  await transfer("import", file, vault, ask);
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(current), email);
});
