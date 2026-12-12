import type { PageSnapshot } from "./contracts";

type Permissions = {
  accessibility: boolean;
  inputMonitoring: boolean;
  inputMonitorActive: boolean;
};
export interface SetupCheck {
  connection:
    | "offline"
    | "reconnect"
    | "reload"
    | "monitor-failed"
    | "online"
    | "unknown"
    | "wrong-id";
  permissions?: Permissions;
  page?: "paused" | "closed" | "refresh" | "select" | "login" | "logged-in" | "waiting";
}
function permissions(value: unknown): Permissions | undefined {
  const p = value as Partial<Permissions> | undefined;
  if (
    typeof p?.accessibility !== "boolean" ||
    typeof p.inputMonitoring !== "boolean" ||
    typeof p.inputMonitorActive !== "boolean"
  )
    return;
  return {
    accessibility: p.accessibility,
    inputMonitoring: p.inputMonitoring,
    inputMonitorActive: p.inputMonitorActive,
  };
}

type ProbeSession = {
  connected: () => boolean;
  query: (command: "status" | "setup") => Promise<Record<string, unknown>>;
  snapshot: () => Promise<Pick<PageSnapshot, "access" | "authenticated" | "loading" | "context">>;
};

// Keep only the startup failure briefly: the helper exits when no input monitor can be created.
// Successful checks always require a live response from the current socket.
export class SetupProbe {
  private host?: { build: unknown; id: unknown };
  private failed?: { at: number; permissions?: Permissions };
  reset() {
    this.host = undefined;
    this.failed = undefined;
  }
  hello(message: Record<string, unknown>) {
    this.host = { build: message.build, id: message.extensionId };
  }
  failure(message: Record<string, unknown>) {
    if (
      message.reason === "input-monitor-startup-failed" ||
      message.reason === "input-monitor-startup-timeout"
    )
      this.failed = { at: Date.now(), permissions: permissions(message.permissions) };
  }
  async check(
    expected: { extensionId: string; extensionBuild: string; hostBuild: string },
    session: ProbeSession,
  ): Promise<SetupCheck> {
    const host = this.host;
    if (
      host?.build === expected.hostBuild &&
      host?.id === expected.extensionId &&
      this.failed &&
      Date.now() - this.failed.at < 45000
    )
      return { connection: "monitor-failed", permissions: this.failed.permissions };
    if (!session.connected()) return { connection: "offline" };
    if (!host) return { connection: "unknown" };
    if (host.id && host.id !== expected.extensionId) return { connection: "wrong-id" };
    if (host.build !== expected.hostBuild || host.id !== expected.extensionId)
      return { connection: "reconnect" };
    const [status, worker] = await Promise.all([
      session.query("status").catch(() => null),
      session.query("setup").catch(() => null),
    ]);
    if (!session.connected() || this.host !== host) return { connection: "offline" };
    const auth = status?.ok === true ? permissions(status.permissions) : undefined;
    if (!worker?.ok || worker.posted !== false) return { connection: "unknown", permissions: auth };
    if (worker.extensionId !== expected.extensionId) return { connection: "wrong-id" };
    if (worker.extensionBuild !== expected.extensionBuild)
      return { connection: "reload", permissions: auth };
    const result: SetupCheck = { connection: "online", permissions: auth };
    if (worker.paused === true) result.page = "paused";
    else if (worker.hasTab !== true) result.page = "closed";
    else if (worker.contentBuild !== expected.extensionBuild) result.page = "refresh";
    else if (!worker.boundPage) result.page = "select";
    else {
      const snapshot = await session.snapshot().catch(() => null);
      if (!session.connected() || this.host !== host) return { connection: "offline" };
      result.page =
        !snapshot || snapshot.context.pageId !== worker.boundPage || snapshot.loading
          ? "waiting"
          : snapshot.access === "login"
            ? "login"
            : snapshot.access === "normal" && snapshot.authenticated === true
              ? "logged-in"
              : "waiting";
    }
    return result;
  }
}
