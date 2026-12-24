const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const { createT3ActivityTracker } = require("./tracker.js");
const { createQueueStore } = require("./queue-store.js");

const LEGACY_PENDING_SESSIONS_KEY = "scrollshift.pendingT3Sessions";
const PENDING_SESSIONS_BY_USER_KEY = "scrollshift.pendingT3SessionsByUser";
const QUARANTINED_SESSIONS_BY_USER_KEY = "scrollshift.quarantinedT3SessionsByUser";
const USER_ID_STATE_KEY = "scrollshift.userId";
const AUTH_TOKEN_SECRET_KEY = "scrollshift.authToken";
const FLUSH_INTERVAL_MS = 60 * 1000;
const TICK_INTERVAL_MS = 15 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 6 * 1000;
const EDITOR_SCHEMES = new Set([
    "file",
    "untitled",
    "vscode-notebook-cell",
    "vscode-remote",
    "vscode-vfs",
    "vscode-userdata"
]);
const DEACTIVATE_FETCH_TIMEOUT_MS = 3 * 1000;
const BASE_RETRY_BACKOFF_MS = 15 * 1000;
const MAX_RETRY_BACKOFF_MS = 10 * 60 * 1000;
// A pass stops after this many server errors in a row; a network error stops it at once.
const MAX_CONSECUTIVE_SYNC_FAILURES = 3;

function isLoopbackHost(hostname) {
    const lower = String(hostname || "").toLowerCase();
    return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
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

function loadExtensionConfig(configPath = path.join(__dirname, "config.json")) {
    try {
        const raw = fs.readFileSync(configPath, "utf8");
        const parsed = JSON.parse(raw);
        return {
            defaultBackendUrl: String(parsed?.defaultBackendUrl || "").trim(),
            requireHttps: Boolean(parsed?.requireHttps)
        };
    } catch {
        return {
            defaultBackendUrl: "",
            requireHttps: true
        };
    }
}

function resolveBackendUrl(configuredUrl, config = loadExtensionConfig()) {
    const candidate = String(configuredUrl || "").trim() || String(config?.defaultBackendUrl || "").trim();
    if (!candidate) {
        throw new Error(
            "ScrollShift backend URL is not configured. Set scrollshift.backendUrl to your HTTPS ScrollShift API URL."
        );
    }

    let parsed;
    try {
        parsed = new URL(candidate);
    } catch {
        throw new Error(`Invalid ScrollShift backend URL: "${candidate}".`);
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Unsupported ScrollShift backend URL protocol "${parsed.protocol}".`);
    }

    const loopback = isLoopbackHost(parsed.hostname);
    if (config?.requireHttps) {
        if (parsed.protocol !== "https:" || isLocalMachineHost(parsed.hostname)) {
            throw new Error(
                "Production ScrollShift Companion requires a non-localhost HTTPS backend URL (scrollshift.backendUrl)."
            );
        }
    } else if (!loopback && parsed.protocol !== "https:") {
        throw new Error(
            "Non-localhost ScrollShift backend URLs must use https://."
        );
    }

    return parsed.origin;
}

function getBackendUrl() {
    const configured = vscode.workspace.getConfiguration("scrollshift").get("backendUrl");
    return resolveBackendUrl(configured, loadExtensionConfig());
}

function generateClientSessionId() {
    if (typeof crypto.randomUUID === "function") {
        return `t3:${crypto.randomUUID()}`;
    }
    return `t3:${Date.now()}:${crypto.randomBytes(8).toString("hex")}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
    if (typeof AbortController === "undefined") {
        return fetch(url, options);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function readStoredAuthToken(context) {
    if (context?.secrets && typeof context.secrets.get === "function") {
        const secret = await context.secrets.get(AUTH_TOKEN_SECRET_KEY);
        return String(secret || "").trim();
    }
    return String(context?.globalState?.get(AUTH_TOKEN_SECRET_KEY) || "").trim();
}

async function storeAuthToken(context, token) {
    const normalized = String(token || "").trim();
    if (context?.secrets && typeof context.secrets.store === "function") {
        if (normalized) {
            await context.secrets.store(AUTH_TOKEN_SECRET_KEY, normalized);
        } else if (typeof context.secrets.delete === "function") {
            await context.secrets.delete(AUTH_TOKEN_SECRET_KEY);
        }
        if (context?.globalState) {
            await context.globalState.update(AUTH_TOKEN_SECRET_KEY, undefined);
        }
        return;
    }
    if (context?.globalState) {
        await context.globalState.update(AUTH_TOKEN_SECRET_KEY, normalized);
    }
}

// The signed token is the only authority on which account is linked. The payload is decoded
// (not verified: the server does that) so a stale stored user ID can never override it.
function readTokenSubject(token) {
    try {
        const payload = String(token).split(".")[1];
        const { sub } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        return typeof sub === "string" ? sub.trim() : "";
    } catch {
        return "";
    }
}

function resolveUserId(context, token) {
    if (!token) {
        return "";
    }
    return readTokenSubject(token) || String(context.globalState.get(USER_ID_STATE_KEY) || "").trim();
}

function classifyHttpStatus(status) {
    if (status >= 200 && status < 300) {
        return "ok";
    }
    if (status === 401 || status === 403) {
        return "auth_required";
    }
    if (status === 400 || status === 422) {
        return "permanent_invalid";
    }
    return "retryable";
}

function buildWirePayload(item) {
    return {
        clientSessionId: item.clientSessionId,
        startTimestamp: item.startTimestamp,
        endTimestamp: item.endTimestamp || null,
        t1DistractionMin: Number(item.t1DistractionMin) || 0,
        t2EducationalMin: Number(item.t2EducationalMin) || 0,
        t3WorkspaceMin: Number(item.t3WorkspaceMin) || 0,
        wlrFlag: Boolean(item.wlrFlag)
    };
}

async function postTelemetrySession(backendUrl, authToken, item, timeoutMs) {
    const res = await fetchWithTimeout(
        `${backendUrl}/api/telemetry/sessions`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${authToken}`
            },
            body: JSON.stringify(buildWirePayload(item))
        },
        timeoutMs
    );
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
}

let activeFlushOnDeactivate = null;

async function activate(context) {
    const tracker = createT3ActivityTracker({
        initialFocused: vscode.window.state.focused
    });

    let cachedAuthToken = await readStoredAuthToken(context);
    let cachedUserId = resolveUserId(context, cachedAuthToken);
    let flushLock = Promise.resolve();
    let inFlightFlush = null;
    let needsReconnect = false;

    function setReconnectNeeded(needed) {
        const newlyNeeded = needed && !needsReconnect;
        needsReconnect = needed;
        updateStatusBar();
        if (newlyNeeded) {
            Promise.resolve(
                vscode.window.showWarningMessage(
                    "ScrollShift sign-in expired. Coding time is saved on this computer. Reconnect to upload it.",
                    "Reconnect"
                )
            ).then((choice) => {
                if (choice) vscode.commands.executeCommand("scrollshift.connectAccount");
            });
        }
    }

    // Renews from half way through the token's life. Callers must hold the flush lock.
    async function maintainSession() {
        const token = cachedAuthToken;
        let times;
        try {
            times = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
        } catch {
            return;
        }
        if (!Number.isFinite(times.iat) || !Number.isFinite(times.exp)) return;
        const nowSec = Date.now() / 1000;
        if (nowSec >= times.exp) {
            setReconnectNeeded(true);
            return;
        }
        if (nowSec < times.iat + (times.exp - times.iat) / 2) return;
        try {
            const res = await fetchWithTimeout(`${getBackendUrl()}/api/auth/renew`, {
                method: "POST",
                headers: { Authorization: `Bearer ${token}` }
            });
            if (res.status === 401 || res.status === 403) {
                setReconnectNeeded(true);
                return;
            }
            const data = res.ok ? await res.json() : null;
            // Another window may have changed the account while we were waiting.
            if (data?.authToken && (await readStoredAuthToken(context)) === token) {
                cachedAuthToken = data.authToken;
                await storeAuthToken(context, data.authToken);
                setReconnectNeeded(false);
            }
        } catch {
            // Offline: try again at the next sync.
        }
    }

    function withFlushLock(work) {
        const run = flushLock.then(work);
        flushLock = run.catch(() => {});
        return run;
    }

    const store = createQueueStore(path.join(context.globalStorageUri.fsPath, "t3-queue"));

    // A stable ID, so two windows migrating the same old entry write the same file.
    const withSessionId = (entry) => ({
        ...entry,
        clientSessionId:
            entry.clientSessionId ||
            `t3:legacy:${crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex")}`
    });

    // Moves queues that earlier builds kept in globalState into the file store. The old keys are
    // cleared only after every entry has been written.
    async function migrateGlobalStateQueues() {
        const legacy = context.globalState.get(LEGACY_PENDING_SESSIONS_KEY);
        const pending = context.globalState.get(PENDING_SESSIONS_BY_USER_KEY);
        const quarantined = context.globalState.get(QUARANTINED_SESSIONS_BY_USER_KEY);
        if (!legacy && !pending && !quarantined) {
            return;
        }
        for (const entry of Array.isArray(legacy) ? legacy : []) {
            if (!entry || typeof entry !== "object") {
                continue;
            }
            const owner = String(entry.userId || "").trim();
            if (owner) {
                store.put("pending", owner, withSessionId(entry));
            } else {
                // Ownership was never recorded: hold it back. Guessing could credit the wrong person.
                store.put("quarantine", "", { ...withSessionId(entry), reason: "missing_user_id" });
            }
        }
        for (const [userId, items] of Object.entries(pending || {})) {
            for (const item of items) {
                store.put("pending", userId, withSessionId({ ...item, userId }));
            }
        }
        for (const [key, items] of Object.entries(quarantined || {})) {
            for (const item of items) {
                store.put("quarantine", key === "__unassigned__" ? "" : key, withSessionId(item));
            }
        }
        await context.globalState.update(LEGACY_PENDING_SESSIONS_KEY, undefined);
        await context.globalState.update(PENDING_SESSIONS_BY_USER_KEY, undefined);
        await context.globalState.update(QUARANTINED_SESSIONS_BY_USER_KEY, undefined);
    }

    // Neither queue is ever trimmed: telemetry is not silently deleted.
    function enqueue(userId, session) {
        store.put("pending", userId, session);
    }

    function quarantine(userId, item, reason, errorMessage) {
        store.put("quarantine", userId, {
            ...item,
            reason,
            error: errorMessage ? String(errorMessage).slice(0, 300) : null,
            quarantinedAt: Date.now()
        });
        store.remove("pending", userId, item);
    }

    // Moves tracked-but-unsent time into the queue of the account that generated it.
    async function stashTrackedTime(ownerUserId) {
        const drained = tracker.drainSession(Date.now(), {
            force: true,
            clientSessionId: generateClientSessionId()
        });
        if (!drained) {
            return;
        }
        enqueue(ownerUserId, {
            ...drained,
            userId: ownerUserId,
            attempts: 0,
            nextRetryAt: 0,
            status: "pending_sync"
        });
    }

    // Re-reads the shared token, which another VS Code window may have replaced or removed.
    // Callers must hold the flush lock.
    async function adoptStoredIdentity() {
        const token = await readStoredAuthToken(context);
        const userId = resolveUserId(context, token);
        if (token !== cachedAuthToken) {
            needsReconnect = false;
        }
        if (cachedUserId && cachedUserId !== userId) {
            await stashTrackedTime(cachedUserId);
            tracker.reset({ focused: vscode.window.state.focused });
        }
        cachedAuthToken = token;
        cachedUserId = userId;
    }

    // Retried by the next sync if it fails here.
    await migrateGlobalStateQueues().catch(() => {});

    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = "scrollshift.connectAccount";
    context.subscriptions.push(statusBar);

    const updateStatusBar = () => {
        if (!cachedAuthToken) {
            statusBar.text = "$(plug) ScrollShift: Not linked";
            statusBar.tooltip =
                "Click to link your ScrollShift account for T3 coding time tracking.";
        } else if (needsReconnect) {
            statusBar.text = "$(warning) ScrollShift: Reconnect";
            statusBar.tooltip = "Sign-in expired. Coding time is saved locally until you reconnect.";
        } else {
            const state = tracker.getState();
            const mins = (state.accumulatedMs / 60_000).toFixed(1);
            statusBar.text = state.isActive
                ? `$(pulse) ScrollShift T3: ${mins}m`
                : `$(clock) ScrollShift T3: Idle (${mins}m)`;
            statusBar.tooltip = "Active VS Code coding time (T3) synced to ScrollShift.";
        }
        statusBar.show();
    };

    const flushPendingAndCurrent = async ({
        force = false,
        timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
        overrideUserId = null,
        overrideAuthToken = null,
        skipDrain = false
    } = {}) => {
        if (inFlightFlush && !overrideUserId) {
            return inFlightFlush;
        }

        const run = withFlushLock(async () => {
            if (!overrideUserId) {
                await adoptStoredIdentity();
            }
            if (!overrideUserId && cachedAuthToken) {
                await maintainSession();
            }
            const authToken = overrideAuthToken !== null ? overrideAuthToken : cachedAuthToken;
            const userId = overrideUserId !== null ? overrideUserId : cachedUserId;

            if (!authToken || !userId) {
                updateStatusBar();
                return { status: "not_linked", flushed: 0, remaining: 0, quarantined: 0 };
            }

            await migrateGlobalStateQueues();

            // Persist-before-POST: drain active tracker time into durable storage BEFORE any HTTP call
            // so a slow network, backend restart, or VS Code shutdown can never lose recorded T3 time.
            if (!skipDrain) {
                const drained = tracker.drainSession(Date.now(), {
                    force,
                    clientSessionId: generateClientSessionId()
                });
                if (drained) {
                    enqueue(userId, {
                        ...drained,
                        userId,
                        attempts: 0,
                        nextRetryAt: 0,
                        status: "pending_sync"
                    });
                }
            }

            // Fewest attempts first (oldest first among equals), so one item that keeps failing
            // cannot starve the others.
            const queue = store
                .list("pending", userId)
                .sort((a, b) => (Number(a.attempts) || 0) - (Number(b.attempts) || 0));
            if (queue.length === 0) {
                updateStatusBar();
                return { status: "empty", flushed: 0, remaining: 0, quarantined: 0 };
            }

            const backendUrl = getBackendUrl();
            const now = Date.now();
            let flushed = 0;
            let quarantined = 0;
            let authPaused = false;
            let networkStopped = false;
            let failureStreak = 0;
            let failed = false;

            // Transient failures are retried for as long as it takes, with capped backoff.
            const retryLater = (item, message) => {
                const attempts = (Number(item.attempts) || 0) + 1;
                const backoffMs = Math.min(MAX_RETRY_BACKOFF_MS, BASE_RETRY_BACKOFF_MS * 2 ** (attempts - 1));
                store.update("pending", userId, {
                    ...item,
                    attempts,
                    status: "pending_sync",
                    nextRetryAt: now + backoffMs,
                    lastError: message
                });
                failed = true;
            };

            for (const item of queue) {
                // Strict account isolation guard
                if (item.userId && item.userId !== userId) {
                    store.put("pending", item.userId, item);
                    store.remove("pending", userId, item);
                    continue;
                }

                // Skipped items simply stay on disk.
                if (authPaused || networkStopped) {
                    continue;
                }

                if (item.status === "auth_required" && !force) {
                    continue;
                }

                if (!force && Number.isFinite(item.nextRetryAt) && now < item.nextRetryAt) {
                    continue;
                }

                try {
                    const res = await postTelemetrySession(backendUrl, authToken, item, timeoutMs);
                    const cls = classifyHttpStatus(res.status);
                    if (cls !== "retryable") {
                        failureStreak = 0;
                    }
                    if (cls === "ok") {
                        store.remove("pending", userId, item);
                        flushed += 1;
                    } else if (cls === "auth_required") {
                        authPaused = true;
                        store.update("pending", userId, {
                            ...item,
                            status: "auth_required",
                            lastError: `HTTP ${res.status}`
                        });
                    } else if (cls === "permanent_invalid") {
                        quarantine(userId, item, "permanent_invalid", `HTTP ${res.status}`);
                        quarantined += 1;
                    } else {
                        retryLater(item, `HTTP ${res.status}`);
                        failureStreak += 1;
                        networkStopped = failureStreak >= MAX_CONSECUTIVE_SYNC_FAILURES;
                    }
                } catch (err) {
                    retryLater(item, err?.message || String(err));
                    networkStopped = true;
                }
            }

            if (!overrideUserId && (authPaused || flushed > 0)) {
                setReconnectNeeded(authPaused);
            }
            updateStatusBar();

            return {
                status: authPaused ? "auth_required" : failed ? "retrying" : "synced",
                flushed,
                remaining: store.list("pending", userId).length,
                quarantined
            };
        });

        if (!overrideUserId) {
            const wrapped = run.finally(() => {
                if (inFlightFlush === wrapped) {
                    inFlightFlush = null;
                }
            });
            inFlightFlush = wrapped;
            return wrapped;
        }
        return run;
    };

    // Track real editor activity only when linked to an authenticated account.
    const onActivity = () => {
        if (!cachedAuthToken || !cachedUserId) {
            return;
        }
        tracker.onActivity(Date.now());
        updateStatusBar();
    };

    // Only source editors count. Output channels, logs, diffs of Git objects, the debug console and
    // commit boxes are also "text documents", and terminals and panels leave no active editor.
    const isEditorDocument = (document) => EDITOR_SCHEMES.has(document?.uri?.scheme);
    const isActiveDocument = (document) =>
        isEditorDocument(document) && vscode.window.activeTextEditor?.document === document;

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
            if (e.contentChanges && e.contentChanges.length > 0 && isActiveDocument(e.document)) {
                onActivity();
            }
        }),
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (isEditorDocument(editor?.document)) onActivity();
        }),
        vscode.window.onDidChangeTextEditorSelection((e) => {
            if (isEditorDocument(e.textEditor?.document)) onActivity();
        }),
        vscode.workspace.onDidSaveTextDocument((document) => {
            if (isActiveDocument(document)) onActivity();
        }),
        vscode.window.onDidChangeWindowState((windowState) => {
            if (!cachedAuthToken || !cachedUserId) {
                tracker.onFocusChange(windowState.focused, Date.now());
                return;
            }
            tracker.onFocusChange(windowState.focused, Date.now());
            updateStatusBar();
        })
    );

    const tickTimer = setInterval(() => {
        if (!cachedAuthToken || !cachedUserId) {
            return;
        }
        tracker.tick(Date.now());
        updateStatusBar();
    }, TICK_INTERVAL_MS);

    const flushTimer = setInterval(() => {
        flushPendingAndCurrent().catch(() => {});
    }, FLUSH_INTERVAL_MS);

    context.subscriptions.push({
        dispose() {
            clearInterval(tickTimer);
            clearInterval(flushTimer);
        }
    });

    async function completeAccountLink(data) {
        const nextAuthToken = String(data.authToken).trim();
        const nextUserId = readTokenSubject(nextAuthToken) || String(data.user.userId).trim();

        await withFlushLock(adoptStoredIdentity);
        const prevUserId = cachedUserId;
        const prevAuthToken = cachedAuthToken;
        const switching = Boolean(prevUserId) && prevUserId !== nextUserId;

        // If switching accounts, flush/stash the previous account's queued time under its own userId
        // and reset the tracker so Account A's unsent milliseconds never leak into Account B.
        if (switching) {
            await flushPendingAndCurrent({
                force: true,
                timeoutMs: DEACTIVATE_FETCH_TIMEOUT_MS,
                overrideUserId: prevUserId,
                overrideAuthToken: prevAuthToken
            }).catch(() => {});
        }

        await withFlushLock(async () => {
            if (switching) {
                tracker.reset({ focused: vscode.window.state.focused });
            }
            cachedAuthToken = nextAuthToken;
            cachedUserId = nextUserId;
            needsReconnect = false;
            await storeAuthToken(context, nextAuthToken);
            await context.globalState.update(USER_ID_STATE_KEY, nextUserId);

            // Revive any sessions belonging strictly to this user that were waiting for re-auth.
            for (const item of store.list("pending", nextUserId)) {
                store.update("pending", nextUserId, { ...item, status: "pending_sync", nextRetryAt: 0 });
            }
        });

        updateStatusBar();
        vscode.window.showInformationMessage(
            `ScrollShift T3 tracking linked to ${data.user.email}.`
        );
    }

    const connectWithPairingCode = async (rawCode) => {
        const backendUrl = getBackendUrl();
        const res = await fetchWithTimeout(`${backendUrl}/api/users/companion-exchange`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ code: rawCode.trim() })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.user?.userId || !data?.authToken) {
            throw new Error(
                data?.error?.message ||
                    "Pairing code is invalid or expired. Generate a new code from your ScrollShift Profile page."
            );
        }
        await completeAccountLink(data);
    };

    const connectWithEmailPassword = async () => {
        const email = await vscode.window.showInputBox({
            prompt: "Enter your ScrollShift account email",
            placeHolder: "student@example.com",
            ignoreFocusOut: true
        });
        if (!email || !email.trim()) {
            return;
        }
        const password = await vscode.window.showInputBox({
            prompt: "Enter your ScrollShift account password",
            password: true,
            ignoreFocusOut: true
        });
        if (!password) {
            return;
        }

        const backendUrl = getBackendUrl();
        const res = await fetchWithTimeout(`${backendUrl}/api/users/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                email: email.trim(),
                password,
                clientType: "companion"
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.user?.userId || !data?.authToken) {
            throw new Error(data?.error?.message || "Invalid email or password.");
        }
        await completeAccountLink(data);
    };

    context.subscriptions.push(
        vscode.commands.registerCommand("scrollshift.connectAccount", async () => {
            const choice = await vscode.window.showQuickPick(
                [
                    {
                        label: "$(key) Connect with pairing code (recommended)",
                        description: "Works for Google Sign-In and email accounts",
                        method: "pairing_code"
                    },
                    {
                        label: "$(mail) Sign in with email & password",
                        description: "For accounts with a ScrollShift password",
                        method: "email_password"
                    }
                ],
                {
                    placeHolder: "Choose how to authenticate your ScrollShift account",
                    ignoreFocusOut: true
                }
            );
            if (!choice) {
                return;
            }

            try {
                if (choice.method === "pairing_code") {
                    const code = await vscode.window.showInputBox({
                        prompt: "Enter the single-use pairing code from your ScrollShift Profile page",
                        placeHolder: "ABCD-EFGH",
                        ignoreFocusOut: true
                    });
                    if (!code || !code.trim()) {
                        return;
                    }
                    await connectWithPairingCode(code);
                } else {
                    await connectWithEmailPassword();
                }
            } catch (err) {
                vscode.window.showErrorMessage(`ScrollShift connection failed: ${err.message}`);
            }
        }),
        vscode.commands.registerCommand("scrollshift.flushNow", async () => {
            const result = await flushPendingAndCurrent({ force: true });
            if (result.status === "not_linked") {
                vscode.window.showInformationMessage("Link your ScrollShift account first to sync T3 sessions.");
            } else if (result.status === "auth_required") {
                vscode.window.showErrorMessage(
                    "ScrollShift session expired. Pending T3 time is saved — please reconnect your account."
                );
            } else if (result.status === "retrying") {
                vscode.window.showWarningMessage(
                    `Could not reach ScrollShift. ${result.remaining} T3 session(s) remain safely queued for retry.`
                );
            } else {
                vscode.window.showInformationMessage(
                    result.flushed > 0
                        ? `Synced ${result.flushed} ScrollShift T3 session(s).`
                        : "ScrollShift T3 telemetry is up to date."
                );
            }
        }),
        vscode.commands.registerCommand("scrollshift.disconnectAccount", async () => {
            await withFlushLock(adoptStoredIdentity);
            const existingToken = cachedAuthToken;
            const existingUserId = cachedUserId;

            if (existingToken && existingUserId) {
                // Best-effort flush before revoking token; any unsent sessions remain safely under existingUserId.
                await flushPendingAndCurrent({
                    force: true,
                    timeoutMs: DEACTIVATE_FETCH_TIMEOUT_MS,
                    overrideUserId: existingUserId,
                    overrideAuthToken: existingToken
                }).catch(() => {});

                try {
                    const backendUrl = getBackendUrl();
                    await fetchWithTimeout(
                        `${backendUrl}/api/auth/logout`,
                        {
                            method: "POST",
                            headers: {
                                Authorization: `Bearer ${existingToken}`
                            }
                        },
                        DEACTIVATE_FETCH_TIMEOUT_MS
                    ).catch(() => {});
                } catch {
                    // Best-effort remote logout; local disconnect still clears credentials.
                }
            }

            await withFlushLock(async () => {
                tracker.reset({ focused: vscode.window.state.focused });
                cachedAuthToken = "";
                cachedUserId = "";
                await storeAuthToken(context, "");
                await context.globalState.update(USER_ID_STATE_KEY, "");
            });
            updateStatusBar();
            vscode.window.showInformationMessage("ScrollShift account disconnected.");
        }),
        vscode.window.registerUriHandler({
            async handleUri(uri) {
                if (uri.path === "/connect") {
                    const params = new URLSearchParams(uri.query);
                    const code = params.get("code");
                    if (code && code.trim()) {
                        try {
                            await connectWithPairingCode(code);
                        } catch (err) {
                            vscode.window.showErrorMessage(
                                `ScrollShift pairing failed: ${err.message}`
                            );
                        }
                    }
                }
            }
        })
    );

    // Fires in every window when the account is connected, switched or disconnected in any of them.
    if (typeof context.secrets?.onDidChange === "function") {
        context.subscriptions.push(
            context.secrets.onDidChange((event) => {
                if (event.key === AUTH_TOKEN_SECRET_KEY) {
                    withFlushLock(adoptStoredIdentity).then(updateStatusBar).catch(() => {});
                }
            })
        );
    }

    activeFlushOnDeactivate = () => {
        // Write the tracked time to disk first: an upload already in progress must not delay it.
        const saved = cachedUserId ? stashTrackedTime(cachedUserId) : Promise.resolve();
        return saved.then(() =>
            flushPendingAndCurrent({ force: true, timeoutMs: DEACTIVATE_FETCH_TIMEOUT_MS })
        );
    };

    updateStatusBar();

    return {
        flushNow: () => flushPendingAndCurrent({ force: true }),
        onActivity
    };
}

function deactivate() {
    if (typeof activeFlushOnDeactivate === "function") {
        return activeFlushOnDeactivate().catch(() => {});
    }
    return undefined;
}

module.exports = {
    activate,
    deactivate,
    resolveBackendUrl,
    loadExtensionConfig,
    PENDING_SESSIONS_BY_USER_KEY,
    QUARANTINED_SESSIONS_BY_USER_KEY
};
