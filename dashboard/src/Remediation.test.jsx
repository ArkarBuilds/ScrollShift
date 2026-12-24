import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";
import { AccountDataSection } from "./components/AccountDataSection.jsx";
import { BrowserExtensionSection } from "./components/practice/BrowserExtensionSection.jsx";
import { DownloadLinks } from "./components/DownloadLinks.jsx";
import { createGoogleChallenge, takeGoogleVerifier } from "./utils/googleBinding.js";
import { buildSecurityHeaders } from "../security-headers.js";
import { CONSENT_VERSION } from "./constants/consent.js";
import { CURRENT_CONSENT_VERSION } from "../../backend/src/config/consent.js";

const account = {
    userId: "u1",
    email: "tester@example.com",
    onboardingCompleted: true,
    hasPassword: true
};

afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.history.replaceState({}, "", "/");
});

describe("consent", () => {
    it("uses the same notice version as the backend", () => {
        expect(CONSENT_VERSION).toBe(CURRENT_CONSENT_VERSION);
    });

    it("blocks the app and the extension sync until consent is recorded", async () => {
        localStorage.setItem("scrollshift_auth_token", "t");
        const api = {
            getMyProfile: vi.fn(async () => ({ user: { ...account, consentRequired: true } })),
            acceptConsent: vi.fn(async () => ({})),
            createExtensionToken: vi.fn(async () => ({ authToken: "e" })),
            getAnalytics: vi.fn(async () => ({})),
            getSchedule: vi.fn(async () => ({ blocks: [] })),
            getGoogleStatus: vi.fn(async () => ({ connected: false }))
        };
        render(<App api={api} />);

        await userEvent.click(await screen.findByRole("button", { name: "Agree and continue" }));
        expect(api.acceptConsent).not.toHaveBeenCalled();
        expect(api.createExtensionToken).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("checkbox"));
        await userEvent.click(screen.getByRole("button", { name: "Agree and continue" }));
        await waitFor(() => expect(api.acceptConsent).toHaveBeenCalledWith(CONSENT_VERSION));
        await waitFor(() => expect(api.createExtensionToken).toHaveBeenCalled());
    });
});

describe("Google browser binding", () => {
    it("sends a SHA-256 challenge and keeps a single-use verifier in the tab", async () => {
        const challenge = await createGoogleChallenge();
        const verifier = takeGoogleVerifier();
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
        expect(challenge).toBe(Buffer.from(digest).toString("base64url"));
        expect(verifier).toHaveLength(43);
        expect(takeGoogleVerifier()).toBe("");
    });

    it("completes a Calendar connection with the stored verifier", async () => {
        localStorage.setItem("scrollshift_auth_token", "t");
        sessionStorage.setItem("scrollshift_google_verifier", "stored-verifier");
        window.history.replaceState({}, "", "/?googleCalendarCode=abc");
        const api = {
            getMyProfile: vi.fn(async () => ({ user: account })),
            completeGoogleCalendar: vi.fn(async () => ({})),
            getGoogleStatus: vi.fn(async () => ({ connected: false })),
            listCalendars: vi.fn(async () => ({ calendars: [] })),
            getSchedule: vi.fn(async () => ({ blocks: [] }))
        };
        render(<App api={api} />);

        expect(await screen.findByText(/Google Calendar connected successfully/i)).toBeInTheDocument();
        expect(api.completeGoogleCalendar).toHaveBeenCalledWith("abc", "stored-verifier");
        expect(window.location.search).toBe("");
    });
});

describe("account data", () => {
    it("deletes only after confirmation and reports the deleted user", async () => {
        const api = { deleteMyAccount: vi.fn(async () => ({ userId: "u1" })) };
        const onDeleted = vi.fn();
        render(<AccountDataSection api={api} user={account} onAccountDeleted={onDeleted} />);

        await userEvent.click(screen.getByRole("button", { name: "Delete my account" }));
        await userEvent.click(screen.getByRole("button", { name: "Permanently delete account" }));
        expect(api.deleteMyAccount).not.toHaveBeenCalled();

        await userEvent.type(screen.getByLabelText("Your password"), "Password123!");
        await userEvent.click(screen.getByRole("button", { name: "Permanently delete account" }));
        await waitFor(() => expect(onDeleted).toHaveBeenCalledWith("u1"));
        expect(api.deleteMyAccount).toHaveBeenCalledWith({ password: "Password123!" });
    });

    it("asks Google-only accounts for their email and downloads the export", async () => {
        const api = {
            exportMyData: vi.fn(async () => ({ account: {} })),
            deleteMyAccount: vi.fn(async () => ({ userId: "u1" }))
        };
        URL.createObjectURL = vi.fn(() => "blob:x");
        URL.revokeObjectURL = vi.fn();
        const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
        render(
            <AccountDataSection api={api} user={{ ...account, hasPassword: false }} onAccountDeleted={vi.fn()} />
        );

        await userEvent.click(screen.getByRole("button", { name: "Download my data" }));
        await waitFor(() => expect(click).toHaveBeenCalled());

        await userEvent.click(screen.getByRole("button", { name: "Delete my account" }));
        await userEvent.type(screen.getByLabelText(/to confirm/), "tester@example.com");
        await userEvent.click(screen.getByRole("button", { name: "Permanently delete account" }));
        expect(api.deleteMyAccount).toHaveBeenCalledWith({ confirmEmail: "tester@example.com" });
    });
});

describe("installation", () => {
    it("shows download links only when configured", () => {
        const { container, rerender } = render(<DownloadLinks />);
        expect(container).toBeEmptyDOMElement();

        vi.stubEnv("VITE_CHROME_EXTENSION_URL", "https://example.com/extension");
        rerender(<DownloadLinks />);
        expect(screen.getByRole("link", { name: "Install the Chrome extension" })).toHaveAttribute(
            "href",
            "https://example.com/extension"
        );
        expect(screen.queryByRole("link", { name: /VS Code/ })).not.toBeInTheDocument();
    });

    it("reloads on Check again so a newly installed extension can be detected", async () => {
        const reloadPage = vi.fn();
        render(<BrowserExtensionSection api={{}} user={account} reloadPage={reloadPage} />);

        await userEvent.click(await screen.findByRole("button", { name: "Check again" }, { timeout: 3000 }));
        expect(reloadPage).toHaveBeenCalled();
        expect(sessionStorage.getItem("scrollshift_return_view")).toBe("practice");
    });
});

describe("security headers", () => {
    it("restricts scripts and connections to the app and its API", () => {
        const headers = buildSecurityHeaders("https://api.example.com");
        expect(headers["Content-Security-Policy"]).toContain("script-src 'self';");
        expect(headers["Content-Security-Policy"]).toContain("connect-src 'self' https://api.example.com;");
        expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
        expect(headers.metaCsp).not.toContain("frame-ancestors");
        expect(headers["X-Frame-Options"]).toBe("DENY");
    });
});
