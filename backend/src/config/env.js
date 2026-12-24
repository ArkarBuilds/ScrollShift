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

function isLocalMachineHost(hostname) {
    const host = String(hostname || "").toLowerCase().replace(/\.+$/, "");
    return (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host === "0.0.0.0" ||
        /^127(\.\d{1,3}){3}$/.test(host) ||
        host === "::1" ||
        host === "[::1]" ||
        host === "[::]" ||
        /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\]$/.test(host)
    );
}

function parseBooleanEnv(val, defaultValue = false) {
    if (val === undefined || val === null || val === "") {
        return defaultValue;
    }
    const normalized = String(val).trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "yes") {
        return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "no") {
        return false;
    }
    return Boolean(val);
}

function isLocalhostUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        return isLocalMachineHost(parsed.hostname);
    } catch {
        return false;
    }
}

function isHttpsUrl(rawUrl) {
    try {
        return new URL(rawUrl).protocol === "https:";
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
    PG_SSL: z.preprocess((val) => parseBooleanEnv(val, false), z.boolean()).default(false),
    PG_SSL_REJECT_UNAUTHORIZED: z
        .preprocess((val) => parseBooleanEnv(val, true), z.boolean())
        .default(true),
    // Participants must accept the privacy notice before clients can collect data. Always on in production.
    REQUIRE_CONSENT: z.preprocess((val) => parseBooleanEnv(val, true), z.boolean()).default(true),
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

    // Phase 0.1 (CRIT-01): Signed HS256 JWT authentication secret & scope-tiered TTLs
    AUTH_TOKEN_SECRET: z.preprocess(
        (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
        z.string().trim().min(32, "AUTH_TOKEN_SECRET must be at least 32 characters").optional()
    ),
    DASHBOARD_TOKEN_TTL_SEC: z.coerce.number().int().min(300).max(2592000).default(86400),
    EXTENSION_TOKEN_TTL_SEC: z.coerce.number().int().min(300).max(2592000).default(604800),
    COMPANION_TOKEN_TTL_SEC: z.coerce.number().int().min(300).max(2592000).default(604800),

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

    const corsOrigins = parseCorsOrigins(parsed.data.CORS_ORIGIN);
    const extensionCorsOrigins = parseExtensionOrigins(
        parsed.data.EXTENSION_ORIGINS,
        parsed.data.NODE_ENV
    );

    if (parsed.data.NODE_ENV === "production") {
        const prodErrors = [];
        if (!parsed.data.AUTH_TOKEN_SECRET) {
            prodErrors.push("AUTH_TOKEN_SECRET is required in production");
        }
        if (!parsed.data.TOKEN_ENCRYPTION_KEY) {
            prodErrors.push("TOKEN_ENCRYPTION_KEY is required in production");
        }
        if (!parsed.data.GOOGLE_CLIENT_ID || !parsed.data.GOOGLE_CLIENT_SECRET) {
            prodErrors.push("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required in production");
        }
        if (!parsed.data.GOOGLE_REDIRECT_URI) {
            prodErrors.push("GOOGLE_REDIRECT_URI is required in production");
        } else if (
            !isHttpsUrl(parsed.data.GOOGLE_REDIRECT_URI) ||
            isLocalhostUrl(parsed.data.GOOGLE_REDIRECT_URI)
        ) {
            prodErrors.push("GOOGLE_REDIRECT_URI must use HTTPS and a non-localhost domain in production");
        }
        if (!parsed.data.GEMINI_API_KEY) {
            prodErrors.push("GEMINI_API_KEY is required in production");
        }
        if (corsOrigins.length === 0 || corsOrigins.includes("*")) {
            prodErrors.push("CORS_ORIGIN must specify explicit origins (wildcard '*' is forbidden in production)");
        } else {
            for (const origin of corsOrigins) {
                if (
                    origin.startsWith("http://") ||
                    isLocalhostUrl(origin)
                ) {
                    prodErrors.push(`CORS_ORIGIN entry "${origin}" must use HTTPS and cannot target localhost in production`);
                }
            }
        }
        if (extensionCorsOrigins.length === 0) {
            prodErrors.push("EXTENSION_ORIGINS must be configured in production");
        }
        if (!isHttpsUrl(parsed.data.DASHBOARD_URL) || isLocalhostUrl(parsed.data.DASHBOARD_URL)) {
            prodErrors.push("DASHBOARD_URL must use HTTPS and a non-localhost domain in production");
        }

        if (prodErrors.length > 0) {
            throw new Error(`Invalid production environment configuration: ${prodErrors.join("; ")}`);
        }
    }

    const pgSslEnabled =
        parsed.data.PG_SSL ||
        /[?&]sslmode=(require|verify-ca|verify-full)/i.test(parsed.data.DATABASE_URL);

    return Object.freeze({
        ...parsed.data,
        PG_SSL: pgSslEnabled,
        CORS_ORIGINS: corsOrigins,
        EXTENSION_CORS_ORIGINS: extensionCorsOrigins
    });
}
