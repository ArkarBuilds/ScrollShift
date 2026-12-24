import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    api,
    AUTH_TOKEN_STORAGE_KEY,
    clearStoredAuthToken,
    getStoredAuthToken,
    LEGACY_USER_ID_STORAGE_KEY,
    resolveApiBaseUrl,
    setStoredAuthToken
} from "./client.js";

describe("Dashboard API client Bearer authentication (CRIT-01)", () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        vi.restoreAllMocks();
    });

    it("stores authToken on login, sends Authorization Bearer header, and never sends x-user-id", async () => {
        localStorage.setItem(LEGACY_USER_ID_STORAGE_KEY, "legacy-raw-uuid");

        const fetchMock = vi.fn(async (url, init) => {
            if (String(url).endsWith("/api/users/login")) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: "authenticated",
                        authToken: "signed.jwt.token",
                        user: { userId: "user-123" }
                    })
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ user: { userId: "user-123" } })
            };
        });
        globalThis.fetch = fetchMock;

        await api.loginUser({ email: "student@sunway.edu.my", password: "Password123!" });
        expect(getStoredAuthToken()).toBe("signed.jwt.token");
        expect(localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe("signed.jwt.token");
        expect(localStorage.getItem(LEGACY_USER_ID_STORAGE_KEY)).toBeNull();

        await api.getMyProfile("user-123");
        const [, profileInit] = fetchMock.mock.calls[1];
        expect(profileInit.headers.Authorization).toBe("Bearer signed.jwt.token");
        expect(profileInit.headers["x-user-id"]).toBeUndefined();
        expect(profileInit.headers["X-User-Id"]).toBeUndefined();

        setStoredAuthToken("another.jwt.token");
        clearStoredAuthToken();
        expect(getStoredAuthToken()).toBeNull();
    });

    it("enforces HTTPS non-localhost VITE_API_BASE_URL in production while preserving localhost in dev", () => {
        expect(resolveApiBaseUrl({ isProd: false, configuredUrl: "" })).toBe("http://localhost:4000");
        expect(
            resolveApiBaseUrl({ isProd: true, configuredUrl: "https://api.scrollshift.example/" })
        ).toBe("https://api.scrollshift.example");

        expect(() => resolveApiBaseUrl({ isProd: true, configuredUrl: "" })).toThrow(/required/i);
        expect(() =>
            resolveApiBaseUrl({ isProd: true, configuredUrl: "http://api.scrollshift.example" })
        ).toThrow(/HTTPS/i);
        expect(() =>
            resolveApiBaseUrl({ isProd: true, configuredUrl: "https://localhost:4000" })
        ).toThrow(/non-localhost/i);

        for (const host of ["127.0.0.1", "127.0.0.2", "127.1", "127.255.255.254", "0.0.0.0", "localhost", "localhost.", "foo.localhost", "[::1]", "[::ffff:127.0.0.1]"]) {
            expect(() => resolveApiBaseUrl({ isProd: true, configuredUrl: `https://${host}` })).toThrow(
                /non-localhost/i
            );
        }
        for (const host of ["api.example.invalid", "127.example.invalid", "localhost.example.invalid", "mylocalhost.invalid"]) {
            expect(resolveApiBaseUrl({ isProd: true, configuredUrl: `https://${host}` })).toBe(`https://${host}`);
        }
    });
});
