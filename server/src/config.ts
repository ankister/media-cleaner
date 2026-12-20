import path from "node:path";

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? "0.0.0.0",
  dataDir: path.resolve(process.env.DATA_DIR ?? "./data"),
  webDir: path.resolve(process.env.WEB_DIR ?? "../web/dist"),
  logLevel: process.env.LOG_LEVEL ?? "info",
};
