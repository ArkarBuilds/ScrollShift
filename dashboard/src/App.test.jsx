import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App.jsx";
import { TaskStatusPanel } from "./components/TaskStatusPanel.jsx";
import { DEFAULT_TIMEZONE, detectBrowserTimeZone } from "./utils/timezone.js";

function createMockApi(overrides = {}) {
    const baseUser = {
        userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
        email: "sam@example.com",
        displayName: "Sam Example",
        targetDomain: "JavaScript",
        skillLevel: "intermediate",
        learningObjective: "Master async patterns and closures",
        preferredTaskTypes: ["multiple_choice", "code_reading"],
        preferredTaskDurationSec: 30,
        wakeUpTime: "08:00",
        timezone: "Asia/Kuala_Lumpur",
        currentShapingWeek: 2,
        onboardingCompleted: true
    };

    const futureStart = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(Date.now() + 3.5 * 60 * 60 * 1000).toISOString();

    return {
        registerUser: vi.fn(async (payload) => {
            if (payload.email?.toLowerCase() === baseUser.email.toLowerCase()) {
                const err = new Error(
                    "This email is already associated with an account. Please log in instead."
                );
                err.status = 409;
                err.code = "EMAIL_ALREADY_EXISTS";
                throw err;
            }
            return {
                status: "created",
                authToken: "mock-dashboard-jwt-token",
                user: {
                    ...baseUser,
                    userId: "new-user-uuid-1234",
                    email: payload.email,
                    displayName: payload.displayName || null,
                    timezone: payload.timezone || "Asia/Kuala_Lumpur",
                    currentShapingWeek: 1,
                    onboardingCompleted: false,
                    hasPassword: true,
                    googleLinked: false
                }
            };
        }),
        loginUser: vi.fn(async ({ email, password }) => {
            if (email?.toLowerCase() === baseUser.email.toLowerCase() && password === "Password123!") {
                return { status: "authenticated", authToken: "mock-dashboard-jwt-token", user: baseUser };
            }
            const err = new Error("Invalid email or password.");
            err.status = 401;
            err.code = "INVALID_CREDENTIALS";
            throw err;
        }),
        onboardUser: vi.fn(async (payload) => ({
            status: "created",
            authToken: "mock-dashboard-jwt-token",
            user: { ...baseUser, ...payload, onboardingCompleted: true }
        })),
        getGoogleSignInUrl: vi.fn(async () => ({
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=mock-state"
        })),
        exchangeGoogleAuthCode: vi.fn(async () => ({
            status: "authenticated",
            authToken: "mock-dashboard-jwt-token",
            googleConnected: true,
            user: baseUser
        })),
        confirmGoogleAccountLink: vi.fn(async () => ({
            status: "linked",
            authToken: "mock-dashboard-jwt-token",
            googleConnected: true,
            user: { ...baseUser, googleLinked: true }
        })),
        createCompanionPairingCode: vi.fn(async () => ({
            code: "ABCD-EFGH",
            expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            vscodeUri: "vscode://scrollshift.scrollshift-companion/connect?code=ABCD-EFGH"
        })),
        createExtensionToken: vi.fn(async () => ({
            authToken: "mock-extension-jwt-token",
            authTokenScope: "extension"
        })),
        logout: vi.fn(async () => ({ status: "revoked" })),
        getMyProfile: vi.fn(async () => ({ user: baseUser })),
        updateMyProfile: vi.fn(async (userId, payload) => ({
            status: "updated",
            user: {
                ...baseUser,
                userId,
                ...payload,
                onboardingCompleted: payload.onboardingCompleted ?? baseUser.onboardingCompleted
            }
        })),
        getGoogleStatus: vi.fn(async () => ({
            userId: baseUser.userId,
            connected: true,
            connectedAt: "2026-12-23T01:00:00.000Z", // Wednesday in Asia/Kuala_Lumpur
            tokenExpiry: "2026-12-23T10:00:00.000Z",
            scope: "https://www.googleapis.com/auth/calendar.readonly"
        })),
        getGoogleAuthUrl: vi.fn(async () => ({
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=abc"
        })),
        disconnectGoogle: vi.fn(async () => ({ status: "disconnected", disconnected: true })),
        listCalendars: vi.fn(async () => ({
            userId: baseUser.userId,
            hasCustomSelection: false,
            selectedCalendarIds: ["primary"],
            count: 3,
            calendars: [
                { id: "sam.calendar@example.com", summary: "Sam Example", primary: true, selected: true, accessRole: "owner" },
                { id: "classes@group.calendar.google.com", summary: "Classes", primary: false, selected: false, accessRole: "owner" },
                { id: "holidays@group.v.calendar.google.com", summary: "Holidays in Malaysia", primary: false, selected: false, accessRole: "reader" }
            ]
        })),
        saveCalendarSelection: vi.fn(async (userId, calendarIds) => ({
            status: "saved",
            userId,
            selectedCalendarIds: calendarIds
        })),
        syncSchedule: vi.fn(async () => ({
            status: "synced",
            allocatedCount: 2,
            unallocatedCount: 4,
            rangeStart: "2026-12-22T16:00:00.000Z",
            rangeEnd: "2026-12-29T16:00:00.000Z"
        })),
        getSchedule: vi.fn(async () => ({
            userId: baseUser.userId,
            count: 2,
            blocks: [
                {
                    event_id: "b1",
                    slot_type: "Allocated",
                    start_time: "2026-12-23T02:00:00.000Z",
                    end_time: "2026-12-23T03:00:00.000Z",
                    buffer_applied: true
                },
                {
                    event_id: "b2",
                    slot_type: "Unallocated",
                    start_time: futureStart,
                    end_time: futureEnd,
                    buffer_applied: true
                }
            ]
        })),
        getTaskStatus: vi.fn(async () => ({
            userId: baseUser.userId,
            geminiConfigured: true,
            geminiModel: "gemini-3.5-flash-lite",
            generationActive: true,
            shapingWeek: 2,
            shapingWeekLabel: "Increased Engagement",
            counts: { available: 3, consumed: 0, completed: 4, dismissed: 1, total: 8 },
            maxAvailableBuffer: 12,
            upcomingLearningWindows: 5,
            lastGenerationAt: "2026-12-22T12:00:00.000Z",
            lastGenerationError: null,
            recentTasks: [
                {
                    task_id: "t1",
                    target_domain: "JavaScript",
                    task_type: "code_reading",
                    estimated_duration_sec: 30,
                    status: "available",
                    prompt: "What does Promise.resolve(5) return?"
                }
            ]
        })),
        getTaskHistory: vi.fn(async () => ({
            userId: baseUser.userId,
            count: 1,
            tasks: [
                {
                    task_id: "t1",
                    target_domain: "JavaScript",
                    task_type: "code_reading",
                    estimated_duration_sec: 30,
                    status: "completed",
                    prompt: "What does Promise.resolve(5) return?"
                }
            ]
        })),
        generateTasks: vi.fn(async () => ({
            status: "generated",
            generatedCount: 2,
            availableCount: 5,
            maxAvailableBuffer: 12
        })),
        updateTaskStatus: vi.fn(async (userId, taskId, status) => ({
            status: "updated",
            task: { task_id: taskId, status }
        })),
        evaluateTaskAnswer: vi.fn(async (_userId, taskId, { submittedAnswer }) => ({
            taskId,
            outcome: "correct",
            isCorrect: true,
            confidence: 1,
            evaluationMethod: "deterministic",
            feedback: "Correct! Well done.",
            explanation: `Verified answer: ${submittedAnswer}`,
            reflectionPrompt: null,
            task: { task_id: taskId, status: "completed" }
        })),
        recordTelemetryEvent: vi.fn(async () => ({ status: "recorded" })),
        getAnalytics: vi.fn(async () => ({
            userId: baseUser.userId,
            hasData: false,
            focusStaminaIndex: null,
            taskCompletionRate: null,
            workspaceLaunchRate: null,
            averageResponseLatencyMs: null,
            interventions: { total: 0 },
            tasks: { available: 0, consumed: 0, completed: 0, dismissed: 0, total: 0 },
            engagement: {
                sessionCount: 0,
                t1DistractionMin: 0,
                t2EducationalMin: 0,
                t3WorkspaceMin: 0,
                workspaceLaunchSessions: 0
            },
            dailyProgress: [],
            recentEvents: []
        })),
        ...overrides
    };
}

describe("ScrollShift React Dashboard", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("completes the 3-step new-user onboarding flow, assigns Week 1 and detected timezone, and lands on Overview", async () => {
        const user = userEvent.setup();
        const api = createMockApi();

        const origDateTimeFormat = Intl.DateTimeFormat;
        vi.spyOn(Intl, "DateTimeFormat").mockImplementation((...args) => {
            const instance = new origDateTimeFormat(...args);
            if (args.length === 0) {
                return {
                    ...instance,
                    resolvedOptions: () => ({ timeZone: "Asia/Singapore" })
                };
            }
            return instance;
        });

        render(<App api={api} />);

        expect(await screen.findByRole("heading", { name: /Create your account/i })).toBeInTheDocument();
        expect(screen.getByText(/Step 1 of 3/i)).toBeInTheDocument();

        // Step 1 validation: empty, invalid email, short password, and already-registered email
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));
        expect(screen.getByText(/Enter your email address to continue\./i)).toBeInTheDocument();
        expect(screen.getByText(/Create a password to secure your account\./i)).toBeInTheDocument();

        await user.type(screen.getByLabelText(/Email Address/i), "not-an-email");
        await user.type(screen.getByLabelText(/^Password$/i), "short");
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));
        expect(screen.getByText(/Enter a valid email address\./i)).toBeInTheDocument();
        expect(screen.getByText(/Password must be at least 8 characters\./i)).toBeInTheDocument();

        await user.clear(screen.getByLabelText(/Email Address/i));
        await user.clear(screen.getByLabelText(/^Password$/i));
        await user.type(screen.getByLabelText(/Email Address/i), "sam@example.com");
        await user.type(screen.getByLabelText(/^Password$/i), "StrongPass123!");
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));
        expect(screen.getByText(/Accept the privacy notice and research consent/i)).toBeInTheDocument();
        expect(api.registerUser).not.toHaveBeenCalled();
        await user.click(screen.getByRole("checkbox", { name: /I have read the privacy notice/i }));
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));
        expect(
            await screen.findByText(/This email is already associated with an account\. Please log in instead\./i)
        ).toBeInTheDocument();

        await user.clear(screen.getByLabelText(/Email Address/i));
        await user.type(screen.getByLabelText(/Email Address/i), "new@sunway.edu.my");
        await user.type(screen.getByLabelText(/Display Name/i), "New Student");
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));

        await waitFor(() => expect(api.registerUser).toHaveBeenCalledTimes(2));
        expect(api.registerUser).toHaveBeenLastCalledWith({
            email: "new@sunway.edu.my",
            password: "StrongPass123!",
            displayName: "New Student",
            timezone: "Asia/Singapore",
            consentVersion: "pilot-2026-12-draft1"
        });

        // Step 2: Technical learning goals
        expect(await screen.findByRole("heading", { name: /What are your technical goals\?/i })).toBeInTheDocument();
        await user.selectOptions(screen.getByLabelText(/Target Programming Domain/i), "Python Programming");
        await user.click(screen.getByLabelText(/Intermediate/i));
        await user.type(
            screen.getByLabelText(/Technical Learning Objective/i),
            "Learn async Python and clean API design"
        );
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));

        // Step 3: Preferred micro-task types + Back/Continue preservation
        expect(
            await screen.findByRole("heading", {
                name: /What type of micro-tasks would you like us to show for your technical goals\?/i
            })
        ).toBeInTheDocument();
        await user.click(screen.getByLabelText(/Concept & Syntax Recall/i));
        await user.click(screen.getByLabelText(/Code Reading/i));
        await user.click(screen.getByRole("button", { name: /Complete Setup/i }));
        expect(screen.getByText(/Select at least one micro-task type to continue\./i)).toBeInTheDocument();

        await user.click(screen.getByLabelText(/Output Prediction/i));
        await user.click(screen.getByLabelText(/Bug Fixing/i));

        await user.click(screen.getByRole("button", { name: /^Back$/i }));
        expect(screen.getByLabelText(/Target Programming Domain/i)).toHaveValue("Python Programming");
        await user.click(screen.getByRole("button", { name: /^Continue$/i }));

        await user.click(screen.getByRole("button", { name: /Complete Setup/i }));

        await waitFor(() => expect(api.updateMyProfile).toHaveBeenCalledTimes(1));
        const submittedPayload = api.updateMyProfile.mock.calls[0][1];
        expect(submittedPayload).toEqual({
            displayName: "New Student",
            targetDomain: "Python Programming",
            skillLevel: "intermediate",
            learningObjective: "Learn async Python and clean API design",
            preferredTaskTypes: ["output_prediction", "bug_fix"],
            timezone: "Asia/Singapore",
            onboardingCompleted: true
        });
        expect(submittedPayload).not.toHaveProperty("preferredTaskDurationSec");
        expect(submittedPayload).not.toHaveProperty("wakeUpTime");

        // Lands directly on redesigned Overview page with new navigation
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();
        expect(screen.queryByText(/Welcome, New Student/i)).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Switch Account/i })).not.toBeInTheDocument();
        expect(localStorage.getItem("scrollshift_auth_token")).toBeTruthy();
    });

    it("supports returning-user email/password login via the Log in link and blocks invalid credentials", async () => {
        const user = userEvent.setup();
        const api = createMockApi();

        render(<App api={api} />);

        expect(await screen.findByRole("button", { name: /Continue with Google/i })).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: /^Log in$/i }));
        expect(screen.getByRole("heading", { name: /Welcome back!/i })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /Continue with Google/i })).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: /^Log in$/i }));
        expect(screen.getByText(/Enter the email address for your profile\./i)).toBeInTheDocument();
        expect(screen.getByText(/Enter your password\./i)).toBeInTheDocument();

        await user.type(screen.getByLabelText(/Email Address/i), "sam@example.com");
        await user.type(screen.getByLabelText(/^Password$/i), "WrongPassword!");
        await user.click(screen.getByRole("button", { name: /^Log in$/i }));
        expect(await screen.findByText(/Invalid email or password\./i)).toBeInTheDocument();

        await user.clear(screen.getByLabelText(/^Password$/i));
        await user.type(screen.getByLabelText(/^Password$/i), "Password123!");
        await user.click(screen.getByRole("button", { name: /^Log in$/i }));

        await waitFor(() =>
            expect(api.loginUser).toHaveBeenLastCalledWith({
                email: "sam@example.com",
                password: "Password123!"
            })
        );
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();
    });

    it("resumes Step 2 onboarding after Google Sign-Up callback and supports password-confirmed Google account linking", async () => {
        const user = userEvent.setup();

        // 1. New Google user lands back with ?googleAuthCode=new-google-code -> jumps to Step 2
        window.history.replaceState({}, "", "/?googleAuthCode=new-google-code");
        const apiNewGoogle = createMockApi({
            exchangeGoogleAuthCode: vi.fn(async () => ({
                status: "authenticated",
                googleConnected: true,
                isNewUser: true,
                user: {
                    userId: "google-new-user-1",
                    email: "google.new@sunway.edu.my",
                    displayName: "Google New",
                    currentShapingWeek: 1,
                    onboardingCompleted: false,
                    hasPassword: false,
                    googleLinked: true
                }
            }))
        });

        const { unmount } = render(<App api={apiNewGoogle} />);
        expect(
            await screen.findByRole("heading", { name: /What are your technical goals\?/i })
        ).toBeInTheDocument();
        expect(apiNewGoogle.exchangeGoogleAuthCode).toHaveBeenCalledWith("new-google-code", "");
        unmount();

        // 2. Existing email/password user clicking Google -> prompts password ownership confirmation
        localStorage.clear();
        window.history.replaceState({}, "", "/?googleAuthCode=link-needed-code");
        const apiLink = createMockApi({
            exchangeGoogleAuthCode: vi.fn(async () => ({
                status: "link_required",
                email: "sam@example.com",
                linkToken: "link-token-123"
            }))
        });

        render(<App api={apiLink} />);
        expect(
            await screen.findByRole("heading", { name: /Verify account ownership/i })
        ).toBeInTheDocument();

        await user.type(screen.getByLabelText(/ScrollShift Password/i), "Password123!");
        await user.click(screen.getByRole("button", { name: /Verify & link account/i }));

        await waitFor(() =>
            expect(apiLink.confirmGoogleAccountLink).toHaveBeenCalledWith({
                linkToken: "link-token-123",
                password: "Password123!"
            })
        );
        expect(
            await screen.findByRole("heading", { name: /Your learning, at a glance\./i })
        ).toBeInTheDocument();
    });

    it("falls back to Asia/Kuala_Lumpur when browser timezone detection fails", () => {
        vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
            throw new Error("Intl unavailable");
        });

        expect(detectBrowserTimeZone()).toBe(DEFAULT_TIMEZONE);
        expect(detectBrowserTimeZone()).toBe("Asia/Kuala_Lumpur");
    });

    it("renders Overview with genuine zero-data and missing-data states and directs disconnected users to Schedule", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");
        const api = createMockApi({
            getGoogleStatus: vi.fn(async () => ({ connected: false })),
            getSchedule: vi.fn(async () => ({ blocks: [] }))
        });

        render(<App api={api} />);

        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        // New primary navigation destinations only
        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        expect(within(desktopNav).getByRole("button", { name: "Overview" })).toHaveAttribute("aria-current", "page");
        expect(within(desktopNav).getByRole("button", { name: "Schedule" })).toBeInTheDocument();
        expect(within(desktopNav).getByRole("button", { name: "Practice" })).toBeInTheDocument();
        expect(within(desktopNav).getByRole("button", { name: "Progress" })).toBeInTheDocument();
        expect(within(desktopNav).queryByRole("button", { name: /Learning Goals/i })).not.toBeInTheDocument();

        // Genuine zero counts, 0 min practice time, and "—" for uncalculable FSI
        expect(screen.getByText("0 min")).toBeInTheDocument();
        expect(screen.getByText("—")).toBeInTheDocument();
        expect(screen.getByText(/No completed exercises recorded this week yet/i)).toBeInTheDocument();
        expect(screen.getByText(/Your practice activity will appear here as you use ScrollShift/i)).toBeInTheDocument();
        expect(screen.queryByText(/Asia\/Kuala_Lumpur/i)).not.toBeInTheDocument();

        // Weekly chart shows Mon -> Sun before connecting Google Calendar
        const chart = screen.getByRole("img", { name: /Weekly activity bar chart/i });
        const dayLabels = Array.from(chart.querySelectorAll("span.text-xs")).map((el) => el.textContent);
        expect(dayLabels).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);

        // Directs disconnected user to Schedule page
        await user.click(screen.getByRole("button", { name: /Go to Schedule/i }));
        expect(await screen.findByRole("heading", { name: /Google Calendar/i })).toBeInTheDocument();
    });

    it("renders populated Overview metrics, weekly chart, upcoming learning window, and recent practice activity", async () => {
        // The weekly chart is built around today's date, so pin it to the fixtures' week.
        // Only Date is faked: timers stay real so findBy* queries still poll.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-23T04:00:00.000Z"));
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");
        const api = createMockApi({
            getAnalytics: vi.fn(async () => ({
                userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                hasData: true,
                focusStaminaIndex: 116.7,
                taskCompletionRate: 80,
                workspaceLaunchRate: 50,
                averageResponseLatencyMs: 2400,
                interventions: { total: 5, completed: 4, dismissed: 1 },
                tasks: { available: 2, consumed: 0, completed: 4, dismissed: 1, total: 7 },
                engagement: {
                    sessionCount: 2,
                    t1DistractionMin: 10,
                    t2EducationalMin: 12,
                    t3WorkspaceMin: 18,
                    workspaceLaunchSessions: 1
                },
                dailyProgress: [{ day: "2026-12-23", total: 5, completed: 4, dismissed: 1 }],
                recentEvents: [
                    {
                        event_id: "ev-1",
                        task_id: "t1",
                        target_url: "YOUTUBE_SHORTS",
                        trigger_timestamp: "2026-12-22T14:30:00.000Z",
                        interaction_status: "completed",
                        response_latency_ms: 2100
                    },
                    {
                        event_id: "ev-2",
                        task_id: null,
                        target_url: "INSTAGRAM_REELS",
                        trigger_timestamp: "2026-12-22T13:15:00.000Z",
                        interaction_status: "dismissed",
                        response_latency_ms: 900
                    }
                ]
            }))
        });

        render(<App api={api} />);

        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();
        expect(screen.getByText("30 min")).toBeInTheDocument();
        expect(screen.getByText("116.7")).toBeInTheDocument();
        expect(screen.getByText("4 completed")).toBeInTheDocument();
        // Weekly chart is the Monday-to-Sunday calendar week, regardless of when Google Calendar was connected
        const chart = screen.getByRole("img", { name: /Weekly activity bar chart/i });
        const dayLabels = Array.from(chart.querySelectorAll("span.text-xs")).map((el) => el.textContent);
        expect(dayLabels).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
        expect(screen.getByText(/Completed a code-reading exercise in JavaScript/i)).toBeInTheDocument();
        expect(screen.getByText(/Dismissed an exercise/i)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: /View full schedule/i })).toBeInTheDocument();
    });

    it("opens Profile from the avatar menu, edits learning goals without exposing shaping-week controls, and logs out cleanly", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");
        const api = createMockApi();

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        // Open top-right circular avatar dropdown
        const avatarBtn = screen.getByRole("button", { name: /Open profile menu/i });
        expect(avatarBtn).toHaveTextContent("SE");
        await user.click(avatarBtn);

        const menu = screen.getByRole("menu", { name: /Profile options/i });
        expect(within(menu).getByRole("menuitem", { name: "Profile" })).toBeInTheDocument();
        expect(within(menu).getByRole("menuitem", { name: "Log out" })).toBeInTheDocument();
        expect(within(menu).queryByRole("menuitem", { name: /Account settings/i })).not.toBeInTheDocument();

        // Navigate to Profile page
        await user.click(within(menu).getByRole("menuitem", { name: "Profile" }));
        expect(await screen.findByRole("heading", { name: /^Profile$/i })).toBeInTheDocument();
        expect(screen.getByLabelText(/Email address/i)).toHaveValue("sam@example.com");
        expect(
            screen.getByRole("progressbar", { name: /Week 2 of 4, Engagement/i })
        ).toBeInTheDocument();
        expect(screen.getByText(/Week 2 · Current/i)).toBeInTheDocument();

        // System-managed progression: no shaping week select & no raw timezone exposure
        expect(screen.queryByLabelText(/Shaping Week/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/Asia\/Kuala_Lumpur/i)).not.toBeInTheDocument();

        // Edit learning goals and save
        await user.selectOptions(screen.getByLabelText(/Target programming domain/i), "Python Programming");
        await user.click(screen.getByRole("button", { name: /Save changes/i }));
        await waitFor(() => expect(api.updateMyProfile).toHaveBeenCalledTimes(1));
        const updatePayload = api.updateMyProfile.mock.calls[0][1];
        expect(updatePayload.targetDomain).toBe("Python Programming");
        expect(updatePayload).not.toHaveProperty("currentShapingWeek");
        expect(await screen.findByText(/Profile and learning preferences saved\./i)).toBeInTheDocument();

        // Log out clears session storage and returns to signup/onboarding
        await user.click(screen.getByRole("button", { name: /Open profile menu/i }));
        await user.click(screen.getByRole("menuitem", { name: "Log out" }));
        expect(localStorage.getItem("scrollshift_auth_token")).toBeNull();
        expect(await screen.findByRole("heading", { name: /Create your account/i })).toBeInTheDocument();
    });

    it("keeps Schedule, Practice, and Progress pages accessible and functional via the new navigation", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");
        const api = createMockApi();

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });

        // Schedule (existing CalendarSection)
        await user.click(within(desktopNav).getByRole("button", { name: "Schedule" }));
        expect(await screen.findByRole("heading", { name: /Google Calendar/i })).toBeInTheDocument();

        const primaryCheckbox = screen.getByLabelText(/Sam Example/i);
        const classesCheckbox = screen.getByLabelText(/Classes/i);
        expect(primaryCheckbox).toBeChecked();
        expect(classesCheckbox).not.toBeChecked();

        await user.click(classesCheckbox);
        await user.click(screen.getByRole("button", { name: /Save Selection/i }));
        await waitFor(() =>
            expect(api.saveCalendarSelection).toHaveBeenCalledWith(
                "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                ["sam.calendar@example.com", "classes@group.calendar.google.com"]
            )
        );
        // Save Selection automatically re-syncs the 7-day availability matrix
        await waitFor(() => expect(api.syncSchedule).toHaveBeenCalledTimes(1));

        await user.click(screen.getByRole("button", { name: /Sync 7-Day Schedule/i }));
        await waitFor(() => expect(api.syncSchedule).toHaveBeenCalledTimes(2));

        // Disconnecting Google Calendar clears the 7-day availability matrix immediately
        await user.click(screen.getByRole("button", { name: /^Disconnect$/i }));
        await waitFor(() => expect(api.disconnectGoogle).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/No schedule blocks synchronized yet\./i)).toBeInTheDocument();

        // Practice (redesigned Practice page with automatic task preparation)
        await user.click(within(desktopNav).getByRole("button", { name: "Practice" }));
        expect(await screen.findByRole("heading", { name: /^Your practice$/i })).toBeInTheDocument();
        await waitFor(() => expect(api.generateTasks).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(/gemini/i)).not.toBeInTheDocument();

        // Progress (redesigned AnalyticsPanel)
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));
        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();
        expect(screen.getByText(/Your progress will take shape as you practise\./i)).toBeInTheDocument();
    });

    it("renders the redesigned Schedule planner, skips past learning windows for next opportunity, annotates real telemetry, and hides raw timezone strings", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const pastStart = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
        const pastEnd = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
        const pastEventTs = new Date(Date.now() - 3.5 * 60 * 60 * 1000).toISOString();
        const futureStart = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
        const futureEnd = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

        const api = createMockApi({
            listCalendars: vi.fn(async () => ({
                userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                hasCustomSelection: true,
                selectedCalendarIds: ["sam.calendar@example.com"],
                count: 2,
                calendars: [
                    { id: "sam.calendar@example.com", summary: "Sam Example", primary: true, selected: true, accessRole: "owner", timeZone: "Asia/Kuala_Lumpur" },
                    { id: "classes@group.calendar.google.com", summary: "Classes", primary: false, selected: false, accessRole: "owner", timeZone: "Asia/Kuala_Lumpur" }
                ]
            })),
            getSchedule: vi.fn(async () => ({
                userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                count: 3,
                blocks: [
                    {
                        event_id: "past-learning",
                        slot_type: "Unallocated",
                        start_time: pastStart,
                        end_time: pastEnd,
                        buffer_applied: true
                    },
                    {
                        event_id: "busy-1",
                        slot_type: "Allocated",
                        start_time: pastEnd,
                        end_time: futureStart,
                        buffer_applied: true
                    },
                    {
                        event_id: "future-learning",
                        slot_type: "Unallocated",
                        start_time: futureStart,
                        end_time: futureEnd,
                        buffer_applied: true
                    }
                ]
            })),
            getAnalytics: vi.fn(async () => ({
                userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                hasData: true,
                focusStaminaIndex: null,
                taskCompletionRate: 100,
                workspaceLaunchRate: null,
                interventions: { total: 1, completed: 1 },
                tasks: { completed: 1, dismissed: 0 },
                engagement: { sessionCount: 0, t1DistractionMin: 0, t2EducationalMin: 0, t3WorkspaceMin: 0, workspaceLaunchSessions: 0 },
                dailyProgress: [],
                recentEvents: [
                    {
                        event_id: "ev-past",
                        task_id: "t1",
                        target_url: "YOUTUBE_SHORTS",
                        trigger_timestamp: pastEventTs,
                        interaction_status: "completed",
                        response_latency_ms: 1800
                    }
                ]
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Schedule" }));

        expect(await screen.findByRole("heading", { name: /^Your schedule$/i })).toBeInTheDocument();
        expect(screen.getByText(/Scheduled commitments/i)).toBeInTheDocument();
        expect(screen.getByText(/Available learning windows/i)).toBeInTheDocument();
        expect(screen.getByRole("heading", { name: /This week's availability/i })).toBeInTheDocument();
        expect(screen.getByText(/1 micro-task completed/i)).toBeInTheDocument();
        expect(screen.getByText(/An opportunity to make progress on your technical goals\./i)).toBeInTheDocument();

        // No raw IANA timezone identifiers exposed on the Schedule page
        expect(screen.queryByText(/Asia\/Kuala_Lumpur/i)).not.toBeInTheDocument();

        // Preferences panel is collapsed by default when custom selection & blocks already exist
        expect(screen.queryByLabelText(/Classes/i)).not.toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: /Manage calendars/i }));
        expect(screen.getByLabelText(/Classes/i)).toBeInTheDocument();
    });

    it("renders all 7 exercise types, supports completing an exercise with reflection, and connects the browser extension automatically without raw IDs", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const allSevenTasks = [
            {
                task_id: "t-mc",
                target_domain: "JavaScript",
                task_type: "multiple_choice",
                estimated_duration_sec: 15,
                status: "available",
                prompt: "Which method creates a new array by transforming every element?",
                options: ["forEach", "map", "filter", "reduce"]
            },
            {
                task_id: "t-recall",
                target_domain: "JavaScript",
                task_type: "concept_recall",
                estimated_duration_sec: 15,
                status: "available",
                prompt: "What keyword declares a block-scoped read-only binding?"
            },
            {
                task_id: "t-read",
                target_domain: "JavaScript",
                task_type: "code_reading",
                estimated_duration_sec: 30,
                status: "available",
                prompt: "What value is stored in total?",
                code_snippet: "const total = [1, 2, 3].reduce((a, b) => a + b, 0);"
            },
            {
                task_id: "t-out",
                target_domain: "JavaScript",
                task_type: "output_prediction",
                estimated_duration_sec: 30,
                status: "available",
                prompt: "Predict the console output.",
                code_snippet: "console.log(typeof null);"
            },
            {
                task_id: "t-fill",
                target_domain: "JavaScript",
                task_type: "fill_in_blank",
                estimated_duration_sec: 45,
                status: "available",
                prompt: "Fill in the missing keyword.",
                code_snippet: "____ function load() { return await fetch('/api'); }"
            },
            {
                task_id: "t-bug",
                target_domain: "JavaScript",
                task_type: "bug_fix",
                estimated_duration_sec: 60,
                status: "available",
                prompt: "Fix the off-by-one loop condition.",
                code_snippet: "for (let i = 0; i <= arr.length; i++) {}"
            },
            {
                task_id: "t-logic",
                target_domain: "JavaScript",
                task_type: "logic_exercise",
                estimated_duration_sec: 45,
                status: "completed",
                prompt: "What is the time complexity of binary search?",
                explanation: "Each step halves the search space.",
                reflection_prompt: "Check if your data is sorted before applying binary search."
            }
        ];

        // Simulate installed-but-not-connected Chrome extension bridge via MessageEvent
        const bridgeHandler = (event) => {
            const msg = event.data;
            if (!msg || msg.source !== "scrollshift-dashboard") return;
            if (msg.type === "EXTENSION_PING") {
                window.dispatchEvent(
                    new MessageEvent("message", {
                        origin: window.location.origin,
                        source: window,
                        data: {
                            source: "scrollshift-extension",
                            type: "EXTENSION_RESPONSE",
                            requestId: msg.requestId,
                            ok: true,
                            connected: false,
                            syncConfig: null
                        }
                    })
                );
            } else if (msg.type === "EXTENSION_CONNECT") {
                window.dispatchEvent(
                    new MessageEvent("message", {
                        origin: window.location.origin,
                        source: window,
                        data: {
                            source: "scrollshift-extension",
                            type: "EXTENSION_RESPONSE",
                            requestId: msg.requestId,
                            ok: true,
                            connected: true,
                            syncResult: { inserted: 6, updated: 0 }
                        }
                    })
                );
            }
        };
        window.addEventListener("message", bridgeHandler);

        try {
            const evaluateMock = vi.fn(async (_userId, taskId, { submittedAnswer }) => {
                if (taskId === "t-mc" && submittedAnswer === "forEach") {
                    return {
                        taskId,
                        outcome: "incorrect",
                        isCorrect: false,
                        confidence: 1,
                        evaluationMethod: "deterministic",
                        feedback: "Not quite. Review which method returns a new transformed array.",
                        explanation: null,
                        reflectionPrompt: null,
                        task: null
                    };
                }
                if (taskId === "t-mc" && submittedAnswer === "map") {
                    return {
                        taskId,
                        outcome: "correct",
                        isCorrect: true,
                        confidence: 1,
                        evaluationMethod: "deterministic",
                        feedback: "Correct! Well done.",
                        explanation: "Array.prototype.map transforms each item into a new array.",
                        reflectionPrompt: "Where could you replace a manual loop with map today?",
                        task: { task_id: taskId, status: "completed" }
                    };
                }
                return {
                    taskId,
                    outcome: "uncertain",
                    isCorrect: false,
                    confidence: 0.4,
                    evaluationMethod: "ai",
                    feedback: "Please clarify your answer and try again.",
                    explanation: null,
                    reflectionPrompt: null,
                    task: null
                };
            });

            const api = createMockApi({
                evaluateTaskAnswer: evaluateMock,
                getTaskStatus: vi.fn(async () => ({
                    userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                    geminiConfigured: true,
                    geminiModel: "gemini-3.5-flash-lite",
                    generationActive: true,
                    shapingWeek: 2,
                    shapingWeekLabel: "Increased Engagement",
                    counts: { available: 6, consumed: 0, completed: 1, dismissed: 0, total: 7 },
                    maxAvailableBuffer: 12,
                    upcomingLearningWindows: 4,
                    lastGenerationAt: "2026-12-22T12:00:00.000Z",
                    lastGenerationError: null,
                    recentTasks: allSevenTasks
                })),
                getTaskHistory: vi.fn(async () => ({
                    userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                    count: allSevenTasks.length,
                    tasks: allSevenTasks
                }))
            });

            render(<App api={api} />);
            expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

            const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
            await user.click(within(desktopNav).getByRole("button", { name: "Practice" }));

            expect(await screen.findByRole("heading", { name: /^Your practice$/i })).toBeInTheDocument();
            // Inventory already meets target (6 >= 4) -> no unnecessary duplicate generation
            expect(api.generateTasks).not.toHaveBeenCalled();

            // Verify all available task types render cleanly without exposing answers upfront
            expect(screen.getByText(/Multiple-Choice Quiz/i)).toBeInTheDocument();
            expect(screen.getByText(/Concept & Syntax Recall/i)).toBeInTheDocument();
            expect(screen.getByText(/Code Reading/i)).toBeInTheDocument();
            expect(screen.getByText(/Output Prediction/i)).toBeInTheDocument();
            expect(screen.getByText(/Fill-in-the-Blank/i)).toBeInTheDocument();
            expect(screen.getByText(/Bug Fixing/i)).toBeInTheDocument();
            expect(screen.queryByText(/Array\.prototype\.map transforms each item/i)).not.toBeInTheDocument();

            // Incorrect answer submits to backend evaluator, shows constructive feedback, and does NOT complete or sync
            const postMessageSpy = vi.spyOn(window, "postMessage");
            const practiseButtons = screen.getAllByRole("button", { name: /^Practise now$/i });
            await user.click(practiseButtons[0]);
            await user.click(screen.getByLabelText("forEach"));
            await user.click(screen.getByRole("button", { name: /Submit answer/i }));
            await waitFor(() =>
                expect(evaluateMock).toHaveBeenCalledWith(
                    "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                    "t-mc",
                    expect.objectContaining({ submittedAnswer: "forEach", source: "dashboard" })
                )
            );
            expect(
                await screen.findByText(/Not quite\. Review which method returns a new transformed array\./i)
            ).toBeInTheDocument();
            expect(postMessageSpy).not.toHaveBeenCalledWith(
                expect.objectContaining({ type: "EXTENSION_TASK_STATUS_UPDATED" }),
                window.location.origin
            );

            // Correct answer submits to backend evaluator, shows explanation + reflection, and syncs completion to extension
            await user.click(screen.getByLabelText("map"));
            await user.click(screen.getByRole("button", { name: /Submit answer/i }));
            await waitFor(() =>
                expect(evaluateMock).toHaveBeenCalledWith(
                    "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                    "t-mc",
                    expect.objectContaining({ submittedAnswer: "map", source: "dashboard" })
                )
            );
            expect(postMessageSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    source: "scrollshift-dashboard",
                    type: "EXTENSION_TASK_STATUS_UPDATED",
                    taskId: "t-mc",
                    status: "completed"
                }),
                window.location.origin
            );
            expect(screen.getByText(/Array\.prototype\.map transforms each item/i)).toBeInTheDocument();
            expect(screen.getByText(/Where could you replace a manual loop with map today\?/i)).toBeInTheDocument();

            // Uncertain AI evaluation on a free-text exercise asks user to clarify and does NOT mark completed
            const nextPractiseButtons = screen.getAllByRole("button", { name: /^Practise now$/i });
            await user.click(nextPractiseButtons[0]);
            await user.type(screen.getByLabelText(/Your answer/i), "maybe something");
            await user.click(screen.getByRole("button", { name: /Submit answer/i }));
            expect(await screen.findByText(/Please clarify your answer and try again\./i)).toBeInTheDocument();

            // Switch to Completed tab to see Logic Exercises + takeaway
            await user.click(screen.getByRole("tab", { name: /Completed \(1\)/i }));
            expect(screen.getByText(/Logic Exercises/i)).toBeInTheDocument();
            expect(screen.getByText(/Each step halves the search space\./i)).toBeInTheDocument();

            // Automatic extension handshake: detected & connected with one click (no raw ID needed)
            const connectExtBtn = await screen.findByRole("button", { name: /Connect browser extension/i });
            await user.click(connectExtBtn);
            expect(await screen.findByText(/Connected to your browser and exercises updated\./i)).toBeInTheDocument();
        } finally {
            window.removeEventListener("message", bridgeHandler);
        }
    });

    it("renders the redesigned Progress page with honest day-1 zero and unavailable states", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");
        const api = createMockApi();

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));

        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();

        // Section A: Overall Progress (6 summary cards with genuine initial values)
        const overallSection = screen.getByRole("region", { name: /Overall progress/i });
        expect(within(overallSection).getByText("Tasks completed")).toBeInTheDocument();
        expect(within(overallSection).getByText("Task completion rate")).toBeInTheDocument();
        expect(within(overallSection).getByText("0%")).toBeInTheDocument();
        expect(within(overallSection).getByText("Practice time")).toBeInTheDocument();
        expect(within(overallSection).getByText("0 min")).toBeInTheDocument();
        expect(within(overallSection).getByText("VS Code handoffs")).toBeInTheDocument();
        expect(within(overallSection).getByText("Focus Stamina Index (FSI)")).toBeInTheDocument();
        expect(within(overallSection).getByText("—")).toBeInTheDocument();
        expect(within(overallSection).getByText("Interventions")).toBeInTheDocument();

        // Section B: Learning Activity zero baseline, 4-level gridlines (0,1,2,3,4), and encouraging message
        expect(screen.getByRole("heading", { name: /Learning activity/i })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Last 7 days" })).toHaveAttribute("aria-pressed", "true");
        expect(screen.getByRole("button", { name: "Last 30 days" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "All time" })).toBeInTheDocument();
        const activityChart = screen.getByRole("img", { name: /Learning activity chart/i });
        const gridlines = activityChart.querySelectorAll("line");
        expect(gridlines).toHaveLength(5);
        const yLabels = Array.from(activityChart.querySelectorAll("text"))
            .slice(0, 5)
            .map((el) => el.textContent);
        expect(yLabels).toEqual(["0", "1", "2", "3", "4"]);
        expect(screen.getByText(/Your progress will take shape as you practise\./i)).toBeInTheDocument();

        // Section C: Behavioural Improvement honest unavailable states
        expect(screen.getByRole("heading", { name: /Behavioural improvement/i })).toBeInTheDocument();
        expect(screen.getByText(/Unavailable until focus session time is recorded\./i)).toBeInTheDocument();
        expect(screen.getByText(/No interventions recorded yet\./i)).toBeInTheDocument();

        // Section D: Practice Breakdown with all 7 exercise types & weekday baseline
        expect(screen.getByRole("heading", { name: /Practice breakdown/i })).toBeInTheDocument();
        expect(screen.getByText("Concept & Syntax Recall")).toBeInTheDocument();
        expect(screen.getByText("Multiple-Choice Quiz")).toBeInTheDocument();
        expect(screen.getByText("Code Reading")).toBeInTheDocument();
        expect(screen.getByText("Output Prediction")).toBeInTheDocument();
        expect(screen.getByText("Fill-in-the-Blank")).toBeInTheDocument();
        expect(screen.getByText("Bug Fixing")).toBeInTheDocument();
        expect(screen.getByText("Logic Exercises")).toBeInTheDocument();
        expect(screen.getByText(/Weekday patterns will appear as you complete exercises\./i)).toBeInTheDocument();
        expect(
            screen.getByText(
                /Your practice patterns will emerge as you complete exercises\. Your most practised exercise types and preferred learning days will appear here\./i
            )
        ).toBeInTheDocument();

        // Never exposes raw IANA timezone strings
        expect(screen.queryByText(/Asia\/Kuala_Lumpur/i)).not.toBeInTheDocument();
    });

    it("supports time range switching and renders populated Progress trends, denominators, and practice breakdowns", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const buildPopulatedAnalytics = (range = "7d") => ({
            userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
            hasData: true,
            range,
            timezone: "Asia/Kuala_Lumpur",
            focusStaminaIndex: 112.5,
            taskCompletionRate: 75,
            workspaceLaunchRate: 50,
            averageResponseLatencyMs: 1950,
            interventions: { total: 5, completed: 3, dismissed: 1, skipped: 1, completedExercises: 3 },
            tasks: { available: 4, consumed: 0, completed: 6, dismissed: 2, total: 12 },
            engagement: {
                sessionCount: 4,
                t1DistractionMin: 20,
                t2EducationalMin: 25,
                t3WorkspaceMin: 15,
                workspaceLaunchSessions: 2
            },
            dailyProgress: [{ day: "2026-12-23", total: 3, completed: 3, dismissed: 0 }],
            recentEvents: [],
            overall: {
                tasksCompleted: 6,
                attemptedTasks: 8,
                taskCompletionRate: 75,
                practiceTimeMin: 40,
                workspaceLaunches: 2,
                workspaceLaunchEligible: 5,
                focusStaminaIndex: 112.5,
                interventions: 5,
                interventionsCompleted: 3,
                workspaceLaunchRate: 50,
                sessionCount: 4
            },
            period: {
                range,
                granularity: range === "all" ? "week" : "day",
                startDate: range === "all" ? "2026-11-02" : "2026-12-17",
                endDate: "2026-12-23",
                tasksCompleted: range === "7d" ? 3 : range === "30d" ? 5 : 6,
                practiceTimeMin: range === "7d" ? 25 : 40,
                interventions: 5,
                interventionsCompleted: 3,
                sessionCount: 4,
                workspaceLaunches: 2,
                focusStaminaIndex: 112.5,
                workspaceLaunchRate: 50,
                hasPracticeTime: true
            },
            activitySeries:
                range === "all"
                    ? [
                          { key: "2026-11-02", label: "Nov 2", startDate: "2026-11-02", endDate: "2026-11-08", tasksCompleted: 1, practiceTimeMin: 15, interventions: 1, interventionsCompleted: 1 },
                          { key: "2026-12-21", label: "Dec 21", startDate: "2026-12-21", endDate: "2026-12-23", tasksCompleted: 5, practiceTimeMin: 25, interventions: 4, interventionsCompleted: 2 }
                      ]
                    : [
                          { key: "2026-12-17", label: "Thu", startDate: "2026-12-17", endDate: "2026-12-17", tasksCompleted: 0, practiceTimeMin: 0, interventions: 0, interventionsCompleted: 0 },
                          { key: "2026-12-18", label: "Fri", startDate: "2026-12-18", endDate: "2026-12-18", tasksCompleted: 1, practiceTimeMin: 10, interventions: 1, interventionsCompleted: 1 },
                          { key: "2026-12-19", label: "Sat", startDate: "2026-12-19", endDate: "2026-12-19", tasksCompleted: 0, practiceTimeMin: 0, interventions: 0, interventionsCompleted: 0 },
                          { key: "2026-12-20", label: "Sun", startDate: "2026-12-20", endDate: "2026-12-20", tasksCompleted: 0, practiceTimeMin: 0, interventions: 0, interventionsCompleted: 0 },
                          { key: "2026-12-21", label: "Mon", startDate: "2026-12-21", endDate: "2026-12-21", tasksCompleted: 1, practiceTimeMin: 5, interventions: 1, interventionsCompleted: 1 },
                          { key: "2026-12-22", label: "Tue", startDate: "2026-12-22", endDate: "2026-12-22", tasksCompleted: 0, practiceTimeMin: 0, interventions: 1, interventionsCompleted: 0 },
                          { key: "2026-12-23", label: "Wed", startDate: "2026-12-23", endDate: "2026-12-23", tasksCompleted: 1, practiceTimeMin: 10, interventions: 2, interventionsCompleted: 1 }
                      ],
            behaviouralTrend: [
                { key: "2026-12-18", label: "Fri", startDate: "2026-12-18", endDate: "2026-12-18", sessionCount: 2, focusStaminaIndex: 95, workspaceLaunchRate: 50, workspaceLaunches: 1, t1DistractionMin: 12, t2EducationalMin: 10, t3WorkspaceMin: 5 },
                { key: "2026-12-23", label: "Wed", startDate: "2026-12-23", endDate: "2026-12-23", sessionCount: 2, focusStaminaIndex: 130, workspaceLaunchRate: 50, workspaceLaunches: 1, t1DistractionMin: 8, t2EducationalMin: 15, t3WorkspaceMin: 10 }
            ],
            taskTypeBreakdown: [
                { taskType: "concept_recall", count: 1, sharePct: 17 },
                { taskType: "multiple_choice", count: 1, sharePct: 17 },
                { taskType: "code_reading", count: 3, sharePct: 50 },
                { taskType: "output_prediction", count: 0, sharePct: 0 },
                { taskType: "fill_in_blank", count: 0, sharePct: 0 },
                { taskType: "bug_fix", count: 1, sharePct: 17 },
                { taskType: "logic_exercise", count: 0, sharePct: 0 }
            ],
            weekdayBreakdown: [
                { weekdayIndex: 1, label: "Monday", shortLabel: "Mon", count: 1 },
                { weekdayIndex: 2, label: "Tuesday", shortLabel: "Tue", count: 0 },
                { weekdayIndex: 3, label: "Wednesday", shortLabel: "Wed", count: 4 },
                { weekdayIndex: 4, label: "Thursday", shortLabel: "Thu", count: 0 },
                { weekdayIndex: 5, label: "Friday", shortLabel: "Fri", count: 1 },
                { weekdayIndex: 6, label: "Saturday", shortLabel: "Sat", count: 0 },
                { weekdayIndex: 0, label: "Sunday", shortLabel: "Sun", count: 0 }
            ]
        });

        const getAnalyticsMock = vi.fn(async (_userId, opts = {}) =>
            buildPopulatedAnalytics(opts?.range || "7d")
        );
        const api = createMockApi({ getAnalytics: getAnalyticsMock });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));

        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();

        // Overall cards show exact populated values & explicit completion denominator
        const overallSection = screen.getByRole("region", { name: /Overall progress/i });
        expect(within(overallSection).getByText("6")).toBeInTheDocument();
        expect(within(overallSection).getByText("75%")).toBeInTheDocument();
        expect(within(overallSection).getByText("6 of 8 attempted exercises")).toBeInTheDocument();
        expect(within(overallSection).getByText("40 min")).toBeInTheDocument();
        expect(within(overallSection).getByText("112.5")).toBeInTheDocument();

        // Behavioural Improvement shows historical FSI & WLR trends and explicit WLR/intervention denominators
        expect(screen.getByRole("img", { name: /Focus Stamina Index trend across 2 recorded periods/i })).toBeInTheDocument();
        expect(screen.getByRole("img", { name: /Workspace Launch Rate trend across 2 recorded periods/i })).toBeInTheDocument();
        expect(screen.getByText(/VS Code was opened from the post-task screen after 2 of 5 completed interventions\./i)).toBeInTheDocument();
        expect(screen.getByText("3 / 5")).toBeInTheDocument();

        // Practice breakdown summary reflects top task type and peak weekday
        expect(screen.getByText(/Most of your completed practice so far has been Code Reading \(3 exercises\)\./i)).toBeInTheDocument();
        expect(screen.getByText(/Wednesday has been your most active practice day\./i)).toBeInTheDocument();

        // Switch time ranges: Last 30 days -> All time
        await user.click(screen.getByRole("button", { name: "Last 30 days" }));
        await waitFor(() =>
            expect(getAnalyticsMock).toHaveBeenCalledWith(
                "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                { range: "30d", timezone: "Asia/Kuala_Lumpur" }
            )
        );
        expect(screen.getByRole("button", { name: "Last 30 days" })).toHaveAttribute("aria-pressed", "true");

        await user.click(screen.getByRole("button", { name: "All time" }));
        await waitFor(() =>
            expect(getAnalyticsMock).toHaveBeenCalledWith(
                "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                { range: "all", timezone: "Asia/Kuala_Lumpur" }
            )
        );
        expect(await screen.findByText(/Completed micro-tasks per week · All time/i)).toBeInTheDocument();
    });

    it("distinguishes 4 dashboard practice completions from 1 extension intervention on Progress", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const api = createMockApi({
            getAnalytics: vi.fn(async () => ({
                hasData: true,
                range: "7d",
                timezone: "Asia/Kuala_Lumpur",
                focusStaminaIndex: null,
                taskCompletionRate: 100,
                workspaceLaunchRate: null,
                interventions: { total: 1, completedExercises: 1 },
                tasks: { available: 0, consumed: 0, completed: 5, dismissed: 0, total: 5 },
                overall: {
                    tasksCompleted: 5,
                    attemptedTasks: 5,
                    taskCompletionRate: 100,
                    practiceTimeMin: 0,
                    workspaceLaunches: 0,
                    focusStaminaIndex: null,
                    interventions: 1,
                    interventionsCompleted: 1,
                    dashboardPracticeCompleted: 4,
                    workspaceLaunchRate: null,
                    sessionCount: 0
                },
                period: {
                    range: "7d",
                    granularity: "day",
                    tasksCompleted: 5,
                    practiceTimeMin: 0,
                    interventions: 1,
                    interventionsCompleted: 1,
                    dashboardPracticeCompleted: 4,
                    hasPracticeTime: false
                },
                activitySeries: [],
                behaviouralTrend: [],
                taskTypeBreakdown: [],
                weekdayBreakdown: []
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));

        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();

        const overallSection = screen.getByRole("region", { name: /Overall progress/i });
        expect(within(overallSection).getByText("5")).toBeInTheDocument();
        expect(within(overallSection).getByText("4 practice · 1 intervention")).toBeInTheDocument();
        expect(within(overallSection).getByText("5 of 5 attempted exercises")).toBeInTheDocument();
        expect(within(overallSection).getByText("1")).toBeInTheDocument();

        expect(screen.getByText("1 / 1")).toBeInTheDocument();
        expect(
            screen.getByText(/ScrollShift stepped in 1 time on distracting feeds, and 1 resulted in a completed exercise\./i)
        ).toBeInTheDocument();
    });

    it("surfaces extension VS Code handoff attempts in Overview and Progress without fabricating session time", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const api = createMockApi({
            getAnalytics: vi.fn(async () => ({
                hasData: true,
                range: "7d",
                timezone: "Asia/Kuala_Lumpur",
                focusStaminaIndex: null,
                taskCompletionRate: 100,
                workspaceLaunchRate: null,
                interventions: { total: 1, completedExercises: 1 },
                tasks: { available: 0, consumed: 0, completed: 1, dismissed: 0, total: 1 },
                workspaceHandoffs: {
                    totalAttempts: 2,
                    apparentlyOpened: 1,
                    returnedToBrowser: 0,
                    outcomeUnknown: 1,
                    failed: 0,
                    initiatedOnly: 0
                },
                overall: {
                    tasksCompleted: 1,
                    attemptedTasks: 1,
                    taskCompletionRate: 100,
                    practiceTimeMin: 0,
                    workspaceLaunches: 0,
                    focusStaminaIndex: null,
                    interventions: 1,
                    interventionsCompleted: 1,
                    dashboardPracticeCompleted: 0,
                    workspaceLaunchRate: null,
                    sessionCount: 0
                },
                period: {
                    range: "7d",
                    granularity: "day",
                    tasksCompleted: 1,
                    practiceTimeMin: 0,
                    interventions: 1,
                    interventionsCompleted: 1,
                    dashboardPracticeCompleted: 0,
                    hasPracticeTime: false
                },
                activitySeries: [],
                behaviouralTrend: [],
                taskTypeBreakdown: [],
                weekdayBreakdown: []
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();
        expect(screen.getByText("VS Code handoffs")).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));

        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();
        expect(screen.getByText("VS Code handoffs")).toBeInTheDocument();
        expect(
            screen.getByText(/1 of 2 VS Code handoff attempts opened externally \(focus session time not yet recorded\)\./i)
        ).toBeInTheDocument();
    });

    it("polls Practice data when generateTasks returns already_in_progress until new-domain tasks appear", async () => {
        let statusCalls = 0;

        const dsaTask = {
            task_id: "dsa-1",
            target_domain: "Data Structures & Algorithms",
            skill_tier: "Week_1_Recall_beginner",
            task_type: "concept_recall",
            prompt: "What is the time complexity of binary search?",
            estimated_duration_sec: 15,
            status: "available"
        };

        const api = createMockApi({
            getTaskStatus: vi.fn(async () => {
                statusCalls += 1;
                const ready = statusCalls >= 3;
                return {
                    generationActive: true,
                    counts: { available: ready ? 1 : 0, completed: 0, dismissed: 0 },
                    upcomingLearningWindows: 2,
                    replenishmentInProgress: !ready,
                    shapingWeek: 1,
                    recentTasks: ready ? [dsaTask] : []
                };
            }),
            getTaskHistory: vi.fn(async () => ({
                tasks: statusCalls >= 2 ? [dsaTask] : []
            })),
            generateTasks: vi.fn(async () => ({
                status: "already_in_progress",
                generatedCount: 0,
                tasks: []
            }))
        });

        render(<TaskStatusPanel api={api} user={{ userId: "u1", targetDomain: "Data Structures & Algorithms" }} refreshSignal={0} />);

        expect(await screen.findByText("What is the time complexity of binary search?", {}, { timeout: 5000 })).toBeInTheDocument();
        expect(screen.getByText("Your next exercises are ready.")).toBeInTheDocument();
    }, 10000);

    it("displays the backend progression stage week and matching description on the Practice page and syncs it to Profile", async () => {
        const user = userEvent.setup();
        const userId = "cf2399a8-dc31-4a89-acc9-fe2091d8df47";
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const api = createMockApi({
            getMyProfile: vi.fn(async () => ({
                user: {
                    userId,
                    email: "sam@example.com",
                    displayName: "Sam Example",
                    targetDomain: "JavaScript",
                    skillLevel: "intermediate",
                    learningObjective: "Master async patterns and closures",
                    preferredTaskTypes: ["multiple_choice", "code_reading"],
                    preferredTaskDurationSec: 30,
                    wakeUpTime: "08:00",
                    timezone: "Asia/Kuala_Lumpur",
                    currentShapingWeek: 1,
                    onboardingCompleted: true
                }
            })),
            getTaskStatus: vi.fn(async () => ({
                userId,
                geminiConfigured: true,
                geminiModel: "gemini-3.5-flash-lite",
                generationActive: true,
                shapingWeek: 4,
                shapingWeekLabel: "Productive Workspace Transition",
                shapingWeekProfile: {
                    week: 4,
                    label: "Productive Workspace Transition"
                },
                counts: { available: 4, consumed: 0, completed: 10, dismissed: 0, total: 14 },
                maxAvailableBuffer: 12,
                upcomingLearningWindows: 2,
                lastGenerationAt: "2026-12-22T12:00:00.000Z",
                lastGenerationError: null,
                recentTasks: []
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Practice" }));

        expect(await screen.findByRole("heading", { name: /^Your practice$/i })).toBeInTheDocument();
        expect(screen.getByText("Progression stage")).toBeInTheDocument();
        expect(screen.getByText("Week 4")).toBeInTheDocument();
        expect(screen.getByText("Productive Workspace Transition")).toBeInTheDocument();

        // Also verify Profile reflects the synced Week 4 progression stage
        await user.click(screen.getByRole("button", { name: /Open profile menu/i }));
        await user.click(screen.getByRole("menuitem", { name: /Profile/i }));
        expect(await screen.findByText(/Week 4 · Current/i)).toBeInTheDocument();
    });

    it("falls back to the week-specific description rather than Week 1 if shapingWeekLabel is omitted", async () => {
        const api = createMockApi({
            getTaskStatus: vi.fn(async () => ({
                userId: "u-week-3",
                generationActive: true,
                counts: { available: 2, completed: 5, dismissed: 0 },
                upcomingLearningWindows: 1,
                shapingWeek: 3,
                recentTasks: []
            })),
            getTaskHistory: vi.fn(async () => ({ tasks: [] }))
        });

        render(
            <TaskStatusPanel
                api={api}
                user={{ userId: "u-week-3", currentShapingWeek: 3 }}
                refreshSignal={0}
            />
        );

        expect(await screen.findByText("Week 3")).toBeInTheDocument();
        expect(screen.getByText("Stronger Intentionality")).toBeInTheDocument();
        expect(screen.queryByText("Low-Friction Introduction")).not.toBeInTheDocument();
    });

    it("displays consistent distinct focus session counts between Overall FSI and Behavioural Improvement cards", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_auth_token", "mock-dashboard-jwt-token");

        const api = createMockApi({
            getAnalytics: vi.fn(async () => ({
                hasData: true,
                range: "7d",
                focusStaminaIndex: 81,
                taskCompletionRate: 100,
                workspaceLaunchRate: 50,
                overall: {
                    tasksCompleted: 2,
                    attemptedTasks: 2,
                    taskCompletionRate: 100,
                    practiceTimeMin: 6,
                    workspaceLaunches: 1,
                    focusStaminaIndex: 81,
                    interventions: 1,
                    interventionsCompleted: 1,
                    dashboardPracticeCompleted: 1,
                    workspaceLaunchRate: 50,
                    sessionCount: 2
                },
                engagement: {
                    sessionCount: 2,
                    t1DistractionMin: 5,
                    t2EducationalMin: 3,
                    t3WorkspaceMin: 3,
                    workspaceLaunchSessions: 1
                },
                interventions: { total: 1, completed: 1, completedExercises: 1, dismissed: 0 },
                behaviouralTrend: [
                    {
                        key: "2026-12-23",
                        label: "Wed",
                        startDate: "2026-12-23",
                        endDate: "2026-12-23",
                        sessionCount: 2,
                        focusStaminaIndex: 81,
                        workspaceLaunchRate: 50,
                        workspaceLaunches: 1,
                        t1DistractionMin: 5,
                        t2EducationalMin: 3,
                        t3WorkspaceMin: 3
                    }
                ],
                activitySeries: [
                    {
                        key: "2026-12-23",
                        label: "Wed",
                        startDate: "2026-12-23",
                        endDate: "2026-12-23",
                        tasksCompleted: 2,
                        practiceTimeMin: 6,
                        interventions: 1,
                        interventionsCompleted: 1
                    }
                ],
                taskTypeBreakdown: [],
                weekdayBreakdown: []
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByRole("heading", { name: /Your learning, at a glance\./i })).toBeInTheDocument();

        const desktopNav = screen.getByRole("navigation", { name: /Primary navigation/i });
        await user.click(within(desktopNav).getByRole("button", { name: "Progress" }));

        expect(await screen.findByRole("heading", { name: /^Your progress$/i })).toBeInTheDocument();
        expect(screen.getByText("Across 2 focus sessions")).toBeInTheDocument();
        expect(
            screen.getByText(
                /2 focus sessions recorded so far\. Historical trend will appear once sessions span multiple days\./i
            )
        ).toBeInTheDocument();
    });
});
