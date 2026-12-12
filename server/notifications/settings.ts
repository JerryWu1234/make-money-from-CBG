import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { AsyncEntry } from "@napi-rs/keyring";

export type EmailSettings = {
  enabled: boolean;
  sender: string;
  senderName: string;
  recipient: string;
  appPassword: string;
};

export type EmailStatus = Omit<EmailSettings, "appPassword"> & {
  hasPassword: boolean;
  lastCheckedAt?: number;
  lastSentAt?: number;
  lastSentCount?: number;
  error?: string;
  retryAt?: number;
};

export class EmailError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function address(value: unknown, label: string) {
  const email = typeof value === "string" ? value.trim() : "";
  const [user, domain, extra] = email.split("@");
  if (
    email.length > 254 ||
    !user ||
    user.length > 64 ||
    !/^[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*$/i.test(user) ||
    !domain?.includes(".") ||
    !domain.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ||
    extra !== undefined
  )
    throw new EmailError(`请填写一个有效的${label}邮箱`);
  return email.toLowerCase();
}

export function parseEmailSettings(
  input: Record<string, unknown>,
  saved?: EmailSettings,
): EmailSettings {
  const {
    enabled = saved?.enabled,
    sender: from = saved?.sender,
    recipient: to = saved?.recipient,
    senderName = saved?.senderName ?? "",
  } = input;
  if (typeof enabled !== "boolean") throw new EmailError("请选择是否开启邮件通知");
  const sender = address(from, "发件人");
  const recipient = address(to, "收件人");
  if (typeof senderName !== "string" || senderName.length > 60 || /[\r\n]/.test(senderName))
    throw new EmailError("发件人名称不能换行，最多 60 个字符");
  if (input.appPassword !== undefined && typeof input.appPassword !== "string")
    throw new EmailError("应用专用密码格式错误");
  const appPassword =
    input.appPassword?.replace(/\s/g, "") || (sender === saved?.sender && saved.appPassword);
  if (!appPassword || !/^[a-z0-9]{16}$/i.test(appPassword))
    throw new EmailError("请填写此发件人对应的 16 位 Google 应用专用密码");
  return { enabled, sender, senderName: senderName.trim(), recipient, appPassword };
}

export type EmailVault = Pick<AsyncEntry, "getPassword" | "setPassword" | "deleteCredential">;

// One atomic keychain item per project. No credentials in SQLite, Vite's root or log exports.
export async function openEmailVault(): Promise<EmailVault> {
  return projectEmailVault((await import("@napi-rs/keyring")).AsyncEntry);
}

export function projectEmailVault(Entry: typeof AsyncEntry): EmailVault {
  const project = createHash("sha256").update(realpathSync(process.cwd())).digest("hex");
  return new Entry("make-money-from-cbg.gmail", project);
}
