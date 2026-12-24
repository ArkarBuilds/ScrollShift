// CRIT-05: VS Code account identity and queue isolation.
// Run with: node --test tests/vscode-account-isolation.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const { createQueueStore } = require("../vscode-extension/queue-store.js");

const EXTENSION_PATH = path.resolve(__dirname, "..", "vscode-extension", "extension.js");
const PENDING = "scrollshift.pendingT3SessionsByUser";
const LEGACY = "scrollshift.pendingT3Sessions";
const USER_ID = "scrollshift.userId";
const TOKEN = "scrollshift.authToken";

const jwt = (sub, n = 1) =>
    `e30.${Buffer.from(JSON.stringify({ sub, n })).toString("base64url")}.sig`;
const subOf = (authorization) =>
    JSON.parse(Buffer.from(authorization.split(".")[1], "base64url").toString("utf8")).sub;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const queued = (id, userId) => ({
    clientSessionId: id,
    ...(userId ? { userId } : {}),
    startTimestamp: "2026-12-24T01:00:00.000Z",
    endTimestamp: "2026-12-24T01:05:00.000Z",
    t3WorkspaceMin: 5,
    wlrFlag: true,
    attempts: 0,
    nextRetryAt: 0,
    status: "pending_sync"
});

// One "VS Code installation": globalState and SecretStorage shared by every window.
function createMachine({ state = {}, secrets = {} } = {}) {
    const machine = {
        state: new Map(Object.entries(state)),
        secrets: new Map(Object.entries(secrets)),
        listeners: [],
        uploads: [],
        online: true,
        gate: null,
        now: Date.parse("2026-12-24T02:00:00.000Z"),
        windows: [],
        storage: fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-queue-"))
    };
    machine.queue = createQueueStore(path.join(machine.storage, "t3-queue"));
    const changed = (key) => machine.listeners.forEach((listener) => listener({ key }));
    machine.context = () => ({
        subscriptions: [],
        globalStorageUri: { fsPath: machine.storage },
        secrets: {
            get: async (k) => machine.secrets.get(k),
            store: async (k, v) => {
                machine.secrets.set(k, v);
                changed(k);
            },
            delete: async (k) => {
                machine.secrets.delete(k);
                changed(k);
            },
            onDidChange: (listener) => {
                machine.listeners.push(listener);
                return { dispose() {} };
            }
        },
        globalState: {
            get: (k, fallback) => (machine.state.has(k) ? structuredClone(machine.state.get(k)) : fallback),
            update: async (k, v) => machine.state.set(k, structuredClone(v))
        }
    });
    return machine;
}

async function openWindow(machine) {
    const commands = new Map();
    let uriHandler = null;
    const disposable = () => ({ dispose() {} });
    const emitters = {};
    const on = (name) => (listener) => {
        emitters[name] = listener;
        return disposable();
    };
    const vscode = {
        StatusBarAlignment: { Right: 2 },
        workspace: {
            getConfiguration: () => ({ get: (k) => (k === "backendUrl" ? "http://localhost:4000" : "") }),
            onDidChangeTextDocument: on("change"),
            onDidSaveTextDocument: on("save")
        },
        window: {
            state: { focused: true },
            createStatusBarItem: () => ({ show() {}, dispose() {} }),
            activeTextEditor: undefined,
            onDidChangeActiveTextEditor: on("activeEditor"),
            onDidChangeTextEditorSelection: on("selection"),
            onDidChangeWindowState: disposable,
            showQuickPick: async () => null,
            showInputBox: async () => null,
            showInformationMessage() {},
            showWarningMessage() {},
            showErrorMessage(message) {
                throw new Error(message);
            },
            registerUriHandler: (handler) => {
                uriHandler = handler;
                return disposable();
            }
        },
        commands: {
            registerCommand: (id, fn) => {
                commands.set(id, fn);
                return disposable();
            }
        }
    };
    const originalLoad = Module._load;
    Module._load = function load(request, parent, isMain) {
        return request === "vscode" ? vscode : originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[EXTENSION_PATH];
    const ext = require(EXTENSION_PATH);
    Module._load = originalLoad;

    const context = machine.context();
    const api = await ext.activate(context);
    const window = {
        api,
        ext,
        context,
        vscode,
        emit: (name, event) => emitters[name](event),
        disconnect: () => commands.get("scrollshift.disconnectAccount")(),
        // Pairing codes in these tests are simply the account name.
        connect: (userId) => uriHandler.handleUri({ path: "/connect", query: `code=${userId}` }),
        work(ms) {
            api.onActivity();
            machine.now += ms;
            api.onActivity();
        }
    };
    machine.windows.push(window);
    return window;
}

async function withMachine(options, run) {
    const machine = createMachine(options);
    const originalFetch = global.fetch;
    const originalNow = Date.now;
    Date.now = () => machine.now;
    global.fetch = async (url, init = {}) => {
        const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
        if (url.endsWith("/api/users/companion-exchange")) {
            const userId = JSON.parse(init.body).code;
            return reply(200, { authToken: jwt(userId, 2), user: { userId, email: `${userId}@example.com` } });
        }
        if (url.endsWith("/api/telemetry/sessions")) {
            if (!machine.online) throw new Error("ECONNREFUSED");
            if (machine.gate) await machine.gate;
            machine.uploads.push({
                as: subOf(init.headers.Authorization),
                id: JSON.parse(init.body).clientSessionId
            });
            return reply(201, {});
        }
        return reply(200, {});
    };
    try {
        await run(machine);
    } finally {
        for (const window of machine.windows) {
            window.context.subscriptions.forEach((s) => s?.dispose?.());
        }
        global.fetch = originalFetch;
        Date.now = originalNow;
        fs.rmSync(machine.storage, { recursive: true, force: true });
    }
}

const pendingFor = (machine, userId) => machine.queue.list("pending", userId);
const uploadedAs = (machine, userId) => machine.uploads.filter((u) => u.as === userId).map((u) => u.id);

test("the token's subject wins over a stale stored user ID", async () => {
    await withMachine(
        {
            state: { [USER_ID]: "A", [PENDING]: { A: [queued("a-1", "A")], B: [queued("b-1", "B")] } },
            secrets: { [TOKEN]: jwt("B") }
        },
        async (machine) => {
            const window = await openWindow(machine);
            await window.api.flushNow();
            assert.deepEqual(machine.uploads, [{ as: "B", id: "b-1" }]);
            assert.equal(pendingFor(machine, "A").length, 1);
        }
    );
});

test("a window with a stale cached user ID never sends that account's queue with a newer token", async () => {
    await withMachine(
        { state: { [USER_ID]: "A", [PENDING]: { A: [queued("a-1", "A")] } } },
        async (machine) => {
            const stale = await openWindow(machine); // no token yet, stored ID says A
            const other = await openWindow(machine);
            await other.connect("B");
            await settle();
            await stale.api.flushNow();
            assert.deepEqual(uploadedAs(machine, "B"), []);
            assert.equal(pendingFor(machine, "A").length, 1);
        }
    );
});

test("switching account in one window moves other windows to the new account", async () => {
    await withMachine(
        { state: { [USER_ID]: "A" }, secrets: { [TOKEN]: jwt("A") } },
        async (machine) => {
            const first = await openWindow(machine);
            const second = await openWindow(machine);
            machine.online = false;
            first.work(60_000); // coded under A, not yet sent
            await second.connect("B");
            await settle();
            assert.equal(pendingFor(machine, "A").length, 1, "A's unsent time is kept for A");

            machine.online = true;
            machine.now += 60_000;
            first.work(30_000); // coded after the switch, so it belongs to B
            await first.api.flushNow();
            assert.deepEqual(uploadedAs(machine, "A"), []);
            assert.equal(uploadedAs(machine, "B").length, 1);
            assert.equal(pendingFor(machine, "A").length, 1);
        }
    );
});

test("A -> disconnect -> B -> A keeps each account's queue and sends it exactly once", async () => {
    await withMachine(
        { state: { [USER_ID]: "A" }, secrets: { [TOKEN]: jwt("A") } },
        async (machine) => {
            const window = await openWindow(machine);
            machine.online = false;
            window.work(60_000);
            await window.api.flushNow();
            await window.disconnect();
            await window.connect("B");
            machine.online = true;
            window.work(30_000);
            await window.api.flushNow();
            assert.deepEqual(uploadedAs(machine, "A"), []);
            const [held] = pendingFor(machine, "A");
            await window.connect("A");
            await window.api.flushNow();
            await window.api.flushNow();
            assert.deepEqual(uploadedAs(machine, "A"), [held.clientSessionId]);
            assert.equal(uploadedAs(machine, "B").includes(held.clientSessionId), false);
        }
    );
});

test("switching account during an in-flight upload does not send A's items as B", async () => {
    await withMachine(
        {
            state: { [USER_ID]: "A", [PENDING]: { A: [queued("a-1", "A"), queued("a-2", "A")] } },
            secrets: { [TOKEN]: jwt("A") }
        },
        async (machine) => {
            const window = await openWindow(machine);
            let release;
            machine.gate = new Promise((resolve) => (release = resolve));
            const flushing = window.api.flushNow();
            await settle();
            const switching = window.connect("B");
            await settle();
            release();
            await Promise.all([flushing, switching]);
            await window.api.flushNow();
            assert.deepEqual(uploadedAs(machine, "B"), []);
            assert.deepEqual(uploadedAs(machine, "A").sort(), ["a-1", "a-2"]);
        }
    );
});

// The previous release recorded no owner (and no clientSessionId) on queued sessions.
const legacyEntry = (minute) => ({
    startTimestamp: `2026-12-24T01:${String(minute % 60).padStart(2, "0")}:00.000Z`,
    endTimestamp: null,
    t3WorkspaceMin: minute + 1
});

for (const [name, previousUser] of [["a previous user ID", "A"], ["no previous user", ""]]) {
    test(`ownerless sessions are all held back, never uploaded or trimmed (${name})`, async () => {
        const legacy = Array.from({ length: 150 }, (_, i) => legacyEntry(i));
        await withMachine({ state: { [USER_ID]: previousUser, [LEGACY]: legacy } }, async (machine) => {
            const window = await openWindow(machine);
            await window.connect("A");
            await window.api.flushNow();
            await window.connect("B");
            await window.api.flushNow();
            assert.deepEqual(machine.uploads, []);
            assert.equal(machine.queue.list("quarantine", "").length, 150);
            assert.equal(machine.state.get(LEGACY), undefined);
        });
    });
}

test("queues kept in globalState by the earlier build move to files with their owners", async () => {
    await withMachine(
        {
            state: {
                [PENDING]: { A: [queued("a-1", "A")], B: [queued("b-1", "B")] },
                "scrollshift.quarantinedT3SessionsByUser": { __unassigned__: [queued("u-1")] }
            },
            secrets: { [TOKEN]: jwt("A") }
        },
        async (machine) => {
            const window = await openWindow(machine);
            await window.api.flushNow();
            assert.deepEqual(machine.uploads, [{ as: "A", id: "a-1" }]);
            assert.equal(pendingFor(machine, "B").length, 1);
            assert.equal(machine.queue.list("quarantine", "").length, 1);
            assert.equal(machine.state.get(PENDING), undefined);
        }
    );
});

// VS Code gives each window its own copy of globalState, so the queue must not live there.
test("two windows queueing at the same time keep every session", async () => {
    await withMachine(
        { state: { [USER_ID]: "A" }, secrets: { [TOKEN]: jwt("A") } },
        async (machine) => {
            const first = await openWindow(machine);
            const second = await openWindow(machine);
            machine.online = false;
            for (let round = 0; round < 3; round += 1) {
                first.work(30_000);
                second.work(30_000);
                await Promise.all([first.api.flushNow(), second.api.flushNow()]);
            }
            assert.equal(pendingFor(machine, "A").length, 6);
            assert.equal(machine.state.get(PENDING), undefined);

            machine.online = true;
            await Promise.all([first.api.flushNow(), second.api.flushNow()]);
            assert.equal(new Set(uploadedAs(machine, "A")).size, 6, "every session reaches the server");
            assert.equal(pendingFor(machine, "A").length, 0);
        }
    );
});

test("a window cannot bring back a session another window already uploaded", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-store-"));
    try {
        const one = createQueueStore(root);
        const two = createQueueStore(root);
        one.put("pending", "A", queued("a-1", "A"));
        const [stale] = two.list("pending", "A");
        one.remove("pending", "A", stale);
        two.update("pending", "A", { ...stale, attempts: 1 });
        assert.deepEqual(two.list("pending", "A"), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

// ---- Retry reliability ----

// Replaces the server for one test. `respond` returns a status, or throws for a network failure.
function useServer(machine, respond) {
    const passThrough = global.fetch;
    global.fetch = async (url, init = {}) => {
        if (!url.endsWith("/api/telemetry/sessions")) return passThrough(url, init);
        const as = subOf(init.headers.Authorization);
        const id = JSON.parse(init.body).clientSessionId;
        const status = await respond(id);
        if (status < 300) machine.uploads.push({ as, id });
        return { ok: status < 300, status, json: async () => ({}) };
    };
}
const offline = () => { throw new Error("ECONNREFUSED"); };
const linkedA = (items) => ({
    state: { [USER_ID]: "A", [PENDING]: { A: items } },
    secrets: { [TOKEN]: jwt("A") }
});
const sessions = (count, prefix = "s") =>
    Array.from({ length: count }, (_, n) => queued(`${prefix}-${String(n).padStart(4, "0")}`, "A"));

test("a long outage quarantines nothing, survives restarts, and recovers exactly once", async () => {
    await withMachine(linkedA(sessions(5)), async (machine) => {
        const failures = [offline, () => { throw new DOMException("timeout", "AbortError"); },
            () => 500, () => 503, () => 429, () => 404];
        let calls = 0;
        useServer(machine, () => failures[calls++ % failures.length]());
        let window = await openWindow(machine);
        for (let pass = 0; pass < 60; pass += 1) {
            if (pass % 20 === 19) window = await openWindow(machine); // VS Code restarted
            machine.now += 11 * 60_000;
            const result = await window.api.flushNow();
            assert.equal(result.status, "retrying");
        }
        assert.equal(pendingFor(machine, "A").length, 5);
        assert.equal(machine.queue.list("quarantine", "A").length, 0);
        for (const item of pendingFor(machine, "A")) {
            assert.ok(item.attempts > 8);
            assert.ok(item.nextRetryAt - machine.now <= 10 * 60_000, "backoff is capped at 10 minutes");
        }

        useServer(machine, () => 201);
        await window.api.flushNow();
        await window.api.flushNow();
        assert.deepEqual(uploadedAs(machine, "A").sort(), sessions(5).map((s) => s.clientSessionId));
        assert.equal(pendingFor(machine, "A").length, 0);
    });
});

test("an invalid session is still quarantined and does not block the rest", async () => {
    await withMachine(linkedA(sessions(3)), async (machine) => {
        useServer(machine, (id) => (id === "s-0000" ? 400 : 201));
        const window = await openWindow(machine);
        await window.api.flushNow();
        assert.equal(machine.uploads.length, 2);
        assert.equal(machine.queue.list("quarantine", "A")[0].reason, "permanent_invalid");
    });
});

test("sessions that keep failing do not starve the others", async () => {
    await withMachine(linkedA(sessions(5)), async (machine) => {
        useServer(machine, (id) => (id === "s-0004" ? 201 : 500));
        const window = await openWindow(machine);
        await window.api.flushNow();
        await window.api.flushNow();
        assert.deepEqual(uploadedAs(machine, "A"), ["s-0004"]);
        assert.equal(pendingFor(machine, "A").length, 4);
    });
});

test("switching account mid-outage never sends A's sessions as B", async () => {
    await withMachine(linkedA(sessions(3)), async (machine) => {
        useServer(machine, offline);
        const window = await openWindow(machine);
        for (let pass = 0; pass < 12; pass += 1) await window.api.flushNow();
        await window.connect("B");
        useServer(machine, () => 201);
        await window.api.flushNow();
        assert.deepEqual(uploadedAs(machine, "B"), []);
        assert.equal(pendingFor(machine, "A").length, 3);
        await window.connect("A");
        await window.api.flushNow();
        assert.equal(uploadedAs(machine, "A").length, 3);
        assert.deepEqual(uploadedAs(machine, "B"), []);
    });
});

test("a backlog larger than the old caps is kept in full", async () => {
    await withMachine(linkedA(sessions(620)), async (machine) => {
        useServer(machine, offline);
        const window = await openWindow(machine);
        window.work(60_000);
        await window.api.flushNow();
        assert.equal(pendingFor(machine, "A").length, 621);
    });
});

test("shutdown writes tracked time to disk even while an upload is stuck", async () => {
    await withMachine(linkedA(sessions(1)), async (machine) => {
        let release;
        const stuck = new Promise((resolve) => (release = resolve));
        useServer(machine, async () => {
            await stuck;
            return 201;
        });
        const window = await openWindow(machine);
        const uploading = window.api.flushNow();
        await settle();
        window.work(60_000);
        const closing = window.ext.deactivate();
        await settle();
        assert.equal(pendingFor(machine, "A").length, 2, "new time is saved without waiting");
        release();
        await Promise.all([uploading, closing]);
    });
});

const documentOf = (scheme) => ({ uri: { scheme } });
const editorOf = (document) => ({ document });

async function codingMinutes(drive) {
    let minutes = 0;
    await withMachine({ state: { [USER_ID]: "A" }, secrets: { [TOKEN]: jwt("A") } }, async (machine) => {
        const window = await openWindow(machine);
        machine.online = false; // keep the session queued so it can be inspected
        await drive(window, (ms) => {
            machine.now += ms;
        });
        await window.api.flushNow();
        minutes = pendingFor(machine, "A").reduce((sum, item) => sum + item.t3WorkspaceMin, 0);
    });
    return minutes;
}

for (const scheme of ["file", "untitled", "vscode-notebook-cell", "vscode-remote"]) {
    test(`HIGH-21: typing, selecting and saving in a ${scheme} editor counts as coding`, async () => {
        const minutes = await codingMinutes(async (window, wait) => {
            const document = documentOf(scheme);
            window.vscode.window.activeTextEditor = editorOf(document);
            window.emit("activeEditor", editorOf(document));
            wait(30_000);
            window.emit("change", { document, contentChanges: [{}] });
            wait(30_000);
            window.emit("selection", { textEditor: editorOf(document) });
            wait(30_000);
            window.emit("save", document);
        });
        assert.equal(minutes, 1.5);
    });
}

test("HIGH-21: output channels, logs, terminals and panels are not coding activity", async () => {
    const minutes = await codingMinutes(async (window, wait) => {
        const source = documentOf("file");
        window.vscode.window.activeTextEditor = editorOf(source);
        for (const scheme of ["output", "git", "vscode-scm", "debug", "search-editor"]) {
            const document = documentOf(scheme);
            window.emit("change", { document, contentChanges: [{}] });
            window.emit("selection", { textEditor: editorOf(document) });
            window.emit("save", document);
            window.emit("activeEditor", editorOf(document));
            wait(30_000);
        }
        window.emit("activeEditor", undefined); // focus moved to a terminal or panel
        wait(30_000);
        // A file rewritten in the background, not the one being edited.
        window.emit("change", { document: documentOf("file"), contentChanges: [{}] });
        window.emit("save", documentOf("file"));
        wait(30_000);
    });
    assert.equal(minutes, 0);
});

test("VS Code renews an ageing sign-in before uploading", async () => {
    const jwtAged = (sub, days) => {
        const iat = Math.floor(Date.parse("2026-12-24T02:00:00.000Z") / 1000) - days * 86_400;
        return `h.${Buffer.from(JSON.stringify({ sub, iat, exp: iat + 7 * 86_400 })).toString("base64url")}.s`;
    };
    await withMachine(
        { state: { [PENDING]: { A: [queued("a-1", "A")] } }, secrets: { [TOKEN]: jwtAged("A", 5) } },
        async (machine) => {
            const backend = global.fetch;
            const renewed = jwtAged("A", 0);
            global.fetch = async (url, init) =>
                url.endsWith("/api/auth/renew")
                    ? { ok: true, status: 200, json: async () => ({ authToken: renewed }) }
                    : backend(url, init);
            const window = await openWindow(machine);
            await window.api.flushNow();
            assert.equal(machine.secrets.get(TOKEN), renewed);
            assert.deepEqual(uploadedAs(machine, "A"), ["a-1"]);
        }
    );
});
