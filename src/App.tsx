import { useState, useEffect, useCallback, useRef } from "react";
import type { OpenCbgResult, WorkflowStep } from "../server/types";
import { normalizeBrowserState } from "./browser-state";
import "./style.css";
import { CrawlPanel } from "./CrawlPanel";
import { BrowserSettings, type BrowserMode, type AccessAdapter } from "./BrowserSettings";
import { BrowserLogin } from "./BrowserLogin";

const FLOW: [WorkflowStep, string][] = [
  ["logging_in", "扫码登录"],
  ["cross_server", "跨服购买"],
  ["server_age", "全部服龄"],
  ["role_list", "角色列表"],
];
const ORDER: WorkflowStep[] = [
  "idle",
  "connecting",
  "logging_in",
  "cross_server",
  "server_age",
  "role_search",
  "role_list",
  "completed",
];

export function App() {
  const [result, setResult] = useState<OpenCbgResult | null>(null);
  const [transportError, setTransportError] = useState<string | null>(null);
  const [crawling, setCrawling] = useState(false);
  const [starting, setStarting] = useState(false);
  const [browserMode, setBrowserMode] = useState<BrowserMode>("dedicated");
  const [accessAdapter, setAccessAdapter] = useState<AccessAdapter>("playwright");
  const [setupOpen, setSetupOpen] = useState(
    () => new URLSearchParams(location.search).get("setup") === "extension",
  );
  const [browserSettingsBusy, setBrowserSettingsBusy] = useState(true);
  const browserSettingsBusyRef = useRef(true);
  const active = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const startingRef = useRef(false);
  const nativeOpenRequested = useRef(false);
  const lastStatusJson = useRef("");
  const setSettingsBusy = useCallback((busy: boolean) => {
    browserSettingsBusyRef.current = busy;
    setBrowserSettingsBusy(busy);
  }, []);

  const request = useCallback(async (start = false, auto = false) => {
    if (start && browserSettingsBusyRef.current) return;
    if (startingRef.current || (!start && active.current)) return;
    const id = ++sequence.current;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    if (start && !auto) {
      startingRef.current = true;
      setStarting(true);
    }
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(start ? "/api/browser/open" : "/api/browser/status", {
        method: start ? "POST" : "GET",
        cache: "no-store",
        signal: controller.signal,
        ...(start
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(auto ? { auto: true } : {}),
            }
          : {}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "服务请求失败");
      if (id !== sequence.current) return;
      const nextJson = JSON.stringify(data);
      if (nextJson !== lastStatusJson.current) {
        lastStatusJson.current = nextJson;
        setResult(normalizeBrowserState(data as OpenCbgResult));
      }
      if (data.activeBrowserMode) setBrowserMode(data.activeBrowserMode);
      setTransportError(null);
    } catch (error) {
      if (id !== sequence.current) return;
      lastStatusJson.current = "";
      setTransportError(
        controller.signal.aborted
          ? "状态读取超时，正在重新连接本地服务…"
          : error instanceof Error
            ? error.message
            : "本地服务暂时不可用",
      );
      // 保留流程说明，去除无法再确认的身份；下一次轮询成功后自动恢复。
      setResult((previous) =>
        previous
          ? normalizeBrowserState({
              ...previous,
              isLoggedIn: false,
              loginStatus: "unknown",
              roleList: undefined,
            })
          : null,
      );
    } finally {
      clearTimeout(timer);
      if (id === sequence.current) {
        active.current = null;
        startingRef.current = false;
        setStarting(false);
      }
    }
  }, []);

  const browserModeSaved = useCallback(
    async (mode: BrowserMode) => {
      setBrowserMode(mode);
      // A response from the previous browser must never restore its ready state.
      ++sequence.current;
      active.current?.abort();
      active.current = null;
      startingRef.current = false;
      setStarting(false);
      lastStatusJson.current = "";
      setResult(null);
      setTransportError(null);
      await request();
    },
    [request],
  );

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await request();
      if (!disposed) timer = setTimeout(() => void poll(), 1200);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
      ++sequence.current;
      active.current?.abort();
      active.current = null;
      startingRef.current = false;
    };
  }, [request]);

  const nativeMode = accessAdapter === "extension-native";
  const nativeConnected =
    nativeMode && result?.connected === true && !result.error && !transportError;
  const offerNativeOpen = nativeConnected && !result.url && !result.isLoggedIn;
  const step = result?.workflowStep || "idle";
  const running = result?.running === true;
  const querying = running;
  const completed = step === "completed" && !transportError;
  const stepIndex = ORDER.indexOf(step);

  useEffect(() => {
    if (!nativeMode) {
      nativeOpenRequested.current = false;
      return;
    }
    if (setupOpen) {
      nativeOpenRequested.current = true;
      return;
    }
    if (
      browserSettingsBusy ||
      running ||
      crawling ||
      nativeOpenRequested.current ||
      transportError ||
      !result?.connected ||
      result.error
    )
      return;
    nativeOpenRequested.current = true;
    if (result.url || result.isLoggedIn || result.workflowStep === "completed") return;
    void request(true, true);
  }, [
    nativeMode,
    browserSettingsBusy,
    running,
    crawling,
    request,
    setupOpen,
    transportError,
    result,
  ]);

  return (
    <main className="container container-results">
      <header className="workspace-topbar">
        <a className="workspace-brand" href="/">
          <span className="workspace-brand-mark" aria-hidden="true">
            藏
          </span>
          藏宝阁助手
        </a>
        <nav className="workspace-nav" aria-label="主导航">
          <span aria-current="page">采集工作台</span>
          <a href="/analysis-preview">商品分析</a>
        </nav>
      </header>
      <div className="card">
        <header className="card-header">
          <div className="badge">
            {nativeMode
              ? "扩展自动读取 · macOS 输入"
              : browserMode === "dedicated"
                ? "项目专用浏览器 · 保存登录状态"
                : "在本页完成 · 复用日常浏览器登录状态"}
          </div>
          <h1 className="title">{nativeMode ? "藏宝阁角色采集" : "藏宝阁角色查询"}</h1>
          <p className="subtitle">
            {nativeMode
              ? "切换后只打开藏宝阁首页并连接扩展。需要登录时在官网完成，登录状态会显示在此页；登录后直接点击「开始采集详情」即可自动跳到全服搜索并继续。"
              : "扫码登录后，自动进入跨服购买，同时选择1年以内服、1到3年服、3年以上服，再加载角色列表。"}
          </p>
        </header>
        <div className="workspace-query-layout">
          <div className="workspace-query-main">
            {!nativeMode && (
              <section className="workflow-stepper" aria-label="角色查询流程">
                {FLOW.map(([key, label]) => {
                  const done = completed || stepIndex > ORDER.indexOf(key);
                  const selected =
                    key === step ||
                    (key === "logging_in" && step === "connecting") ||
                    (key === "role_list" && step === "role_search");
                  return (
                    <div
                      key={key}
                      className={`step-item ${done ? "step-completed" : selected ? "step-active" : "step-pending"}`}
                    >
                      <div className="step-badge">
                        {done ? "✓" : FLOW.findIndex(([value]) => value === key) + 1}
                      </div>
                      <div className="step-info">
                        <span className="step-title">{label}</span>
                        <span className="step-desc">
                          {done ? "已完成" : selected ? "进行中" : "等待"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </section>
            )}
            {(!nativeMode || transportError || result?.error || offerNativeOpen) && (
              <button
                id="open-cbg-btn"
                className="btn-primary"
                disabled={browserSettingsBusy || starting || querying || crawling}
                onClick={() => {
                  if (nativeMode) nativeOpenRequested.current = true;
                  void request(!nativeMode || offerNativeOpen);
                }}
              >
                {nativeMode
                  ? offerNativeOpen
                    ? starting
                      ? "正在打开…"
                      : "打开藏宝阁页面"
                    : "重新检查连接"
                  : starting
                    ? "正在开始…"
                    : querying
                      ? "流程进行中"
                      : step === "error"
                        ? "重新尝试"
                        : completed
                          ? "重新查询角色列表"
                          : "开始查询角色"}
              </button>
            )}
            <p className="status-note">
              {nativeMode ? (
                "扩展会自动绑定藏宝阁页面，无需点击扩展或开始查询。登录后点击「开始采集详情」即可自动完成全服搜索。连接有问题时，请打开「扩展安装与权限」。"
              ) : (
                <>
                  {result?.workPagesVisible
                    ? "已开启操作过程显示，可在 Chrome 窗口实时查看角色查询和采集过程。"
                    : browserMode === "dedicated"
                      ? "查询在项目专用浏览器中运行，本页显示二维码、进度与查询结果。"
                      : "藏宝阁在隐藏工作页中运行，本页显示二维码、进度与查询结果。"}
                  {browserMode === "dedicated"
                    ? "使用项目专用浏览器保存登录；首次使用或登录过期时仍需扫码。"
                    : "连接日常 Chrome 时，如有调试授权提示请允许；连接断开后重新连接可能再次提示。"}
                </>
              )}{" "}
              <a href="/api/logs/export" download="cbg-run-log.json">
                下载运行日志
              </a>
            </p>

            {transportError && (
              <div className="workflow-alert alert-info" role="status">
                {transportError}
              </div>
            )}
            {result && (
              <section
                className={`status-box ${result.error || (nativeMode && result.connected && !result.url) ? "status-error" : completed || (nativeMode && result.isLoggedIn) ? "status-success" : "status-loading"}`}
                aria-live="polite"
              >
                <div className="status-header-row">
                  <strong>
                    {result.error
                      ? "流程已暂停"
                      : completed
                        ? "角色列表已就绪"
                        : running
                          ? "正在处理"
                          : nativeMode && result.needLogin
                            ? "等待藏宝阁登录"
                            : nativeMode && result.isLoggedIn
                              ? "已登录，可直接开始采集"
                              : nativeMode && result.connected && !result.url
                                ? "未检测到藏宝阁页面"
                                : nativeMode && result.connected
                                  ? "扩展已连接，等待页面状态确认"
                                  : nativeMode
                                    ? "等待扩展连接"
                                    : "准备就绪"}
                  </strong>
                  {result.isLoggedIn && !transportError && (
                    <span className="login-pill pill-logged">已登录</span>
                  )}
                </div>
                <p>
                  {step === "connecting"
                    ? browserMode === "dedicated"
                      ? "正在启动或连接项目专用浏览器…"
                      : "正在连接日常 Chrome，请留意浏览器的调试授权提示…"
                    : result.message}
                </p>
                {result.error && <p className="error-message">错误编号：{result.error.code}</p>}
                <BrowserLogin result={result} unavailable={!!transportError} />
                {result.isLoggedIn && !transportError && (
                  <div className="account-summary">
                    {result.serverName !== "未指定服务器" && (
                      <span>服务器：{result.serverName}</span>
                    )}
                    {result.nickname && <span>角色：{result.nickname}</span>}
                  </div>
                )}
              </section>
            )}
          </div>
          <aside className="workspace-browser-options" aria-label="浏览器设置">
            <BrowserSettings
              setupOpen={setupOpen}
              nativeLoggedIn={nativeConnected && result.isLoggedIn === true}
              onSetupOpen={(open) => {
                setSetupOpen(open);
                if (open) return;
                const url = new URL(location.href);
                if (url.searchParams.get("setup") === "extension") {
                  url.searchParams.delete("setup");
                  history.replaceState(history.state, "", url);
                }
              }}
              active={starting || running || crawling}
              onBusy={setSettingsBusy}
              onMode={setBrowserMode}
              onAdapter={setAccessAdapter}
              onSaved={browserModeSaved}
            />
          </aside>
        </div>

        <CrawlPanel
          nativeMode={nativeMode}
          ready={
            !browserSettingsBusy &&
            result?.isLoggedIn === true &&
            !running &&
            !transportError &&
            !result?.error &&
            (nativeMode ? nativeConnected : completed)
          }
          canPrepare={nativeConnected && !browserSettingsBusy && !running}
          onRunning={setCrawling}
          onPrepare={
            browserSettingsBusy || (nativeMode && !nativeConnected)
              ? undefined
              : () => request(true)
          }
          preparationError={
            setupOpen
              ? "已取消等待中的采集准备，请完成扩展设置后手动开始采集。"
              : starting || running
                ? null
                : transportError || result?.error?.message
          }
        />
      </div>
    </main>
  );
}
export default App;
