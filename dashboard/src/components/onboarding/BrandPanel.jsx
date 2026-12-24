import React from "react";

export function BrandPanel() {
    return (
        <aside
            aria-label="About ScrollShift"
            className="relative overflow-hidden rounded-xl bg-forest-800 text-white px-8 py-10 sm:px-10 sm:py-12 flex flex-col items-center justify-center"
        >
            <svg
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 h-full w-full opacity-40 mix-blend-overlay"
            >
                <filter id="scrollshift-brand-grain">
                    <feTurbulence
                        type="fractalNoise"
                        baseFrequency="0.85"    
                        numOctaves="4"
                        stitchTiles="stitch"
                    />
                    <feColorMatrix type="saturate" values="0" />
                </filter>
                <rect width="100%" height="100%" filter="url(#scrollshift-brand-grain)" />
            </svg>

            <div className="relative z-10 w-full max-w-sm mx-auto flex flex-col items-start text-left">
                <div className="inline-flex items-center gap-2.5">
                    <span
                        aria-hidden="true"
                        className="h-2.5 w-2.5 rounded-sm bg-forest-200"
                    />
                </div>

                <div
                    aria-hidden="true"
                    className="mt-7 mb-5 h-px w-10 bg-forest-200/40"
                />

                <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight leading-tight text-white">
                    Shift distractions into meaningful coding practice.
                </h2>

                <p className="mt-4 text-sm sm:text-base leading-relaxed text-forest-100/90">
                    Turn moments of distraction into small, goal-aligned technical learning
                    opportunities.
                </p>
            </div>
        </aside>
    );
}
