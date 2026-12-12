import { expect, it, vi } from "vite-plus/test";
import { SetupProbe } from "./setup-probe";
import type { PageSnapshot } from "./contracts";
const expected = { extensionId: "a".repeat(32), extensionBuild: "v1-hash", hostBuild: "host-hash" };
const permissions = { accessibility: true, inputMonitoring: true, inputMonitorActive: true };
function fixture() {
  const probe = new SetupProbe();
  probe.hello({ build: expected.hostBuild, extensionId: expected.extensionId });
  const worker = {
    ok: true,
    posted: false,
    extensionId: expected.extensionId,
    extensionBuild: expected.extensionBuild,
    hasTab: true,
    contentBuild: expected.extensionBuild,
    boundPage: "page",
    paused: false,
  };
  const query = vi.fn(async (command: "setup" | "status") =>
    command === "setup" ? worker : { ok: true, permissions },
  );
  const session = {
    connected: () => true,
    query,
    snapshot: async () =>
      ({ context: { pageId: "page" }, authenticated: true, access: "normal" }) as PageSnapshot,
  };
  return { probe, worker, session, query, check: () => probe.check(expected, session) };
}
it("checks the live helper, worker and content builds using two read-only commands", async () => {
  const { worker, check, query } = fixture();
  expect(await check()).toEqual({ connection: "online", permissions, page: "logged-in" });
  expect(query.mock.calls).toEqual([["status"], ["setup"]]);
  worker.paused = true;
  expect((await check()).page).toBe("paused");
  worker.paused = false;
  worker.contentBuild = "older";
  expect((await check()).page).toBe("refresh");
  worker.hasTab = false;
  expect((await check()).page).toBe("closed");
  worker.extensionBuild = "older";
  expect((await check()).connection).toBe("reload");
  worker.extensionId = "other";
  expect((await check()).connection).toBe("wrong-id");
});
it("never promotes old socket results or disconnected permissions to a live check", async () => {
  const { probe, check, session, query } = fixture();
  const inFlight = check();
  probe.reset();
  expect(await inFlight).toEqual({ connection: "offline" });
  probe.hello({ extensionId: expected.extensionId, build: "old" });
  expect(await check()).toEqual({ connection: "reconnect" });
  expect(query).toHaveBeenCalledTimes(2);
  probe.hello({ extensionId: expected.extensionId, build: expected.hostBuild });
  const missing = { accessibility: true, inputMonitoring: false, inputMonitorActive: false };
  probe.failure({ reason: "input-monitor-startup-failed", permissions: missing });
  session.connected = () => false;
  expect(await check()).toEqual({ connection: "monitor-failed", permissions: missing });
  probe.reset();
  expect(await check()).toEqual({ connection: "offline" });
});
