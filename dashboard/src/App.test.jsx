import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App.jsx";

function createMockApi(overrides = {}) {
    const baseUser = {
        userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
        email: "arkar@sunway.edu.my",
        displayName: "Arkar",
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

    return {
        onboardUser: vi.fn(async (payload) => ({
            status: "created",
            user: { ...baseUser, ...payload, onboardingCompleted: true }
        })),
        lookupUserByEmail: vi.fn(async () => ({ user: baseUser })),
        getMyProfile: vi.fn(async () => ({ user: baseUser })),
        updateMyProfile: vi.fn(async (userId, payload) => ({
            status: "updated",
            user: { ...baseUser, ...payload }
        })),
        getGoogleStatus: vi.fn(async () => ({
            userId: baseUser.userId,
            connected: true,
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
                { id: "arkar@gmail.com", summary: "Arkar Kyaw", primary: true, selected: true, accessRole: "owner" },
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
                    start_time: "2026-12-23T03:15:00.000Z",
                    end_time: "2026-12-23T04:00:00.000Z",
                    buffer_applied: true
                }
            ]
        })),
        getTaskStatus: vi.fn(async () => ({
            userId: baseUser.userId,
            geminiConfigured: true,
            geminiModel: "gemini-2.5-flash",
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
        generateTasks: vi.fn(async () => ({
            status: "generated",
            generatedCount: 2,
            availableCount: 5,
            maxAvailableBuffer: 12
        })),
        getAnalytics: vi.fn(async () => ({
            userId: baseUser.userId,
            hasData: false,
            focusStaminaIndex: null,
            taskCompletionRate: null,
            workspaceLaunchRate: null,
            interventions: { total: 0 },
            tasks: { completed: 0, dismissed: 0 },
            engagement: { sessionCount: 0, t1DistractionMin: 0, t2EducationalMin: 0, t3WorkspaceMin: 0, workspaceLaunchSessions: 0 },
            dailyProgress: []
        })),
        ...overrides
    };
}

describe("ScrollShift React Dashboard", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it("completes new-user onboarding and opens the main dashboard", async () => {
        const user = userEvent.setup();
        const api = createMockApi();

        render(<App api={api} />);

        expect(await screen.findByText(/Set up your technical learning profile/i)).toBeInTheDocument();

        await user.type(screen.getByLabelText(/Email Address/i), "new@sunway.edu.my");
        await user.type(screen.getByLabelText(/Display Name/i), "New Student");
        await user.type(screen.getByLabelText(/Technical Learning Objective/i), "Learn React hooks and state");
        await user.click(screen.getByRole("button", { name: /Complete Onboarding/i }));

        await waitFor(() => expect(api.onboardUser).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/Welcome, New Student/i)).toBeInTheDocument();
        expect(localStorage.getItem("scrollshift_user_id")).toBeTruthy();
    });

    it("loads returning user, manages user-controlled calendar selection, refreshes newly created calendars, and syncs schedule", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_user_id", "cf2399a8-dc31-4a89-acc9-fe2091d8df47");
        const api = createMockApi();

        render(<App api={api} />);

        // Returning user skips onboarding
        expect(await screen.findByText(/Welcome, Arkar/i)).toBeInTheDocument();

        // Only Primary is checked initially; Classes and Holidays in Malaysia are unchecked
        const primaryCheckbox = screen.getByLabelText(/Arkar Kyaw/i);
        const classesCheckbox = screen.getByLabelText(/Classes/i);
        const holidaysCheckbox = screen.getByLabelText(/Holidays in Malaysia/i);
        expect(primaryCheckbox).toBeChecked();
        expect(classesCheckbox).not.toBeChecked();
        expect(holidaysCheckbox).not.toBeChecked();

        // User opts into Classes while leaving Holidays excluded, then saves & syncs
        await user.click(classesCheckbox);
        await user.click(screen.getByRole("button", { name: /Save Selection/i }));
        await waitFor(() =>
            expect(api.saveCalendarSelection).toHaveBeenCalledWith(
                "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                ["arkar@gmail.com", "classes@group.calendar.google.com"]
            )
        );

        await user.click(screen.getByRole("button", { name: /Sync 7-Day Schedule/i }));
        await waitFor(() => expect(api.syncSchedule).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/Synced 2 allocated block\(s\) and 4 learning window\(s\)/i)).toBeInTheDocument();

        // Newly created calendar appears unselected after clicking Refresh Calendars
        api.listCalendars.mockResolvedValueOnce({
            userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
            hasCustomSelection: true,
            selectedCalendarIds: ["arkar@gmail.com", "classes@group.calendar.google.com"],
            count: 4,
            calendars: [
                { id: "arkar@gmail.com", summary: "Arkar Kyaw", primary: true, selected: true, accessRole: "owner" },
                { id: "classes@group.calendar.google.com", summary: "Classes", primary: false, selected: true, accessRole: "owner" },
                { id: "holidays@group.v.calendar.google.com", summary: "Holidays in Malaysia", primary: false, selected: false, accessRole: "reader" },
                { id: "gym@group.calendar.google.com", summary: "Gym", primary: false, selected: false, accessRole: "owner" }
            ]
        });

        await user.click(screen.getByRole("button", { name: /Refresh Calendars/i }));
        const gymCheckbox = await screen.findByLabelText(/Gym/i);
        expect(gymCheckbox).not.toBeChecked();

        // Disconnect Google Calendar
        await user.click(screen.getByRole("button", { name: /Disconnect/i }));
        await waitFor(() => expect(api.disconnectGoogle).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/Not Connected/i)).toBeInTheDocument();
    });

    it("updates learning goals, triggers micro-task generation, and renders empty + populated analytics states", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_user_id", "cf2399a8-dc31-4a89-acc9-fe2091d8df47");
        const api = createMockApi();

        render(<App api={api} />);
        expect(await screen.findByText(/Welcome, Arkar/i)).toBeInTheDocument();

        // Tasks tab
        await user.click(screen.getByRole("button", { name: /Micro-Tasks & Extension/i }));
        expect(await screen.findByText(/What does Promise.resolve\(5\) return\?/i)).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: /Generate Micro-Tasks/i }));
        await waitFor(() => expect(api.generateTasks).toHaveBeenCalledTimes(1));

        // Learning Goals tab
        await user.click(screen.getByRole("button", { name: /Learning Goals/i }));
        const domainInput = screen.getByLabelText(/Programming Domain/i);
        await user.clear(domainInput);
        await user.type(domainInput, "Python Programming");
        await user.click(screen.getByRole("button", { name: /Save Learning Goals/i }));
        await waitFor(() => expect(api.updateMyProfile).toHaveBeenCalledTimes(1));
        expect(await screen.findByText(/Learning goals saved to PostgreSQL/i)).toBeInTheDocument();

        // Analytics tab — empty state
        await user.click(screen.getByRole("button", { name: /Analytics/i }));
        expect(await screen.findByText(/Not enough usage data yet/i)).toBeInTheDocument();
    });

    it("renders populated behavioural analytics (FSI, TCR, WLR) accurately", async () => {
        const user = userEvent.setup();
        localStorage.setItem("scrollshift_user_id", "cf2399a8-dc31-4a89-acc9-fe2091d8df47");
        const api = createMockApi({
            getAnalytics: vi.fn(async () => ({
                userId: "cf2399a8-dc31-4a89-acc9-fe2091d8df47",
                hasData: true,
                focusStaminaIndex: 116.7,
                taskCompletionRate: 80,
                workspaceLaunchRate: 50,
                averageResponseLatencyMs: 2400,
                interventions: { total: 5, completed: 4, dismissed: 1 },
                tasks: { completed: 4, dismissed: 1 },
                engagement: {
                    sessionCount: 2,
                    t1DistractionMin: 10,
                    t2EducationalMin: 10,
                    t3WorkspaceMin: 10,
                    workspaceLaunchSessions: 1
                },
                dailyProgress: [{ day: "2026-12-22", total: 5, completed: 4, dismissed: 1 }]
            }))
        });

        render(<App api={api} />);
        expect(await screen.findByText(/Welcome, Arkar/i)).toBeInTheDocument();

        await user.click(screen.getByRole("button", { name: /Analytics/i }));
        expect(await screen.findByText("116.7")).toBeInTheDocument();
        expect(screen.getByText("80%")).toBeInTheDocument();
        expect(screen.getByText("50%")).toBeInTheDocument();
        expect(screen.getByText("4/5 completed")).toBeInTheDocument();
    });
});
