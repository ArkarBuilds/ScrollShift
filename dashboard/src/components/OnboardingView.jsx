import React, { useState } from "react";
import {
    PROGRAMMING_DOMAINS,
    SKILL_LEVELS,
    TASK_TYPE_OPTIONS
} from "../constants/options.js";
import { detectBrowserTimeZone } from "../utils/timezone.js";
import { BrandPanel } from "./onboarding/BrandPanel.jsx";
import { StepProgress } from "./onboarding/StepProgress.jsx";
import { ConsentDisclosure } from "./ConsentNotice.jsx";
import { CONSENT_VERSION } from "../constants/consent.js";
import { createGoogleChallenge } from "../utils/googleBinding.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

const INPUT_BASE_CLASS =
    "w-full rounded-lg border bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors duration-150 motion-reduce:transition-none focus:outline-none focus:ring-0";
const INPUT_NORMAL_CLASS =
    "border-slate-300 hover:border-slate-400 focus:border-forest-500 focus:bg-forest-50/40";
const SELECT_NORMAL_CLASS =
    "border-slate-300 hover:border-slate-400 focus:border-forest-500 focus:bg-white";
const INPUT_ERROR_CLASS =
    "border-red-500 focus:border-red-600";

function GoogleIcon() {
    return (
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" aria-hidden="true">
            <path
                fill="#4285F4"
                d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3h3.88c2.27-2.09 3.54-5.17 3.54-8.87Z"
            />
            <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.09A12 12 0 0 0 12 24Z"
            />
            <path
                fill="#FBBC05"
                d="M5.28 14.29a7.2 7.2 0 0 1 0-4.58V6.62H1.29a12 12 0 0 0 0 10.76l3.99-3.09Z"
            />
            <path
                fill="#EA4335"
                d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.62l3.99 3.09c.95-2.85 3.6-4.96 6.72-4.96Z"
            />
        </svg>
    );
}

export function OnboardingView({
    api,
    onAuthenticated,
    initialUser = null,
    pendingGoogleLink = null,
    authNotice = "",
    onPendingUser = null,
    onClearPendingGoogleLink = null,
    onSwitchAccount = null
}) {
    const [registeredUser, setRegisteredUser] = useState(initialUser);
    const [view, setView] = useState("signup"); // "signup" | "login"
    const [step, setStep] = useState(initialUser ? 2 : 1); // 1 | 2 | 3

    // Step 1 & Login — Account details
    const [email, setEmail] = useState(initialUser?.email || "");
    const [password, setPassword] = useState("");
    const [displayName, setDisplayName] = useState(initialUser?.displayName || "");
    const [linkPassword, setLinkPassword] = useState("");

    // Step 2 — Technical learning goals
    const [targetDomain, setTargetDomain] = useState(initialUser?.targetDomain || "JavaScript");
    const [customDomain, setCustomDomain] = useState("");
    const [skillLevel, setSkillLevel] = useState(initialUser?.skillLevel || "beginner");
    const [learningObjective, setLearningObjective] = useState(initialUser?.learningObjective || "");

    // Step 3 — Preferred micro-task types
    const [preferredTaskTypes, setPreferredTaskTypes] = useState(
        initialUser?.preferredTaskTypes?.length
            ? initialUser.preferredTaskTypes
            : ["concept_recall", "code_reading"]
    );

    const [agreed, setAgreed] = useState(false);

    // Validation & submission state
    const [fieldErrors, setFieldErrors] = useState({});
    const [formError, setFormError] = useState(authNotice || "");
    const [submitting, setSubmitting] = useState(false);
    const [googleLoading, setGoogleLoading] = useState(false);

    React.useEffect(() => {
        if (initialUser && initialUser.userId !== registeredUser?.userId) {
            setRegisteredUser(initialUser);
            setEmail(initialUser.email || "");
            setDisplayName(initialUser.displayName || "");
            setView("signup");
            setStep(2);
        }
    }, [initialUser, registeredUser?.userId]);

    React.useEffect(() => {
        if (authNotice) {
            setFormError(authNotice);
        }
    }, [authNotice]);

    const clearFieldError = (field) => {
        setFieldErrors((prev) => {
            if (!prev[field]) return prev;
            const next = { ...prev };
            delete next[field];
            return next;
        });
    };

    const validateStep1 = () => {
        const errors = {};
        const trimmedEmail = email.trim();
        const trimmedName = displayName.trim();

        if (!trimmedEmail) {
            errors.email = "Enter your email address to continue.";
        } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
            errors.email = "Enter a valid email address.";
        }

        if (!password) {
            errors.password = "Create a password to secure your account.";
        } else if (password.length < MIN_PASSWORD_LENGTH) {
            errors.password = `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
        } else if (password.length > 128) {
            errors.password = "Password must be 128 characters or fewer.";
        }

        if (trimmedName.length > 120) {
            errors.displayName = "Display name must be 120 characters or fewer.";
        }

        if (!agreed) {
            errors.consent = "Accept the privacy notice and research consent to create an account.";
        }

        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const validateStep2 = () => {
        const errors = {};
        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();
        const trimmedObjective = learningObjective.trim();

        if (targetDomain === "Other" && !resolvedDomain) {
            errors.customDomain = "Enter your target programming domain.";
        } else if (resolvedDomain.length > 100) {
            errors.customDomain = "Programming domain must be 100 characters or fewer.";
        }

        if (!SKILL_LEVELS.some((level) => level.value === skillLevel)) {
            errors.skillLevel = "Choose your current skill level.";
        }

        if (!trimmedObjective) {
            errors.learningObjective = "Describe your technical learning objective.";
        } else if (trimmedObjective.length < 3) {
            errors.learningObjective = "Enter at least 3 characters for your objective.";
        } else if (trimmedObjective.length > 500) {
            errors.learningObjective = "Learning objective must be 500 characters or fewer.";
        }

        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const validateStep3 = () => {
        const errors = {};
        if (preferredTaskTypes.length === 0) {
            errors.preferredTaskTypes = "Select at least one micro-task type to continue.";
        }
        setFieldErrors(errors);
        return Object.keys(errors).length === 0;
    };

    const handleStep1Continue = async (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep1()) {
            return;
        }

        setSubmitting(true);
        try {
            const detectedTimeZone = detectBrowserTimeZone();
            const res = await api.registerUser({
                email: email.trim(),
                password,
                displayName: displayName.trim() || undefined,
                timezone: detectedTimeZone,
                consentVersion: CONSENT_VERSION
            });
            setRegisteredUser(res.user);
            if (typeof onPendingUser === "function") {
                onPendingUser(res.user, res.authToken);
            }
            setStep(2);
        } catch (err) {
            if (err?.status === 409 || err?.code === "EMAIL_ALREADY_EXISTS") {
                setFieldErrors({
                    email: "This email is already associated with an account. Please log in instead."
                });
            } else {
                setFormError(err?.message || "Could not create your account. Please try again.");
            }
        } finally {
            setSubmitting(false);
        }
    };

    const handleContinueWithGoogle = async () => {
        setFormError("");
        setFieldErrors({});
        setGoogleLoading(true);
        try {
            const returnTo =
                typeof window !== "undefined"
                    ? `${window.location.origin}${window.location.pathname}`
                    : undefined;
            const res = await api.getGoogleSignInUrl(returnTo, await createGoogleChallenge());
            if (res?.authorizationUrl && typeof window !== "undefined") {
                window.location.assign(res.authorizationUrl);
                return;
            }
            setFormError("Could not start Google Sign-In. Please try again.");
        } catch (err) {
            setFormError(
                err?.message || "Google Sign-In is not available right now. Please try again."
            );
        } finally {
            setGoogleLoading(false);
        }
    };

    const handleConfirmGoogleLink = async (event) => {
        event.preventDefault();
        setFormError("");
        if (!linkPassword) {
            setFieldErrors({
                linkPassword: "Enter your existing ScrollShift password to verify ownership."
            });
            return;
        }

        setFieldErrors({});
        setSubmitting(true);
        try {
            const res = await api.confirmGoogleAccountLink({
                linkToken: pendingGoogleLink.linkToken,
                password: linkPassword
            });
            setLinkPassword("");
            if (res?.user?.onboardingCompleted) {
                onAuthenticated(res.user, {
                    authToken: res.authToken,
                    welcomeMessage:
                        "Account ownership verified. Your Google account is now linked."
                });
            } else if (res?.user) {
                setRegisteredUser(res.user);
                if (typeof onPendingUser === "function") {
                    onPendingUser(res.user, res.authToken);
                }
                setView("signup");
                setStep(2);
            }
        } catch (err) {
            setFormError(
                err?.message || "Could not verify password. Please try again."
            );
        } finally {
            setSubmitting(false);
        }
    };

    const handleStep2Continue = (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep2()) {
            return;
        }
        setStep(3);
    };

    const handleBack = () => {
        setFieldErrors({});
        setFormError("");
        if (step === 2 && registeredUser) {
            setRegisteredUser(null);
            setPassword("");
            setEmail("");
            if (typeof onSwitchAccount === "function") {
                onSwitchAccount();
            }
            setStep(1);
            return;
        }
        setStep((current) => Math.max(1, current - 1));
    };

    const toggleTaskType = (value) => {
        clearFieldError("preferredTaskTypes");
        setPreferredTaskTypes((prev) =>
            prev.includes(value)
                ? prev.filter((item) => item !== value)
                : [...prev, value]
        );
    };

    const handleCompleteSetup = async (event) => {
        event.preventDefault();
        setFormError("");
        if (!validateStep3()) {
            return;
        }

        setSubmitting(true);

        const resolvedDomain =
            targetDomain === "Other" ? customDomain.trim() : targetDomain.trim();
        const detectedTimeZone = detectBrowserTimeZone();

        try {
            let completedUser;
            let completedAuthToken;
            if (registeredUser?.userId) {
                const res = await api.updateMyProfile(registeredUser.userId, {
                    displayName: displayName.trim() || undefined,
                    targetDomain: resolvedDomain,
                    skillLevel,
                    learningObjective: learningObjective.trim(),
                    preferredTaskTypes,
                    timezone: detectedTimeZone,
                    onboardingCompleted: true
                });
                completedUser = res.user;
            } else {
                const res = await api.onboardUser({
                    email: email.trim(),
                    password: password || undefined,
                    displayName: displayName.trim() || undefined,
                    targetDomain: resolvedDomain,
                    skillLevel,
                    learningObjective: learningObjective.trim(),
                    preferredTaskTypes,
                    currentShapingWeek: 1,
                    timezone: detectedTimeZone
                });
                completedUser = res.user;
                completedAuthToken = res.authToken;
            }

            onAuthenticated(completedUser, {
                authToken: completedAuthToken,
                welcomeMessage: completedUser?.googleLinked
                    ? "Setup complete. Your learning profile and Google Calendar are ready."
                    : "Setup complete. Your learning profile is saved — connect Google Calendar below to calculate your learning windows."
            });
        } catch (err) {
            setFormError(err.message || "Could not complete onboarding. Please try again.");
        } finally {
            setSubmitting(false);
        }
    };

    const handleLoginSubmit = async (event) => {
        event.preventDefault();
        setFormError("");

        const errors = {};
        const trimmedEmail = email.trim();
        if (!trimmedEmail) {
            errors.email = "Enter the email address for your profile.";
        } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
            errors.email = "Enter a valid email address.";
        }
        if (!password) {
            errors.password = "Enter your password.";
        }

        if (Object.keys(errors).length > 0) {
            setFieldErrors(errors);
            return;
        }

        setFieldErrors({});
        setSubmitting(true);

        try {
            const res = await api.loginUser({
                email: trimmedEmail,
                password
            });
            if (res?.user?.onboardingCompleted) {
                onAuthenticated(res.user, { authToken: res.authToken });
            } else if (res?.user) {
                setRegisteredUser(res.user);
                if (typeof onPendingUser === "function") {
                    onPendingUser(res.user, res.authToken);
                }
                setView("signup");
                setStep(2);
            }
        } catch (err) {
            setFormError(err.message || "Invalid email or password.");
        } finally {
            setSubmitting(false);
        }
    };

    const switchToLogin = () => {
        setView("login");
        setPassword("");
        setFieldErrors({});
        setFormError("");
    };

    const switchToSignup = () => {
        setView("signup");
        setStep(1);
        setPassword("");
        setFieldErrors({});
        setFormError("");
    };

    // Ownership verification screen when Google Sign-In matches an existing email/password account
    if (pendingGoogleLink) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <div className="w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-sm p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <main className="flex flex-col justify-center px-6 py-8 sm:px-10 sm:py-12">
                        <div className="w-full max-w-sm mx-auto">
                            <p className="flex items-center justify-center gap-2.5 text-2xl font-semibold tracking-tight text-forest-600">
<img src="/scrollshift-logo.png" alt="" aria-hidden="true" className="h-9 w-9 rounded-lg" />
                                ScrollShift
                            </p>

                            <h1 className="mt-6 text-xl sm:text-[20px] font-semibold tracking-tight text-slate-900">
                                Verify account ownership
                            </h1>
                            <p className="mt-2 text-sm leading-relaxed text-slate-600">
                                An account already exists for{" "}
                                <span className="font-medium text-slate-900">
                                    {pendingGoogleLink.email}
                                </span>
                                . Enter your ScrollShift password once to link your Google account
                                and Calendar.
                            </p>

                            {formError && (
                                <div
                                    role="alert"
                                    className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                                >
                                    {formError}
                                </div>
                            )}

                            <form
                                onSubmit={handleConfirmGoogleLink}
                                noValidate
                                className="mt-6 space-y-5"
                            >
                                <div>
                                    <label
                                        htmlFor="link-password"
                                        className="block text-sm font-medium text-slate-800 mb-1.5"
                                    >
                                        ScrollShift Password
                                    </label>
                                    <input
                                        id="link-password"
                                        type="password"
                                        autoComplete="current-password"
                                        value={linkPassword}
                                        onChange={(e) => {
                                            setLinkPassword(e.target.value);
                                            clearFieldError("linkPassword");
                                        }}
                                        aria-invalid={Boolean(fieldErrors.linkPassword)}
                                        aria-describedby={
                                            fieldErrors.linkPassword
                                                ? "link-password-error"
                                                : undefined
                                        }
                                        placeholder="Enter your existing password"
                                        className={`${INPUT_BASE_CLASS} ${
                                            fieldErrors.linkPassword
                                                ? INPUT_ERROR_CLASS
                                                : INPUT_NORMAL_CLASS
                                        }`}
                                    />
                                    {fieldErrors.linkPassword && (
                                        <p
                                            id="link-password-error"
                                            role="alert"
                                            className="mt-1.5 text-xs text-red-600"
                                        >
                                            {fieldErrors.linkPassword}
                                        </p>
                                    )}
                                </div>

                                <div className="space-y-2.5">
                                    <button
                                        type="submit"
                                        disabled={submitting}
                                        className="w-full rounded-lg bg-forest-800 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed"
                                    >
                                        {submitting ? "Verifying..." : "Verify & link account"}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={submitting}
                                        onClick={() => {
                                            setLinkPassword("");
                                            setFormError("");
                                            setFieldErrors({});
                                            if (typeof onClearPendingGoogleLink === "function") {
                                                onClearPendingGoogleLink();
                                            }
                                        }}
                                        className="w-full rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50 disabled:opacity-50"
                                    >
                                        Cancel
                                    </button>
                                </div>
                            </form>
                        </div>
                    </main>

                    <BrandPanel />
                </div>
            </div>
        );
    }

    // Returning-user login screen
    if (view === "login") {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <div className="w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-sm p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <main className="flex flex-col justify-center px-6 py-8 sm:px-10 sm:py-12">
                        <div className="w-full max-w-sm mx-auto">
                        <p className="flex items-center justify-center gap-2.5 text-2xl font-semibold tracking-tight text-forest-600">
<img src="/scrollshift-logo.png" alt="" aria-hidden="true" className="h-9 w-9 rounded-lg" />
                            ScrollShift
                        </p>

                        <h1 className="mt-6 text-xl sm:text-[20px] font-semibold tracking-tight text-slate-900">
                            Welcome back!
                        </h1>
                        <p className="mt-2 text-sm leading-relaxed text-slate-600">
                            Sign in with your email and password, or continue with Google
                        </p>

                        {formError && (
                            <div
                                role="alert"
                                className="mt-6 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                            >
                                {formError}
                            </div>
                        )}

                        <form onSubmit={handleLoginSubmit} noValidate className="mt-6 space-y-4">
                            <div>
                                <label
                                    htmlFor="login-email"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Email Address
                                </label>
                                <input
                                    id="login-email"
                                    type="email"
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => {
                                        setEmail(e.target.value);
                                        clearFieldError("email");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.email)}
                                    aria-describedby={
                                        fieldErrors.email ? "login-email-error" : undefined
                                    }
                                    placeholder="you@example.com"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.email ? INPUT_ERROR_CLASS : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.email && (
                                    <p
                                        id="login-email-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.email}
                                    </p>
                                )}
                            </div>

                            <div>
                                <label
                                    htmlFor="login-password"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Password
                                </label>
                                <input
                                    id="login-password"
                                    type="password"
                                    autoComplete="current-password"
                                    value={password}
                                    onChange={(e) => {
                                        setPassword(e.target.value);
                                        clearFieldError("password");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.password)}
                                    aria-describedby={
                                        fieldErrors.password ? "login-password-error" : undefined
                                    }
                                    placeholder="Enter your password"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.password
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.password && (
                                    <p
                                        id="login-password-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.password}
                                    </p>
                                )}
                            </div>

                            <button
                                type="submit"
                                disabled={submitting || googleLoading}
                                className="w-full rounded-lg bg-forest-800 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Signing in..." : "Log in"}
                            </button>
                        </form>

                        <div className="my-5 flex items-center gap-3">
                            <div className="h-px flex-1 bg-slate-200" />
                            <span className="text-xs font-medium text-slate-400">or</span>
                            <div className="h-px flex-1 bg-slate-200" />
                        </div>

                        <button
                            type="button"
                            onClick={handleContinueWithGoogle}
                            disabled={submitting || googleLoading}
                            className="w-full inline-flex items-center justify-center gap-2.5 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <GoogleIcon />
                            <span>{googleLoading ? "Connecting to Google..." : "Continue with Google"}</span>
                        </button>

                        <p className="mt-6 text-center text-sm text-slate-600">
                            New to ScrollShift?{" "}
                            <button
                                type="button"
                                onClick={switchToSignup}
                                className="font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4"
                            >
                                Create an account
                            </button>
                            .
                        </p>
                        </div>
                    </main>

                    <BrandPanel />
                </div>
            </div>
        );
    }

    // STEP 1 — Account creation (centered floating two-panel card)
    if (step === 1) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <div className="w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-sm p-3 grid grid-cols-1 lg:grid-cols-2 gap-3">
                    <main className="flex flex-col justify-center px-6 py-8 sm:px-10 sm:py-12">
                        <div className="w-full max-w-sm mx-auto">
                        <p className="flex items-center justify-center gap-2.5 text-2xl font-semibold tracking-tight text-forest-600">
<img src="/scrollshift-logo.png" alt="" aria-hidden="true" className="h-9 w-9 rounded-lg" />
                            ScrollShift
                        </p>

                        <div className="mt-6">
                            <StepProgress step={1} totalSteps={3} />
                        </div>

                        <h1 className="mt-6 text-xl sm:text-[20px] font-semibold tracking-tight text-slate-900">
                            Create your account
                        </h1>

                        {formError && (
                            <div
                                role="alert"
                                className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                            >
                                {formError}
                            </div>
                        )}

                        <form onSubmit={handleStep1Continue} noValidate className="mt-6 space-y-4">
                            <div>
                                <label
                                    htmlFor="signup-email"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Email Address
                                </label>
                                <input
                                    id="signup-email"
                                    type="email"
                                    autoComplete="email"
                                    value={email}
                                    onChange={(e) => {
                                        setEmail(e.target.value);
                                        clearFieldError("email");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.email)}
                                    aria-describedby={
                                        fieldErrors.email ? "signup-email-error" : undefined
                                    }
                                    placeholder="you@gmail.com"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.email ? INPUT_ERROR_CLASS : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.email && (
                                    <p
                                        id="signup-email-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.email}
                                    </p>
                                )}
                            </div>

                            <div>
                                <label
                                    htmlFor="signup-password"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Password
                                </label>
                                <input
                                    id="signup-password"
                                    type="password"
                                    autoComplete="new-password"
                                    value={password}
                                    onChange={(e) => {
                                        setPassword(e.target.value);
                                        clearFieldError("password");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.password)}
                                    aria-describedby={
                                        fieldErrors.password ? "signup-password-error" : undefined
                                    }
                                    placeholder="At least 8 characters"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.password
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.password && (
                                    <p
                                        id="signup-password-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.password}
                                    </p>
                                )}
                            </div>

                            <div>
                                <div className="flex items-center justify-between mb-1.5">
                                    <label
                                        htmlFor="signup-name"
                                        className="block text-sm font-medium text-slate-800"
                                    >
                                        Display Name
                                    </label>
                                    <span className="text-xs text-slate-400">Optional</span>
                                </div>
                                <input
                                    id="signup-name"
                                    type="text"
                                    autoComplete="name"
                                    value={displayName}
                                    onChange={(e) => {
                                        setDisplayName(e.target.value);
                                        clearFieldError("displayName");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.displayName)}
                                    aria-describedby={
                                        fieldErrors.displayName ? "signup-name-error" : undefined
                                    }
                                    placeholder="e.g. Peter Parker"
                                    className={`${INPUT_BASE_CLASS} ${
                                        fieldErrors.displayName
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.displayName && (
                                    <p
                                        id="signup-name-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.displayName}
                                    </p>
                                )}
                            </div>

                            <ConsentDisclosure
                                checked={agreed}
                                onChange={(value) => {
                                    setAgreed(value);
                                    clearFieldError("consent");
                                }}
                                error={fieldErrors.consent}
                            />

                            <button
                                type="submit"
                                disabled={submitting || googleLoading}
                                className="w-full rounded-lg bg-forest-800 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-900 active:bg-forest-1000 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Creating account..." : "Continue"}
                            </button>
                        </form>

                        <div className="my-5 flex items-center gap-3">
                            <div className="h-px flex-1 bg-slate-200" />
                            <span className="text-xs font-medium text-slate-400">or</span>
                            <div className="h-px flex-1 bg-slate-200" />
                        </div>

                        <button
                            type="button"
                            onClick={handleContinueWithGoogle}
                            disabled={submitting || googleLoading}
                            className="w-full inline-flex items-center justify-center gap-2.5 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50 hover:border-slate-400 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <GoogleIcon />
                            <span>{googleLoading ? "Connecting to Google..." : "Continue with Google"}</span>
                        </button>

                        <p className="mt-6 text-center text-sm text-slate-600">
                            Already a user?{" "}
                            <button
                                type="button"
                                onClick={switchToLogin}
                                className="font-medium text-forest-600 hover:text-forest-700 hover:underline underline-offset-4"
                            >
                                Log in
                            </button>
                            .
                        </p>
                        </div>
                    </main>

                    <BrandPanel />
                </div>
            </div>
        );
    }

    // STEP 2 — Technical learning goals
    if (step === 2) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
                <main className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-sm px-6 py-8 sm:px-10 sm:py-10">
                    <StepProgress step={2} totalSteps={3} />

                    <h1 className="mt-6 text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900">
                        What are your technical goals?
                    </h1>

                    <form onSubmit={handleStep2Continue} noValidate className="mt-7 space-y-6">
                            <div>
                                <label
                                    htmlFor="goal-domain"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Target Programming Domain
                                </label>
                                <select
                                    id="goal-domain"
                                    value={targetDomain}
                                    onChange={(e) => {
                                        setTargetDomain(e.target.value);
                                        clearFieldError("customDomain");
                                    }}
                                    className={`${INPUT_BASE_CLASS} ${SELECT_NORMAL_CLASS}`}
                                >
                                    {PROGRAMMING_DOMAINS.map((domain) => (
                                        <option key={domain} value={domain}>
                                            {domain}
                                        </option>
                                    ))}
                                    <option value="Other">Other</option>
                                </select>

                                {targetDomain === "Other" && (
                                    <div className="mt-3">
                                        <label
                                            htmlFor="goal-custom-domain"
                                            className="sr-only"
                                        >
                                            Custom Programming Domain
                                        </label>
                                        <input
                                            id="goal-custom-domain"
                                            type="text"
                                            value={customDomain}
                                            onChange={(e) => {
                                                setCustomDomain(e.target.value);
                                                clearFieldError("customDomain");
                                            }}
                                            aria-invalid={Boolean(fieldErrors.customDomain)}
                                            aria-describedby={
                                                fieldErrors.customDomain
                                                    ? "goal-custom-domain-error"
                                                    : undefined
                                            }
                                            placeholder="Enter your programming domain"
                                            className={`${INPUT_BASE_CLASS} ${
                                                fieldErrors.customDomain
                                                    ? INPUT_ERROR_CLASS
                                                    : INPUT_NORMAL_CLASS
                                            }`}
                                        />
                                        {fieldErrors.customDomain && (
                                            <p
                                                id="goal-custom-domain-error"
                                                role="alert"
                                                className="mt-1.5 text-xs text-red-600"
                                            >
                                                {fieldErrors.customDomain}
                                            </p>
                                        )}
                                    </div>
                                )}
                            </div>

                            <fieldset>
                                <legend className="block text-sm font-medium text-slate-800 mb-2">
                                    Current Skill Level
                                </legend>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                    {SKILL_LEVELS.map((level) => {
                                        const isSelected = skillLevel === level.value;
                                        return (
                                            <label
                                                key={level.value}
                                                className={`flex items-center gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm font-medium cursor-pointer transition-colors duration-150 focus-within:ring-2 focus-within:ring-forest-500/25 ${
                                                    isSelected
                                                        ? "border-forest-500 bg-forest-50/70 text-slate-900"
                                                        : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50/70"
                                                }`}
                                            >
                                                <input
                                                    type="radio"
                                                    name="skillLevel"
                                                    value={level.value}
                                                    checked={isSelected}
                                                    onChange={() => {
                                                        setSkillLevel(level.value);
                                                        clearFieldError("skillLevel");
                                                    }}
                                                    className="sr-only"
                                                />
                                                <span
                                                    aria-hidden="true"
                                                    className={`h-4 w-4 rounded-full border flex items-center justify-center shrink-0 ${
                                                        isSelected
                                                            ? "border-forest-500 bg-forest-500"
                                                            : "border-slate-300 bg-white"
                                                    }`}
                                                >
                                                    {isSelected && (
                                                        <span className="h-1.5 w-1.5 rounded-full bg-white" />
                                                    )}
                                                </span>
                                                <span>{level.label}</span>
                                            </label>
                                        );
                                    })}
                                </div>
                                {fieldErrors.skillLevel && (
                                    <p role="alert" className="mt-1.5 text-xs text-red-600">
                                        {fieldErrors.skillLevel}
                                    </p>
                                )}
                            </fieldset>

                            <div>
                                <label
                                    htmlFor="goal-objective"
                                    className="block text-sm font-medium text-slate-800 mb-1.5"
                                >
                                    Technical Learning Objective
                                </label>
                                <textarea
                                    id="goal-objective"
                                    rows={3}
                                    value={learningObjective}
                                    onChange={(e) => {
                                        setLearningObjective(e.target.value);
                                        clearFieldError("learningObjective");
                                    }}
                                    aria-invalid={Boolean(fieldErrors.learningObjective)}
                                    aria-describedby={
                                        fieldErrors.learningObjective
                                            ? "goal-objective-error"
                                            : "goal-objective-help"
                                    }
                                    placeholder="e.g. Master async/await, closures, and array methods in JavaScript"
                                    className={`${INPUT_BASE_CLASS} resize-y ${
                                        fieldErrors.learningObjective
                                            ? INPUT_ERROR_CLASS
                                            : INPUT_NORMAL_CLASS
                                    }`}
                                />
                                {fieldErrors.learningObjective ? (
                                    <p
                                        id="goal-objective-error"
                                        role="alert"
                                        className="mt-1.5 text-xs text-red-600"
                                    >
                                        {fieldErrors.learningObjective}
                                    </p>
                                ) : (
                                    <p
                                        id="goal-objective-help"
                                        className="mt-1.5 text-xs text-slate-500"
                                    >
                                        Describe what you want to achieve so micro-tasks match your
                                        goals.
                                    </p>
                                )}
                            </div>

                            <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-4">
                                <button
                                    type="button"
                                    onClick={handleBack}
                                    className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50"
                                >
                                    {registeredUser ? "Use a different account" : "Back"}
                                </button>
                                <button
                                    type="submit"
                                    className="rounded-lg bg-forest-500 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-600 active:bg-forest-700"
                                >
                                    Continue
                                </button>
                            </div>
                        </form>
                </main>
            </div>
        );
    }

    // STEP 3 — Preferred micro-task types
    return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 sm:p-8">
            <main className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-sm px-6 py-8 sm:px-10 sm:py-10">
                <StepProgress step={3} totalSteps={3} />

                <h1 className="mt-6 text-2xl sm:text-[28px] font-semibold tracking-tight text-slate-900 leading-snug">
                    What type of micro-tasks would you like us to show for your technical goals?
                </h1>
                <p className="mt-2 text-sm text-slate-600">
                    Choose the types of exercises you&apos;d like to practise.
                </p>

                    {formError && (
                        <div
                            role="alert"
                            className="mt-5 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700"
                        >
                            {formError}
                        </div>
                    )}

                    <form onSubmit={handleCompleteSetup} noValidate className="mt-7">
                        <fieldset>
                            <legend className="sr-only">Preferred micro-task types</legend>
                            <div className="space-y-2.5">
                                {TASK_TYPE_OPTIONS.map((option) => {
                                    const isSelected = preferredTaskTypes.includes(option.value);
                                    return (
                                        <label
                                            key={option.value}
                                            className={`flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors duration-150 focus-within:ring-2 focus-within:ring-forest-500/25 ${
                                                isSelected
                                                    ? "border-forest-500 bg-forest-50/70"
                                                    : "border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70"
                                            }`}
                                        >
                                            <input
                                                type="checkbox"
                                                checked={isSelected}
                                                onChange={() => toggleTaskType(option.value)}
                                                className="sr-only"
                                            />
                                            <span
                                                aria-hidden="true"
                                                className={`mt-0.5 h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors duration-150 ${
                                                    isSelected
                                                        ? "border-forest-500 bg-forest-500 text-white"
                                                        : "border-slate-300 bg-white"
                                                }`}
                                            >
                                                {isSelected && (
                                                    <svg
                                                        viewBox="0 0 12 12"
                                                        className="h-3 w-3"
                                                        fill="none"
                                                        stroke="currentColor"
                                                        strokeWidth="2"
                                                        strokeLinecap="round"
                                                        strokeLinejoin="round"
                                                    >
                                                        <path d="M2.5 6.2 4.8 8.5 9.5 3.5" />
                                                    </svg>
                                                )}
                                            </span>
                                            <div className="min-w-0">
                                                <span className="block text-sm font-medium text-slate-900">
                                                    {option.label}
                                                </span>
                                                {option.description && (
                                                    <span className="block text-xs text-slate-500 mt-0.5">
                                                        {option.description}
                                                    </span>
                                                )}
                                            </div>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>

                        {fieldErrors.preferredTaskTypes && (
                            <p role="alert" className="mt-3 text-xs text-red-600">
                                {fieldErrors.preferredTaskTypes}
                            </p>
                        )}

                        <div className="mt-8 pt-4 border-t border-slate-100 flex items-center justify-between gap-4">
                            <button
                                type="button"
                                onClick={handleBack}
                                disabled={submitting}
                                className="rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                Back
                            </button>
                            <button
                                type="submit"
                                disabled={submitting}
                                className="rounded-lg bg-forest-500 px-5 py-2.5 text-sm font-medium text-white transition-colors duration-150 hover:bg-forest-600 active:bg-forest-700 disabled:opacity-50 disabled:cursor-not-allowed"
                            >
                                {submitting ? "Completing setup..." : "Complete Setup"}
                            </button>
                        </div>
                    </form>
            </main>
        </div>
    );
}
