export const DEFAULT_TIMEZONE = "Asia/Kuala_Lumpur";

/**
 * Detects the user's browser IANA timezone, falling back cleanly to Asia/Kuala_Lumpur
 * whenever detection is unavailable or returns an invalid timezone identifier.
 */
export function detectBrowserTimeZone() {
    try {
        const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (typeof detected === "string") {
            const trimmed = detected.trim();
            if (trimmed.length > 0 && trimmed.length <= 64) {
                new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
                return trimmed;
            }
        }
    } catch {
        // Fallback handled below
    }

    return DEFAULT_TIMEZONE;
}
