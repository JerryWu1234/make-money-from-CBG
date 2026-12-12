import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { apiMiddleware } from "../api";
import { shutdownEmailNotifications } from "./service";

const mocks = vi.hoisted(() => ({
  credentials: null as string | null,
  setPassword: vi.fn(),
  createTransport: vi.fn(),
  sendMail: vi.fn(),
  close: vi.fn(),
  record: vi.fn(),
}));
vi.mock("../diagnostics", () => ({ diagnostics: { record: mocks.record } }));
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    async getPassword() {
      return mocks.credentials;
    }
    setPassword = mocks.setPassword;
    async deleteCredential() {
      mocks.credentials = null;
      return true;
    }
  },
}));
vi.mock("nodemailer", () => ({ createTransport: mocks.createTransport }));

const draft = {
  enabled: false,
  sender: "Sender@gmail.com",
  senderName: "上榜提醒",
  appPassword: "abcd efgh ijkl mnop",
  recipient: "receiver+cbg@example.org",
};
const headers = {
  host: "127.0.0.1:5173",
  origin: "http://127.0.0.1:5173",
  "content-type": "application/json",
};

async function call(path = "", body?: unknown, overrides: Partial<typeof headers> = {}) {
  const request = Object.assign(Readable.from([JSON.stringify(body || {})]), {
    url: "/api/notifications/email" + path,
    method: body ? "POST" : "GET",
    headers: { ...headers, ...overrides },
  }) as IncomingMessage;
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    destroyed: false,
    setHeader: vi.fn(),
    end: vi.fn(),
  });
  await apiMiddleware(request, response as typeof response & ServerResponse, () => {
    throw new Error("邮件路由未处理");
  });
  expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
  const raw = response.end.mock.calls[0][0];
  expect(raw).not.toMatch(/appPassword|abcd|[Ss]ecret/);
  return { status: response.statusCode, body: JSON.parse(raw) };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.credentials = null;
  mocks.setPassword.mockImplementation(async (value: string) => {
    mocks.credentials = value;
  });
  mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail, close: mocks.close });
  mocks.sendMail.mockResolvedValue({ accepted: [draft.recipient] });
});
afterEach(async () => {
  await shutdownEmailNotifications();
});

it("测试按表单发送且不保存，保存后重启可留空沿用密码，也可删除", async () => {
  expect((await call()).body).toMatchObject({ enabled: false, hasPassword: false });
  expect(await call("/test", draft)).toEqual({ status: 200, body: { sent: true } });
  expect(mocks.credentials).toBeNull();
  expect(mocks.createTransport).toHaveBeenCalledWith(
    expect.objectContaining({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: "sender@gmail.com", pass: "abcdefghijklmnop" },
    }),
  );
  expect(mocks.sendMail).toHaveBeenCalledWith(
    expect.objectContaining({
      from: { name: draft.senderName, address: "sender@gmail.com" },
      to: draft.recipient,
      subject: expect.stringContaining("测试"),
    }),
  );
  expect(mocks.close).toHaveBeenCalledOnce();
  const saved = await call("/save", draft);
  expect(saved.body).toMatchObject({
    enabled: false,
    hasPassword: true,
    recipient: draft.recipient,
  });
  await shutdownEmailNotifications();
  expect(await call()).toEqual(saved);
  expect((await call("/test", { ...draft, appPassword: "" })).status).toBe(200);
  expect(
    (await call("/save", { ...draft, sender: "changed@gmail.com", appPassword: "" })).status,
  ).toBe(400);
  expect(await call()).toEqual(saved);
  expect((await call("/clear", {})).body).toMatchObject({
    enabled: false,
    sender: "",
    hasPassword: false,
  });
  expect(mocks.credentials).toBeNull();
  expect(mocks.sendMail).toHaveBeenCalledTimes(2);
});

it("校验收发人、开关、密码和同源请求，不向其他站点提供发信能力", async () => {
  for (const change of [
    { sender: "x@y" },
    { recipient: "one@test.org,two@test.org" },
    { senderName: "test\r\nBcc: another@test.org" },
    { recipient: "x@test.org\r\nX:y" },
    { appPassword: "bad" },
    { appPassword: true },
    { enabled: "true" },
  ]) {
    expect((await call("/test", { ...draft, ...change })).status).toBe(400);
  }
  for (const change of [
    { origin: "https://example.org" },
    { origin: "" },
    { "content-type": "text/plain" },
  ]) {
    expect((await call("/save", draft, change)).status).toBe(403);
  }
  expect(
    (await call("/test", draft, { host: "example.org", origin: "http://example.org" })).status,
  ).toBe(403);
  expect((await call("/test")).status).toBe(405);
  expect(mocks.sendMail).not.toHaveBeenCalled();
  expect(mocks.credentials).toBeNull();
});

it("重启后以已保存的邮箱设置为默认值，单独改收件人无需再次提交发件人和密码", async () => {
  await call("/save", draft);
  await shutdownEmailNotifications();
  const recipient = "updated@example.org";
  expect((await call("/save", { recipient })).body).toMatchObject({
    enabled: false,
    sender: "sender@gmail.com",
    senderName: draft.senderName,
    recipient,
    hasPassword: true,
  });
  expect((await call("/test", {})).status).toBe(200);
  expect(mocks.createTransport).toHaveBeenCalledWith(
    expect.objectContaining({
      auth: { user: "sender@gmail.com", pass: "abcdefghijklmnop" },
    }),
  );
  expect(mocks.sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: recipient }));
  expect((await call("/save", { sender: "other@gmail.com" })).status).toBe(400);
  expect((await call("/save", { sender: "" })).status).toBe(400);
  await call("/clear", {});
  expect((await call("/test", {})).status).toBe(400);
});

it("认证、连接、拒收及存储失败不会暴露原始错误或误报成功", async () => {
  mocks.sendMail
    .mockRejectedValueOnce(Object.assign(new Error("secret abcd"), { code: "EAUTH" }))
    .mockRejectedValueOnce(new Error("secret"))
    .mockResolvedValueOnce({ accepted: [] });
  expect((await call("/test", draft)).body.error).toContain("认证失败");
  expect((await call("/test", draft)).status).toBe(502);
  expect((await call("/test", draft)).status).toBe(502);
  expect(mocks.close).toHaveBeenCalledTimes(3);
  mocks.setPassword.mockRejectedValueOnce(new Error("secret"));
  expect((await call("/save", draft)).status).toBe(503);
  expect((await call()).body.hasPassword).toBe(false);
  expect(mocks.record).not.toHaveBeenCalled();
});
