import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EmailSettings, EmailStatus } from "../server/notifications/settings";

type Action = "save" | "test" | "clear";

async function request<T>(
  action?: Action,
  settings?: EmailSettings,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch("/api/notifications/email" + (action ? "/" + action : ""), {
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(action
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(settings || {}),
        }
      : {}),
  });
  const data = await response.json().catch(() => {
    throw new Error("无法读取邮件服务响应，请检查本地服务是否已更新");
  });
  if (!response.ok) throw new Error(data.error || "邮件设置请求失败");
  return data;
}

function time(value: number) {
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

export function EmailNotificationButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        className="analysis-button analysis-button-outline"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <svg
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          aria-hidden="true"
        >
          <rect x="2" y="4" width="20" height="16" rx="3" />
          <path d="m3 6 9 7 9-7" />
        </svg>
        邮件通知
      </button>
      {open && <EmailDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function EmailDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<EmailStatus>();
  const [draft, setDraft] = useState<EmailSettings>();
  const [busy, setBusy] = useState<Action>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function reset(saved: EmailStatus) {
    setStatus(saved);
    const { enabled, sender, recipient, senderName } = saved;
    setDraft({ enabled, sender, recipient, senderName, appPassword: "" });
  }

  useEffect(() => {
    const element = dialog.current!;
    const controller = new AbortController();
    element.showModal();
    void request<EmailStatus>(undefined, undefined, controller.signal)
      .then((saved) => {
        if (!controller.signal.aborted) reset(saved);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => {
      controller.abort();
      element.close();
    };
  }, []);

  useEffect(() => {
    if (!status?.enabled || busy) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void request<EmailStatus>(undefined, undefined, controller.signal)
        .then((next) => {
          if (!controller.signal.aborted) setStatus(next);
        })
        .catch(() => {
          if (!controller.signal.aborted) setError("无法刷新发送状态，请重新打开邮件通知");
        });
    }, 5000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [status, busy]);

  function change(fields: Partial<EmailSettings>) {
    setDraft((old) => old && { ...old, ...fields });
    setError("");
    setNotice("");
  }

  async function apply(action: Action) {
    if (!draft || busy) return;
    if (action === "clear" && !window.confirm("关闭通知并从系统钥匙串删除邮箱设置和应用专用密码？"))
      return;
    setError("");
    setNotice("");
    setBusy(action);
    try {
      if (action === "test") {
        await request("test", draft);
        setNotice(`Gmail 已接受发往 ${draft.recipient} 的测试邮件。测试不会保存更改。`);
      } else {
        const saved = await request<EmailStatus>(action, action === "save" ? draft : undefined);
        reset(saved);
        setNotice(
          action === "clear"
            ? "邮箱设置已删除。"
            : saved.enabled
              ? "设置已保存，已开启推荐榜通知。"
              : "设置已保存，自动通知已关闭。",
        );
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "请求失败，请稍后重试");
    } finally {
      setBusy(undefined);
    }
  }

  const keepPassword = status?.hasPassword && status.sender === draft?.sender.trim().toLowerCase();
  return createPortal(
    <dialog
      ref={dialog}
      className="analysis-result-dialog email-dialog"
      aria-labelledby="email-title"
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onClose();
      }}
    >
      <header className="analysis-modal-header">
        <div>
          <span className="analysis-kicker">Gmail</span>
          <h2 id="email-title">推荐榜邮件通知</h2>
        </div>
        <button
          className="analysis-close"
          aria-label="关闭邮件设置"
          disabled={!!busy}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      {!draft && !error && <p role="status">正在读取邮件设置…</p>}
      {draft && status && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void apply("save");
          }}
        >
          <fieldset disabled={!!busy}>
            <div className="email-rule">
              <label>
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => change({ enabled: event.target.checked })}
                />
                新商品上榜时发邮件
              </label>
              <p>
                首次汇总未隐藏的推荐，此后本地服务每分钟检查一次。每封最多 50
                件，同一商品只向每个收件人通知一次。
              </p>
            </div>
            <div className="analysis-settings-grid">
              <label>
                发件邮箱
                <input
                  type="email"
                  required
                  autoComplete="off"
                  placeholder="you@gmail.com"
                  value={draft.sender}
                  onChange={(event) => change({ sender: event.target.value })}
                />
              </label>
              <label>
                发件人名称（选填）
                <input
                  type="text"
                  maxLength={60}
                  placeholder="藏宝阁助手"
                  value={draft.senderName}
                  onChange={(event) => change({ senderName: event.target.value })}
                />
              </label>
              <label className="email-wide">
                Google 应用专用密码
                <input
                  type="password"
                  autoComplete="new-password"
                  required={!keepPassword}
                  maxLength={32}
                  placeholder={keepPassword ? "已保存，留空沿用" : "16 位，可粘贴带空格的密码"}
                  value={draft.appPassword}
                  onChange={(event) => change({ appPassword: event.target.value })}
                />
              </label>
              <p className="email-wide">
                先为发件账号开启两步验证，再去 Google{" "}
                <a
                  href="https://myaccount.google.com/apppasswords"
                  target="_blank"
                  rel="noreferrer"
                >
                  创建应用专用密码
                </a>
                。请勿填写登录密码。设置保存在本机系统钥匙串。
              </p>
              <label className="email-wide">
                收件邮箱
                <input
                  type="email"
                  required
                  autoComplete="off"
                  placeholder="接收通知的邮箱，可与发件邮箱相同"
                  value={draft.recipient}
                  onChange={(event) => change({ recipient: event.target.value })}
                />
              </label>
            </div>
            <div className="email-actions">
              {status.hasPassword && (
                <button
                  type="button"
                  className="analysis-button analysis-button-quiet"
                  onClick={() => void apply("clear")}
                >
                  删除设置
                </button>
              )}
              <button
                type="button"
                className="analysis-button analysis-button-outline"
                onClick={() => void apply("test")}
              >
                {busy === "test" ? "发送中…" : "发送测试邮件"}
              </button>
              <button type="submit" className="analysis-button analysis-button-primary">
                {busy === "save" ? "保存中…" : "保存设置"}
              </button>
            </div>
          </fieldset>
          {notice && (
            <p role="status" className="email-success">
              {notice}
            </p>
          )}
          {status.enabled && (
            <div className="email-activity">
              <p>
                {status.lastCheckedAt ? `上次检查 ${time(status.lastCheckedAt)}` : "等待首次检查"}
              </p>
              {status.lastSentAt && (
                <p>
                  上次发送 {time(status.lastSentAt)} · {status.lastSentCount} 件推荐
                </p>
              )}
              {status.error && (
                <p role="alert">
                  {status.error}
                  {status.retryAt && `，将于 ${time(status.retryAt)} 重试`}
                </p>
              )}
            </div>
          )}
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </dialog>,
    document.body,
  );
}
