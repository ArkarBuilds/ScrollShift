const DEFAULT_API_BASE_URL =
    (typeof import.meta !== "undefined" && import.meta.env?.VITE_API_BASE_URL) ||
    "http://localhost:4000";

export function getApiBaseUrl() {
    return String(DEFAULT_API_BASE_URL).replace(/\/+$/, "");
}

async function apiRequest(path, { method = "GET", userId, body, baseUrl = getApiBaseUrl() } = {}) {
    const headers = {
        Accept: "application/json"
    };

    if (userId) {
        headers["x-user-id"] = userId;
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

export const api = {
    getHealth: () => apiRequest("/api/health"),

    // Users, Auth & Onboarding (WP2 F2 & F5)
    registerUser: (payload) => apiRequest("/api/users/register", { method: "POST", body: payload }),
    loginUser: (payload) => apiRequest("/api/users/login", { method: "POST", body: payload }),
    onboardUser: (payload) => apiRequest("/api/users/onboard", { method: "POST", body: payload }),
    getMyProfile: (userId) => apiRequest("/api/users/me", { userId }),
    updateMyProfile: (userId, payload) =>
        apiRequest("/api/users/me", { method: "PUT", userId, body: payload }),
    createCompanionPairingCode: (userId) =>
        apiRequest("/api/users/companion-code", { method: "POST", userId }),

    // Google Sign-In & Calendar OAuth (WP2 C & F3)
    getGoogleSignInUrl: (returnTo) => {
        const params = new URLSearchParams();
        if (returnTo) params.set("returnTo", returnTo);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/auth/google/start${qs}`);
    },
    exchangeGoogleAuthCode: (code) =>
        apiRequest("/api/auth/google/exchange", { method: "POST", body: { code } }),
    confirmGoogleAccountLink: (payload) =>
        apiRequest("/api/auth/google/link", { method: "POST", body: payload }),
    getGoogleStatus: (userId) => apiRequest("/api/auth/google/status", { userId }),
    getGoogleAuthUrl: (userId, returnTo) => {
        const params = new URLSearchParams();
        if (returnTo) params.set("returnTo", returnTo);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/auth/google${qs}`, { userId });
    },
    disconnectGoogle: (userId) => apiRequest("/api/auth/google", { method: "DELETE", userId }),

    // Calendar Discovery, Preferences & Schedule Sync (WP2 C/D & F4)
    listCalendars: (userId) => apiRequest("/api/schedule/calendars", { userId }),
    saveCalendarSelection: (userId, calendarIds) =>
        apiRequest("/api/schedule/calendars", {
            method: "PUT",
            userId,
            body: { calendarIds }
        }),
    syncSchedule: (userId, options = {}) =>
        apiRequest("/api/schedule/sync", { method: "POST", userId, body: options }),
    getSchedule: (userId, { from, to, slotType } = {}) => {
        const params = new URLSearchParams();
        if (from) params.set("from", from);
        if (to) params.set("to", to);
        if (slotType) params.set("slotType", slotType);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/schedule${qs}`, { userId });
    },

    // Micro-Task Generation & Status (WP2 E & F6)
    getTaskStatus: (userId) => apiRequest("/api/tasks/status", { userId }),
    generateTasks: (userId, options = {}) =>
        apiRequest("/api/tasks/generate", { method: "POST", userId, body: options }),
    getTaskHistory: (userId, { limit = 20, status } = {}) => {
        const params = new URLSearchParams({ limit: String(limit) });
        if (status) params.set("status", status);
        return apiRequest(`/api/tasks/history?${params.toString()}`, { userId });
    },
    updateTaskStatus: (userId, taskId, status) =>
        apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/status`, {
            method: "PATCH",
            userId,
            body: { status }
        }),
    evaluateTaskAnswer: (
        userId,
        taskId,
        { submittedAnswer, source = "dashboard", targetUrl, responseLatencyMs } = {}
    ) =>
        apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/evaluate`, {
            method: "POST",
            userId,
            body: {
                submittedAnswer,
                source,
                ...(targetUrl ? { targetUrl } : {}),
                ...(responseLatencyMs !== undefined ? { responseLatencyMs } : {})
            }
        }),

    // Behavioural Analytics & Telemetry (WP2 F7)
    getAnalytics: (userId, { range, timezone } = {}) => {
        const params = new URLSearchParams();
        if (range) params.set("range", range);
        if (timezone) params.set("timezone", timezone);
        const qs = params.toString() ? `?${params.toString()}` : "";
        return apiRequest(`/api/telemetry/analytics${qs}`, { userId });
    },
    recordTelemetryEvent: (userId, payload) =>
        apiRequest("/api/telemetry/events", { method: "POST", userId, body: payload })
};
