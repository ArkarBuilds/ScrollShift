export const RANGE_OPTIONS = [
    { value: "7d", label: "Last 7 days" },
    { value: "30d", label: "Last 30 days" },
    { value: "all", label: "All time" }
];

export function getRangeLabel(range) {
    const match = RANGE_OPTIONS.find((option) => option.value === range);
    return match ? match.label : "Last 7 days";
}

export function formatPracticeTime(totalMin) {
    const rounded = Math.round((Number(totalMin) || 0) * 10) / 10;
    if (rounded <= 0) return "0 min";
    if (rounded >= 60) {
        const hours = Math.floor(rounded / 60);
        const mins = Math.round(rounded % 60);
        return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    }
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} min`;
}

export function formatPercent(value, { zeroFallback = false } = {}) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) {
        return zeroFallback ? "0%" : "—";
    }
    const num = Number(value);
    return `${Number.isInteger(num) ? num : num.toFixed(1)}%`;
}

export function formatScore(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) {
        return "—";
    }
    const num = Number(value);
    return Number.isInteger(num) ? String(num) : num.toFixed(1);
}
