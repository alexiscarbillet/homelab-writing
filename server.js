import { createApp, createMetricsServer } from "./src/app.js";
import { createBook } from "./src/book.js";

const port = Number.parseInt(process.env.PORT ?? "8080", 10);
const host = process.env.HOST ?? "0.0.0.0";
const book = createBook();
const server = createApp({ book });

// Prometheus metrics on their own port when METRICS_PORT is set (homelab-app chart, identity).
const metricsPort = Number.parseInt(process.env.METRICS_PORT ?? "", 10);
const metricsServer = Number.isInteger(metricsPort) ? createMetricsServer(server) : null;
metricsServer?.listen(metricsPort, host, () => {
  console.log(JSON.stringify({ level: "info", event: "metrics_listening", host, port: metricsPort }));
});

server.listen(port, host, () => {
  console.log(JSON.stringify({ level: "info", event: "server_listening", host, port }));
  book.start();
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ level: "info", event: "shutdown_started", signal }));
    book.stop();
    metricsServer?.close();
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 10000).unref();
  });
}
