export const PROGRAMMING_DOMAINS = [
    "JavaScript",
    "Python Programming",
    "Web Development",
    "Frontend Development",
    "Backend Development",
    "Java Programming",
    "Go Programming",
    "Data Structures & Algorithms",
    "Database Development"
];

export const SKILL_LEVELS = [
    { value: "beginner", label: "Beginner" },
    { value: "intermediate", label: "Intermediate" },
    { value: "advanced", label: "Advanced" }
];

export const TASK_TYPE_OPTIONS = [
    {
        value: "concept_recall",
        label: "Concept & Syntax Recall",
        description: "Quick recall of core syntax, methods, and concepts."
    },
    {
        value: "multiple_choice",
        label: "Multiple-Choice Quiz",
        description: "Short focused questions with four answer choices."
    },
    {
        value: "code_reading",
        label: "Code Reading",
        description: "Interpret concise code snippets and identify behaviour."
    },
    {
        value: "output_prediction",
        label: "Output Prediction",
        description: "Trace small snippets and predict exact runtime output."
    },
    {
        value: "fill_in_blank",
        label: "Fill-in-the-Blank",
        description: "Complete missing expressions or logic in a snippet."
    },
    {
        value: "bug_fix",
        label: "Bug Fixing",
        description: "Spot and correct a subtle bug in short code."
    },
    {
        value: "logic_exercise",
        label: "Logic Exercises",
        description: "Reason through compact algorithmic or logical steps."
    }
];

export const SHAPING_WEEKS = [
    { week: 1, title: "Week 1 — Low-Friction Intro", hint: "15s syntax/concept recall" },
    { week: 2, title: "Week 2 — Increased Engagement", hint: "30s code reading & prediction" },
    { week: 3, title: "Week 3 — Stronger Intentionality", hint: "45s fill-in-the-blank + reflection" },
    { week: 4, title: "Week 4 — Workspace Transition", hint: "60s bug fix / logic + VS Code focus" }
];
