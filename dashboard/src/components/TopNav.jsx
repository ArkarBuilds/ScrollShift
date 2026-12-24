import React, { useEffect, useRef, useState } from "react";

export const NAV_ITEMS = [
    { id: "overview", label: "Overview" },
    { id: "schedule", label: "Schedule" },
    { id: "practice", label: "Practice" },
    { id: "progress", label: "Progress" }
];

export function getUserInitials(user) {
    const name = (user?.displayName || "").trim();
    if (name) {
        const parts = name.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
            return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
        }
        return name.slice(0, 2).toUpperCase();
    }
    const email = (user?.email || "").trim();
    return email ? email[0].toUpperCase() : "U";
}

export function TopNav({ user, activeView, onNavigate, onLogout }) {
    const [menuOpen, setMenuOpen] = useState(false);
    const menuRef = useRef(null);

    useEffect(() => {
        if (!menuOpen) return undefined;

        const handlePointerDown = (event) => {
            if (menuRef.current && !menuRef.current.contains(event.target)) {
                setMenuOpen(false);
            }
        };

        const handleKeyDown = (event) => {
            if (event.key === "Escape") {
                setMenuOpen(false);
            }
        };

        document.addEventListener("mousedown", handlePointerDown);
        document.addEventListener("keydown", handleKeyDown);
        return () => {
            document.removeEventListener("mousedown", handlePointerDown);
            document.removeEventListener("keydown", handleKeyDown);
        };
    }, [menuOpen]);

    const initials = getUserInitials(user);

    const handleSelectProfile = () => {
        setMenuOpen(false);
        onNavigate("profile");
    };

    const handleSelectLogout = () => {
        setMenuOpen(false);
        onLogout();
    };

    return (
        <header className="bg-white border-b border-slate-200 sticky top-0 z-20">
            <div className="max-w-5xl mx-auto px-4 sm:px-6">
                <div className="h-16 flex items-center justify-between gap-6">
                    {/* Left: Brand + Desktop Navigation */}
                    <div className="flex items-center gap-8 min-w-0">
                        <button
                            type="button"
                            onClick={() => onNavigate("overview")}
                            className="inline-flex items-center gap-2 text-base font-semibold tracking-tight text-forest-700 hover:text-forest-800 transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 rounded shrink-0"
                        >
                            <img src="/scrollshift-logo.png" alt="" aria-hidden="true" className="h-7 w-7 rounded-md" />
                            ScrollShift
                        </button>

                        <nav
                            className="hidden md:flex items-center gap-6"
                            aria-label="Primary navigation"
                        >
                            {NAV_ITEMS.map((item) => {
                                const isActive = activeView === item.id;
                                return (
                                    <button
                                        key={item.id}
                                        type="button"
                                        onClick={() => onNavigate(item.id)}
                                        aria-current={isActive ? "page" : undefined}
                                        className={`h-16 inline-flex items-center text-sm border-b-2 whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-forest-600 ${
                                            isActive
                                                ? "border-forest-600 text-slate-900 font-medium"
                                                : "border-transparent text-slate-500 hover:text-slate-900"
                                        }`}
                                    >
                                        {item.label}
                                    </button>
                                );
                            })}
                        </nav>
                    </div>

                    {/* Right: Circular Profile Avatar + Dropdown */}
                    <div className="relative shrink-0" ref={menuRef}>
                        <button
                            type="button"
                            onClick={() => setMenuOpen((open) => !open)}
                            aria-label="Open profile menu"
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            className={`relative h-9 w-9 rounded-full flex items-center justify-center text-xs font-semibold tracking-wide transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600 ${
                                activeView === "profile" || menuOpen
                                    ? "bg-forest-700 text-white ring-2 ring-forest-600/20"
                                    : "bg-forest-800 text-white hover:bg-forest-700"
                            }`}
                        >
                            {initials}
                        </button>

                        {menuOpen && (
                            <div
                                role="menu"
                                aria-label="Profile options"
                                className="absolute right-0 top-full mt-4 w-56 rounded-xl border border-slate-200 bg-white shadow-sm py-1.5 z-30"
                            >
                                <div className="px-3.5 py-2.5 border-b border-slate-100">
                                    <p className="text-sm font-medium text-slate-900 truncate">
                                        {user.displayName || "Student"}
                                    </p>
                                    <p className="text-xs text-slate-500 truncate mt-0.5">
                                        {user.email}
                                    </p>
                                </div>

                                <div className="py-1">
                                    <button
                                        type="button"
                                        role="menuitem"
                                        onClick={handleSelectProfile}
                                        className="w-full text-left px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50 hover:text-slate-900 transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-forest-600"
                                    >
                                        Profile
                                    </button>
                                </div>

                                <div className="border-t border-slate-100 pt-1">
                                    <button
                                        type="button"
                                        role="menuitem"
                                        onClick={handleSelectLogout}
                                        className="w-full text-left px-3.5 py-2 text-sm text-slate-700 hover:bg-slate-50 hover:text-slate-900 transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-forest-600"
                                    >
                                        Log out
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                {/* Mobile horizontal navigation */}
                <nav
                    className="flex md:hidden items-center gap-5 overflow-x-auto border-t border-slate-100 -mx-4 px-4"
                    aria-label="Mobile navigation"
                >
                    {NAV_ITEMS.map((item) => {
                        const isActive = activeView === item.id;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => onNavigate(item.id)}
                                aria-current={isActive ? "page" : undefined}
                                className={`py-3 text-sm border-b-2 whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-forest-600 ${
                                    isActive
                                        ? "border-forest-600 text-slate-900 font-medium"
                                        : "border-transparent text-slate-500 hover:text-slate-900"
                                }`}
                            >
                                {item.label}
                            </button>
                        );
                    })}
                </nav>
            </div>
        </header>
    );
}
