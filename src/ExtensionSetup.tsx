import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ExtensionSetupState, SetupAction } from "../server/extension-setup";
import "./extension-setup.css";

const endpoint = "/api/browser/extension-setup";
async function request(input?: {
  action: SetupAction;
  revision?: string;
  confirmMigration?: boolean;
}) {
  const response = await fetch(endpoint + (input ? "/action" : ""), {
    method: input ? "POST" : "GET",
    cache: "no-store",
    signal: AbortSignal.timeout(input ? 90000 : 8000),
    headers: { "X-CBG-Setup": "1", ...(input ? { "Content-Type": "application/json" } : {}) },
    body: input ? JSON.stringify(input) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "扩展设置请求失败");
  if (input ? data.ok !== true : !data.disk?.revision)
    throw new Error("扩展设置响应无效，请重新检测");
  return data as ExtensionSetupState;
}
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "本地服务不可用，请重新检测";

function Row({
  title,
  flag,
  passed,
  attention,
  description,
  children,
}: {
  title: string;
  flag: string;
  passed?: boolean;
  attention?: boolean;
  description: string;
  children?: ReactNode;
}) {
  return (
    <section className={"setup-row " + (passed ? "is-ready" : attention ? "needs-action" : "")}>
      <div className="setup-mark" aria-hidden="true">
        {passed ? "✓" : attention ? "!" : "·"}
      </div>
      <div className="setup-copy">
        <h3>
          {title}
          <span>{flag}</span>
        </h3>
        <p>{description}</p>
        {children}
      </div>
    </section>
  );
}

const pageText = {
  closed: ["未打开", "在加载扩展的 Chrome 个人资料中打开藏宝阁。"],
  select: ["待绑定", "请选中藏宝阁标签页，等待扩展自动绑定，再返回这里。"],
  login: ["待登录", "请在藏宝阁官网完成登录，返回后会重新检测。"],
  refresh: [
    "待刷新",
    "请检查扩展对 xyq.cbg.163.com 的网站访问权限，然后在藏宝阁页面按 ⌘R 整页刷新。",
  ],
  paused: ["已手动暂停", "在藏宝阁标签页点击扩展图标继续读取。重新检测会保留暂停状态。"],
  waiting: ["等待确认", "尚未确认登录状态，请在官网检查登录或验证提示。"],
  "logged-in": ["已登录", "已连接当前项目并识别到官网登录状态。"],
};
const diskText = { missing: "准备安装", update: "更新组件", repair: "修复组件", current: "已安装" };
const connectionText = {
  offline:
    "正在等待连接。首次安装请按下方步骤加载扩展，已安装请检查是否在同一 Chrome 个人资料中启用，重连可能需要 30 秒。",
  reconnect: "本地助手已更新，请在 Chrome 重新加载扩展以重新连接。",
  reload: "Chrome 仍在运行旧版扩展，请重新加载。",
  unknown: "暂时无法确认扩展状态，请稍后重新检测。",
  "wrong-id": "连接的扩展 ID 不匹配，请核对加载目录和扩展 ID。",
  "monitor-failed": "本地助手启动时未能开启输入监控，请核对下方权限。",
  online: "CBG 本地只读采集桥",
};

export function ExtensionSetup({
  onClose,
  onEnable,
  locked,
}: {
  onClose: (ready: boolean) => void;
  onEnable: () => Promise<void>;
  locked: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ExtensionSetupState>();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<SetupAction | "enable">();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [confirm, setConfirm] = useState("");
  const generation = useRef(0);
  const working = useRef(false);
  const refresh = useCallback(async (manual = false) => {
    if (working.current) return;
    working.current = true;
    const id = ++generation.current;
    if (manual) setLoading(true);
    try {
      const next = await request();
      if (id !== generation.current) return;
      setData(next);
      setConfirm((previous) => (previous === next.disk.revision ? previous : ""));
      setError("");
    } catch (cause) {
      if (id === generation.current) {
        setError(errorText(cause));
        setData(undefined);
      }
    } finally {
      if (id === generation.current) {
        working.current = false;
        setLoading(false);
      }
    }
  }, []);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const update = () => {
      if (!document.hidden) void refresh();
    };
    void refresh();
    const timer = setInterval(update, 5000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      ++generation.current;
      working.current = false;
      clearInterval(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
      node.close();
    };
  }, [refresh]);

  const disk = data?.disk,
    check = data?.check,
    auth = check?.permissions;
  const windows = disk?.windows === true;
  const current = disk?.state === "current";
  const connected = check?.connection === "online";
  const busy = locked || !!data?.busy;
  const disabled = busy || !!pending || loading;
  const ready =
    connected &&
    !!auth?.accessibility &&
    auth.inputMonitoring &&
    auth.inputMonitorActive &&
    check.page === "logged-in";
  const migration = !!(disk?.previousSocket || disk?.otherId);
  const act = async (action: SetupAction | "enable") => {
    if (!disk || disabled) return;
    // Ignore any background read that predates this action.
    ++generation.current;
    working.current = true;
    setPending(action);
    setActionError("");
    setNotice("");
    setError("");
    try {
      if (action === "enable") await onEnable();
      else if (action === "install") {
        await request({ action, revision: disk.revision, confirmMigration: migration });
        setNotice(
          disk.state === "missing"
            ? "本地组件已安装，请在 Chrome 加载扩展。"
            : "本地组件已更新，请重新加载扩展并刷新藏宝阁页面。",
        );
        setConfirm("");
      } else {
        await request({ action });
        if (action === "accessibility" || action === "monitoring")
          setNotice("在系统设置中确认后返回。若系统提示重启程序，请保存工作后按提示操作。");
      }
    } catch (cause) {
      setActionError(errorText(cause));
      setConfirm("");
    } finally {
      working.current = false;
      setPending(undefined);
      setLoading(false);
      void refresh(true);
    }
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("已复制 " + text);
    } catch {
      setNotice(
        windows ? "请选中下方地址或目录，按 Ctrl+C 复制。" : "请选中下方地址或目录，按 ⌘C 复制。",
      );
    }
  };
  const actionButton = (action: SetupAction | "enable", label: string, primary = false) => (
    <button
      type="button"
      className={primary ? "setup-primary" : ""}
      disabled={disabled}
      onClick={() => void act(action)}
    >
      {pending === action ? "处理中…" : label}
    </button>
  );
  const status = check?.connection ?? "offline";
  const permission = (type: "accessibility" | "monitoring") => {
    const access = type === "accessibility";
    const grant = access ? auth?.accessibility : auth?.inputMonitoring;
    const failed = !access && grant === true && auth?.inputMonitorActive === false;
    if (windows)
      return (
        <Row
          title={access ? "Windows 窗口识别" : "鼠标和键盘接管"}
          flag={failed || grant === false ? "不可用" : grant ? "已就绪" : "待检测"}
          passed={grant === true && !failed}
          attention={failed || grant === false}
          description={
            failed || grant === false
              ? "请用同一普通用户启动 Chrome 和助手，在已解锁的桌面重新加载扩展。"
              : access
                ? "通过 Windows UI 自动化核对前台 Chrome 和页面控件。"
                : "任务中检测到你使用鼠标或键盘时暂停自动输入。"
          }
        />
      );
    const name = access ? "辅助功能" : "输入监控";
    return (
      <Row
        title={name}
        flag={
          failed ? "监听未运行" : grant === true ? "已授权" : grant === false ? "待授权" : "待检测"
        }
        passed={grant === true && !failed}
        attention={grant === false || failed}
        description={
          failed
            ? "已获得权限，但监听启动失败。请重新加载扩展，若系统要求重启请按提示操作。"
            : access
              ? "核对 Chrome 窗口和控件，执行任务中的点击与输入。"
              : "检测到你接手鼠标或键盘时，暂停自动输入。"
        }
      >
        {current && data?.enabled && (grant !== true || failed) && (
          <details open={grant === false || failed}>
            <summary>系统设置 → 隐私与安全 → {access ? "辅助功能（无障碍）" : name}</summary>
            <p>
              只为系统提示中确认可信的程序授权。若显示
              Node，请核对启动路径。列表里没有时，可用「＋」添加已确认的程序。
            </p>
            <code>{disk.node}</code>
            <div className="setup-buttons">
              {actionButton(type, "前往" + name, grant === false)}
              {actionButton("show-node", "在访达中定位 Node")}
            </div>
          </details>
        )}
      </Row>
    );
  };

  return createPortal(
    <dialog
      ref={dialog}
      className="setup-dialog"
      aria-labelledby="setup-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!pending) onClose(ready);
      }}
    >
      <header>
        <div>
          <small>采集工作台　/　浏览器运行方式</small>
          <h2 id="setup-title">扩展安装与权限</h2>
        </div>
        <button
          type="button"
          disabled={!!pending || loading}
          onClick={() => {
            setActionError("");
            setNotice("");
            void refresh(true);
          }}
        >
          {loading ? "检测中…" : "重新检测"}
        </button>
        <button
          type="button"
          className="setup-close"
          disabled={!!pending}
          aria-label="关闭扩展设置"
          onClick={() => onClose(ready)}
        >
          ×
        </button>
      </header>
      {(error || actionError) && (
        <p className="setup-alert" role="alert">
          {error || actionError}
        </p>
      )}
      {busy && (
        <p className="setup-info" role="status">
          任务或浏览器设置变更进行中，当前仅检查本地文件。请等任务结束再操作。
        </p>
      )}
      {notice && (
        <p className="setup-info" role="status">
          {notice}
        </p>
      )}
      {data && disk && (
        <>
          <Row
            title="本地组件"
            flag={
              current
                ? "已安装"
                : disk.state === "missing"
                  ? "待安装"
                  : disk.state === "repair"
                    ? "待修复"
                    : "可更新"
            }
            passed={current}
            attention={!current}
            description={
              current
                ? "扩展文件、本地助手和当前项目配置一致。"
                : "在当前用户目录准备扩展文件，编译本地输入程序并注册到 Chrome。"
            }
          >
            {!disk.chrome && <p>未在常用位置找到 Google Chrome，请确认已安装。</p>}
            {disk.blocked && <p className="setup-warning">{disk.blocked}</p>}
            {!current && !disk.blocked && (
              <div className="setup-buttons">
                {confirm !== disk.revision ? (
                  <button
                    type="button"
                    disabled={disabled}
                    className="setup-primary"
                    onClick={() => setConfirm(disk.revision)}
                  >
                    {diskText[disk.state]}
                  </button>
                ) : (
                  <div className="setup-confirm">
                    <strong>{migration ? "请确认迁移现有配置" : "核对安装位置"}</strong>
                    <p>扩展安装目录</p>
                    <code>{disk.extension}</code>
                    {disk.previousSocket && (
                      <>
                        <p>原项目连接将改为当前项目连接</p>
                        <code>{disk.previousSocket}</code>
                        <code>→ {disk.socketPath}</code>
                      </>
                    )}
                    {disk.otherId && (
                      <>
                        <p>将替换原注册，仅允许下列新 ID。请在 Chrome 停用旧副本并加载新目录。</p>
                        <code>
                          {disk.previousId ?? "原配置不匹配"} → {disk.extensionId}
                        </code>
                      </>
                    )}
                    <p>保留登录资料和采集数据。安装后仍需在 Chrome 确认加载。</p>
                    <div className="setup-buttons">
                      {actionButton(
                        "install",
                        migration
                          ? "确认迁移并安装"
                          : disk.state === "missing"
                            ? "确认安装"
                            : "确认" + diskText[disk.state],
                        true,
                      )}
                      <button type="button" disabled={!!pending} onClick={() => setConfirm("")}>
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </Row>
          <Row
            title="Chrome 扩展"
            flag={
              connected
                ? "已连接"
                : !data.enabled
                  ? "未启用通路"
                  : !current || busy
                    ? "待检测"
                    : status === "reload" || status === "reconnect"
                      ? "待重载"
                      : "待确认"
            }
            passed={connected}
            attention={current && !connected && !busy}
            description={
              !current
                ? "准备好组件后，在使用藏宝阁的 Chrome 个人资料中加载一次。"
                : !data.enabled
                  ? "启用后开始监听本地扩展连接，保留现有浏览器设置。"
                  : busy
                    ? "任务结束后检查连接。"
                    : connectionText[status] + (connected ? " · " + disk.version : "")
            }
          >
            {current && !data.enabled && (
              <div className="setup-buttons">
                {actionButton("enable", "启用扩展通路并检测", true)}
              </div>
            )}
            {current && (
              <details open={!connected && !busy && status !== "monitor-failed"}>
                <summary>安装与重新加载步骤</summary>
                <p>
                  在 Chrome 地址栏打开 <code>chrome://extensions</code>，开启「开发者模式」。
                </p>
                <p>
                  首次安装请选择「加载已解压的扩展程序」，{windows ? "在文件夹地址栏" : "按 ⇧⌘G"}
                  粘贴下面的目录。
                </p>
                <code>{disk.extension}</code>
                <div className="setup-buttons">
                  <button type="button" onClick={() => void copy("chrome://extensions")}>
                    复制管理页地址
                  </button>
                  <button type="button" onClick={() => void copy(disk.extension)}>
                    复制目录
                  </button>
                  {actionButton("open-folder", windows ? "在文件资源管理器中打开" : "在访达中显示")}
                </div>
                <p>
                  已安装时，点击「CBG 本地只读采集桥」的重新加载按钮。随后按{" "}
                  {windows ? "Ctrl+R" : "⌘R"}
                  刷新已打开的藏宝阁标签页。
                </p>
              </details>
            )}
          </Row>
          {permission("accessibility")}
          {permission("monitoring")}
          <Row
            title="连接检查"
            passed={ready}
            attention={connected && !ready}
            flag={check?.page ? pageText[check.page][0] : "待检测"}
            description={
              check?.page
                ? pageText[check.page][1].replace("⌘R", windows ? "Ctrl+R" : "⌘R")
                : "分别确认本地连接、官网页面和登录状态。"
            }
          >
            {connected && check.page === "closed" && (
              <div className="setup-buttons">{actionButton("open-home", "打开藏宝阁", true)}</div>
            )}
          </Row>
          {ready && (
            <p role="status" className="setup-success">
              扩展已就绪。开始采集时会再次核验页面和输入权限。
            </p>
          )}
          <footer>
            <details>
              <summary>安装位置与版本</summary>
              <p>Chrome 加载目录 · {disk.version}</p>
              <code>{disk.extension}</code>
              <p>预期扩展 ID</p>
              <code>{disk.extensionId}</code>
              <p>本地助手使用的 Node</p>
              <code>{disk.node}</code>
              <p>当前项目连接</p>
              <code>{disk.socketPath}</code>
            </details>
            <small>
              {windows ? "采集时请保持桌面解锁、Chrome 在前台" : "普通采集无需屏幕录制权限"}
            </small>
          </footer>
        </>
      )}
    </dialog>,
    document.body,
  );
}
