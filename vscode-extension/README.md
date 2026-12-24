# ScrollShift T3 Companion

Tracks active, focused, idle-free VS Code coding time (`T3`) and syncs completed sessions to your ScrollShift account.

## Installing from VSIX (Beta Testers)

1. Download the `scrollshift-companion-0.1.0.vsix` file.
2. In VS Code, open the **Extensions** view (`Ctrl+Shift+X` / `Cmd+Shift+X`).
3. Click the `...` menu in the top-right of the Extensions panel and choose **Install from VSIX...**.
4. Select `scrollshift-companion-0.1.0.vsix`.
5. Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run **ScrollShift: Connect Account**, then enter your pairing code from the ScrollShift Dashboard or sign in.

## Commands

- **ScrollShift: Connect Account** (`scrollshift.connectAccount`) — Pair VS Code with your ScrollShift account.
- **ScrollShift: Sync T3 Session Now** (`scrollshift.flushNow`) — Immediately flush active/queued T3 telemetry.
- **ScrollShift: Disconnect Account** (`scrollshift.disconnectAccount`) — Revoke the local token and clear credentials.

## Settings

- `scrollshift.backendUrl` — ScrollShift backend API base URL (HTTPS required for remote servers).

## Local Development

1. Open this repository in VS Code.
2. Press `F5` (or symlink `vscode-extension` into `%USERPROFILE%\.vscode\extensions\scrollshift-companion-0.1.0` and reload VS Code).
3. In local development, `config.json` defaults to `http://localhost:4000` with `requireHttps: false`.
4. To build a production VSIX:
   ```powershell
   $env:SCROLLSHIFT_API_ORIGIN = "https://your-api-domain.example"
   node scripts/build-vscode-extension.mjs --prod
   ```
