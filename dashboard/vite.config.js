import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { resolveApiBaseUrl } from "./src/api/client.js";

export default defineConfig(({ command, mode }) => {
    // Fail the build, not the running page, when the API URL is missing or unsafe.
    // loadEnv includes .env files, and real environment variables override them.
    if (command === "build") {
        const root = fileURLToPath(new URL(".", import.meta.url));
        resolveApiBaseUrl({
            isProd: true,
            configuredUrl: loadEnv(mode, root, "VITE_").VITE_API_BASE_URL || ""
        });
    }

    return {
        plugins: [react()],
        server: {
            port: 5173
        },
        test: {
            environment: "jsdom",
            setupFiles: ["./src/test/setup.js"],
            include: ["src/**/*.test.{js,jsx}"]
        }
    };
});
