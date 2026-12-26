import {
  closeDatabase,
  initializeDatabase
} from "@vexmod/database";

import { buildApp } from "./app.js";
import { environment } from "./config/environment.js";
import { startSocialWorker } from "./social/worker.js";

async function start(): Promise<void> {
  await initializeDatabase();

  const app = await buildApp();
  await app.listen({
    host: environment.host,
    port: environment.port
  });

  // Public callback routes must be listening before subscription handshakes begin.
  const socialWorker = startSocialWorker();

  console.log(
    `[VEXEN API] Disponible en http://${environment.host}:${environment.port}`
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[VEXEN API] Cerrando por ${signal}...`);

    await socialWorker.stop();
    await app.close();
    await closeDatabase();

    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

start().catch(async (error: unknown) => {
  console.error("[VEXEN API] No se pudo iniciar.", error);

  await closeDatabase().catch(() => undefined);

  process.exitCode = 1;
});
