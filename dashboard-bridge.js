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

    function handleDashboardMessage(event) {
        if (event.source !== window || event.origin !== window.location.origin) {
            return;
        }

        const msg = event.data;
        if (!msg || msg.source !== DASHBOARD_SOURCE || typeof msg.type !== "string") {
            return;
        }

        const requestId = msg.requestId || null;

        function sendToExtension(message, fallbackResponse) {
            if (!chrome.runtime?.id) {
                window.removeEventListener("message", handleDashboardMessage);
                if (requestId) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: "Extension context invalidated."
                    });
                }
                return;
            }

            try {
                chrome.runtime.sendMessage(message, (response) => {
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
                        ...(response || fallbackResponse)
                    });
                });
            } catch (error) {
                window.removeEventListener("message", handleDashboardMessage);
                if (requestId) {
                    postToDashboard({
                        type: "EXTENSION_RESPONSE",
                        requestId,
                        ok: false,
                        error: error?.message || "Extension context invalidated."
                    });
                }
            }
        }

        if (msg.type === "EXTENSION_PING") {
            sendToExtension({ type: "GET_EXTENSION_STATUS" }, { ok: true, connected: false });
            return;
        }

        if (msg.type === "EXTENSION_CONNECT" || msg.type === "EXTENSION_SYNC_USER") {
            sendToExtension(
                {
                    type: "CONFIGURE_SYNC",
                    backendUrl: msg.backendUrl,
                    userId: msg.userId,
                    authToken: msg.authToken
                },
                { ok: false, error: "No response from extension." }
            );
            return;
        }

        if (msg.type === "EXTENSION_DISCONNECT") {
            sendToExtension({ type: "DISCONNECT_SYNC" }, { ok: true, connected: false });
            return;
        }

        if (msg.type === "EXTENSION_ACCOUNT_DELETED") {
            sendToExtension({ type: "ACCOUNT_DELETED", userId: msg.userId }, { ok: true });
            return;
        }

        if (msg.type === "EXTENSION_TASK_STATUS_UPDATED") {
            sendToExtension(
                {
                    type: "TASK_STATUS_UPDATED",
                    taskId: msg.taskId,
                    status: msg.status
                },
                { ok: true }
            );
            return;
        }

        if (msg.type === "EXTENSION_SCHEDULE_UPDATED") {
            sendToExtension({ type: "SYNC_SCHEDULE_NOW" }, { ok: true });
            return;
        }

        if (msg.type === "EXTENSION_SYNC_NOW") {
            sendToExtension(
                { type: "SYNC_TASKS_NOW" },
                { ok: false, error: "No response from extension." }
            );
        }
    }

    window.addEventListener("message", handleDashboardMessage);
})();
