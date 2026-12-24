// Written so Vite drops the localhost literal from production builds.
const DEV_API_BASE_URL = import.meta.env && import.meta.env.DEV ? "http://localhost:4000" : "";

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

export function resolveApiBaseUrl({
    isProd = Boolean(typeof import.meta !== "undefined" && import.meta.env?.PROD),
    configuredUrl = typeof import.meta !== "undefined" ? import.meta.env?.VITE_API_BASE_URL : ""
} = {}) {
    const trimmed = String(configuredUrl || "").trim().replace(/\/+$/, "");

    if (!isProd) {
        return trimmed || DEV_API_BASE_URL;
    }

    if (!trimmed) {
        throw new Error(
            "VITE_API_BASE_URL is required in production builds and cannot fall back to localhost."
        );
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`VITE_API_BASE_URL is not a valid URL: "${trimmed}"`);
    }

    if (parsed.protocol !== "https:" || isLocalMachineHost(parsed.hostname)) {
        throw new Error(
            `VITE_API_BASE_URL must use HTTPS and a non-localhost domain in production (received "${trimmed}").`
        );
    }

    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export const AUTH_TOKEN_STORAGE_KEY = "scrollshift_auth_token";
export const LEGACY_USER_ID_STORAGE_KEY = "scrollshift_user_id";

export function getApiBaseUrl() {
    return resolveApiBaseUrl();
}

export function getStoredAuthToken() {
    if (typeof localStorage === "undefined") {
        return null;
    }
    const token = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    return token && token.trim() ? token.trim() : null;
}

export function setStoredAuthToken(token) {
    if (typeof localStorage === "undefined") {
        return;
    }
    if (typeof token === "string" && token.trim()) {
        localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token.trim());
    } else {
        localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
    // Remove legacy unsigned userId key so the browser never relies on raw user IDs.
    localStorage.removeItem(LEGACY_USER_ID_STORAGE_KEY);
}

export function clearStoredAuthToken() {
    if (typeof localStorage === "undefined") {
        return;
    }
    localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    localStorage.removeItem(LEGACY_USER_ID_STORAGE_KEY);
}

async function apiRequest(
    path,
    { method = "GET", auth = false, authToken, body, baseUrl = getApiBaseUrl() } = {}
) {
    const headers = {
        Accept: "application/json"
    };

    if (auth || authToken) {
        const resolvedToken = authToken ?? getStoredAuthToken();
        if (resolvedToken) {
            headers.Authorization = `Bearer ${resolvedToken}`;
        }
    }

    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });

    let data = {};
    try {
        data = await response.json();
    } catch {
        data = {};
    }

    if (!response.ok) {
        const message =
            data?.error?.message ||
            data?.message ||
            `Request failed with status ${response.status}`;
        const err = new Error(message);
        err.status = response.status;
        err.code = data?.error?.code || "API_ERROR";
        err.details = data?.error?.details || null;
        throw err;
    }

    return data;
}

function persistAuthTokenIfPresent(data) {
    if (data?.authToken) {
        setStoredAuthToken(data.authToken);
    }
    return data;
}

export const api = {
    getHealth: () => apiRequest("/api/health"),

    // Users, Auth & Onboarding (WP2 F2 & F5, Phase 0.1 CRIT-01)
    registerUser: (payload) =>
        apiRequest("/api/users/register", { method: "POST", body: payload }).then(
            persistAuthTokenIfPresent
        ),
    loginUser: (payload) =>
        apiRequest("/api/users/login", { method: "POST", body: payload }).then(
            persistAuthTokenIfPresent
        ),
    onboardUser: (payload) =>
        apiRequest("/api/users/onboard", { method: "POST", body: payload }).then(
            persistAuthTokenIfPresent
        ),
    getMyProfile: () => apiRequest("/api/users/me", { auth: true }),
    updateMyProfile: (_userId, payload) =>
        apiRequest("/api/users/me", { method: "PUT", auth: true, body: payload }),
    acceptConsent: (consentVersion) =>
        apiRequest("/api/users/me/consent", { method: "POST", auth: true, body: { consentVersion } }),
    exportMyData: () => apiRequest("/api/users/me/export", { auth: true }),
    deleteMyAccount: (confirmation) =>
        apiRequest("/api/users/me", { method: "DELETE", auth: true, body: confirmation }),
    createCompanionPairingCode: () =>
        apiRequest("/api/users/companion-code", { method: "POST", auth: true }),
    createExtensionToken: () =>
        apiRequest("/api/users/extension-token", { method: "POST", auth: true }),
    logout: () => apiRequest("/api/auth/logout", { method: "POST", auth: true }),
    revokeAllSessions: () => apiRequest("/api/auth/revoke-all", { method: "POST", auth: true }),

    // Google Sign-In & Calendar OAuth (WP2 C & F3)
    getGoogleSignInUrl: (returnTo, challenge) =>
        apiRequest(`/api/auth/google/start?${new URLSearchParams({ returnTo, challenge })}`),
    exchangeGoogleAuthCode: (code, verifier) =>
        apiRequest("/api/auth/google/exchange", { method: "POST", body: { code, verifier } }).then(
            persistAuthTokenIfPresent
        ),
    completeGoogleCalendar: (code, verifier) =>
        apiRequest("/api/auth/google/calendar/complete", {
            method: "POST",
            auth: true,
            body: { code, verifier }
        }),
    confirmGoogleAccountLink: (payload) =>
        apiRequest("/api/auth/google/link", { method: "POST", body: payload }).then(
            persistAuthTokenIfPresent
        ),
    getGoogleStatus: () => apiRequest("/api/auth/google/status", { auth: true }),
    getGoogleAuthUrl: (_userId, returnTo, challenge) =>
        apiRequest(`/api/auth/google?${new URLSearchParams({ returnTo, challenge })}`, { auth: true }),
    disconnectGoogle: () => apiRequest("/api/auth/google", { method: "DELETE", auth: true }),

    // Calendar Discovery, Preferences & Schedule Sync (WP2 C/D & F4)
    listCalendars: () => apiRequest("/api/schedule/calendars", { auth: true }),
    saveCalendarSelection: (_userId, calendarIds) =>
        apiRequest("/api/schedule/calendars", {
            method: "PUT",
            auth: true,
            body: { calendarIds }
        }),
    syncSchedule: (_userId, options = {}) =>
        apiRequest("/api/schedule/sync", { method: "POST", auth: true, body: options }),
    getSchedule: (_userId, { from, to, slotType } = {}) => {
        const params = new URLSearchParams();
        if (from) params.set("from", from);
        if (to) params.set("to", to);
        if (slotType) params.set("slotType", slotType);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/schedule${qs}`, { auth: true });
    },

    // Micro-Task Generation & Status (WP2 E & F6)
    getTaskStatus: () => apiRequest("/api/tasks/status", { auth: true }),
    generateTasks: (_userId, options = {}) =>
        apiRequest("/api/tasks/generate", { method: "POST", auth: true, body: options }),
    getTaskHistory: (_userId, { limit = 20, status } = {}) => {
        const params = new URLSearchParams({ limit: String(limit) });
        if (status) params.set("status", status);
        return apiRequest(`/api/tasks/history?${params.toString()}`, { auth: true });
    },
    updateTaskStatus: (_userId, taskId, status) =>
        apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/status`, {
            method: "PATCH",
            auth: true,
            body: { status }
        }),
    evaluateTaskAnswer: (
        _userId,
        taskId,
        { submittedAnswer, source = "dashboard", targetUrl, responseLatencyMs } = {}
    ) =>
        apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/evaluate`, {
            method: "POST",
            auth: true,
            body: {
                submittedAnswer,
                source,
                ...(targetUrl ? { targetUrl } : {}),
                ...(responseLatencyMs !== undefined ? { responseLatencyMs } : {})
            }
        }),

    // Behavioural Analytics & Telemetry (WP2 F7)
    getAnalytics: (_userId, { range, timezone } = {}) => {
        const params = new URLSearchParams();
        if (range) params.set("range", range);
        if (timezone) params.set("timezone", timezone);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/telemetry/analytics${qs}`, { auth: true });
    },
    recordTelemetryEvent: (_userId, payload) =>
        apiRequest("/api/telemetry/events", { method: "POST", auth: true, body: payload })
};
