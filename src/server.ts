import { createApp } from "./api/app.js";
import { loadSettings } from "./config.js";

const settings = loadSettings();
const { app, pool } = await createApp({ settings });

const server = app.listen(settings.port, "0.0.0.0", () => {
  console.log(`listening on :${settings.port}`);
});
server.headersTimeout = 65_000;
server.requestTimeout = settings.askTimeoutMs + 10_000;

const shutdown = () => {
  server.close(() => pool.end().finally(() => process.exit(0)));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
