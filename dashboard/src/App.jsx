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

export default function App({ api = defaultApi } = {}) {
    const [user, setUser] = useState(null);
    const [loadingProfile, setLoadingProfile] = useState(true);
    const [activeView, setActiveView] = useState("overview");
    const [taskRefreshSignal, setTaskRefreshSignal] = useState(0);
    const [banner, setBanner] = useState("");
    const [pendingGoogleLink, setPendingGoogleLink] = useState(null);
    const [authErrorNotice, setAuthErrorNotice] = useState("");

    useEffect(() => {
        let googleAuthCode = null;
        if (typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            if (params.get("googleConnected") === "true") {
                setBanner(
                    "Google Calendar connected successfully. Select your busy calendars below and run sync."
                );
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
            api.exchangeGoogleAuthCode(googleAuthCode)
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
                        if (res.user.onboardingCompleted && res.googleConnected) {
                            setBanner(
                                res.linkedExistingAccount
                                    ? "Signed in with Google and linked your Google Calendar."
                                    : "Signed in with Google. Your Google Calendar is connected."
                            );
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
            .then((res) => {
                setUser(res.user);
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

    // Keep the installed Chrome extension automatically bound to the active dashboard user
    // with a dedicated least-privilege `extension`-scoped token across login, reload, and switch.
    useEffect(() => {
        if (typeof window === "undefined" || !user?.userId || !user?.onboardingCompleted) {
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
    }, [api, user?.userId, user?.onboardingCompleted]);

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
                    <ProfileView api={api} user={user} onUserUpdated={setUser} />
                )}
            </main>
        </div>
    );
}
