import React, { useCallback, useEffect, useState } from "react";
import {
    api as defaultApi,
    clearStoredAuthToken,
    getApiBaseUrl,
    getStoredAuthToken,
    setStoredAuthToken
} from "./api/client.js";
import { OnboardingView } from "./components/OnboardingView.jsx";
import { TopNav } from "./components/TopNav.jsx";
import { OverviewView } from "./components/OverviewView.jsx";
import { ProfileView } from "./components/ProfileView.jsx";
import { CalendarSection } from "./components/CalendarSection.jsx";
import { TaskStatusPanel } from "./components/TaskStatusPanel.jsx";
import { AnalyticsPanel } from "./components/AnalyticsPanel.jsx";
import { StatusMessage } from "./components/StatusMessage.jsx";
import { ConsentGate } from "./components/ConsentNotice.jsx";
import { takeGoogleVerifier } from "./utils/googleBinding.js";

// Set by the extension panel's "Check again", which has to reload the page.
const RETURN_VIEW_KEY = "scrollshift_return_view";

export default function App({ api = defaultApi } = {}) {
    const [user, setUser] = useState(null);
    const [loadingProfile, setLoadingProfile] = useState(true);
    const [activeView, setActiveView] = useState(() => {
        const saved = sessionStorage.getItem(RETURN_VIEW_KEY);
        return saved === "practice" ? saved : "overview";
    });
    const [taskRefreshSignal, setTaskRefreshSignal] = useState(0);
    const [banner, setBanner] = useState("");
    const [pendingGoogleLink, setPendingGoogleLink] = useState(null);
    const [authErrorNotice, setAuthErrorNotice] = useState("");
    const [errorBanner, setErrorBanner] = useState("");

    useEffect(() => {
        sessionStorage.removeItem(RETURN_VIEW_KEY);
        let googleAuthCode = null;
        let googleCalendarCode = null;
        if (typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            if (params.get("googleCalendarCode")) {
                googleCalendarCode = params.get("googleCalendarCode");
                setActiveView("schedule");
                window.history.replaceState({}, "", window.location.pathname);
            } else if (params.get("googleCalendarError")) {
                setErrorBanner("Google Calendar was not connected. Calendar access is optional.");
                setActiveView("schedule");
                window.history.replaceState({}, "", window.location.pathname);
            } else if (params.get("googleAuthCode")) {
                googleAuthCode = params.get("googleAuthCode");
                window.history.replaceState({}, "", window.location.pathname);
            } else if (params.get("googleAuthError")) {
                setAuthErrorNotice(
                    "Google Sign-In was cancelled or could not be completed. Please try again."
                );
                window.history.replaceState({}, "", window.location.pathname);
            }
        }

        if (googleAuthCode && typeof api.exchangeGoogleAuthCode === "function") {
            api.exchangeGoogleAuthCode(googleAuthCode, takeGoogleVerifier())
                .then((res) => {
                    if (res?.status === "link_required" && res?.linkToken) {
                        setPendingGoogleLink({
                            email: res.email,
                            linkToken: res.linkToken
                        });
                        return;
                    }
                    if (res?.user?.userId) {
                        if (res.authToken) {
                            setStoredAuthToken(res.authToken);
                        }
                        if (res.user.onboardingCompleted) {
                            setBanner("Signed in with Google.");
                        }
                        setUser(res.user);
                    }
                })
                .catch((err) => {
                    setAuthErrorNotice(
                        err?.message || "Could not complete Google Sign-In. Please try again."
                    );
                })
                .finally(() => setLoadingProfile(false));
            return;
        }

        const storedAuthToken = getStoredAuthToken();

        if (!storedAuthToken) {
            clearStoredAuthToken();
            setLoadingProfile(false);
            return;
        }

        api.getMyProfile()
            .then(async (res) => {
                setUser(res.user);
                if (!googleCalendarCode) return;
                try {
                    await api.completeGoogleCalendar(googleCalendarCode, takeGoogleVerifier());
                    setBanner(
                        "Google Calendar connected successfully. Select your busy calendars below and run sync."
                    );
                } catch (err) {
                    setErrorBanner(err?.message || "Could not connect Google Calendar. Please try again.");
                }
            })
            .catch(() => {
                clearStoredAuthToken();
            })
            .finally(() => setLoadingProfile(false));
    }, [api]);

    const handleAuthenticated = (profile, { welcomeMessage, authToken } = {}) => {
        if (authToken) {
            setStoredAuthToken(authToken);
        }
        setPendingGoogleLink(null);
        setAuthErrorNotice("");
        if (welcomeMessage) {
            setBanner(welcomeMessage);
        }
        setActiveView("overview");
        setUser(profile);
    };

    const handlePendingUser = (profile, authToken) => {
        if (authToken) {
            setStoredAuthToken(authToken);
        }
        setPendingGoogleLink(null);
        setAuthErrorNotice("");
        setUser(profile);
    };

    const handleSignOut = () => {
        if (typeof api.logout === "function" && getStoredAuthToken()) {
            Promise.resolve(api.logout()).catch(() => {});
        }
        clearStoredAuthToken();
        if (typeof window !== "undefined") {
            window.postMessage(
                {
                    source: "scrollshift-dashboard",
                    type: "EXTENSION_DISCONNECT"
                },
                window.location.origin
            );
        }
        setUser(null);
        setActiveView("overview");
        setBanner("");
    };

    const handleAccountDeleted = (userId) => {
        window.postMessage(
            { source: "scrollshift-dashboard", type: "EXTENSION_ACCOUNT_DELETED", userId },
            window.location.origin
        );
        clearStoredAuthToken();
        setUser(null);
        setActiveView("overview");
        setBanner("");
        setAuthErrorNotice("Your account and data were deleted.");
    };

    // Keep the installed Chrome extension automatically bound to the active dashboard user
    // with a dedicated least-privilege `extension`-scoped token across login, reload, and switch.
    useEffect(() => {
        if (
            typeof window === "undefined" ||
            !user?.userId ||
            !user?.onboardingCompleted ||
            user.consentRequired
        ) {
            return undefined;
        }

        let cancelled = false;

        const syncActiveUserToExtension = async () => {
            try {
                let extensionToken = null;
                if (typeof api.createExtensionToken === "function") {
                    const issued = await api.createExtensionToken();
                    extensionToken = issued?.authToken || null;
                }
                if (cancelled || !extensionToken) {
                    return;
                }
                window.postMessage(
                    {
                        source: "scrollshift-dashboard",
                        type: "EXTENSION_SYNC_USER",
                        backendUrl: getApiBaseUrl(),
                        userId: user.userId,
                        authToken: extensionToken
                    },
                    window.location.origin
                );
            } catch {
                // Non-fatal: user can reconnect via the Practice tab if extension sync failed.
            }
        };

        syncActiveUserToExtension();

        const handleBridgeReady = (event) => {
            if (event.source !== window || event.origin !== window.location.origin) {
                return;
            }
            if (
                event.data?.source === "scrollshift-extension" &&
                event.data?.type === "SCROLLSHIFT_EXTENSION_READY"
            ) {
                syncActiveUserToExtension();
            }
        };

        window.addEventListener("message", handleBridgeReady);
        return () => {
            cancelled = true;
            window.removeEventListener("message", handleBridgeReady);
        };
    }, [api, user?.userId, user?.onboardingCompleted, user?.consentRequired]);

    useEffect(() => {
        if (!banner) return undefined;
        const timer = setTimeout(() => setBanner(""), 4000);
        return () => clearTimeout(timer);
    }, [banner]);

    const handleUserProgressionSynced = useCallback((statusRes) => {
        const nextWeek = Number(statusRes?.shapingWeek);
        if (!Number.isFinite(nextWeek)) {
            return;
        }
        const normalizedWeek = Math.min(4, Math.max(1, Math.trunc(nextWeek)));
        setUser((prev) => {
            if (!prev) {
                return prev;
            }
            const nextProfile = statusRes?.shapingWeekProfile || prev.shapingWeekProfile;
            if (
                prev.currentShapingWeek === normalizedWeek &&
                prev.shapingWeekProfile?.label === nextProfile?.label
            ) {
                return prev;
            }
            return {
                ...prev,
                currentShapingWeek: normalizedWeek,
                shapingWeekProfile: nextProfile
            };
        });
    }, []);

    if (loadingProfile) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-500">
                Loading ScrollShift...
            </div>
        );
    }

    if (user?.consentRequired) {
        return (
            <ConsentGate
                api={api}
                onAccepted={(consentVersion) =>
                    setUser((prev) => ({ ...prev, consentVersion, consentRequired: false }))
                }
                onSignOut={handleSignOut}
            />
        );
    }

    if (!user || !user.onboardingCompleted) {
        return (
            <OnboardingView
                api={api}
                initialUser={user && !user.onboardingCompleted ? user : null}
                pendingGoogleLink={pendingGoogleLink}
                authNotice={authErrorNotice}
                onPendingUser={handlePendingUser}
                onAuthenticated={handleAuthenticated}
                onClearPendingGoogleLink={() => setPendingGoogleLink(null)}
                onSwitchAccount={handleSignOut}
            />
        );
    }

    return (
        <div className="min-h-screen bg-slate-50">
            <TopNav
                user={user}
                activeView={activeView}
                onNavigate={setActiveView}
                onLogout={handleSignOut}
            />

            <main className="max-w-5xl mx-auto px-4 sm:px-6 py-8 space-y-8">
                {banner && (
                    <div className="-mb-3">
                        <StatusMessage
                            variant="success"
                            action={
                                <button
                                    type="button"
                                    onClick={() => setBanner("")}
                                    className="text-xs font-medium text-slate-400 hover:text-slate-600 hover:underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600 rounded"
                                >
                                    Dismiss
                                </button>
                            }
                        >
                            {banner}
                        </StatusMessage>
                    </div>
                )}

                {errorBanner && (
                    <StatusMessage variant="error">{errorBanner}</StatusMessage>
                )}

                {activeView === "overview" && (
                    <OverviewView api={api} user={user} onNavigate={setActiveView} />
                )}

                {activeView === "schedule" && (
                    <CalendarSection
                        api={api}
                        user={user}
                        onScheduleSynced={() => setTaskRefreshSignal((n) => n + 1)}
                    />
                )}

                {activeView === "practice" && (
                    <TaskStatusPanel
                        api={api}
                        user={user}
                        refreshSignal={taskRefreshSignal}
                        onNavigate={setActiveView}
                        onUserProgressionSynced={handleUserProgressionSynced}
                    />
                )}

                {activeView === "progress" && <AnalyticsPanel api={api} user={user} />}

                {activeView === "profile" && (
                    <ProfileView
                        api={api}
                        user={user}
                        onUserUpdated={setUser}
                        onAccountDeleted={handleAccountDeleted}
                    />
                )}
            </main>
        </div>
    );
}
