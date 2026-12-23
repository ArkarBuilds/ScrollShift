import dotenv from "dotenv";
import { z } from "zod";
import { isValidEncryptionKey } from "../utils/encryption.js";

function isValidTimeZone(tz) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

const optionalNonEmptyString = z.preprocess(
    (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
    z.string().trim().min(1).optional()
);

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
    CORS_ORIGIN: z.string().trim().default("http://localhost:5173"),
    EXTENSION_ORIGINS: optionalNonEmptyString,

    // WP2 Section C: Google Calendar OAuth 2.0 & AES-256-GCM encryption
    GOOGLE_CLIENT_ID: optionalNonEmptyString,
    GOOGLE_CLIENT_SECRET: optionalNonEmptyString,
    GOOGLE_REDIRECT_URI: z.preprocess(
        (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
        z
            .string()
            .trim()
            .url("GOOGLE_REDIRECT_URI must be a valid URL")
            .refine(
                (val) => val.startsWith("http://") || val.startsWith("https://"),
                "GOOGLE_REDIRECT_URI must use http:// or https://"
            )
            .optional()
    ),
    TOKEN_ENCRYPTION_KEY: z.preprocess(
        (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
        z
            .string()
            .trim()
            .refine(
                (val) => isValidEncryptionKey(val),
                "TOKEN_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or valid base64)"
            )
            .optional()
    ),
    OAUTH_STATE_SECRET: z.preprocess(
        (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
        z.string().trim().min(32, "OAUTH_STATE_SECRET must be at least 32 characters").optional()
    ),

    // WP2 Section D: Default scheduling timezone
    DEFAULT_TIMEZONE: z
        .string()
        .trim()
        .default("Asia/Kuala_Lumpur")
        .refine((val) => isValidTimeZone(val), "DEFAULT_TIMEZONE must be a valid IANA timezone"),

    // WP2 Section E: Server-side Gemini API configuration
    GEMINI_API_KEY: optionalNonEmptyString,
    GEMINI_MODEL: z.string().trim().min(1).default("gemini-3.5-flash-lite"),
    GEMINI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
    GEMINI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
    EVALUATION_CONFIDENCE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.75),

    // WP2 Section F: React dashboard URL
    DASHBOARD_URL: z
        .string()
        .trim()
        .url("DASHBOARD_URL must be a valid URL")
        .default("http://localhost:5173")
});

const DEFAULT_DEV_EXTENSION_ORIGIN = "chrome-extension://mplfmdpbegcgpeijajhjjceadicmiafk";

export function parseCorsOrigins(rawOrigins) {
    return String(rawOrigins || "")
        .split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean);
}

export function parseExtensionOrigins(rawOrigins, nodeEnv = "development") {
    if (!rawOrigins) {
        return nodeEnv === "development" ? [DEFAULT_DEV_EXTENSION_ORIGIN] : [];
    }

    return String(rawOrigins)
        .split(",")
        .map((entry) => entry.trim().replace(/\/+$/, ""))
        .filter(Boolean)
        .map((entry) =>
            entry.includes("://") ? entry : `chrome-extension://${entry}`
        );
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
        CORS_ORIGINS: parseCorsOrigins(parsed.data.CORS_ORIGIN),
        EXTENSION_CORS_ORIGINS: parseExtensionOrigins(
            parsed.data.EXTENSION_ORIGINS,
            parsed.data.NODE_ENV
        )
    });
}
