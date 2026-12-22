import React, { useEffect, useState } from "react";
import { api as defaultApi } from "./api/client.js";
import { OnboardingView } from "./components/OnboardingView.jsx";
import { CalendarSection } from "./components/CalendarSection.jsx";
import { LearningGoalsPanel } from "./components/LearningGoalsPanel.jsx";
import { TaskStatusPanel } from "./components/TaskStatusPanel.jsx";
import { AnalyticsPanel } from "./components/AnalyticsPanel.jsx";

const USER_ID_STORAGE_KEY = "scrollshift_user_id";

const TABS = [
    { id: "calendar", label: "Calendar & Schedule" },
    { id: "tasks", label: "Micro-Tasks & Extension" },
    { id: "goals", label: "Learning Goals" },
    { id: "analytics", label: "Analytics" }
];

export default function App({ api = defaultApi } = {}) {
    const [user, setUser] = useState(null);
    const [loadingProfile, setLoadingProfile] = useState(true);
    const [activeTab, setActiveTab] = useState("calendar");
    const [taskRefreshSignal, setTaskRefreshSignal] = useState(0);
    const [banner, setBanner] = useState("");

    useEffect(() => {
        if (typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            if (params.get("googleConnected") === "true") {
                setBanner("Google Calendar connected successfully. Select your busy calendars below and run sync.");
                window.history.replaceState({}, "", window.location.pathname);
            }
        }

        const storedUserId =
            typeof localStorage !== "undefined" ? localStorage.getItem(USER_ID_STORAGE_KEY) : null;

        if (!storedUserId) {
            setLoadingProfile(false);
            return;
        }

        api.getMyProfile(storedUserId)
            .then((res) => {
                setUser(res.user);
            })
            .catch(() => {
                if (typeof localStorage !== "undefined") {
                    localStorage.removeItem(USER_ID_STORAGE_KEY);
                }
            })
            .finally(() => setLoadingProfile(false));
    }, [api]);

    const handleAuthenticated = (profile) => {
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(USER_ID_STORAGE_KEY, profile.userId);
        }
        setUser(profile);
    };

    const handleSignOut = () => {
        if (typeof localStorage !== "undefined") {
            localStorage.removeItem(USER_ID_STORAGE_KEY);
        }
        setUser(null);
        setBanner("");
    };

    if (loadingProfile) {
        return (
            <div className="min-h-screen flex items-center justify-center bg-slate-50 text-sm text-slate-500">
                Loading ScrollShift...
            </div>
        );
    }

    if (!user || !user.onboardingCompleted) {
        return <OnboardingView api={api} onAuthenticated={handleAuthenticated} />;
    }

    return (
        <div className="min-h-screen bg-slate-50">
            <header className="bg-white border-b border-slate-200">
                <div className="max-w-5xl mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-4">
                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-forest-500">
                            ScrollShift Dashboard
                        </p>
                        <h1 className="text-lg font-semibold text-slate-900">
                            Welcome, {user.displayName || user.email}
                        </h1>
                    </div>

                    <div className="flex items-center gap-3 text-xs text-slate-600">
                        <span className="px-2.5 py-1 rounded-full bg-forest-50 text-forest-800 font-medium border border-forest-100">
                            {user.targetDomain} • {user.skillLevel} • Week {user.currentShapingWeek}
                        </span>
                        <button
                            type="button"
                            onClick={handleSignOut}
                            className="rounded-lg border border-slate-300 px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50"
                        >
                            Switch Account
                        </button>
                    </div>
                </div>

                <nav className="max-w-5xl mx-auto px-6 flex gap-6 overflow-x-auto" aria-label="Dashboard sections">
                    {TABS.map((tab) => {
                        const isActive = activeTab === tab.id;
                        return (
                            <button
                                key={tab.id}
                                type="button"
                                onClick={() => setActiveTab(tab.id)}
                                className={`py-3 text-sm font-medium border-b-2 whitespace-nowrap transition ${
                                    isActive
                                        ? "border-forest-500 text-forest-600"
                                        : "border-transparent text-slate-600 hover:text-slate-900"
                                }`}
                            >
                                {tab.label}
                            </button>
                        );
                    })}
                </nav>
            </header>

            <main className="max-w-5xl mx-auto px-6 py-6 space-y-6">
                {banner && (
                    <div className="rounded-xl border border-forest-100 bg-forest-50 px-4 py-3 text-sm text-forest-800 flex items-center justify-between">
                        <span>{banner}</span>
                        <button
                            type="button"
                            onClick={() => setBanner("")}
                            className="text-xs font-semibold text-forest-700 ml-4"
                        >
                            Dismiss
                        </button>
                    </div>
                )}

                {activeTab === "calendar" && (
                    <CalendarSection
                        api={api}
                        user={user}
                        onScheduleSynced={() => setTaskRefreshSignal((n) => n + 1)}
                    />
                )}

                {activeTab === "tasks" && (
                    <TaskStatusPanel
                        api={api}
                        user={user}
                        refreshSignal={taskRefreshSignal}
                    />
                )}

                {activeTab === "goals" && (
                    <LearningGoalsPanel
                        api={api}
                        user={user}
                        onUserUpdated={setUser}
                    />
                )}

                {activeTab === "analytics" && <AnalyticsPanel api={api} user={user} />}
            </main>
        </div>
    );
}
