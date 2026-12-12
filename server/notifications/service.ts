import { createHash } from "node:crypto";
import { assertServiceOpen } from "../service-lifecycle";
import { rankingMessage, sendGmail, testMessage } from "./gmail";
import {
  EmailError,
  openEmailVault,
  parseEmailSettings,
  type EmailSettings,
  type EmailStatus,
  type EmailVault,
} from "./settings";

type ReadRanking = typeof import("../analysis/controller").pendingRecommendationEmail;
const interval = 60_000;
const retryDelay = 5 * interval;

export class EmailNotifications {
  private settings?: EmailSettings;
  private loading?: Promise<EmailVault>;
  private activity: Pick<
    EmailStatus,
    "lastCheckedAt" | "lastSentAt" | "lastSentCount" | "error" | "retryAt"
  > = {};
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private unsavedReceipt?: () => void;
  private readonly shutdown = new AbortController();
  private editing = false;

  constructor(
    private readonly openVault = openEmailVault,
    private readonly send = sendGmail,
    private readonly readRanking: ReadRanking = async (hash, signal) =>
      (await import("../analysis/controller")).pendingRecommendationEmail(hash, signal),
  ) {}

  private load() {
    return (this.loading ??= (async () => {
      try {
        const entry = await this.openVault();
        const value = await entry.getPassword();
        if (value) this.configure(parseEmailSettings(JSON.parse(value)));
        return entry;
      } catch {
        this.loading = undefined;
        throw new EmailError("无法读取邮件设置，请检查系统钥匙串是否已解锁后重试", 503);
      }
    })());
  }

  async status(): Promise<EmailStatus> {
    await this.load();
    return {
      enabled: this.settings?.enabled ?? false,
      sender: this.settings?.sender ?? "",
      senderName: this.settings?.senderName ?? "",
      recipient: this.settings?.recipient ?? "",
      hasPassword: !!this.settings?.appPassword,
      ...this.activity,
    };
  }

  async update(action: "save" | "test" | "clear", input: Record<string, unknown>) {
    if (this.editing) throw new EmailError("正在处理邮件设置，请稍后重试", 409);
    this.editing = true;
    try {
      const entry = await this.load();
      assertServiceOpen();
      const next = action === "clear" ? undefined : parseEmailSettings(input, this.settings);
      if (action === "test" && next) {
        await this.send(next, testMessage);
        return { sent: true };
      }
      try {
        if (next) await entry.setPassword(JSON.stringify(next));
        else await entry.deleteCredential();
      } catch {
        throw new EmailError("无法更新系统钥匙串，邮件设置未更改", 503);
      }
      this.configure(next);
      return await this.status();
    } finally {
      this.editing = false;
    }
  }

  private configure(next?: EmailSettings) {
    clearTimeout(this.timer);
    this.settings = next;
    this.activity = {};
    if (!this.pending) this.schedule(0);
  }

  private schedule(delay: number) {
    if (!this.settings?.enabled || this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      const settings = this.settings!;
      this.pending = this.check(settings).finally(() => {
        this.pending = undefined;
        this.schedule(settings !== this.settings ? 0 : this.activity.error ? retryDelay : interval);
      });
    }, delay);
    this.timer.unref();
  }

  private async check(settings: EmailSettings) {
    const { signal } = this.shutdown;
    try {
      // A transient SQLite error after SMTP acceptance should retry the write, not the mail.
      this.saveReceipt();
      const hash = createHash("sha256").update(settings.recipient).digest("hex");
      const batch = await this.readRanking(hash, signal);
      if (signal.aborted || settings !== this.settings) return;
      this.activity.lastCheckedAt = Date.now();
      if (batch.ranking.length) {
        await this.send(settings, rankingMessage(batch.ranking));
        // Once accepted, record the actual recipient even if settings changed in flight.
        if (settings === this.settings) {
          this.activity.lastSentAt = Date.now();
          this.activity.lastSentCount = batch.ranking.length;
        }
        this.unsavedReceipt = batch.markSent;
        this.saveReceipt();
        if (settings !== this.settings) return;
      }
      delete this.activity.error;
      delete this.activity.retryAt;
    } catch (error) {
      if (signal.aborted || settings !== this.settings) return;
      this.activity.error = this.unsavedReceipt
        ? "Gmail 已接受邮件，发送记录暂时无法保存"
        : error instanceof EmailError
          ? error.message
          : "无法读取推荐榜";
      this.activity.retryAt = Date.now() + retryDelay;
    }
  }

  private saveReceipt() {
    this.unsavedReceipt?.();
    this.unsavedReceipt = undefined;
  }

  async stop() {
    this.shutdown.abort();
    clearTimeout(this.timer);
    await this.pending;
    this.saveReceipt();
  }
}

const key = Symbol.for("cbg.email-notifications.v1");
const runtime = globalThis as typeof globalThis & { [key]?: EmailNotifications };

export function emailNotifications() {
  assertServiceOpen();
  return (runtime[key] ??= new EmailNotifications());
}

export function initializeEmailNotifications() {
  // An unavailable keychain must not prevent starting collection. Opening settings retries it.
  void emailNotifications()
    .status()
    .catch(() => {});
}

export async function shutdownEmailNotifications() {
  const current = runtime[key];
  delete runtime[key];
  await current?.stop();
}
