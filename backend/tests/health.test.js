import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { z } from "zod";
import { loadEnv } from "../src/config/env.js";
import { createApp } from "../src/app.js";
import { startServer } from "../src/server.js";
import { validateRequest } from "../src/middleware/validation.middleware.js";
import { AppError } from "../src/utils/app-error.js";
import { createTestDatabase } from "./helpers/test-db.js";

describe("Environment configuration", () => {
    it("loads valid environment variables and parses comma-separated CORS origins", () => {
        const env = loadEnv(
            {
                NODE_ENV: "test",
                PORT: "4100",
                DATABASE_URL: "postgresql://postgres:secret@localhost:5432/test_db",
                CORS_ORIGIN: "http://localhost:5173, chrome-extension://abcdef"
            },
            { skipDotenv: true }
        );

        expect(env.PORT).toBe(4100);
        expect(env.NODE_ENV).toBe("test");
        expect(env.PG_POOL_MAX).toBe(10);
        expect(env.CORS_ORIGINS).toEqual(["http://localhost:5173", "chrome-extension://abcdef"]);
    });

    it("rejects missing or invalid DATABASE_URL", () => {
        expect(() => loadEnv({ PORT: "4000" }, { skipDotenv: true })).toThrow(/DATABASE_URL/i);
        expect(() =>
            loadEnv({ DATABASE_URL: "mysql://localhost/bad" }, { skipDotenv: true })
        ).toThrow(/PostgreSQL/i);
    });
});

describe("Express foundation, health check, middleware, and graceful shutdown", () => {
    let testDb;

    beforeAll(async () => {
        testDb = await createTestDatabase();
        await testDb.migrate();
    });

    afterAll(async () => {
        await testDb.close();
    });

    it("GET /api/health returns 200 and connected database status when DB is reachable", async () => {
        const app = createApp({
            db: testDb,
            corsOrigins: ["http://localhost:5173"],
            nodeEnv: "test"
        });

        const res = await request(app).get("/api/health");

        expect(res.status).toBe(200);
        expect(res.body.status).toBe("ok");
        expect(res.body.api).toBe("ok");
        expect(res.body.database.status).toBe("connected");
        expect(typeof res.body.database.latencyMs).toBe("number");
        expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    });

    it("GET /api/health returns 503 and distinguishes operational API from unavailable database", async () => {
        const brokenDb = {
            async query() {
                throw new Error("Connection refused");
            }
        };

        const app = createApp({
            db: brokenDb,
            corsOrigins: ["http://localhost:5173"],
            nodeEnv: "test"
        });

        const res = await request(app).get("/api/health");

        expect(res.status).toBe(503);
        expect(res.body.status).toBe("degraded");
        expect(res.body.api).toBe("ok");
        expect(res.body.database.status).toBe("unavailable");
        expect(res.body.database.message).toContain("Connection refused");
        expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    });

    it("enforces CORS allowed origins and rejects disallowed origins", async () => {
        const app = createApp({
            db: testDb,
            corsOrigins: ["http://localhost:5173"],
            nodeEnv: "test"
        });

        const allowed = await request(app)
            .get("/api/health")
            .set("Origin", "http://localhost:5173");
        expect(allowed.status).toBe(200);
        expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:5173");

        const denied = await request(app)
            .get("/api/health")
            .set("Origin", "https://evil.example.com");
        expect(denied.status).toBe(403);
        expect(denied.body.error.code).toBe("CORS_NOT_ALLOWED");
    });

    it("handles unknown routes, malformed JSON, validation errors, and centralized errors", async () => {
        const app = createApp({
            db: testDb,
            corsOrigins: ["http://localhost:5173"],
            nodeEnv: "test",
            extraRoutes(expressApp) {
                expressApp.post(
                    "/api/_test/validate",
                    validateRequest({
                        body: z.object({
                            email: z.string().email(),
                            shapingWeek: z.number().int().min(1).max(4)
                        })
                    }),
                    (req, res) => res.status(200).json({ parsed: req.body })
                );

                expressApp.get("/api/_test/app-error", (req, res, next) => {
                    next(new AppError("Conflict happened", { statusCode: 409, code: "DUPLICATE_EMAIL" }));
                });

                expressApp.get("/api/_test/pg-error", (req, res, next) => {
                    const pgErr = new Error("duplicate key value violates unique constraint");
                    pgErr.code = "23505";
                    next(pgErr);
                });

                expressApp.get("/api/_test/unexpected-error", () => {
                    throw new Error("Boom");
                });
            }
        });

        // 404 Not Found
        const notFound = await request(app).get("/api/does-not-exist");
        expect(notFound.status).toBe(404);
        expect(notFound.body.error.code).toBe("NOT_FOUND");

        // 400 Invalid JSON
        const badJson = await request(app)
            .post("/api/_test/validate")
            .set("Content-Type", "application/json")
            .send("{ invalid json");
        expect(badJson.status).toBe(400);
        expect(badJson.body.error.code).toBe("INVALID_JSON");

        // 400 Zod validation failure
        const badBody = await request(app)
            .post("/api/_test/validate")
            .send({ email: "not-an-email", shapingWeek: 9 });
        expect(badBody.status).toBe(400);
        expect(badBody.body.error.code).toBe("VALIDATION_ERROR");
        expect(badBody.body.error.details.length).toBeGreaterThanOrEqual(2);

        // 200 Valid body
        const goodBody = await request(app)
            .post("/api/_test/validate")
            .send({ email: "student@sunway.edu.my", shapingWeek: 2 });
        expect(goodBody.status).toBe(200);
        expect(goodBody.body.parsed).toEqual({ email: "student@sunway.edu.my", shapingWeek: 2 });

        // Operational AppError
        const appErr = await request(app).get("/api/_test/app-error");
        expect(appErr.status).toBe(409);
        expect(appErr.body.error.code).toBe("DUPLICATE_EMAIL");

        // Mapped PostgreSQL error code
        const pgErr = await request(app).get("/api/_test/pg-error");
        expect(pgErr.status).toBe(409);
        expect(pgErr.body.error.code).toBe("UNIQUE_VIOLATION");

        // Unexpected 500 error
        const unexpected = await request(app).get("/api/_test/unexpected-error");
        expect(unexpected.status).toBe(500);
        expect(unexpected.body.error.code).toBe("INTERNAL_ERROR");
    });

    it("starts the Express HTTP server and shuts down both server and database pool gracefully", async () => {
        const endSpy = vi.fn().mockResolvedValue(undefined);
        const mockPool = {
            query: (sql, params) => testDb.query(sql, params),
            end: endSpy
        };

        const instance = await startServer({
            env: {
                NODE_ENV: "test",
                PORT: 0,
                CORS_ORIGINS: ["http://localhost:5173"]
            },
            db: mockPool,
            port: 0,
            registerSignals: false
        });

        const address = instance.server.address();
        expect(address.port).toBeGreaterThan(0);

        const httpRes = await fetch(`http://127.0.0.1:${address.port}/api/health`);
        expect(httpRes.status).toBe(200);
        const body = await httpRes.json();
        expect(body.status).toBe("ok");
        expect(body.database.status).toBe("connected");

        // Shutdown closes HTTP server and drains DB pool; calling twice is safe.
        await instance.shutdown("TEST");
        await instance.shutdown("TEST");

        expect(instance.server.listening).toBe(false);
        expect(endSpy).toHaveBeenCalledTimes(1);
    });
});
