const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const EXTENSION_PATH = path.resolve(__dirname, "..", "vscode-extension", "extension.js");

function loadExtensionWithMocks({ quickPickResult, inputBoxResults = [], fetchImpl }) {
    const commands = new Map();
    let uriHandler = null;
    const state = new Map();
    const secrets = new Map();
    const infoMessages = [];
    const errorMessages = [];
    let inputIdx = 0;

    const statusBarItem = {
        text: "",
        tooltip: "",
        command: "",
        show() {},
        dispose() {}
    };

    const mockVscode = {
        StatusBarAlignment: { Right: 2 },
        workspace: {
            getConfiguration: () => ({
                get: (key) => (key === "backendUrl" ? "http://localhost:4000" : "")
            }),
            onDidChangeTextDocument: () => ({ dispose() {} }),
            onDidSaveTextDocument: () => ({ dispose() {} })
        },
        window: {
            state: { focused: true },
            createStatusBarItem: () => statusBarItem,
            onDidChangeActiveTextEditor: () => ({ dispose() {} }),
            onDidChangeTextEditorSelection: () => ({ dispose() {} }),
            onDidChangeWindowState: () => ({ dispose() {} }),
            showQuickPick: async () => quickPickResult,
            showInputBox: async () => inputBoxResults[inputIdx++],
            showInformationMessage: (msg) => infoMessages.push(msg),
            showErrorMessage: (msg) => errorMessages.push(msg),
            registerUriHandler: (handler) => {
                uriHandler = handler;
                return { dispose() {} };
            }
        },
        commands: {
            registerCommand: (id, fn) => {
                commands.set(id, fn);
                return { dispose() {} };
            }
        }
    };

    const origLoad = Module._load;
    const origFetch = global.fetch;
    global.fetch = fetchImpl;
    delete require.cache[EXTENSION_PATH];

    Module._load = function (request, parent, isMain) {
        if (request === "vscode") {
            return mockVscode;
        }
        return origLoad.call(this, request, parent, isMain);
    };

    const ext = require(EXTENSION_PATH);

    const subscriptions = [];
    const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-queue-"));
    const context = {
        subscriptions,
        globalStorageUri: { fsPath: storageDir },
        secrets: {
            get: async (key) => secrets.get(key),
            store: async (key, value) => {
                secrets.set(key, value);
            },
            delete: async (key) => {
                secrets.delete(key);
            }
        },
        globalState: {
            get: (key, fallback) => (state.has(key) ? state.get(key) : fallback),
            update: async (key, value) => {
                state.set(key, value);
            }
        }
    };

    const cleanup = () => {
        for (const sub of subscriptions) {
            if (sub && typeof sub.dispose === "function") {
                sub.dispose();
            }
        }
        fs.rmSync(storageDir, { recursive: true, force: true });
        Module._load = origLoad;
        global.fetch = origFetch;
        delete require.cache[EXTENSION_PATH];
    };

    return {
        ext,
        context,
        commands,
        getUriHandler: () => uriHandler,
        state,
        secrets,
        statusBarItem,
        infoMessages,
        errorMessages,
        cleanup
    };
}

test("vscode-extension/extension.js contains no references to removed /api/users/lookup or raw x-user-id", () => {
    const source = fs.readFileSync(EXTENSION_PATH, "utf8");
    assert.equal(source.includes("/api/users/lookup"), false);
    assert.equal(source.includes("x-user-id"), false);
    assert.equal(source.includes("/api/users/companion-exchange"), true);
    assert.equal(source.includes("/api/users/login"), true);
    assert.equal(source.includes("Authorization"), true);
});

test("VS Code companion connects via single-use pairing code (command and URI handler), stores signed token in SecretStorage, sends Bearer header, and revokes on disconnect", async () => {
    const requests = [];
    const fetchMock = async (url, options = {}) => {
        requests.push({
            url,
            method: options.method || "GET",
            headers: options.headers || {},
            body: options.body ? JSON.parse(options.body) : null
        });
        if (url === "http://localhost:4000/api/users/companion-exchange") {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    status: "connected",
                    authToken: "signed-companion-jwt-1",
                    authTokenScope: "companion",
                    user: { userId: "user-pairing-1", email: "google@sunway.edu.my" }
                })
            };
        }
        if (url === "http://localhost:4000/api/users/login") {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    status: "authenticated",
                    authToken: "signed-companion-jwt-2",
                    authTokenScope: "companion",
                    user: { userId: "user-login-2", email: "email@sunway.edu.my" }
                })
            };
        }
        if (url === "http://localhost:4000/api/auth/logout") {
            return {
                ok: true,
                status: 200,
                json: async () => ({ status: "revoked" })
            };
        }
        return { ok: false, status: 404, json: async () => ({ error: { message: "Not found" } }) };
    };

    // 1. Pairing code via Command Palette
    const env1 = loadExtensionWithMocks({
        quickPickResult: { method: "pairing_code" },
        inputBoxResults: ["ABCD-EFGH"],
        fetchImpl: fetchMock
    });
    try {
        await env1.ext.activate(env1.context);
        await env1.commands.get("scrollshift.connectAccount")();
        assert.equal(env1.state.get("scrollshift.userId"), "user-pairing-1");
        assert.equal(env1.secrets.get("scrollshift.authToken"), "signed-companion-jwt-1");
        assert.equal(requests[0].url, "http://localhost:4000/api/users/companion-exchange");
        assert.deepEqual(requests[0].body, { code: "ABCD-EFGH" });

        // 2. Pairing code via URI handler (/connect?code=...)
        await env1.getUriHandler().handleUri({ path: "/connect", query: "code=WXYZ-1234" });
        assert.equal(requests[1].url, "http://localhost:4000/api/users/companion-exchange");
        assert.deepEqual(requests[1].body, { code: "WXYZ-1234" });

        // 3. Disconnect revokes token via /api/auth/logout and clears secret + userId
        await env1.commands.get("scrollshift.disconnectAccount")();
        assert.equal(requests[2].url, "http://localhost:4000/api/auth/logout");
        assert.equal(requests[2].headers.Authorization, "Bearer signed-companion-jwt-1");
        assert.equal(env1.secrets.get("scrollshift.authToken"), undefined);
        assert.equal(env1.state.get("scrollshift.userId"), "");
    } finally {
        env1.cleanup();
    }

    // 4. Email & password fallback via Command Palette requests companion scope
    const env2 = loadExtensionWithMocks({
        quickPickResult: { method: "email_password" },
        inputBoxResults: ["email@sunway.edu.my", "StrongPass123!"],
        fetchImpl: fetchMock
    });
    try {
        await env2.ext.activate(env2.context);
        await env2.commands.get("scrollshift.connectAccount")();
        assert.equal(env2.state.get("scrollshift.userId"), "user-login-2");
        assert.equal(env2.secrets.get("scrollshift.authToken"), "signed-companion-jwt-2");
        assert.equal(requests[3].url, "http://localhost:4000/api/users/login");
        assert.deepEqual(requests[3].body, {
            email: "email@sunway.edu.my",
            password: "StrongPass123!",
            clientType: "companion"
        });
    } finally {
        env2.cleanup();
    }
});
