import { AppError } from "../utils/app-error.js";

const MAX_TRACKED_KEYS = 10_000;

/**
 * Fixed-window rate limiter held in process memory, for a single backend instance.
 * With `failuresOnly`, requests that succeed are not counted against the limit.
 */
export function createRateLimiter({ limit, windowMs, keyFn = (req) => req.ip, failuresOnly = false, nowFn }) {
    const windows = new Map();

    return function rateLimit(req, res, next) {
        const now = new Date(nowFn ? nowFn() : Date.now()).getTime();
        const key = String(keyFn(req));
        let entry = windows.get(key);

        if (!entry || now >= entry.resetAt) {
            if (windows.size >= MAX_TRACKED_KEYS) {
                for (const [storedKey, stored] of windows) {
                    if (now >= stored.resetAt) windows.delete(storedKey);
                }
                // Still full: drop the oldest entry so memory stays bounded.
                if (windows.size >= MAX_TRACKED_KEYS) windows.delete(windows.keys().next().value);
            }
            entry = { count: 0, resetAt: now + windowMs };
            windows.set(key, entry);
        }

        if (entry.count >= limit) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader("Retry-After", String(retryAfterSec));
            const minutes = Math.ceil(retryAfterSec / 60);
            return next(
                new AppError(`Too many requests. Please try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`, {
                    statusCode: 429,
                    code: "RATE_LIMITED"
                })
            );
        }

        entry.count += 1;
        if (failuresOnly) {
            res.once("finish", () => {
                if (res.statusCode < 400) entry.count -= 1;
            });
        }
        return next();
    };
}

const MINUTE_MS = 60_000;
const emailKey = (req) => `${req.ip}|${String(req.body?.email ?? "").trim().toLowerCase()}`;

/** Password checks: tight per address and account, looser per address for shared networks. */
export function createPasswordAttemptLimiters(nowFn) {
    const window = { windowMs: 15 * MINUTE_MS, failuresOnly: true, nowFn };
    return [
        createRateLimiter({ ...window, limit: 50 }),
        createRateLimiter({ ...window, limit: 10, keyFn: emailKey })
    ];
}
