# ScrollShift T3 Companion (VS Code Extension)

Tracks active VS Code coding time (`t3_workspace_min`) only when VS Code is focused and you are actively interacting (2-minute idle timeout), then syncs sessions to `POST /api/telemetry/sessions`.

## Local Usage
1. Open the `vscode-extension` folder in VS Code and press `F5` (Run Extension) — or symlink/copy it into `~/.vscode/extensions/scrollshift-companion`.
2. Run **ScrollShift: Connect Account** from the Command Palette (`Ctrl+Shift+P`) and enter your ScrollShift email.
3. Code normally; active focused time flushes automatically every minute (or via **ScrollShift: Sync T3 Session Now**), updating **Practice time** and **Focus Stamina Index (FSI)** on the dashboard.
