import Fastify from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { openDb } from "./db.js";
import { registerAuth } from "./auth.js";
import { registerApi } from "./routes/api.js";
import { getSettings, type Settings } from "./settings.js";
import { SessionTracker } from "./tracking/poller.js";
import { DeletionService } from "./cleanup/deleter.js";
import { syncAll } from "./library/sync.js";
import { notify } from "./notify/index.js";

const app = Fastify({ logger: { level: config.logLevel }, trustProxy: true });
const db = openDb();
const log = app.log;

const tracker = new SessionTracker(db, log);
const deleter = new DeletionService(db, log, tracker);

function formatSize(bytes: number | null) {
  if (!bytes) return "";
  const gb = bytes / 1024 ** 3;
  return ` · ${gb >= 1 ? `${gb.toFixed(1)} Go` : `${Math.round(bytes / 1024 ** 2)} Mo`}`;
}

async function runSync() {
  const report = await syncAll(db, log);
  const s = getSettings(db);
  const failed = report.servers.filter((x) => x.error || x.historyError);
  if (failed.length)
    await notify(db, log, {
      title: "Synchronisation incomplète",
      lines: [
        ...failed.map((f) => `${f.name} : ${[f.error, f.historyError && `historique : ${f.historyError}`].filter(Boolean).join(" · ")}`),
        "Aucune nouvelle proposition n'a été calculée.",
      ],
      level: "error",
      path: "/settings",
    });
  if (report.newCandidates.length && s.notifyOnNewCandidates) {
    const n = report.newCandidates.length;
    const lines = report.newCandidates
      .slice(0, 15)
      .map((c) => `${c.kind === "show" ? "📺" : "🎬"} ${c.title}${c.year ? ` (${c.year})` : ""} · ${c.daysInactive} j${formatSize(c.sizeBytes)}`);
    if (n > 15) lines.push(`… et ${n - 15} autre(s)`);
    lines.push("Rien ne sera supprimé sans votre validation.");
    await notify(db, log, { title: `${n} média(s) proposé(s) à la suppression`, lines, level: "warning", path: "/cleanup" });
  }
  return report;
}

let syncTimer: NodeJS.Timeout | null = null;
function schedule(s: Settings) {
  tracker.start(s.pollIntervalSeconds);
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => void runSync().catch((err) => log.error({ err }, "sync error")), s.syncIntervalHours * 3600 * 1000);
}

await app.register(cookie);
registerAuth(app, db);
registerApi(app, {
  db,
  tracker,
  deleter,
  runSync,
  onSettingsChanged: (s) => schedule(s),
});

if (fs.existsSync(config.webDir)) {
  await app.register(fastifyStatic, { root: config.webDir });
  // Single page app: unknown non-API routes serve index.html.
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "Introuvable" });
    return reply.type("text/html").sendFile("index.html");
  });
} else {
  log.warn({ webDir: config.webDir }, "web build not found, serving API only");
}

schedule(getSettings(db));
// First sync shortly after boot so the dashboard fills quickly.
setTimeout(() => void runSync().catch((err) => log.error({ err }, "sync error")), 10_000).unref();

const shutdown = async () => {
  tracker.stop();
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: config.port, host: config.host });
log.info({ dataDir: config.dataDir, file: path.join(config.dataDir, "media-cleaner.db") }, "Media Cleaner started");
