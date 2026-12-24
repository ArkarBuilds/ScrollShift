const vscode = require("vscode");
const { createT3ActivityTracker } = require("./tracker.js");

const PENDING_SESSIONS_KEY = "scrollshift.pendingT3Sessions";
const USER_ID_STATE_KEY = "scrollshift.userId";
const FLUSH_INTERVAL_MS = 60 * 1000;
const TICK_INTERVAL_MS = 15 * 1000;

function getBackendUrl() {
    const raw = vscode.workspace.getConfiguration("scrollshift").get("backendUrl") || "http://localhost:4000";
    return String(raw).trim().replace(/\/+$/, "");
}

function getUserId(context) {
    const configId = String(vscode.workspace.getConfiguration("scrollshift").get("userId") || "").trim();
    if (configId) {
        return configId;
    }
    return String(context.globalState.get(USER_ID_STATE_KEY) || "").trim();
}

async function postTelemetrySession(backendUrl, userId, payload) {
    const res = await fetch(`${backendUrl}/api/telemetry/sessions`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "x-user-id": userId
        },
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
}

let activeFlushOnDeactivate = null;

async function activate(context) {
    const tracker = createT3ActivityTracker({
        initialFocused: vscode.window.state.focused
    });

    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = "scrollshift.connectAccount";
    context.subscriptions.push(statusBar);

    const updateStatusBar = () => {
        const userId = getUserId(context);
        if (!userId) {
            statusBar.text = "$(plug) ScrollShift: Not linked";
            statusBar.tooltip = "Click to link your ScrollShift account for T3 coding time tracking.";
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

    const flushPendingAndCurrent = async ({ force = false } = {}) => {
        const userId = getUserId(context);
        if (!userId) {
            return;
        }
        const backendUrl = getBackendUrl();
        const pending = context.globalState.get(PENDING_SESSIONS_KEY, []);
        const current = tracker.drainSession(Date.now(), { force });
        const queue = current ? [...pending, current] : [...pending];
        if (queue.length === 0) {
            updateStatusBar();
            return;
        }

        const remaining = [];
        for (const item of queue) {
            try {
                await postTelemetrySession(backendUrl, userId, item);
            } catch {
                remaining.push(item);
            }
        }
        await context.globalState.update(PENDING_SESSIONS_KEY, remaining.slice(-50));
        updateStatusBar();
    };

    // Track real editor activity (typing, editor switch, selection, save)
    const onActivity = () => {
        tracker.onActivity(Date.now());
        updateStatusBar();
    };

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
            if (e.contentChanges && e.contentChanges.length > 0) {
                onActivity();
            }
        }),
        vscode.window.onDidChangeActiveTextEditor(() => onActivity()),
        vscode.window.onDidChangeTextEditorSelection(() => onActivity()),
        vscode.workspace.onDidSaveTextDocument(() => onActivity()),
        vscode.window.onDidChangeWindowState((windowState) => {
            tracker.onFocusChange(windowState.focused, Date.now());
            updateStatusBar();
        })
    );

    const tickTimer = setInterval(() => {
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

    const connectWithPairingCode = async (rawCode) => {
        const backendUrl = getBackendUrl();
        const res = await fetch(`${backendUrl}/api/users/companion-exchange`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ code: rawCode.trim() })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.user?.userId) {
            throw new Error(
                data?.error?.message || "Pairing code is invalid or expired. Generate a new code from your ScrollShift Profile page."
            );
        }
        await context.globalState.update(USER_ID_STATE_KEY, data.user.userId);
        updateStatusBar();
        vscode.window.showInformationMessage(
            `ScrollShift T3 tracking linked to ${data.user.email}.`
        );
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
        const res = await fetch(`${backendUrl}/api/users/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                email: email.trim(),
                password
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.user?.userId) {
            throw new Error(data?.error?.message || "Invalid email or password.");
        }
        await context.globalState.update(USER_ID_STATE_KEY, data.user.userId);
        updateStatusBar();
        vscode.window.showInformationMessage(
            `ScrollShift T3 tracking linked to ${data.user.email}.`
        );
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
            await flushPendingAndCurrent({ force: true });
            vscode.window.showInformationMessage("ScrollShift T3 session synced.");
        }),
        vscode.commands.registerCommand("scrollshift.disconnectAccount", async () => {
            await context.globalState.update(USER_ID_STATE_KEY, "");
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

    activeFlushOnDeactivate = () => flushPendingAndCurrent({ force: true });

    updateStatusBar();

    return {
        flushNow: () => flushPendingAndCurrent({ force: true })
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
    deactivate
};
