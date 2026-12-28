import nodemailer from "nodemailer";
import type { FastifyBaseLogger } from "fastify";
import type { DB } from "../db.js";
import { getSettings, type Settings } from "../settings.js";

export interface Message {
  title: string;
  lines: string[];
  level?: "info" | "warning" | "error" | "success";
  /** Path inside the app, e.g. "/cleanup". Turned into a link when publicUrl is set. */
  path?: string;
}

/** Also used to find these errors again when building the Discord summary. */
export const SYNC_ERROR_TITLE = "Synchronisation incomplète";

export type Channel = "discord" | "telegram" | "email";

function link(s: Settings, path?: string) {
  if (!s.publicUrl || !path) return null;
  return `${s.publicUrl.replace(/\/+$/, "")}${path}`;
}

const COLORS = { info: 0x3b82f6, warning: 0xf59e0b, error: 0xef4444, success: 0x22c55e };

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function sendTo(channel: Channel, s: Settings, msg: Message) {
  const url = link(s, msg.path);
  if (channel === "discord") {
    if (!s.discord.webhookUrl) throw new Error("URL du webhook Discord manquante");
    await post(s.discord.webhookUrl, {
      username: "Media Cleaner",
      embeds: [
        {
          title: msg.title,
          description: msg.lines.join("\n").slice(0, 4000),
          color: COLORS[msg.level ?? "info"],
          ...(url ? { url } : {}),
        },
      ],
    });
  } else if (channel === "telegram") {
    if (!s.telegram.botToken || !s.telegram.chatId) throw new Error("Token du bot ou chat ID Telegram manquant");
    const text = [`<b>${escapeHtml(msg.title)}</b>`, ...msg.lines.map(escapeHtml), ...(url ? [`<a href="${escapeHtml(url)}">Ouvrir Media Cleaner</a>`] : [])]
      .join("\n")
      .slice(0, 4000);
    await post(`https://api.telegram.org/bot${s.telegram.botToken}/sendMessage`, {
      chat_id: s.telegram.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } else {
    const e = s.email;
    if (!e.host || !e.to) throw new Error("Serveur SMTP ou destinataire manquant");
    const transport = nodemailer.createTransport({
      host: e.host,
      port: e.port,
      secure: e.secure,
      auth: e.user ? { user: e.user, pass: e.password } : undefined,
    });
    const html = `<h2>${escapeHtml(msg.title)}</h2><ul>${msg.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>${
      url ? `<p><a href="${escapeHtml(url)}">Ouvrir Media Cleaner</a></p>` : ""
    }`;
    await transport.sendMail({
      from: e.from || e.user,
      to: e.to,
      subject: `[Media Cleaner] ${msg.title}`,
      text: [...msg.lines, ...(url ? ["", url] : [])].join("\n"),
      html,
    });
  }
}

/** In-app notification only. */
export function record(db: DB, msg: Message) {
  db.prepare("INSERT INTO notifications (created_at, level, title, body) VALUES (?, ?, ?, ?)").run(
    Date.now(),
    msg.level ?? "info",
    msg.title,
    msg.lines.join("\n"),
  );
}

/** In-app notification plus every enabled channel. Discord waits for its summary unless set to "immediate". Never throws. */
export async function notify(db: DB, log: FastifyBaseLogger, msg: Message) {
  record(db, msg);
  const s = getSettings(db);
  const channels: Channel[] = [];
  if (s.discord.enabled && s.discord.schedule.mode === "immediate") channels.push("discord");
  if (s.telegram.enabled) channels.push("telegram");
  if (s.email.enabled) channels.push("email");
  await Promise.all(
    channels.map((c) => sendTo(c, s, msg).catch((err) => log.error({ channel: c, err: (err as Error).message }, "notification failed"))),
  );
}
