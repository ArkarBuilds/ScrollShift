import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateOrigin } from "./build-chrome-extension.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const VSCODE_FILES = [
    "extension.js",
    "tracker.js",
    "queue-store.js",
    "package.json",
    "config.json",
    "icon.png",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    ".vscodeignore"
];

export function resolveVscodeBuildConfig({ mode = "prod", env = process.env } = {}) {
    if (mode === "dev") {
        const apiOrigin = env.SCROLLSHIFT_API_ORIGIN
            ? validateOrigin(env.SCROLLSHIFT_API_ORIGIN, "SCROLLSHIFT_API_ORIGIN", {
                requireHttps: false,
                forbidLocalhost: false
            })
            : "http://localhost:4000";
        return {
            mode: "dev",
            requireHttps: false,
            apiOrigin
        };
    }

    const apiOrigin = validateOrigin(env.SCROLLSHIFT_API_ORIGIN, "SCROLLSHIFT_API_ORIGIN", {
        requireHttps: true,
        forbidLocalhost: true
    });
    return {
        mode: "prod",
        requireHttps: true,
        apiOrigin
    };
}

export function buildVscodeExtension({
    mode = "prod",
    env = process.env,
    rootDir = ROOT_DIR,
    distDir = path.join(ROOT_DIR, "dist"),
    runVsce = true
} = {}) {
    const config = resolveVscodeBuildConfig({ mode, env });
    const srcDir = path.join(rootDir, "vscode-extension");
    const stageDir = path.join(distDir, ".vscode-stage");

    const basePackage = JSON.parse(fs.readFileSync(path.join(srcDir, "package.json"), "utf8"));
    const vsixName = `${basePackage.name}-${basePackage.version}.vsix`;
    const outVsixPath = path.join(distDir, vsixName);

    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    fs.mkdirSync(distDir, { recursive: true });

    for (const rel of VSCODE_FILES) {
        const srcPath = path.join(srcDir, rel);
        if (fs.existsSync(srcPath)) {
            fs.copyFileSync(srcPath, path.join(stageDir, rel));
        }
    }

    const stagedPackage = {
        ...basePackage,
        contributes: {
            ...basePackage.contributes,
            configuration: {
                ...basePackage.contributes?.configuration,
                properties: {
                    ...basePackage.contributes?.configuration?.properties,
                    "scrollshift.backendUrl": {
                        ...basePackage.contributes?.configuration?.properties?.["scrollshift.backendUrl"],
                        default: config.apiOrigin
                    }
                }
            }
        }
    };
    delete stagedPackage.scripts;

    fs.writeFileSync(
        path.join(stageDir, "package.json"),
        `${JSON.stringify(stagedPackage, null, 2)}\n`,
        "utf8"
    );
    fs.writeFileSync(
        path.join(stageDir, "config.json"),
        `${JSON.stringify(
            {
                defaultBackendUrl: config.apiOrigin,
                requireHttps: config.requireHttps
            },
            null,
            2
        )}\n`,
        "utf8"
    );

    if (runVsce) {
        const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
        const res = spawnSync(
            npxCmd,
            ["--yes", "@vscode/vsce", "package", "--no-dependencies", "--out", outVsixPath],
            {
                cwd: stageDir,
                stdio: "inherit",
                shell: process.platform === "win32"
            }
        );
        if (res.status !== 0) {
            throw new Error(`@vscode/vsce package failed with exit code ${res.status}`);
        }
        fs.rmSync(stageDir, { recursive: true, force: true });
    }

    return {
        outVsixPath,
        stageDir,
        config
    };
}

function parseModeFromArgs(argv) {
    if (argv.includes("--dev")) {
        return "dev";
    }
    if (argv.includes("--prod")) {
        return "prod";
    }
    return process.env.NODE_ENV === "development" ? "dev" : "prod";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    const mode = parseModeFromArgs(process.argv.slice(2));
    const result = buildVscodeExtension({ mode });
    console.log(
        `Built VS Code VSIX (${result.config.mode}) -> ${result.outVsixPath}\n` +
        `  API origin: ${result.config.apiOrigin}`
    );
}
