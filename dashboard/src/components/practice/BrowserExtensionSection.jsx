import React, { useCallback, useEffect, useRef, useState } from "react";
import { api as defaultApi, getApiBaseUrl } from "../../api/client.js";
import { StatusMessage } from "../StatusMessage.jsx";
import { DownloadLinks } from "../DownloadLinks.jsx";

const DASHBOARD_SOURCE = "scrollshift-dashboard";
const EXTENSION_SOURCE = "scrollshift-extension";
const BRIDGE_TIMEOUT_MS = 700;
const EXTENSION_ID_STORAGE_KEY = "scrollshift_extension_id";

function sendBridgeRequest(type, payload = {}) {
    return new Promise((resolve) => {
        if (typeof window === "undefined") {
            resolve({ detected: false });
            return;
        }

        const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        let settled = false;

        const finish = (result) => {
            if (settled) return;
            settled = true;
            window.removeEventListener("message", onMessage);
            clearTimeout(timer);
            resolve(result);
        };

        const onMessage = (event) => {
            if (event.source !== window || event.origin !== window.location.origin) {
                return;
            }
            const data = event.data;
            if (
                data &&
                data.source === EXTENSION_SOURCE &&
                data.type === "EXTENSION_RESPONSE" &&
                data.requestId === requestId
            ) {
                finish({ detected: true, ...data });
            }
        };

        const timer = setTimeout(() => finish({ detected: false }), BRIDGE_TIMEOUT_MS);

        window.addEventListener("message", onMessage);
        window.postMessage(
            {
                source: DASHBOARD_SOURCE,
                type,
                requestId,
                ...payload
            },
            window.location.origin
        );
    });
}

export function BrowserExtensionSection({
    api = defaultApi,
    user,
    onSynced,
    reloadPage = () => window.location.reload()
}) {
    // "checking" | "not_detected" | "installed_disconnected" | "syncing" | "connected" | "error"
    const [extState, setExtState] = useState("checking");
    const [statusNote, setStatusNote] = useState("");
    const [manualId, setManualId] = useState(
        () =>
            typeof localStorage !== "undefined"
                ? localStorage.getItem(EXTENSION_ID_STORAGE_KEY) || ""
                : ""
    );
    const mountedRef = useRef(true);

    const checkExtension = useCallback(async () => {
        setExtState("checking");
        setStatusNote("");
        const result = await sendBridgeRequest("EXTENSION_PING");
        if (!mountedRef.current) return;

        if (!result.detected) {
            setExtState("not_detected");
            return;
        }

        if (!result.ok) {
            setExtState("error");
            setStatusNote("ScrollShift had trouble reaching the browser extension.");
            return;
        }

        const linkedToCurrentUser =
            Boolean(result.connected) && result.syncConfig?.userId === user.userId;

        if (linkedToCurrentUser) {
            setExtState("connected");
            setStatusNote("");
        } else {
            setExtState("installed_disconnected");
            setStatusNote("");
        }
    }, [user.userId]);

    useEffect(() => {
        mountedRef.current = true;
        checkExtension();

        const handleReady = (event) => {
            if (event.source !== window || event.origin !== window.location.origin) {
                return;
            }
            if (
                event.data?.source === EXTENSION_SOURCE &&
                event.data?.type === "SCROLLSHIFT_EXTENSION_READY"
            ) {
                checkExtension();
            }
        };

        window.addEventListener("message", handleReady);
        return () => {
            mountedRef.current = false;
            window.removeEventListener("message", handleReady);
        };
    }, [checkExtension]);

    useEffect(() => {
        if (!statusNote || extState === "error") return undefined;
        const timer = setTimeout(() => setStatusNote(""), 4000);
        return () => clearTimeout(timer);
    }, [statusNote, extState]);

    // Chrome only injects the extension into pages loaded after it was installed.
    const recheckExtension = () => {
        sessionStorage.setItem("scrollshift_return_view", "practice");
        reloadPage();
    };

    const handleConnectAutomatic = async () => {
        setExtState("syncing");
        setStatusNote("");
        let extensionToken = null;
        try {
            const issued = await api.createExtensionToken();
            extensionToken = issued?.authToken || null;
        } catch {
            if (!mountedRef.current) return;
            setExtState("error");
            setStatusNote("Could not authorize the browser extension. Please sign in again.");
            return;
        }
        if (!mountedRef.current) return;
        const result = await sendBridgeRequest("EXTENSION_CONNECT", {
            backendUrl: getApiBaseUrl(),
            userId: user.userId,
            authToken: extensionToken
        });
        if (!mountedRef.current) return;

        if (!result.detected) {
            setExtState("not_detected");
            return;
        }

        if (result.ok) {
            setExtState("connected");
            setStatusNote("Connected to your browser and exercises updated.");
            if (typeof onSynced === "function") {
                onSynced();
            }
        } else {
            setExtState("error");
            setStatusNote("We couldn't connect to the browser extension. Please try again.");
        }
    };

    const handleRefreshSync = async () => {
        setExtState("syncing");
        setStatusNote("");
        const result = await sendBridgeRequest("EXTENSION_SYNC_NOW");
        if (!mountedRef.current) return;

        if (result.detected && result.ok) {
            setExtState("connected");
            setStatusNote("Your browser exercises are up to date.");
        } else if (!result.detected) {
            setExtState("not_detected");
        } else {
            setExtState("error");
            setStatusNote("Could not refresh your browser exercises. Please try again.");
        }
    };

    const handleManualConnect = async (event) => {
        event.preventDefault();
        const trimmed = manualId.trim();
        if (!trimmed) {
            setStatusNote("Enter your extension identifier from Chrome first.");
            return;
        }
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(EXTENSION_ID_STORAGE_KEY, trimmed);
        }

        if (typeof window === "undefined" || !window.chrome?.runtime?.sendMessage) {
            setExtState("error");
            setStatusNote(
                "Open this dashboard in Google Chrome with the ScrollShift extension loaded to connect."
            );
            return;
        }

        setExtState("syncing");
        setStatusNote("");
        let extensionToken = null;
        try {
            const issued = await api.createExtensionToken();
            extensionToken = issued?.authToken || null;
        } catch {
            if (!mountedRef.current) return;
            setExtState("error");
            setStatusNote("Could not authorize the browser extension. Please sign in again.");
            return;
        }
        if (!mountedRef.current) return;
        window.chrome.runtime.sendMessage(
            trimmed,
            {
                type: "CONFIGURE_SYNC",
                backendUrl: getApiBaseUrl(),
                userId: user.userId,
                authToken: extensionToken
            },
            (response) => {
                if (!mountedRef.current) return;
                if (window.chrome.runtime.lastError || !response?.ok) {
                    setExtState("error");
                    setStatusNote(
                        "Could not reach the extension. Make sure it is enabled in Chrome and reload this page."
                    );
                    return;
                }
                setExtState("connected");
                setStatusNote("Connected to your browser and exercises updated.");
                if (typeof onSynced === "function") {
                    onSynced();
                }
            }
        );
    };

    // Connected state — compact, quiet confirmation bar
    if (extState === "connected") {
        return (
            <section
                aria-labelledby="browser-extension-heading"
                className="rounded-xl border border-slate-200 bg-white p-5 sm:px-6"
            >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2.5">
                            <h2
                                id="browser-extension-heading"
                                className="text-sm font-semibold text-slate-900"
                            >
                                Browser extension
                            </h2>
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-green-300 text-forest-800 border border-forest-100">
                                Connected
                            </span>
                        </div>
                        {statusNote ? (
                            <div className="mt-1.5">
                                <StatusMessage variant="success">{statusNote}</StatusMessage>
                            </div>
                        ) : (
                            <p className="mt-1 text-xs text-slate-500">
                                ScrollShift is connected to your browser and ready whenever a
                                distraction appears.
                            </p>
                        )}
                    </div>

                    <button
                        type="button"
                        onClick={handleRefreshSync}
                        className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 shrink-0 transition-colors duration-150 motion-reduce:transition-none hover:bg-slate-50 hover:border-slate-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                    >
                        Refresh browser exercises
                    </button>
                </div>
            </section>
        );
    }

    return (
        <section
            aria-labelledby="browser-extension-heading"
            className="rounded-xl border border-slate-200 bg-white p-6 space-y-5"
        >
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div className="max-w-xl">
                    <h2
                        id="browser-extension-heading"
                        className="text-base font-semibold text-slate-900"
                    >
                        Bring ScrollShift to your browser
                    </h2>
                    <p className="mt-1.5 text-sm leading-relaxed text-slate-600">
                        ScrollShift works alongside your browsing experience, helping turn moments
                        of distraction into opportunities to practise.
                    </p>
                </div>

                {extState === "installed_disconnected" && (
                    <button
                        type="button"
                        onClick={handleConnectAutomatic}
                        className="rounded-lg bg-forest-600 px-4 py-2.5 text-sm font-medium text-white shrink-0 transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-700 active:bg-forest-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                    >
                        Connect browser extension
                    </button>
                )}

                {extState === "syncing" && (
                    <StatusMessage variant="loading" className="shrink-0">
                        Connecting and syncing...
                    </StatusMessage>
                )}

                {extState === "error" && (
                    <button
                        type="button"
                        onClick={handleConnectAutomatic}
                        className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 shrink-0 hover:bg-slate-50 hover:border-slate-400"
                    >
                        Try connecting again
                    </button>
                )}
            </div>

            {extState === "checking" && (
                <StatusMessage variant="loading">
                    Checking for the ScrollShift extension...
                </StatusMessage>
            )}

            {extState === "installed_disconnected" && (
                <p className="text-xs text-forest-700">
                    The ScrollShift extension is installed in your browser. Click Connect to link
                    your account automatically.
                </p>
            )}

            {extState === "error" && statusNote && (
                <StatusMessage variant="error">{statusNote}</StatusMessage>
            )}

            {extState === "not_detected" && (
                <div className="space-y-4">
                    {import.meta.env.DEV ? (
                        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2.5">
                            <p className="text-xs font-medium text-slate-800">
                                Quick setup for this development build
                            </p>
                            <ol className="list-decimal list-inside space-y-1.5 text-xs leading-relaxed text-slate-600">
                                <li>
                                    Open{" "}
                                    <code className="rounded bg-white border border-slate-200 px-1.5 py-0.5 text-slate-800">
                                        chrome://extensions
                                    </code>{" "}
                                    in Google Chrome and turn on Developer mode.
                                </li>
                                <li>
                                    Choose <strong>Load unpacked</strong> and select your ScrollShift
                                    project folder (or reload the extension if already installed).
                                </li>
                                <li>Return here and click Check again to connect automatically.</li>
                            </ol>
                        </div>
                    ) : (
                        <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2">
                            <p className="text-xs font-medium text-slate-800">
                                Install the ScrollShift browser extension
                            </p>
                            <p className="text-xs leading-relaxed text-slate-600">
                                Install and enable the ScrollShift extension in Google Chrome, then
                                return here and click <strong>Check again</strong> to link your
                                account automatically.
                            </p>
                            <DownloadLinks />
                        </div>
                    )}

                    <div className="flex flex-wrap items-center gap-3">
                        <button
                            type="button"
                            onClick={recheckExtension}
                            className="rounded-lg bg-forest-800 px-4 py-2 text-sm font-medium text-white transition-colors duration-150 motion-reduce:transition-none hover:bg-forest-900 active:bg-forest-1000 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600"
                        >
                            Check again
                        </button>
                    </div>

                    <details className="text-xs text-slate-500 pt-1">
                        <summary className="cursor-pointer hover:text-slate-700 select-none">
                            Having trouble detecting the extension?
                        </summary>
                        <form
                            onSubmit={handleManualConnect}
                            className="mt-3 flex flex-col sm:flex-row gap-2.5"
                        >
                            <label htmlFor="manual-ext-id" className="sr-only">
                                Chrome Extension ID
                            </label>
                            <input
                                id="manual-ext-id"
                                type="text"
                                value={manualId}
                                onChange={(e) => setManualId(e.target.value)}
                                placeholder="Optional: paste Extension ID from chrome://extensions"
                                className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40 focus:outline-none focus:ring-0"
                            />
                            <button
                                type="submit"
                                className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 hover:border-slate-400"
                            >
                                Connect manually
                            </button>
                        </form>
                        {statusNote && <p className="mt-2 text-xs text-slate-600">{statusNote}</p>}
                    </details>
                </div>
            )}
        </section>
    );
}
