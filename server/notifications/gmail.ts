import { createTransport } from "nodemailer";
import type { AnalysisItem } from "../analysis/types";
import { EmailError, type EmailSettings } from "./settings";

export type EmailMessage = { subject: string; text: string; html?: string };

export const testMessage: EmailMessage = {
  subject: "藏宝阁助手 · 邮件通知测试",
  text: "这是一封测试邮件。开启推荐榜邮件通知后，有新商品上榜时，你会在这里收到商品信息和详情链接。",
};

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function productLink(value: string) {
  const url = URL.parse(value);
  if (!url || url.origin !== "https://xyq.cbg.163.com" || url.username || url.password) return;
  if (url.pathname.startsWith("/web/equip/")) return url.origin + url.pathname;
  if (url.pathname !== "/equip" && url.pathname !== "/cgi-bin/equip_detail.py") return;
  const s = url.searchParams.get("s");
  const eid = url.searchParams.get("eid");
  if (!s || !eid) return;
  return `${url.origin}${url.pathname}?${new URLSearchParams({ s, eid })}`;
}

export function rankingMessage(items: AnalysisItem[]): EmailMessage {
  const subject = `藏宝阁推荐榜 · ${items.length} 件新推荐`;
  const text = [subject];
  const html = [
    `<div style="max-width:600px;margin:auto;font:15px/1.7 sans-serif;color:#17283f">
    <h2 style="font-size:20px">${subject}</h2>`,
  ];
  for (const item of items) {
    const link = productLink(item.url);
    const heading = `${item.name} · ${item.server}`;
    const prices = `挂牌 ¥${item.price} · 裸号估值 ¥${item.valuation?.bare_role_value} · 差额 ¥${item.recommendation?.gap}`;
    const warning = item.marketExpired ? "历史结果，区服行情已过期" : "";
    const fallback = `商品编号 ${item.key}`;
    text.push([heading, prices, warning, link || fallback].filter(Boolean).join("\n"));
    html.push(`<div style="border-top:1px solid #dce3ec;padding:14px 0">
      <strong>${escapeHtml(heading)}</strong><br>${escapeHtml(prices)}<br>
      ${warning ? `<span style="color:#965a12">${warning}</span><br>` : ""}
      ${link ? `<a href="${escapeHtml(link)}" style="color:#2356a8">查看商品</a>` : escapeHtml(fallback)}
      </div>`);
  }
  const note = "差额为挂牌价减去裸号估值。价格和在售状态以藏宝阁详情页为准。";
  text.push(note);
  html.push(`<small style="color:#52657e">${note}</small></div>`);
  return { subject, text: text.join("\n\n"), html: html.join("") };
}

export async function sendGmail(settings: EmailSettings, message: EmailMessage) {
  const transport = createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: settings.sender, pass: settings.appPassword },
    dnsTimeout: 5000,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    const result = await transport.sendMail({
      from: { name: settings.senderName || "藏宝阁助手", address: settings.sender },
      to: settings.recipient,
      ...message,
    });
    if (!result.accepted.length) throw new EmailError("Gmail 未接受邮件，请检查收件人地址", 502);
  } catch (error) {
    // SMTP replies can contain addresses and authentication details.
    if (error instanceof EmailError) throw error;
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "EAUTH")
      throw new EmailError("Gmail 认证失败，请检查发件邮箱、两步验证和 Google 应用专用密码", 502);
    if (code === "EENVELOPE")
      throw new EmailError("Gmail 拒绝了邮件地址，请检查发件人和收件人", 502);
    throw new EmailError("Gmail 发送失败，请检查网络和发信额度后重试", 502);
  } finally {
    transport.close();
  }
}
