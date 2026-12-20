import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DB } from "./db.js";

const COOKIE = "mc_session";
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

function adminExists(db: DB) {
  return !!db.prepare("SELECT 1 FROM admin WHERE id = 1").get();
}

function createSession(db: DB, reply: FastifyReply, req: FastifyRequest) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  db.prepare("INSERT INTO auth_sessions (token, created_at, expires_at) VALUES (?, ?, ?)").run(token, now, now + SESSION_TTL_MS);
  reply.setCookie(COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: req.protocol === "https",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export function isAuthenticated(db: DB, req: FastifyRequest): boolean {
  const token = req.cookies?.[COOKIE];
  if (!token) return false;
  const row = db.prepare("SELECT expires_at FROM auth_sessions WHERE token = ?").get(token) as { expires_at: number } | undefined;
  return !!row && row.expires_at > Date.now();
}

// Basic brute-force protection: 10 failed attempts per IP per 15 minutes.
const failures = new Map<string, { count: number; until: number }>();
function tooManyAttempts(ip: string) {
  const f = failures.get(ip);
  return !!f && f.count >= 10 && f.until > Date.now();
}
function recordFailure(ip: string) {
  const f = failures.get(ip);
  if (!f || f.until < Date.now()) failures.set(ip, { count: 1, until: Date.now() + 15 * 60 * 1000 });
  else f.count++;
}

export function registerAuth(app: FastifyInstance, db: DB) {
  app.get("/api/auth/status", async (req) => ({
    setupRequired: !adminExists(db),
    authenticated: isAuthenticated(db, req),
    username: (db.prepare("SELECT username FROM admin WHERE id = 1").get() as { username: string } | undefined)?.username ?? null,
  }));

  app.post<{ Body: { username?: string; password?: string } }>("/api/auth/setup", async (req, reply) => {
    if (adminExists(db)) return reply.code(409).send({ error: "Le compte administrateur existe déjà" });
    const { username, password } = req.body ?? {};
    if (!username?.trim() || !password || password.length < 8)
      return reply.code(400).send({ error: "Identifiant requis et mot de passe d'au moins 8 caractères" });
    db.prepare("INSERT INTO admin (id, username, password_hash) VALUES (1, ?, ?)").run(username.trim(), hashPassword(password));
    createSession(db, reply, req);
    return { ok: true };
  });

  app.post<{ Body: { username?: string; password?: string } }>("/api/auth/login", async (req, reply) => {
    if (tooManyAttempts(req.ip)) return reply.code(429).send({ error: "Trop de tentatives, réessayez dans 15 minutes" });
    const admin = db.prepare("SELECT username, password_hash FROM admin WHERE id = 1").get() as
      | { username: string; password_hash: string }
      | undefined;
    const { username, password } = req.body ?? {};
    if (!admin || !username || !password || username !== admin.username || !verifyPassword(password, admin.password_hash)) {
      recordFailure(req.ip);
      return reply.code(401).send({ error: "Identifiants incorrects" });
    }
    failures.delete(req.ip);
    createSession(db, reply, req);
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies?.[COOKIE];
    if (token) db.prepare("DELETE FROM auth_sessions WHERE token = ?").run(token);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.post<{ Body: { currentPassword?: string; newPassword?: string } }>("/api/auth/password", async (req, reply) => {
    const admin = db.prepare("SELECT password_hash FROM admin WHERE id = 1").get() as { password_hash: string };
    const { currentPassword, newPassword } = req.body ?? {};
    if (!currentPassword || !verifyPassword(currentPassword, admin.password_hash))
      return reply.code(400).send({ error: "Mot de passe actuel incorrect" });
    if (!newPassword || newPassword.length < 8) return reply.code(400).send({ error: "Au moins 8 caractères" });
    db.prepare("UPDATE admin SET password_hash = ? WHERE id = 1").run(hashPassword(newPassword));
    db.prepare("DELETE FROM auth_sessions WHERE token != ?").run(req.cookies?.[COOKIE] ?? "");
    return { ok: true };
  });

  // Everything else under /api requires a session.
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/") || req.url.startsWith("/api/auth/") || req.url === "/api/health") return;
    if (!isAuthenticated(db, req)) return reply.code(401).send({ error: "Non authentifié" });
  });

  setInterval(() => db.prepare("DELETE FROM auth_sessions WHERE expires_at < ?").run(Date.now()), 3600_000).unref();
}
