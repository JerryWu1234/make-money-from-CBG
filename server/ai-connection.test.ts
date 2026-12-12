import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
  codexAccount: vi.fn(),
  codexModel: vi.fn(),
  codexModels: vi.fn(),
  requestCodex: vi.fn(),
  requestCodexSearch: vi.fn(),
  probeCodex: vi.fn(),
  shutdownCodex: vi.fn(),
  cancelPendingCodexLogin: vi.fn(),
  probeDeepSeek: vi.fn(),
  requestDeepSeek: vi.fn(),
  readFile: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
}));
vi.mock("./ai/codex", () => mocks);
vi.mock("./ai/codex-lifecycle", () => ({
  withCodexOperation: (work: () => Promise<unknown>) => work(),
}));
vi.mock("./ai/deepseek", () => ({
  probeDeepSeek: mocks.probeDeepSeek,
  requestDeepSeek: mocks.requestDeepSeek,
  DEFAULT_DEEPSEEK_MODEL: "deepseek-flash",
  deepseekModels: [
    { id: "deepseek-flash", name: "DeepSeek Flash" },
    { id: "deepseek-v4-pro", name: "DeepSeek Pro" },
  ],
}));
vi.mock("node:fs/promises", () => mocks);
const account = { type: "chatgpt", email: "fixture@example.invalid", planType: "pro" };
const fakeKey = "test-only-deepseek-key";

it("账号标识缺失时先重新登录，避免向未确认的账号发送角色资料", async () => {
  mocks.codexAccount.mockResolvedValue({ ...account, email: null });
  const { prepareAnalysisClient } = await import("./ai-connection");
  await expect(prepareAnalysisClient("codex")).rejects.toThrow("无法确认 Codex 登录账号");
});

it("同邮箱的工作区变化时不再发送角色资料", async () => {
  mocks.codexAccount.mockResolvedValue({ ...account, workspaceId: "workspace-a" });
  const { prepareAnalysisClient } = await import("./ai-connection");
  const client = await prepareAnalysisClient("codex");
  mocks.codexAccount.mockResolvedValue({ ...account, workspaceId: "workspace-b" });
  await expect(client.analyze("fixture", {}, new AbortController().signal)).rejects.toThrow(
    "账号已变化",
  );
  expect(mocks.requestCodex).not.toHaveBeenCalled();
});

it("验证期间工作区变化时不显示连接成功", async () => {
  mocks.codexAccount
    .mockResolvedValueOnce({ ...account, workspaceId: "workspace-a" })
    .mockResolvedValueOnce({ ...account, workspaceId: "workspace-b" });
  const { verifyAi } = await import("./ai-connection");
  const result = await verifyAi("codex", {}, new AbortController().signal);
  expect(result.state).toBe("error");
  expect(result.error).toContain("账号已变化");
});

it("已连接后切换工作区，状态回到未验证", async () => {
  mocks.codexAccount.mockResolvedValue({ ...account, workspaceId: "workspace-a" });
  const { aiStatus, verifyAi } = await import("./ai-connection");
  expect((await verifyAi("codex", {}, new AbortController().signal)).state).toBe("connected");
  mocks.codexAccount.mockResolvedValue({ ...account, workspaceId: "workspace-b" });
  expect((await aiStatus()).codex.state).toBe("configured");
});

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("DEEPSEEK_API_KEY", "");
  mocks.codexAccount.mockResolvedValue(account);
  mocks.codexModel.mockResolvedValue("configured-model");
  mocks.codexModels.mockResolvedValue([
    { id: "configured-model", name: "默认模型" },
    { id: "other-model", name: "另一个模型" },
  ]);
  mocks.probeCodex.mockResolvedValue("READY");
  mocks.probeDeepSeek.mockResolvedValue("READY");
  mocks.readFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
  mocks.mkdir.mockResolvedValue(undefined);
  mocks.writeFile.mockResolvedValue(undefined);
  mocks.rename.mockResolvedValue(undefined);
  mocks.rm.mockResolvedValue(undefined);
});

it.each(["codex", "deepseek"] as const)("%s 分析客户端不提供官网查价操作", async (provider) => {
  if (provider === "deepseek") vi.stubEnv("DEEPSEEK_API_KEY", fakeKey);
  const { prepareAnalysisClient } = await import("./ai-connection");
  const client = await prepareAnalysisClient(provider);
  expect(client.analyze).toBeTypeOf("function");
  for (const method of ["searchEquipment", "searchPets", "searchPetGear"])
    expect(client).not.toHaveProperty(method);
});

describe("AI 连接验证", () => {
  it("默认跟随配置，手选模型传到真实调用，未知模型不会发起调用", async () => {
    const { aiModels, prepareAnalysisClient } = await import("./ai-connection");
    expect(await aiModels("codex")).toMatchObject({ defaultModel: "configured-model" });
    expect((await prepareAnalysisClient("codex")).model).toBe("configured-model");
    const codex = await prepareAnalysisClient("codex", "other-model");
    const signal = new AbortController().signal;
    const schema = { type: "object" };
    await codex.analyze("商品原文", schema, signal);
    expect(mocks.requestCodex).toHaveBeenCalledWith("商品原文", signal, {
      model: "other-model",
      outputSchema: schema,
    });
    await expect(prepareAnalysisClient("codex", "unknown-model")).rejects.toThrow("重新选择");
    expect(mocks.requestCodex).toHaveBeenCalledTimes(1);
    await codex.analyze("裸号核对", schema, signal, { bareRoleReview: true });
    expect(mocks.requestCodex).toHaveBeenLastCalledWith("裸号核对", signal, {
      model: "other-model",
      outputSchema: schema,
      bareRoleReview: true,
    });
    await codex.analyze("逐条条件", schema, signal, { conditionReview: true });
    expect(mocks.requestCodex).toHaveBeenLastCalledWith("逐条条件", signal, {
      model: "other-model",
      outputSchema: schema,
      conditionReview: true,
    });

    mocks.readFile.mockResolvedValue(
      JSON.stringify({ deepseek: { apiKey: fakeKey, model: "deepseek-v4-pro" } }),
    );
    expect(await aiModels("deepseek")).toMatchObject({ defaultModel: "deepseek-v4-pro" });
    expect((await prepareAnalysisClient("deepseek")).model).toBe("deepseek-v4-pro");
    const deepseek = await prepareAnalysisClient("deepseek", "deepseek-flash");
    await deepseek.analyze("商品原文", schema, signal);
    expect(mocks.requestDeepSeek).toHaveBeenCalledWith(
      fakeKey,
      "deepseek-flash",
      "商品原文",
      signal,
      8192,
    );
    await expect(prepareAnalysisClient("deepseek", "unknown-model")).rejects.toThrow("重新选择");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("未登录的 Codex 不提供模型目录，也不进行推理", async () => {
    mocks.codexAccount.mockResolvedValue(null);
    const { aiModels } = await import("./ai-connection");
    expect(await aiModels("codex")).toEqual({ provider: "codex", defaultModel: null, models: [] });
    expect(mocks.codexModels).not.toHaveBeenCalled();
    expect(mocks.requestCodex).not.toHaveBeenCalled();
  });

  it("账号登录和 Key 配置均不算调用成功，状态不会返回密钥", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ deepseek: { apiKey: fakeKey } }));
    const { aiStatus } = await import("./ai-connection");
    const status = await aiStatus();
    expect(status.codex.state).toBe("configured");
    expect(status.deepseek.state).toBe("configured");
    expect(JSON.stringify(status)).not.toContain(fakeKey);
    expect(mocks.probeCodex).not.toHaveBeenCalled();
    expect(mocks.probeDeepSeek).not.toHaveBeenCalled();
  });

  it("Codex 未登录时不会调用 SDK 或回退到 DeepSeek", async () => {
    mocks.codexAccount.mockResolvedValue(null);
    const { verifyAi } = await import("./ai-connection");
    const result = await verifyAi("codex", {}, new AbortController().signal);
    expect(result.state).toBe("login_required");
    expect(mocks.probeCodex).not.toHaveBeenCalled();
    expect(mocks.probeDeepSeek).not.toHaveBeenCalled();
  });

  it("只有真实探测回复 READY 才把 Codex 标为 connected", async () => {
    const { verifyAi, aiStatus } = await import("./ai-connection");
    expect((await verifyAi("codex", {}, new AbortController().signal)).response).toBe("READY");
    expect((await aiStatus()).codex.state).toBe("connected");
    expect((await aiStatus()).deepseek.state).toBe("unconfigured");
    mocks.probeCodex.mockResolvedValueOnce("Unexpected response");
    const failed = await verifyAi("codex", {}, new AbortController().signal);
    expect(failed.state).toBe("error");
    expect(failed.response).toBeUndefined();
  });

  it("验证期间账号变化，不把另一个账号的回复算连接成功", async () => {
    mocks.codexAccount
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce({ ...account, email: "other@example.invalid" });
    const { verifyAi } = await import("./ai-connection");
    const result = await verifyAi("codex", {}, new AbortController().signal);
    expect(result.state).toBe("error");
    expect(result.error).toContain("账号已变化");
  });

  it("同一已登录账号验证失败后，重试会重新调用 SDK 并可恢复连接", async () => {
    mocks.probeCodex.mockRejectedValueOnce(new Error("连接验证超时，请重试"));
    const { verifyAi, aiStatus } = await import("./ai-connection");
    const failed = await verifyAi("codex", {}, new AbortController().signal);
    expect(failed.state).toBe("error");
    expect((await aiStatus()).codex.state).toBe("error");
    const retried = await verifyAi("codex", {}, new AbortController().signal);
    expect(retried).toMatchObject({ state: "connected", response: "READY" });
    expect(mocks.probeCodex).toHaveBeenCalledTimes(2);
    expect((await aiStatus()).codex.state).toBe("connected");
  });

  it("重试时读取账号失败，仍停止验证而不采用旧账号", async () => {
    const { verifyAi } = await import("./ai-connection");
    expect((await verifyAi("codex", {}, new AbortController().signal)).state).toBe("connected");
    mocks.codexAccount.mockRejectedValueOnce(new Error("Codex 登录服务不可用"));
    const failed = await verifyAi("codex", {}, new AbortController().signal);
    expect(failed.state).toBe("error");
    expect(failed.error).toContain("登录服务不可用");
    expect(mocks.probeCodex).toHaveBeenCalledTimes(1);
  });

  it("DeepSeek 通过 Pi SDK 验证后才保存，状态和回复均不包含 Key", async () => {
    const { verifyAi } = await import("./ai-connection");
    const result = await verifyAi(
      "deepseek",
      { apiKey: fakeKey, model: "deepseek-flash" },
      new AbortController().signal,
    );
    expect(result.state).toBe("connected");
    expect(result.response).toBe("READY");
    expect(JSON.stringify(result)).not.toContain(fakeKey);
    expect(mocks.probeDeepSeek).toHaveBeenCalledWith(
      fakeKey,
      "deepseek-flash",
      expect.stringContaining("READY"),
      expect.any(AbortSignal),
    );
    expect(mocks.writeFile).toHaveBeenCalledWith(
      expect.stringContaining("ai-connections.json"),
      expect.stringContaining(fakeKey),
      { mode: 0o600, flag: "wx" },
    );
    expect(mocks.rename).toHaveBeenCalledTimes(1);
    expect(mocks.codexAccount).not.toHaveBeenCalled();
  });

  it("失败的 Key 不覆盖已保存的 Key，错误文本会隐藏凭据", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ deepseek: { apiKey: "previous-test-key" } }));
    mocks.probeDeepSeek.mockRejectedValue(new Error(`Invalid key ${fakeKey}`));
    const { verifyAi } = await import("./ai-connection");
    const result = await verifyAi("deepseek", { apiKey: fakeKey }, new AbortController().signal);
    expect(result.state).toBe("error");
    expect(result.error).not.toContain(fakeKey);
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("取消请求会取消 SDK 探测，也不会保存 Key", async () => {
    const controller = new AbortController();
    mocks.probeDeepSeek.mockImplementation(
      (_key, _model, _prompt, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
          controller.abort();
        }),
    );
    const { verifyAi } = await import("./ai-connection");
    const result = await verifyAi("deepseek", { apiKey: fakeKey }, controller.signal);
    expect(result.state).toBe("error");
    expect(result.error).toContain("取消");
    expect(mocks.writeFile).not.toHaveBeenCalled();
  });

  it("DeepSeek 配置损坏不会阻止 Codex 验证", async () => {
    mocks.readFile.mockResolvedValue("invalid json");
    const { verifyAi, aiStatus } = await import("./ai-connection");
    expect((await verifyAi("codex", {}, new AbortController().signal)).state).toBe("connected");
    expect((await aiStatus()).deepseek.state).toBe("error");
  });
});
