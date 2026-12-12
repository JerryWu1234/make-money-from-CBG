import { afterEach, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInstaller, unpackedId } from "../../native/cbg-access/installation.mjs";
const homes: string[] = [];
function fixture() {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "cbg-setup-test-"));
  homes.push(userHome);
  const buildHelper = vi.fn(async (_src: string, out: string) => {
    fs.writeFileSync(out, "test-program", { mode: 0o700 });
  });
  const options = { userHome, platform: "darwin" as const, buildHelper };
  const app = createInstaller(options);
  return { app, userHome, options, buildHelper };
}
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

it.skipIf(process.platform !== "darwin")(
  "compiles and runs the real no-input self-test in an isolated home",
  async () => {
    const { userHome } = fixture();
    const installer = createInstaller({ userHome });
    const initial = installer.inspect();
    expect(initial.state).toBe("missing");
    expect(fs.readdirSync(userHome)).toEqual([]);
    const disk = await installer.install(initial.revision);
    expect(disk.state).toBe("current");
    const directory = path.dirname(disk.extension);
    const registration = path.join(
      userHome,
      "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.cbg.access_bridge.json",
    );
    expect(JSON.parse(fs.readFileSync(registration, "utf8"))).toMatchObject({
      allowed_origins: ["chrome-extension://" + disk.extensionId + "/"],
      path: path.join(directory, "launch-host"),
    });
    expect(fs.statSync(path.join(directory, "host.json")).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(disk.extension).sort()).toEqual(
      fs.readdirSync("extension/cbg-access").sort(),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(disk.extension, "manifest.json"), "utf8")).version_name,
    ).toBe(disk.extensionBuild);
    expect(unpackedId(disk.extension)).toMatch(/^[a-p]{32}$/);
    expect(unpackedId(disk.extension)).not.toBe(unpackedId(path.resolve("extension/cbg-access")));
    expect(JSON.parse(fs.readFileSync(path.join(directory, "host.json"), "utf8"))).toMatchObject({
      extensionId: disk.extensionId,
      build: disk.hostBuild,
      socketPath: path.resolve("data/cbg-access.sock"),
    });
    const time = fs.statSync(registration).ino;
    expect(await installer.install(disk.revision)).toEqual(disk);
    expect(fs.statSync(registration).ino).toBe(time);
  },
  20000,
);

it("keeps an explicit developer ID and socket without installing a second extension", async () => {
  const { app, options } = fixture();
  const manual = { extensionId: "a".repeat(32), socketPath: "/tmp/cbg-dev.sock" };
  const installer = createInstaller({ ...options, manual });
  const disk = await installer.install(installer.inspect().revision, true);
  expect(disk).toMatchObject({ ...manual, state: "current" });
  expect(fs.existsSync(disk.extension)).toBe(false);
  expect(app.inspect()).toMatchObject({ otherId: true, previousSocket: manual.socketPath });
  await expect(app.install(app.inspect().revision)).rejects.toThrow("迁移");
});

it("does not recompile for a script-only update and rejects obsolete confirmations", async () => {
  const { app, buildHelper } = fixture();
  const before = app.inspect();
  const installed = await app.install(before.revision);
  const file = path.join(installed.extension, "main.js");
  fs.writeFileSync(file, "old version");
  expect(app.inspect().state).toBe("update");
  await expect(app.install(installed.revision)).rejects.toThrow("变化");
  const updated = await app.install(app.inspect().revision);
  expect(updated.state).toBe("current");
  expect(buildHelper).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(file)).toEqual(fs.readFileSync("extension/cbg-access/main.js"));
  const input = path.join(installed.extension, "..", "cbg-input");
  fs.writeFileSync(input, "damaged");
  expect(app.inspect().state).toBe("repair");
  expect((await app.install(app.inspect().revision)).state).toBe("current");
  expect(buildHelper).toHaveBeenCalledTimes(2);
});

it("confirms project or ID migration and rolls back failed replacement without touching unrelated files", async () => {
  const { app, options } = fixture();
  const initial = await app.install(app.inspect().revision);
  const home = path.dirname(initial.extension);
  const host = path.join(home, "host.json");
  const file = path.join(initial.extension, "service-worker.js");
  fs.writeFileSync(path.join(home, "keep.txt"), "keep");
  const original = JSON.stringify({
    version: 1,
    extensionId: "b".repeat(32),
    socketPath: "/private/tmp/other-project/data/cbg-access.sock",
  });
  fs.writeFileSync(host, original);
  fs.writeFileSync(file, "old");
  const changes = app.inspect();
  expect(changes.otherId).toBe(true);
  expect(changes.previousSocket).toContain("other-project");
  await expect(app.install(changes.revision)).rejects.toThrow("迁移");
  const conflict = createInstaller({
    ...options,
    replace: (from, to) => {
      if (to === file) throw new Error("fixture failure");
      fs.renameSync(from, to);
    },
  });
  await expect(conflict.install(changes.revision, true)).rejects.toThrow("fixture failure");
  expect(fs.readFileSync(file, "utf8")).toBe("old");
  expect(fs.readFileSync(host, "utf8")).toBe(original);
  expect(fs.readFileSync(path.join(home, "keep.txt"), "utf8")).toBe("keep");
  expect((await app.install(changes.revision, true)).state).toBe("current");
});

it("serializes installs, refuses linked targets and preserves the old copy if compilation fails", async () => {
  const { app, options, buildHelper } = fixture();
  const initial = app.inspect();
  const running = app.install(initial.revision);
  await expect(createInstaller(options).install(initial.revision)).rejects.toThrow("正在安装");
  const disk = await running;
  const file = path.join(disk.extension, "..", "cbg-input");
  fs.writeFileSync(file, "old-program");
  buildHelper.mockRejectedValueOnce(new Error("compile failed"));
  await expect(app.install(app.inspect().revision)).rejects.toThrow("compile failed");
  expect(fs.readFileSync(file, "utf8")).toBe("old-program");
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(disk.extension, "main.js"), file);
  expect(() => app.inspect()).toThrow("常规文件");
});
