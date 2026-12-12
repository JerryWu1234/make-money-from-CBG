import { useCallback, useEffect, useRef, useState } from "react";
import { ExtensionSetup } from "./ExtensionSetup";

export type BrowserMode = "dedicated" | "daily";
export type AccessAdapter = "playwright" | "extension-native";
type Settings = {
  mode: BrowserMode;
  accessAdapter?: AccessAdapter;
  showWorkPages: boolean;
  connected: boolean;
  busy: boolean;
};

async function request(
  body?: { mode: BrowserMode; showWorkPages: boolean; accessAdapter?: AccessAdapter },
  signal?: AbortSignal,
): Promise<Settings> {
  const response = await fetch(body ? "/api/browser/settings/save" : "/api/browser/settings", {
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
    cache: "no-store",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => {
    throw new Error("浏览器设置服务响应无效，请重新读取设置");
  });
  if (!response.ok) throw new Error(data.error || "浏览器设置保存失败");
  if (
    !["dedicated", "daily"].includes(data.mode) ||
    (data.showWorkPages !== undefined && typeof data.showWorkPages !== "boolean") ||
    typeof data.connected !== "boolean" ||
    typeof data.busy !== "boolean"
  )
    throw new Error("无法确认浏览器运行方式，请重新读取设置");
  return { ...data, showWorkPages: data.showWorkPages ?? false } as Settings;
}

export function BrowserSettings({
  active,
  onBusy,
  onMode,
  onAdapter,
  onSaved,
  setupOpen,
  nativeLoggedIn,
  onSetupOpen,
}: {
  active: boolean;
  onBusy: (busy: boolean) => void;
  onMode: (mode: BrowserMode) => void;
  onAdapter?: (adapter: AccessAdapter) => void;
  onSaved: (mode: BrowserMode) => Promise<void>;
  setupOpen: boolean;
  nativeLoggedIn: boolean;
  onSetupOpen: (open: boolean) => void;
}) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [setupReady, setSetupReady] = useState(false);
  const mode = useRef<BrowserMode | null>(null);
  const adapter = useRef<AccessAdapter | null>(null);
  const visibility = useRef<boolean | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (pending.current) return;
      const id = ++generation.current;
      const initial = mode.current === null;
      if (initial) {
        setLoading(true);
        onBusy(true);
      }
      try {
        const data = await request(undefined, signal);
        if (id !== generation.current || signal?.aborted) return;
        const changed =
          mode.current !== null &&
          (data.mode !== mode.current ||
            data.showWorkPages !== visibility.current ||
            (data.accessAdapter ?? "playwright") !== adapter.current);
        mode.current = data.mode;
        adapter.current = data.accessAdapter ?? "playwright";
        visibility.current = data.showWorkPages;
        setSettings(data);
        onMode(data.mode);
        onAdapter?.(data.accessAdapter ?? "playwright");
        setError("");
        if (changed) await onSaved(data.mode);
      } catch (cause) {
        if (id === generation.current && !signal?.aborted)
          setError(cause instanceof Error ? cause.message : "无法读取浏览器运行方式，请重试");
      } finally {
        if (initial && id === generation.current && !signal?.aborted) {
          setLoading(false);
          onBusy(mode.current === null);
        }
      }
    },
    [onBusy, onMode, onAdapter, onSaved],
  );

  useEffect(() => {
    const control = new AbortController();
    if (!active || mode.current === null) void load(control.signal);
    return () => control.abort();
  }, [active, load]);
  useEffect(() => {
    if (!settings?.busy || active || saving) return;
    const control = new AbortController();
    const timer = setTimeout(() => void load(control.signal), 1500);
    return () => {
      clearTimeout(timer);
      control.abort();
    };
  }, [active, load, saving, settings]);

  const save = async (
    next: BrowserMode,
    showWorkPages = visibility.current ?? false,
    accessAdapter = settings?.accessAdapter ?? "playwright",
  ) => {
    if (pending.current || active || settings?.busy) return;
    if (
      next === mode.current &&
      showWorkPages === visibility.current &&
      accessAdapter === (settings?.accessAdapter ?? "playwright")
    )
      return;
    ++generation.current;
    pending.current = true;
    setSaving(true);
    onBusy(true);
    setError("");
    try {
      const data = await request({ mode: next, showWorkPages, accessAdapter });
      if (
        data.mode !== next ||
        data.showWorkPages !== showWorkPages ||
        (data.accessAdapter ?? "playwright") !== accessAdapter
      )
        throw new Error("浏览器设置未保存，请重试");
      mode.current = data.mode;
      adapter.current = data.accessAdapter ?? "playwright";
      visibility.current = data.showWorkPages;
      setSettings(data);
      onMode(data.mode);
      onAdapter?.(data.accessAdapter ?? "playwright");
      await onSaved(data.mode);
    } catch (cause) {
      if (setupOpen) throw cause;
      setError(cause instanceof Error ? cause.message : "浏览器运行方式保存失败，请重试");
    } finally {
      pending.current = false;
      setSaving(false);
      onBusy(false);
    }
  };

  return (
    <section className="browser-mode-settings" aria-label="浏览器运行方式">
      <fieldset disabled={loading || saving || active || settings?.busy || settings === null}>
        <legend>浏览器运行方式</legend>
        <p className="status-note">
          {settings?.accessAdapter === "extension-native"
            ? "首次使用请打开下方「扩展安装与权限」。连接后可在这里查看登录状态。"
            : "默认使用项目专用浏览器保存登录。重启服务复用本机登录，无需日常 Chrome 调试授权；登录过期仍需扫码。"}
        </p>
        <div className="browser-mode-options">
          <label>
            官网交互通路
            <select
              value={settings?.accessAdapter ?? "playwright"}
              onChange={(event) => {
                if (settings)
                  void save(
                    settings.mode,
                    settings.showWorkPages,
                    event.target.value as AccessAdapter,
                  );
              }}
            >
              <option value="playwright">现有浏览器通路</option>
              <option value="extension-native">扩展读取与 macOS 输入</option>
            </select>
          </label>
          {settings?.accessAdapter !== "extension-native" && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={settings?.mode === "daily"}
                  onChange={(event) => void save(event.target.checked ? "daily" : "dedicated")}
                />
                <span>
                  <strong>使用日常 Chrome（CDP，需要授权）</strong>
                  <small>
                    仅勾选并点击开始查询后连接日常 Chrome。勾选不代表已获 Chrome
                    授权；新调试连接可能再次要求允许。
                  </small>
                </span>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={settings?.showWorkPages ?? false}
                  onChange={(event) => {
                    if (settings) void save(settings.mode, event.target.checked);
                  }}
                />
                <span>
                  <strong>显示操作过程（实时预览）</strong>
                  <small>
                    开启后在 Chrome
                    窗口查看查询、采集和网页查价过程。选择会保存，修改后重新开始查询生效。
                    运行时请避免手动操作工作页。
                  </small>
                </span>
              </label>
            </>
          )}
        </div>
      </fieldset>
      <button
        type="button"
        className="btn-secondary setup-entry"
        aria-haspopup="dialog"
        onClick={() => onSetupOpen(true)}
      >
        {setupReady && nativeLoggedIn && settings?.accessAdapter === "extension-native"
          ? "扩展已就绪 · 管理"
          : "扩展安装与权限"}
      </button>
      {setupOpen && (
        <ExtensionSetup
          locked={active || loading || saving || !settings || !!settings.busy}
          onEnable={async () => {
            if (settings) await save(settings.mode, settings.showWorkPages, "extension-native");
          }}
          onClose={(ready) => {
            setSetupReady(ready);
            onSetupOpen(false);
          }}
        />
      )}
      <p className="status-note" role="status">
        {loading
          ? "正在读取浏览器运行方式…"
          : saving
            ? "正在保存并更新浏览器状态…"
            : active || settings?.busy
              ? "查询、采集或分析正在运行，请先暂停任务再修改浏览器设置。"
              : settings?.accessAdapter === "extension-native"
                ? "只连接藏宝阁官网。扩展自动绑定当前官网页面并回显登录状态；全服搜索由你手动点击，只有点击采集按钮才启动采集。主动点击扩展可暂停读取，再点可继续。"
                : `${settings?.showWorkPages ? "已开启操作过程显示。" : "操作过程默认隐藏。"}切换后重新开始查询，已有浏览器登录资料会保留。`}
      </p>
      {error && (
        <p className="error-message" role="alert">
          {error}{" "}
          <button
            type="button"
            className="btn-secondary"
            disabled={saving || loading || active}
            onClick={() => void load()}
          >
            重新读取设置
          </button>
        </p>
      )}
    </section>
  );
}
