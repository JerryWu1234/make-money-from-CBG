#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createInstaller } from "./installation.mjs";
import { HOST_FILES } from "./install-plan.mjs";
const base = path.dirname(fileURLToPath(import.meta.url));
const home = path.join(os.homedir(), "Library/Application Support/CBGAccess");
const manifest = path.join(
  os.homedir(),
  "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.cbg.access_bridge.json",
);
if (process.argv.includes("--uninstall")) {
  fs.rmSync(manifest, { force: true });
  // Remove only the dedicated host files; never Chrome profiles, browser data, or collected evidence.
  for (const name of HOST_FILES) fs.rmSync(path.join(home, name), { force: true });
  console.log("Native messaging registration removed; browser profiles and evidence retained.");
  process.exit(0);
}
const extensionId = process.argv[2],
  socketPath = process.argv[3];
if (
  process.platform !== "darwin" ||
  !/^[a-p]{32}$/.test(extensionId || "") ||
  !socketPath ||
  !path.isAbsolute(socketPath) ||
  socketPath.length > 100 ||
  socketPath.split("").some((character) => [0, 10, 13].includes(character.charCodeAt(0)))
)
  throw new Error("Usage: node install.mjs EXTENSION_ID ABSOLUTE_SOCKET_PATH (macOS only)");
// Preserve the old explicit-ID command for developers who load an unpacked source tree.
const installer = createInstaller({
  project: path.resolve(base, "../.."),
  manual: { extensionId, socketPath },
});
const current = installer.inspect();
await installer.install(current.revision, true);
console.log(
  `Installed ${manifest}. Confirm Accessibility and Input Monitoring for the application shown by macOS. No permissions were changed.`,
);
