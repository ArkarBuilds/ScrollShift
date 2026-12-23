// [Workspace Launcher] Unit tests for VS Code URI builder, validation,
// configuration priority, and launch outcome states.
// Run with: node --test tests/workspace-launcher.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const {
    DEFAULT_WORKSPACE_URI,
    WORKSPACE_LAUNCH_OUTCOME,
    buildWorkspaceUri,
    resolveConfiguredWorkspaceUri
} = require("../workspace-launcher.js");

test("builds valid default and vscode:// protocol URIs", () => {
    assert.deepEqual(buildWorkspaceUri(null), {
        valid: true,
        uri: DEFAULT_WORKSPACE_URI,
        mode: "app_default",
        error: null
    });
    assert.deepEqual(buildWorkspaceUri("   "), {
        valid: true,
        uri: DEFAULT_WORKSPACE_URI,
        mode: "app_default",
        error: null
    });

    const explicit = buildWorkspaceUri("vscode://");
    assert.equal(explicit.valid, true);
    assert.equal(explicit.uri, "vscode://");

    const insiders = buildWorkspaceUri("vscode-insiders://file/Users/dev/project");
    assert.equal(insiders.valid, true);
    assert.equal(insiders.uri, "vscode-insiders://file/Users/dev/project");
    assert.equal(insiders.mode, "workspace_path");
});

test("normalizes Windows and POSIX absolute project paths cleanly into vscode://file/ URIs", () => {
    const win = buildWorkspaceUri("C:\\Projects\\my app");
    assert.equal(win.valid, true);
    assert.equal(win.uri, "vscode://file/C:/Projects/my%20app");
    assert.equal(win.mode, "workspace_path");

    const posix = buildWorkspaceUri("/Users/student/workspaces/algo-practice");
    assert.equal(posix.valid, true);
    assert.equal(posix.uri, "vscode://file/Users/student/workspaces/algo-practice");
    assert.equal(posix.mode, "workspace_path");
});

test("rejects malformed, unsupported, relative, and dangerous workspace URIs", () => {
    for (const bad of [
        "javascript:alert(1)",
        "https://evil.example.com",
        "file:///etc/passwd",
        "../../secret",
        "relative/folder",
        "vscode://\nline-break"
    ]) {
        const res = buildWorkspaceUri(bad);
        assert.equal(res.valid, false, `Expected invalid for ${bad}`);
        assert.equal(res.uri, null);
        assert.ok(res.error);
    }
});

test("resolves user-configured workspace destination over task default safely", () => {
    const fromUser = resolveConfiguredWorkspaceUri({
        userWorkspaceUri: "D:\\Workspaces\\demo",
        taskWorkspaceUri: "vscode://"
    });
    assert.equal(fromUser.valid, true);
    assert.equal(fromUser.uri, "vscode://file/D:/Workspaces/demo");

    const fallbackToTask = resolveConfiguredWorkspaceUri({
        userWorkspaceUri: null,
        taskWorkspaceUri: "vscode://file/tmp/task-repo"
    });
    assert.equal(fallbackToTask.valid, true);
    assert.equal(fallbackToTask.uri, "vscode://file/tmp/task-repo");

    const invalidUserDoesNotFallbackSilently = resolveConfiguredWorkspaceUri({
        userWorkspaceUri: "javascript:alert(1)",
        taskWorkspaceUri: "vscode://"
    });
    assert.equal(invalidUserDoesNotFallbackSilently.valid, false);
});

test("exposes honest workspace launch outcome constants without fake confirmed success", () => {
    assert.deepEqual(WORKSPACE_LAUNCH_OUTCOME, {
        INITIATED: "initiated",
        APPARENTLY_OPENED: "apparently_opened",
        OUTCOME_UNKNOWN: "outcome_unknown",
        FAILED: "failed",
        RETURNED_TO_BROWSER: "returned_to_browser"
    });
});
