# ScrollShift Visual Design System

> **Overarching Philosophy:** *"Quiet by default. Clear when needed. Predictable always."*

This document defines the visual language, layout rules, and interaction patterns for the ScrollShift web dashboard. Its goal is to make ScrollShift feel like a **polished, minimalistic productivity application**—calm, disciplined, and effortless to scan—rather than a generic AI-generated dashboard.

---

## 1. Design Philosophy & Research Foundations

ScrollShift helps developers and computer science students turn mindless scrolling into focused technical practice. Visual noise, competing accents, and unnecessary containers work directly against that goal. Every screen should lower cognitive load and make the user's next action obvious.

This design system adapts established usability research to ScrollShift's own visual identity:

- **Nielsen Norman Group (NN/g)** — *Progressive disclosure, minimizing cognitive load, clear visual hierarchy, form usability, and recognition rather than recall.* Complex workflows are revealed only when needed, with familiar controls and clear scannable labels.
  - Progressive Disclosure: https://www.nngroup.com/articles/progressive-disclosure/
  - Minimizing Cognitive Load: https://www.nngroup.com/articles/minimize-cognitive-load/
  - Website Forms Usability: https://www.nngroup.com/articles/web-form-design/
  - Visual Hierarchy in UX: https://www.nngroup.com/articles/visual-hierarchy-ux-definition/
- **Apple Human Interface Guidelines (HIG)** — *Clarity, deference, consistency, clear feedback, and accessibility.* Controls behave predictably, typography carries structure, and system states (loading, validation, confirmation) appear cleanly in place.
  - Apple HIG Foundations & Layout: https://developer.apple.com/design/human-interface-guidelines/layout
  - Apple HIG Typography: https://developer.apple.com/design/human-interface-guidelines/typography
  - Apple HIG Accessibility: https://developer.apple.com/design/human-interface-guidelines/accessibility
- **Material Design 3** — *Restrained type scales, 4px/8px spacing grids, consistent navigation hierarchy, and accessible contrast and touch targets.*
  - Material Design Typography: https://m3.material.io/styles/typography/overview
  - Material Design Color & Contrast: https://m3.material.io/styles/color/the-color-system/key-colors-tones
  - Material Design Layout & Spacing: https://m3.material.io/foundations/layout/understanding-layout/overview

### Core Principles
1. **Quiet by default.** Neutrals (`white`, `slate`) carry ~90% of the interface. Colour, borders, and containers appear only when they clarify structure or meaning.
2. **Clear when needed.** Active states, primary actions, errors, and selected items stand out immediately without visual shouting.
3. **Predictable always.** Conventional HTML controls, consistent button placement, and honest feedback prevent users from guessing how the UI works.
4. **Progressive disclosure.** Show only the fields relevant to the current step or task; handle safe defaults (like timezone and Week 1 start) behind the scenes.

---

## 2. Colour Palette & Colour Restraint

Neutral colours dominate ScrollShift. **Forest Green** is used selectively so it retains its signal value—never as generic decoration across headers, cards, or inactive UI.

### Colour Restraint Rules
- **Neutral-first surfaces:** Page backdrops use `bg-slate-50`; primary work areas use `bg-white`; structural dividers use `border-slate-200`.
- **Reserve Forest Green exclusively for:**
  - The **one primary action** per view or section (`Continue`, `Complete Setup`, `Sync 7-Day Schedule`, `Save Learning Goals`).
  - **Active navigation** and **step progress** indicators.
  - **Meaningful selection states** (selected micro-task types, checked skill levels, `Unallocated` learning windows).
  - **Positive completion feedback** (`forest-50` confirmation banners and completed progress bars).
- **Never** tint large neutral panels, secondary buttons, inactive badges, or decorative icons green.

### Brand Accent (Forest)
| Token | Hex | Intended Use |
| :--- | :--- | :--- |
| `forest-50` | `#f1faf3` | Subtle tint for selected options, learning windows, and success banners |
| `forest-100` | `#d7f0df` | Subtle border for positive banners and learning window blocks |
| `forest-200` | `#b3e0c2` | Restrained divider or mark on dark `forest-800` brand surfaces |
| `forest-500` | `#278653` | Active step bars, selected checkboxes/radios, primary CTA accent |
| `forest-600` | `#1f6f44` | Primary button default/hover fill, active tab underline, accessible links on white |
| `forest-700` | `#195a37` | Primary button hover/pressed state |
| `forest-800` | `#1c3b2a` | Onboarding right brand panel surface; high-contrast text on `forest-50` |
| `forest-900` | `#12281c` | Deepest brand tone (reserved for high-contrast dark surface details) |

### Neutrals (Slate)
| Role | Token | Usage |
| :--- | :--- | :--- |
| Primary Canvas | `bg-white` | Main content panels, forms, and inputs |
| Page Backdrop | `bg-slate-50` | Quiet canvas behind floating onboarding boxes and dashboard layout |
| Subtle Surface | `bg-slate-100` | Busy (`Allocated`) calendar blocks, chart tracks, inactive status tags |
| Primary Ink | `text-slate-900` | Page titles, headings, primary values, and entered input text |
| Secondary Ink | `text-slate-600` | Supporting descriptions, inactive tabs, secondary actions |
| Muted Ink | `text-slate-500` | Helper text, timestamps, step counts, metadata |
| Placeholder Ink | `placeholder:text-slate-400` | Input placeholders only (never used in place of labels) |
| Structural Divider | `border-slate-200` | Hairline section dividers and subtle container edges |
| Input Border | `border-slate-300` | Default thin border for interactive form controls |

### Semantic Status Colours
- **Error:** `text-red-700` on `bg-red-50` with `border-red-200` for banners; `border-red-500` and `text-red-600` for inline field errors.
- **Success:** `text-forest-800` on `bg-forest-50` with `border-forest-100`.
- **Warning / Needs Setup:** `text-amber-800` on `bg-amber-50` with `border-amber-200`.

---

## 3. Typography Scale & Hierarchy

ScrollShift uses the native system sans-serif stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif`) for instant rendering, crisp legibility, and zero visual distraction.

Stick strictly to this fixed scale across every page. **Do not invent ad-hoc font sizes or extra weights** in individual dashboard components.

| Role | Class | Size / Line Height | Weight | Usage |
| :--- | :--- | :--- | :--- | :--- |
| **Brand Display** | `text-2xl sm:text-3xl leading-tight tracking-tight` | 24–30px / 1.2 | `600` (Semibold) | Onboarding right-hand brand panel headline only |
| **Page / View Title (H1)** | `text-2xl sm:text-[28px] leading-snug tracking-tight` | 24–28px / 1.3 | `600` (Semibold) | Main title of an onboarding step or dashboard page |
| **Section Heading (H2)** | `text-lg leading-snug` | 18px / 1.4 | `600` (Semibold) | Top-level section headings inside dashboard tabs |
| **Subsection Heading (H3)** | `text-sm leading-5` | 14px / 1.4 | `600` (Semibold) | Sub-group headings (e.g., *Accessible Calendars*, *Daily Progress*) |
| **KPI Metric Value** | `text-2xl leading-tight tabular-nums` | 24px / 1.2 | `600` (Semibold) | Primary numeric summaries in analytics/task status |
| **Body / Supporting Copy** | `text-sm leading-relaxed` | 14px / 1.6 | `400` (Regular) | Descriptions, empty-state explanations (`text-slate-600`) |
| **Field Label & Button** | `text-sm leading-5` | 14px / 1.4 | `500` (Medium) | Form labels (`text-slate-800`) and button text |
| **Meta / Helper / Caption** | `text-xs leading-4` | 12px / 1.4 | `400`–`500` | Step indicators, helper hints, timestamps, chart labels (`text-slate-500`) |

**Typography Rules:**
- Use at most **two weights** in a component (`400`/`500` for body/labels, `600` for headings/metrics).
- Keep line length to `45–65ch` (`max-w-lg` or `max-w-xl`) for readable descriptions.
- Apply `tabular-nums` to times, durations, counts, and percentages so numbers never jitter or misalign.
- Avoid decorative ALL-CAPS eyebrow labels unless genuinely needed to separate a top-level header.

---

## 4. Spacing System

All spacing uses a **4px base grid** (Tailwind's default spacing scale). Prefer generous whitespace over extra borders to separate groups.

| Context | Token | Pixels |
| :--- | :--- | :--- |
| Label to input | `mb-1.5` | 6px |
| Input to inline helper or error | `mt-1.5` | 6px |
| Between related form fields | `space-y-5` | 20px |
| Progress bar to step heading | `mt-6` | 24px |
| Heading block to form or content body | `mt-7` / `mt-8` | 28–32px |
| Between major dashboard sections | `space-y-8` | 32px |
| Form body to footer action row | `mt-8 pt-4` | 32px / 16px |
| Compact container padding (mobile / desktop) | `px-6 py-8 sm:px-10 sm:py-10` | 24–40px |

---

## 5. Form Input Styles & Interaction States

Inputs must look calm at rest and communicate state cleanly through crisp 1px borders—**no drop shadows and no blurred glow rings**.

- **Layout:** Stack onboarding and configuration fields vertically in a single column whenever possible for effortless top-to-bottom scanning.
- **Dimensions:** Full-width (`w-full`), comfortable minimum height (`px-3.5 py-2.5`, ~42–44px), `rounded-lg`, `bg-white text-sm text-slate-900 placeholder:text-slate-400`.
- **Labels:** Always visible directly above the control (`<label htmlFor>`). Never use placeholder text as a substitute for a label.

### Input State Matrix
| State | Visual Styling | Notes |
| :--- | :--- | :--- |
| **Default** | `border border-slate-300 bg-white` | Thin light-grey border at rest |
| **Hover** | `hover:border-slate-400` | Subtle neutral darkening to signal interactivity |
| **Mouse Focus** | `focus:border-forest-600 focus:outline-none` | Clean subtle green border with **no glowing shadow or ring** |
| **Keyboard Focus** | `focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-forest-600` | Restrained, high-contrast keyboard indicator without blur/glow |
| **Error** | `border-red-500 focus:border-red-600 focus-visible:outline-red-600` | Subtle red border paired with `aria-invalid="true"` and inline error text via `aria-describedby` |
| **Disabled** | `bg-slate-50 text-slate-500 border-slate-200 cursor-not-allowed` | Clearly muted and non-interactive |

---

## 6. Button Hierarchy & Interaction Predictability

Every screen should rely on familiar web conventions. Users should immediately recognise what is clickable, what will submit, and what is happening after they click.

### Button Hierarchy (One Primary CTA Per View)
| Level | Visual Style | Usage |
| :--- | :--- | :--- |
| **Primary** | `bg-forest-600 text-white hover:bg-forest-700 active:bg-forest-800 font-medium rounded-lg px-5 py-2.5 transition-colors duration-150` | Single main action (`Continue`, `Complete Setup`, `Log in`, `Sync 7-Day Schedule`) |
| **Secondary** | `bg-white text-slate-700 border border-slate-300 hover:bg-slate-50 hover:border-slate-400 font-medium rounded-lg px-4 py-2.5 transition-colors duration-150` | Supporting or backward action (`Back`, `Refresh Calendars`, `Reconnect`) |
| **Destructive (Quiet)** | `bg-white text-red-600 border border-slate-300 hover:border-red-300 hover:bg-red-50 font-medium rounded-lg px-3.5 py-2 transition-colors duration-150` | Reversible destructive actions (`Disconnect`) |
| **Tertiary / Inline Link** | `text-forest-600 hover:text-forest-700 hover:underline underline-offset-4 font-medium` | Low-emphasis navigation (`Already a user? Log in.`) |

### Consistent Component Behaviour
- **Links vs. Buttons:** Use `<button>` for actions/state changes and `<a>` for external or route navigation. Inline text links always underline on hover and use `forest-600` so they are distinct from body ink.
- **Dropdowns (`<select>`):** Use native `<select>` controls styled identically to text inputs (`border-slate-300`, `hover:border-slate-400`, `focus:border-forest-600`) so keyboard navigation, scroll-wheels, and mobile pickers work natively.
- **Checkboxes & Radio Buttons:** Always wrap in a full-width or generous `<label>` so the entire row/chip is clickable. Never rely on colour alone to indicate selection:
  - *Unselected:* `border-slate-200 bg-white hover:border-slate-300` + empty neutral circle/box.
  - *Selected:* `border-forest-500 bg-forest-50/70` + filled `forest-500` dot or checkmark icon.
- **Multi-step Navigation:** Always place **Back** on the left and **Continue / Complete Setup** on the right. Preserve all entered values when navigating backwards.
- **Loading States:** Keep button dimensions stable (no sudden width collapse), lower opacity (`disabled:opacity-50 disabled:cursor-not-allowed`), and replace the label with a clear present-participle verb (`Checking...`, `Syncing...`, `Completing setup...`).
- **Success Messages:** Render calm, inline confirmation (`bg-forest-50 border border-forest-100 text-forest-800`) directly near the action that triggered it, and clear stale messages when the user edits or starts a new action.
- **Error Messages:** Validate inline on submit (or blur after invalid attempt), place field errors directly under the offending input (`text-xs text-red-600`), and place server/network errors in a single `role="alert"` banner above the form or action area with plain recovery guidance.

---

## 7. Borders, Radii & Shadows

- **Borders over Shadows:** Structure comes primarily from whitespace, alignment, and `1px` borders (`border-slate-200` for containers, `border-slate-300` for controls).
- **Border Radius:**
  - Inputs, buttons, selectable rows, and schedule items: `rounded-lg` (`8px`).
  - Floating auth/onboarding shells and major grouped cards: `rounded-2xl` (`16px`) or `rounded-xl` (`12px`).
  - Progress bars and status pills: `rounded-full`.
- **Shadows:** Flat by default (`shadow-none`). Use `shadow-sm` **only** on centered floating onboarding/login containers sitting on `bg-slate-50`. Never apply heavy shadows or coloured glows to inputs, buttons, or dashboard cards.

---

## 8. Layout Principles (Whitespace Over Excessive Cards)

**Do not force every dashboard section into a separate rounded card.** Over-carding creates "box fatigue" and makes a simple productivity tool feel heavy.

- **Use open layout by default:** Inside the main dashboard, organize subsections using generous vertical spacing (`space-y-8`), clear headings (`H2`/`H3`), and quiet `1px` horizontal dividers (`border-t border-slate-200`) rather than wrapping every heading, list, and metric group in nested boxes.
- **Use bordered containers only with genuine functional purpose:**
  - Floating centered onboarding/login shells (`max-w-4xl` split card on Step 1/Login; `max-w-xl` card on Steps 2–3) to focus attention on a finite setup flow.
  - Scrollable/selectable lists (e.g., Accessible Calendars list) where a subtle `border-slate-200 rounded-lg` boundary defines the interactive group.
  - Individual data summaries (e.g., 4-up KPI strip or day columns in a 7-day grid) where crisp boundaries help users compare cells quickly.
- **Never nest cards inside cards** unless one is an interactive list or code block that strictly needs visual containment.

---

## 9. Dashboard Design Guidelines

These rules govern future dashboard refinements so every tab shares one cohesive visual language.

### 9.1 Navigation Hierarchy
- **Student-Centred Product Principle:** The backend handles system complexity; the frontend makes the student's learning journey feel effortless. Keep system jargon out of primary navigation.
- **Single-Row Top Bar (Desktop) & Two-Row Responsive Bar (Mobile):**
  - **Left:** `ScrollShift` wordmark (returns to **Overview**) paired directly with the four horizontal primary destinations: **Overview**, **Schedule**, **Practice**, and **Progress**.
  - **Right:** Circular profile avatar displaying the student's initials (`bg-forest-800 text-white`). Clicking opens a compact dropdown containing the student's name/email, **Profile** (where personal details, technical learning goals, and read-only four-week progression live), and **Log out**.
- **Active Navigation State:**
  - *Active tab:* `border-b-2 border-forest-600 text-slate-900 font-medium`.
  - *Inactive tabs:* `border-b-2 border-transparent text-slate-500 hover:text-slate-900`.
- **No Header Clutter:** Avoid oversized `"Welcome, [Name]"` page banners, status pill collections, or standalone account-switching buttons in the top bar.

### 9.2 Dashboard Content Hierarchy
- Each destination serves **one primary student job**:
  - **Overview** (default landing page): Concise heading (*"Your learning, at a glance."*), 4 key metrics (Tasks completed, Practice time, Workspace launches, Focus Stamina Index), 7-day weekly activity chart, next upcoming learning opportunity, and chronological recent practice activity.
  - **Schedule:** Calendar connection, opt-in commitments, and availability windows.
  - **Practice:** Micro-task queue and extension readiness.
  - **Progress:** Detailed behavioural analytics.
  - **Profile** (via avatar menu): Personal info, editable technical learning goals, and system-managed four-week behavioural progression (read-only).
- Never expose internal backend details (raw IANA timezone identifiers like `Asia/Kuala_Lumpur`, Gemini model internals, or manual shaping-week overrides) on the Overview or Profile pages.

### 9.3 Calendar Visualisation
- **Calendar Discovery & Selection List:** Present accessible Google Calendars as clean rows showing checkbox, calendar name, a quiet `"Primary"` tag only where `primary === true`, access role/timezone metadata, and a clear `"Counts as busy"` / `"Excluded"` state label.
- **7-Day Schedule Matrix:**
  - Group blocks chronologically by local day (`grid-cols-1 md:grid-cols-2 lg:grid-cols-3`) with explicit timezone and range metadata in the header.
  - Keep the two block types unmistakable yet calm:
    - `Allocated` (Busy commitment): neutral `bg-slate-100 border-slate-200 text-slate-700`.
    - `Unallocated` (Available learning window): quiet `bg-forest-50 border-forest-100 text-forest-800`.
  - Format all time intervals with `tabular-nums` (`08:00 – 09:15`) for clean vertical alignment.

### 9.4 Task Panels
- **Generation Status Strip:** Show active/needs-setup indicator, 4 concise metrics (*Available*, *Completed*, *Upcoming Windows*, *Shaping Week*), and quiet metadata (*Model*, *Last generated*, or inline error if present).
- **Recent Tasks List:** Keep each task item clean and scannable—one concise metadata line (`domain • type • duration` + status label), the prompt in `text-slate-900 font-medium`, and an optional compact monospace code block (`bg-slate-900 text-slate-100 rounded-lg p-3 text-xs overflow-x-auto`).
- **Extension Sync Bridge:** Keep linking lightweight (Extension ID input + secondary/dark action button + inline status feedback) separated cleanly beneath the task panel.

### 9.5 Analytics & Charts
- **Restrained KPI Grid:** Display at most 4 top-level KPIs (Focus Stamina Index, Task Completion Rate, Total Interventions, Workspace Launch Rate) with `tabular-nums` values and plain supporting counts beneath.
- **Simple, Honest Charts:** Prefer crisp horizontal progress bars (`h-2 rounded-full bg-slate-100` track with `bg-forest-500` fill) and clean time-breakdown strips (T1/T2/T3) over heavy multi-colour pie charts, gradients, or 3D effects.
- **Never fabricate data:** When a metric cannot yet be calculated (e.g., `FSI` or `WLR` with `0` sessions), display `—` with a brief factual subtitle rather than `0%` or placeholder numbers.

### 9.6 Empty States
- Render a calm dashed container (`border border-dashed border-slate-300 rounded-xl p-8 text-center`) or open centered block.
- Include only **two elements**: a short plain explanation of why no data appears yet, and the **single next step** the user can take (e.g., connecting Google Calendar, generating micro-tasks, or linking the Chrome extension).

### 9.7 Loading & Error States
- **Initial Load:** Show a single calm status line (`Loading calendar settings...`) in `text-sm text-slate-500`—avoid flashing spinners across multiple sub-panels at once.
- **Action Load:** Disable the triggering control and update its label (`Syncing...`, `Saving...`, `Generating...`) while keeping surrounding inputs intact.
- **Errors:** Always preserve the user's unsaved form values on error. Render clear, actionable error banners (`role="alert"`) and field-level error text without modal popups.

### 9.8 Responsive Layouts
- **Mobile (`< 640px`):** Single-column layout (`px-4 py-6`), full-width stacked buttons where appropriate, horizontal tab scrolling (`overflow-x-auto`) without clipping labels.
- **Tablet (`640px–1023px`):** Two-column grids for KPIs and 7-day schedule cards; centered onboarding cards with comfortable outer padding (`p-6`).
- **Desktop (`≥ 1024px`):** Centered content container (`max-w-5xl mx-auto`) for the dashboard so lines never stretch edge-to-edge on wide monitors; two-panel split (`lg:grid-cols-2`) for Step 1 and Login, with the form panel always ordered **first** in the DOM so mobile users reach the form immediately.

---

## 10. Accessibility & Motion Requirements

- **WCAG 2.1 AA Contrast (Verified):**
  - `text-slate-900` (`#0f172a`) on `#ffffff` → **17.4:1** (AAA).
  - `text-slate-600` (`#475569`) on `#ffffff` → **7.5:1** (AAA).
  - `#ffffff` on `forest-600` (`#1f6f44`) → **6.1:1** (AA+).
  - `#ffffff` on `forest-800` (`#1c3b2a`) → **12.5:1** (AAA).
  - `forest-600` (`#1f6f44`) links on `#ffffff` → **6.1:1** (AA+).
- **Visible Focus States:** Never remove browser focus outlines (`outline-none`) without providing a clear `:focus-visible` indicator (`outline-2 outline-offset-1 outline-forest-600` on buttons/links/inputs, `focus-within:outline` on custom radio/checkbox rows).
- **Keyboard Interaction:** Every interactive element must be reachable via `Tab`, activatable with `Enter` / `Space`, and built on semantic HTML (`<button>`, `<a>`, `<input>`, `<select>`, `<fieldset>`, `<legend>`).
- **Accessible Touch Targets:** Interactive buttons, form fields, tabs, and selectable rows must maintain a minimum **44px height** (`min-h-[44px]` or `py-2.5` + line-height) on touch and pointer devices.
- **Reduced Motion:** Honour `@media (prefers-reduced-motion: reduce)` (`motion-reduce:transition-none`) so state changes happen instantaneously for motion-sensitive users; never use continuous or bouncy animations.
- **Live Announcements:** Use `role="alert"` for error messages and `aria-live="polite"` for async status updates (such as sync or generation completions).

---

## 11. Do's and Don'ts

### Do
- Keep the interface **quiet by default**—let whitespace, alignment, and typography establish hierarchy.
- Use **Forest Green** strictly for primary actions, active states, and meaningful selections.
- Stack forms in clean single columns with visible labels and thin `1px` neutral borders.
- Show honest empty states and `—` placeholders when data does not exist yet.
- Maintain identical button positions (`Back` left, primary CTA right) and predictable native controls.

### Don't
- Don't wrap every section in nested rounded cards when spacing and a hairline divider are cleaner.
- Don't add glowing focus rings, heavy drop shadows, multi-colour gradients, or decorative stock art.
- Don't introduce extra font sizes, weights, or badge clusters across dashboard sections.
- Don't expose internal system settings (task duration, shaping week, raw timezone strings, wake-up time) during initial signup.
- Don't fabricate metrics or misrepresent email profile lookup as password-based authentication.
