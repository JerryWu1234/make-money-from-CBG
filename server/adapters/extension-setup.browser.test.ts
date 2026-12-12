import { expect, it, vi } from "vite-plus/test";
import { chromium } from "playwright-core";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInstaller } from "../../native/cbg-access/installation.mjs";
import { ExtensionNativeRuntime } from "./extension-native";

it.skipIf(process.platform !== "darwin")(
  "loads the installed copy in a temporary Chrome profile and checks its real ID, host and page builds",
  async () => {
    const home = fs.mkdtempSync("/private/tmp/cbg-installed-setup-");
    const db = new DatabaseSync(":memory:");
    const profile = path.join(home, "Library/Application Support/Google/Chrome");
    const socketPath = path.join(home, "data/cbg-access.sock");
    const runtime = new ExtensionNativeRuntime({
      db,
      socketPath,
      stopEpoch: () => 0,
      onRisk: () => {},
      runAction: async () => {
        throw new Error("The setup probe must never request input");
      },
    });
    let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
    try {
      // Use a temporary checkout, profile, HOME and socket. Compile out all input and real event taps.
      for (const folder of ["extension", "native"])
        fs.cpSync(folder, path.join(home, folder), { recursive: true });
      const installer = createInstaller({
        userHome: home,
        project: home,
        buildHelper: async (source, out) => {
          execFileSync("/usr/bin/clang", [
            "-fobjc-arc",
            "-fblocks",
            "-DCBG_INPUT_TEST_MONITOR=1",
            source,
            "-o",
            out,
            "-framework",
            "Cocoa",
            "-framework",
            "ApplicationServices",
          ]);
        },
      });
      const disk = await installer.install(installer.inspect().revision);
      const launch = path.join(disk.extension, "../launch-host");
      fs.writeFileSync(
        launch,
        fs.readFileSync(launch, "utf8").replace("#!/bin/sh", "#!/bin/sh\nexport HOME=" + home),
      );
      await runtime.start();
      context = await chromium.launchPersistentContext(profile, {
        channel: "chrome",
        headless: true,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging"],
      });
      const fixture = "https://xyq.cbg.163.com/";
      await context.route("**/*", (route) =>
        route.request().url() === fixture
          ? route.fulfill({
              contentType: "text/html",
              body: '<!doctype html><html><body><a href="/logout">退出</a></body></html>',
            })
          : route.abort(),
      );
      const session = await context.browser()!.newBrowserCDPSession();
      const loaded = await session.send("Extensions.loadUnpacked", { path: disk.extension });
      expect(loaded.id).toBe(disk.extensionId);
      await vi.waitFor(
        async () => {
          const result = await runtime.setupStatus(disk);
          expect(result).toMatchObject({
            connection: "online",
            page: "closed",
            permissions: { inputMonitorActive: true },
          });
        },
        { timeout: 10000, interval: 250 },
      );
      const page = await context.newPage();
      await page.goto(fixture);
      await vi.waitFor(
        async () => {
          const result = await runtime.setupStatus(disk);
          expect(result.connection).toBe("online");
          expect(["select", "waiting", "logged-in", "login"]).toContain(result.page);
        },
        { timeout: 7000, interval: 250 },
      );
      expect((await runtime.setupStatus({ ...disk, extensionBuild: "future" })).connection).toBe(
        "reload",
      );
    } finally {
      await context?.close();
      await runtime.close();
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
  35000,
);
