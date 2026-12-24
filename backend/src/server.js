import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./config/env.js";
import { createDatabasePool, closeDatabasePool } from "./config/database.js";
import { createApp } from "./app.js";

const __filename = fileURLToPath(import.meta.url);

/**
 * Starts the HTTP server and wires graceful shutdown for both Express and PostgreSQL.
 */
export async function startServer({ env, db, port, registerSignals = true } = {}) {
    const resolvedEnv = env || loadEnv();
    const resolvedDb = db || createDatabasePool(resolvedEnv);
    const listenPort = port !== undefined ? port : resolvedEnv.PORT;

    const app = createApp({
        db: resolvedDb,
        env: resolvedEnv,
        corsOrigins: [
            ...(resolvedEnv.CORS_ORIGINS || []),
            ...(resolvedEnv.EXTENSION_CORS_ORIGINS || [])
        ],
        nodeEnv: resolvedEnv.NODE_ENV
    });

    const server = await new Promise((resolve, reject) => {
        const instance = app.listen(listenPort, () => resolve(instance));
        instance.on("error", reject);
    });

    let shuttingDown = false;

    async function shutdown(signal = "MANUAL") {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;

        if (resolvedEnv.NODE_ENV !== "test") {
            console.log(`[Server] Received ${signal}. Shutting down gracefully...`);
        }

        await new Promise((resolve, reject) => {
            server.close((err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
            server.closeIdleConnections?.();
        });

        await closeDatabasePool(resolvedDb);
    }

    if (registerSignals) {
        const handleSignal = (signal) => {
            const forceExitTimer = setTimeout(() => {
                console.error("[Server] Forced exit after shutdown timeout.");
                process.exit(1);
            }, 10000);
            forceExitTimer.unref();

            shutdown(signal)
                .then(() => {
                    clearTimeout(forceExitTimer);
                    process.exit(0);
                })
                .catch((error) => {
                    console.error("[Server] Error during shutdown:", error);
                    clearTimeout(forceExitTimer);
                    process.exit(1);
                });
        };

        process.once("SIGINT", () => handleSignal("SIGINT"));
        process.once("SIGTERM", () => handleSignal("SIGTERM"));
    }

    return {
        app,
        server,
        db: resolvedDb,
        shutdown
    };
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
    process.on("unhandledRejection", (reason) => {
        console.error("[Server] Unhandled promise rejection:", reason);
    });
    startServer()
        .then(({ server }) => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : "unknown";
            console.log(`[Server] Unified Self-Control API listening on port ${port}`);
        })
        .catch((error) => {
            console.error("[Server] Failed to start:", error.message);
            process.exitCode = 1;
        });
}
