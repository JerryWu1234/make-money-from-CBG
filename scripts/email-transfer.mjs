import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, lstatSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { projectEmailVault, parseEmailSettings } from "../server/notifications/settings.ts";

// Only the local terminal can request a transfer. Never expose an export endpoint to web pages.
const magic = Buffer.from("CBG-email-v1\n");
const maximum = 8192;
function derive(password, salt) {
  if (typeof password !== "string" || password.length < 12 || password.length > 256)
    throw new Error("请输入 12 到 256 个字符的独立迁移口令。");
  return scryptSync(password.normalize("NFC"), salt, 32, {
    N: 131072,
    r: 8,
    p: 1,
    maxmem: 192 * 1024 * 1024,
  });
}

export function sealEmail(settings, password) {
  const data = parseEmailSettings(settings);
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const key = derive(password, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(magic);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
    return Buffer.concat([magic, salt, iv, cipher.getAuthTag(), bytes]);
  } finally {
    key.fill(0);
  }
}

export function unsealEmail(bytes, password) {
  const offset = magic.length;
  if (
    bytes.length <= offset + 44 ||
    bytes.length > maximum ||
    !bytes.subarray(0, offset).equals(magic)
  )
    throw new Error("请选择藏宝阁助手导出的邮箱设置文件。");
  const part = (start, end) => bytes.subarray(offset + start, offset + end);
  const key = derive(password, part(0, 16));
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, part(16, 28));
    cipher.setAAD(magic);
    cipher.setAuthTag(part(28, 44));
    const text = Buffer.concat([cipher.update(bytes.subarray(offset + 44)), cipher.final()]);
    try {
      return parseEmailSettings(JSON.parse(text.toString("utf8")));
    } finally {
      text.fill(0);
    }
  } catch {
    throw new Error("口令不正确或文件已损坏，未更改已有设置。");
  } finally {
    key.fill(0);
  }
}

export async function transfer(action, file, vault, ask) {
  const previous = await vault.getPassword();
  if (action === "export") {
    if (!previous) throw new Error("当前项目没有保存过邮箱设置，请从原 Mac 项目目录运行。");
    const key = await ask("设置独立迁移口令（至少 12 个字符，输入不回显）");
    if (key !== (await ask("请再输入一次迁移口令"))) throw new Error("两次口令不一致。");
    const bytes = sealEmail(JSON.parse(previous), key);
    try {
      writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
    } catch {
      throw new Error("文件已存在或不可写。请先移走同名文件，再重新导出。");
    }
    return;
  }
  if (action !== "import") throw new Error("请选择 export 或 import。");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maximum)
    throw new Error("请将 CBG-email.cbgmail 放到当前用户主目录后重试。");
  const data = unsealEmail(readFileSync(file), await ask("输入导出时设置的迁移口令（输入不回显）"));
  if (previous && (await ask("此项目已有邮箱设置。确认替换请输入 YES")) !== "YES")
    throw new Error("已取消，没有替换邮箱设置。");
  if ((await vault.getPassword()) !== previous) throw new Error("原配置发生变化，请重新导入。");
  await vault.setPassword(JSON.stringify(data));
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 3)
    throw new Error("请在本机交互式终端运行。");
  const action = process.argv[2],
    file = join(homedir(), "CBG-email.cbgmail");
  const muted = new Writable({
    write(_data, _encoding, done) {
      done();
    },
  });
  const reader = createInterface({
    input: process.stdin,
    output: muted,
    terminal: true,
    historySize: 0,
  });
  reader.on("SIGINT", () => reader.close());
  console.log("只转移邮件通知设置和应用专用密码。请勿使用邮箱登录密码作为迁移口令。");
  try {
    // A linked worktree can export from the original checkout without copying its dependencies.
    const require = createRequire(join(process.cwd(), "package.json"));
    const vault = projectEmailVault(require("@napi-rs/keyring").AsyncEntry);
    await transfer(action, file, vault, async (message) => {
      console.log(message);
      return reader.question("");
    });
    console.log(
      action === "export"
        ? "已加密导出至 " + file
        : "已写入本项目的系统凭据存储。重启助手后生效，请妥善保管或删除迁移文件。",
    );
  } finally {
    reader.close();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await main().catch((error) => {
    console.error(
      error?.message && /^[\u4e00-\u9fff]/.test(error.message)
        ? error.message
        : "未能完成邮箱转移，请检查本机系统凭据存储和文件。",
    );
    process.exitCode = 1;
  });
