import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { buildChromeExtension, resolveChromeBuildConfig } from "../scripts/build-chrome-extension.mjs";
import { buildVscodeExtension, resolveVscodeBuildConfig } from "../scripts/build-vscode-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

function loadBackgroundWithConfig(configOverride = null) {
    const context = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        fetch: async () => ({ ok: true, json: async () => ({}) }),
        crypto: { randomUUID: () => "uuid-1" },
        indexedDB: {
            open: () => ({})
        },
        importScripts: (...files) => {
            for (const file of files) {
                if (file === "extension-config.js" && configOverride) {
                    context.SCROLLSHIFT_EXT_CONFIG = configOverride;
                    continue;
                }
                const code = fs.readFileSync(path.join(ROOT_DIR, file), "utf8");
                vm.runInContext(code, context, { filename: file });
            }
        },
        chrome: {
            runtime: {
                onInstalled: { addListener: () => {} },
                onStartup: { addListener: () => {} },
                onMessage: { addListener: () => {} },
                onMessageExternal: { addListener: () => {} }
            },
            alarms: {
                create: () => {},
                onAlarm: { addListener: () => {} }
            },
            storage: {
                local: {
                    get: (_keys, cb) => cb?.({}),
                    set: (_data, cb) => cb?.(),
                    remove: (_keys, cb) => cb?.()
                }
            },
            tabs: {
                query: (_q, cb) => cb?.([]),
                onRemoved: { addListener: () => {} },
                onUpdated: { addListener: () => {} },
                onActivated: { addListener: () => {} }
            }
        }
    };
    context.globalThis = context;
    context.self = context;
    vm.createContext(context);
    const bgCode = fs.readFileSync(path.join(ROOT_DIR, "background.js"), "utf8");
    vm.runInContext(bgCode, context, { filename: "background.js" });
    return context;
}

function loadVscodeExtensionHelpers() {
    const Module = require("node:module");
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === "vscode") {
            return {
                workspace: {
                    getConfiguration: () => ({
                        get: () => ""
                    }),
                    onDidChangeTextDocument: () => ({ dispose() {} }),
                    onDidChangeConfiguration: () => ({ dispose() {} })
                },
                window: {
                    state: { focused: true },
                    createStatusBarItem: () => ({ show() {}, dispose() {} }),
                    onDidChangeWindowState: () => ({ dispose() {} }),
                    onDidChangeActiveTextEditor: () => ({ dispose() {} })
                },
                commands: {
                    registerCommand: () => ({ dispose() {} })
                },
                StatusBarAlignment: { Right: 2 }
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const extPath = path.join(ROOT_DIR, "vscode-extension", "extension.js");
        delete require.cache[extPath];
        return require(extPath);
    } finally {
        Module._load = originalLoad;
    }
}

test("Chrome background validateBackendSyncUrl accepts dev localhost and rejects untrusted origins", () => {
    const ctx = loadBackgroundWithConfig();
    const okRes = ctx.validateBackendSyncUrl("http://localhost:4000/api/health");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.backendUrl, "http://localhost:4000");
    const bad = ctx.validateBackendSyncUrl("https://evil.example");
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Untrusted backend API origin/i);
});

test("Chrome background validateBackendSyncUrl enforces HTTPS and allowed origin in prod config", () => {
    const ctx = loadBackgroundWithConfig({
        ALLOWED_DASHBOARD_ORIGINS: ["https://app.example.invalid"],
        DASHBOARD_TAB_PATTERNS: ["https://app.example.invalid/*"],
        ALLOWED_API_ORIGINS: ["https://api.example.invalid"],
        REQUIRE_HTTPS_API: true
    });

    const okRes = ctx.validateBackendSyncUrl("https://api.example.invalid");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.backendUrl, "https://api.example.invalid");
    assert.equal(ctx.validateBackendSyncUrl("http://api.example.invalid").ok, false);
    assert.equal(ctx.validateBackendSyncUrl("http://localhost:4000").ok, false);
    assert.equal(ctx.validateBackendSyncUrl("https://other.example.invalid").ok, false);
});

test("VS Code resolveBackendUrl enforces HTTPS for remote hosts and rejects localhost/HTTP in prod", () => {
    const { resolveBackendUrl } = loadVscodeExtensionHelpers();

    // Dev mode allows localhost
    assert.equal(
        resolveBackendUrl("", { defaultBackendUrl: "http://localhost:4000", requireHttps: false }),
        "http://localhost:4000"
    );
    // Dev mode rejects non-loopback HTTP
    assert.throws(
        () => resolveBackendUrl("http://api.example.invalid", { defaultBackendUrl: "http://localhost:4000", requireHttps: false }),
        /https:\/\//i
    );

    // Prod mode requires non-localhost HTTPS and rejects empty/HTTP/localhost
    assert.equal(
        resolveBackendUrl("", { defaultBackendUrl: "https://api.example.invalid", requireHttps: true }),
        "https://api.example.invalid"
    );
    assert.throws(
        () => resolveBackendUrl("", { defaultBackendUrl: "", requireHttps: true }),
        /not configured/i
    );
    assert.throws(
        () => resolveBackendUrl("http://localhost:4000", { defaultBackendUrl: "https://api.example.invalid", requireHttps: true }),
        /non-localhost HTTPS/i
    );
    assert.throws(
        () => resolveBackendUrl("http://api.example.invalid", { defaultBackendUrl: "https://api.example.invalid", requireHttps: true }),
        /non-localhost HTTPS/i
    );
});

test("build-chrome-extension --prod rejects missing, HTTP, and localhost origins", () => {
    assert.throws(
        () => resolveChromeBuildConfig({ mode: "prod", env: {} }),
        /SCROLLSHIFT_API_ORIGIN is required/i
    );
    assert.throws(
        () => resolveChromeBuildConfig({
            mode: "prod",
            env: {
                SCROLLSHIFT_API_ORIGIN: "http://api.example.invalid",
                SCROLLSHIFT_DASHBOARD_ORIGIN: "https://app.example.invalid"
            }
        }),
        /must use https:\/\//i
    );
    assert.throws(
        () => resolveChromeBuildConfig({
            mode: "prod",
            env: {
                SCROLLSHIFT_API_ORIGIN: "https://localhost:4000",
                SCROLLSHIFT_DASHBOARD_ORIGIN: "https://app.example.invalid"
            }
        }),
        /cannot point to localhost/i
    );
});

test("build-chrome-extension --prod generates clean package without localhost or dev artifacts", () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-chrome-"));
    try {
        const result = buildChromeExtension({
            mode: "prod",
            env: {
                SCROLLSHIFT_API_ORIGIN: "https://api.example.invalid",
                SCROLLSHIFT_DASHBOARD_ORIGIN: "https://app.example.invalid"
            },
            outDir: tmpOut
        });

        assert.equal(result.config.requireHttpsApi, true);
        const manifest = JSON.parse(fs.readFileSync(path.join(tmpOut, "manifest.json"), "utf8"));
        assert.equal(manifest.name, "ScrollShift");
        assert.deepEqual(manifest.host_permissions, ["https://api.example.invalid/*"]);
        assert.deepEqual(manifest.externally_connectable.matches, ["https://app.example.invalid/*"]);
        assert.equal(fs.existsSync(path.join(tmpOut, "icons", "icon-128.png")), true);

        const extConfig = fs.readFileSync(path.join(tmpOut, "extension-config.js"), "utf8");
        assert.match(extConfig, /REQUIRE_HTTPS_API: true/);
        assert.doesNotMatch(extConfig, /localhost/);
        assert.doesNotMatch(JSON.stringify(manifest), /localhost/);
    } finally {
        fs.rmSync(tmpOut, { recursive: true, force: true });
    }
});

test("build-vscode-extension --prod stages clean package config without localhost", () => {
    assert.throws(
        () => resolveVscodeBuildConfig({ mode: "prod", env: {} }),
        /SCROLLSHIFT_API_ORIGIN is required/i
    );

    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), "scrollshift-vscode-"));
    try {
        const result = buildVscodeExtension({
            mode: "prod",
            env: {
                SCROLLSHIFT_API_ORIGIN: "https://api.example.invalid"
            },
            distDir: tmpDist,
            runVsce: false
        });
        const stagedPkg = JSON.parse(fs.readFileSync(path.join(result.stageDir, "package.json"), "utf8"));
        const stagedCfg = JSON.parse(fs.readFileSync(path.join(result.stageDir, "config.json"), "utf8"));
        assert.equal(stagedPkg.contributes.configuration.properties["scrollshift.backendUrl"].default, "https://api.example.invalid");
        assert.equal(stagedCfg.defaultBackendUrl, "https://api.example.invalid");
        assert.equal(stagedCfg.requireHttps, true);
        assert.equal(stagedPkg.scripts, undefined);
        // Every local module the extension loads must be in the package.
        for (const file of ["extension.js", "tracker.js", "queue-store.js"]) {
            const source = fs.readFileSync(path.join(result.stageDir, file), "utf8");
            for (const [, required] of source.matchAll(/require\("\.\/([^"]+)"\)/g)) {
                assert.ok(fs.existsSync(path.join(result.stageDir, required)), `${required} is not packaged`);
            }
        }
    } finally {
        fs.rmSync(tmpDist, { recursive: true, force: true });
    }
});

test("every production validator rejects local-machine hosts and accepts look-alike domains", () => {
    const { resolveBackendUrl } = loadVscodeExtensionHelpers();
    const check = (host) => {
        const url = `https://${host}`;
        const ctx = loadBackgroundWithConfig({
            ALLOWED_DASHBOARD_ORIGINS: [],
            DASHBOARD_TAB_PATTERNS: [],
            // Allow-list the URL itself so only the local-machine rule can reject it.
            ALLOWED_API_ORIGINS: [new URL(url).origin],
            REQUIRE_HTTPS_API: true
        });
        const env = { SCROLLSHIFT_API_ORIGIN: url, SCROLLSHIFT_DASHBOARD_ORIGIN: "https://app.example.invalid" };
        const attempt = (fn) => {
            try {
                fn();
                return true;
            } catch {
                return false;
            }
        };
        return [
            attempt(() => resolveChromeBuildConfig({ mode: "prod", env })),
            attempt(() => resolveVscodeBuildConfig({ mode: "prod", env })),
            attempt(() => resolveBackendUrl(url, { defaultBackendUrl: "", requireHttps: true })),
            ctx.validateBackendSyncUrl(url).ok
        ];
    };
    for (const host of ["127.0.0.1", "127.0.0.2", "127.1", "127.255.255.254", "0.0.0.0", "localhost", "localhost.", "foo.localhost", "[::1]", "[::ffff:127.0.0.1]"]) {
        assert.deepEqual(check(host), [false, false, false, false], host);
    }
    for (const host of ["api.example.invalid", "127.example.invalid", "localhost.example.invalid", "mylocalhost.invalid"]) {
        assert.deepEqual(check(host), [true, true, true, true], host);
    }
});

test("missing extension config fails closed instead of falling back to localhost", () => {
    const { loadExtensionConfig, resolveBackendUrl } = loadVscodeExtensionHelpers();
    const config = loadExtensionConfig(path.join(os.tmpdir(), "scrollshift-no-such-config.json"));
    assert.throws(() => resolveBackendUrl("", config), /not configured/i);
});
