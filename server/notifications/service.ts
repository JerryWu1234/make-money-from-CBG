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
const retryDelay = 5 * 60_000;

export class EmailNotifications {
  private settings?: EmailSettings;
  private loading?: Promise<EmailVault>;
  private activity: Pick<
    EmailStatus,
    "lastCheckedAt" | "lastSentAt" | "lastSentCount" | "error" | "retryAt"
  > = {};
  private retry?: ReturnType<typeof setTimeout>;
  private readonly changed = new Set<string>();
  private reconcile = false;
  private pending?: Promise<void>;
  private unsavedReceipt?: () => void;
  private readonly shutdown = new AbortController();
  private editing = false;

  constructor(
    private readonly openVault = openEmailVault,
    private readonly send = sendGmail,
    private readonly readRanking: ReadRanking = async (hash, signal, keys) =>
      (await import("../analysis/controller")).pendingRecommendationEmail(hash, signal, keys),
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
        throw new EmailError("无法读取邮件设置，请检查系统钥匙串或 Windows 凭据管理器后重试", 503);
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
        throw new EmailError("无法更新系统凭据，邮件设置未更改", 503);
      }
      this.configure(next);
      return await this.status();
    } finally {
      this.editing = false;
    }
  }

  private configure(next?: EmailSettings) {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.changed.clear();
    this.reconcile = false;
    this.settings = next;
    this.activity = {};
    this.notify();
  }

  // A missing key list means startup, enabling notifications or a global rule change.
  notify(keys?: readonly string[]) {
    if (!this.settings?.enabled || this.shutdown.signal.aborted || keys?.length === 0) return;
    // New results should not sit behind a failed delivery's retry timer.
    clearTimeout(this.retry);
    this.retry = undefined;
    this.enqueue(keys);
    this.drain();
  }

  private enqueue(keys?: readonly string[]) {
    if (!keys) this.reconcile = true;
    else if (!this.reconcile) for (const key of keys) this.changed.add(key);
  }

  private drain() {
    if (this.pending || this.retry || this.shutdown.signal.aborted) return;
    if (!this.settings?.enabled || (!this.reconcile && !this.changed.size)) return;
    // Coalesce synchronous commits. Arrivals during a read or SMTP send stay queued.
    this.pending = Promise.resolve()
      .then(async () => {
        if (!this.settings?.enabled || this.shutdown.signal.aborted) return;
        const keys = this.reconcile ? undefined : [...this.changed];
        this.changed.clear();
        this.reconcile = false;
        await this.check(this.settings, keys);
      })
      .finally(() => {
        this.pending = undefined;
        this.drain();
      });
  }

  private async check(settings: EmailSettings, keys?: string[]) {
    const { signal } = this.shutdown;
    try {
      // A transient SQLite error after SMTP acceptance should retry the write, not the mail.
      this.saveReceipt();
      const hash = createHash("sha256").update(settings.recipient).digest("hex");
      const batch = await this.readRanking(hash, signal, keys);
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
        if (batch.hasMore) this.notify(keys);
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
      const arrived = this.reconcile || this.changed.size > 0;
      this.enqueue(keys);
      if (arrived) return;
      this.activity.retryAt = Date.now() + retryDelay;
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.drain();
      }, retryDelay);
      this.retry.unref();
    }
  }

  private saveReceipt() {
    this.unsavedReceipt?.();
    this.unsavedReceipt = undefined;
  }

  async stop() {
    this.shutdown.abort();
    clearTimeout(this.retry);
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

export function notifyRecommendationChanges(keys?: readonly string[]) {
  runtime[key]?.notify(keys);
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
