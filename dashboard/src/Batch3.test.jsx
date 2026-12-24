import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OnboardingView } from "./components/OnboardingView.jsx";
import { ProfileView } from "./components/ProfileView.jsx";

const user = {
    userId: "u1",
    email: "tester@example.com",
    targetDomain: "JavaScript",
    skillLevel: "beginner",
    learningObjective: "Practise the basics",
    preferredTaskTypes: ["concept_recall"],
    preferredTaskDurationSec: 45,
    currentShapingWeek: 1
};

describe("HIGH-22 dashboard fixes", () => {
    it("saves Automatic task duration", async () => {
        const api = { updateMyProfile: vi.fn().mockResolvedValue({ user }) };
        render(<ProfileView api={api} user={user} onUserUpdated={() => {}} />);
        await userEvent.selectOptions(screen.getByDisplayValue("45 seconds"), "auto");
        await userEvent.click(screen.getByRole("button", { name: /save/i }));
        expect(api.updateMyProfile.mock.calls[0][1].preferredTaskDurationSec).toBe("auto");
    });

    it("offers to use a different account while finishing signup", async () => {
        const onSwitchAccount = vi.fn();
        render(<OnboardingView api={{}} initialUser={user} onSwitchAccount={onSwitchAccount} onAuthenticated={() => {}} />);
        await userEvent.click(screen.getByRole("button", { name: "Use a different account" }));
        expect(onSwitchAccount).toHaveBeenCalledOnce();
        expect(screen.queryByDisplayValue(user.email)).toBeNull();
    });

    it("does not draw the activity label in the colour of its own background", () => {
        const source = readFileSync("src/components/CalendarSection.jsx", "utf8");
        expect(source).toMatch(/text-forest-100">\s*\{activity\.label\}/);
    });
});
