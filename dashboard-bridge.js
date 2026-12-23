/**
 * Lightweight bridge injected on the ScrollShift dashboard origin so the dashboard
 * can detect the installed extension and link the user's account automatically
 * without asking students to copy and paste raw Chrome Extension IDs.
 */
(function initScrollShiftDashboardBridge() {
    const DASHBOARD_SOURCE = "scrollshift-dashboard";
    const EXTENSION_SOURCE = "scrollshift-extension";

    function postToDashboard(payload) {
        window.postMessage(
            {
                source: EXTENSION_SOURCE,
                ...payload
            },
            window.location.origin
        );
    }

    // Announce extension presence as soon as the dashboard loads.
    postToDashboard({
        type: "SCROLLSHIFT_EXTENSION_READY"
    });

    // Forward real-time extension events (e.g. task completed/dismissed in browser) to the dashboard.
    if (chrome.runtime?.onMessage) {
        chrome.runtime.onMessage.addListener((message) => {
            if (message && message.type === "EXTENSION_TASK_RESOLVED_IN_BROWSER") {
                postToDashboard({
                    type: "EXTENSION_TASK_RESOLVED_IN_BROWSER",
                    taskId: message.taskId,
                    status: message.status
                });
            }
        });
    }

    window.addEventListener("message", (event) => {
        if (event.source !== window || event.origin !== window.location.origin) {
            return;
        }

        const msg = event.data;
        if (!msg || msg.source !== DASHBOARD_SOURCE || typeof msg.type !== "string") {
            return;
        }

        const requestId = msg.requestId || null;

        if (msg.type === "EXTENSION_PING") {
            chrome.runtime.sendMessage({ type: "GET_EXTENSION_STATUS" }, (response) => {
                if (chrome.runtime.lastError) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: chrome.runtime.lastError.message
                    });
                    return;
                }
                postToDashboard({
                    type: "EXTENSION_RESPONSE",
                    requestId,
                    ...(response || { ok: true, connected: false })
                });
            });
            return;
        }

        if (msg.type === "EXTENSION_CONNECT" || msg.type === "EXTENSION_SYNC_USER") {
            chrome.runtime.sendMessage(
                {
                    type: "CONFIGURE_SYNC",
                    backendUrl: msg.backendUrl,
                    userId: msg.userId
                },
                (response) => {
                    if (chrome.runtime.lastError) {
                        postToDashboard({
                            type: "EXTENSION_RESPONSE",
                            requestId,
                            ok: false,
                            error: chrome.runtime.lastError.message
                        });
                        return;
                    }
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ...(response || { ok: false, error: "No response from extension." })
                    });
                }
            );
            return;
        }

        if (msg.type === "EXTENSION_DISCONNECT") {
            chrome.runtime.sendMessage({ type: "DISCONNECT_SYNC" }, (response) => {
                if (chrome.runtime.lastError) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: chrome.runtime.lastError.message
                    });
                    return;
                }
                postToDashboard({
                    type: "EXTENSION_RESPONSE",
                    requestId,
                    ...(response || { ok: true, connected: false })
                });
            });
            return;
        }

        if (msg.type === "EXTENSION_TASK_STATUS_UPDATED") {
            chrome.runtime.sendMessage(
                {
                    type: "TASK_STATUS_UPDATED",
                    taskId: msg.taskId,
                    status: msg.status
                },
                (response) => {
                    if (chrome.runtime.lastError) {
                        postToDashboard({
                            type: "EXTENSION_RESPONSE",
                            requestId,
                            ok: false,
                            error: chrome.runtime.lastError.message
                        });
                        return;
                    }
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ...(response || { ok: true })
                    });
                }
            );
            return;
        }

        if (msg.type === "EXTENSION_SCHEDULE_UPDATED") {
            chrome.runtime.sendMessage({ type: "SYNC_SCHEDULE_NOW" }, (response) => {
                if (chrome.runtime.lastError) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: chrome.runtime.lastError.message
                    });
                    return;
                }
                postToDashboard({
                    type: "EXTENSION_RESPONSE",
                    requestId,
                    ...(response || { ok: true })
                });
            });
            return;
        }

        if (msg.type === "EXTENSION_SYNC_NOW") {
            chrome.runtime.sendMessage({ type: "SYNC_TASKS_NOW" }, (response) => {
                if (chrome.runtime.lastError) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: chrome.runtime.lastError.message
                    });
                    return;
                }
                postToDashboard({
                    type: "EXTENSION_RESPONSE",
                    requestId,
                    ...(response || { ok: false, error: "No response from extension." })
                });
            });
        }
    });
})();
