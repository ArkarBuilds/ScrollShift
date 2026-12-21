import dotenv from "dotenv";
import { z } from "zod";

const envSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z
        .string()
        .trim()
        .min(1, "DATABASE_URL is required")
        .refine(
            (val) => val.startsWith("postgres://") || val.startsWith("postgresql://"),
            "DATABASE_URL must be a valid PostgreSQL connection string"
        ),
    PG_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    PG_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
    PG_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).default(5000),
    CORS_ORIGIN: z.string().trim().default("http://localhost:5173")
});

export function parseCorsOrigins(rawOrigins) {
    return rawOrigins
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);
}

/**
 * Loads .env (unless skipDotenv is true) and validates required environment variables.
 */
export function loadEnv(rawEnv = process.env, { skipDotenv = false } = {}) {
    if (!skipDotenv) {
        dotenv.config();
    }

    const parsed = envSchema.safeParse(rawEnv);

    if (!parsed.success) {
        const issues = parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
            .join("; ");
        throw new Error(`Invalid environment configuration: ${issues}`);
    }

    return Object.freeze({
        ...parsed.data,
        CORS_ORIGINS: parseCorsOrigins(parsed.data.CORS_ORIGIN)
    });
}
