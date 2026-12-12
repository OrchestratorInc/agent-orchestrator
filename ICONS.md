# ICONS.md

Specification for Orchestrator's custom editorial icon set (`frontend/src/renderer/components/icons/editorial.tsx`, wired through `app-icons.tsx`, plus custom marks in `icons.tsx`).

## Origin

A quiet, warm monoline chrome icon set fitted to Orchestrator's warm charcoal surfaces (`--sidebar: oklch(0.192 0.002 75)`), Geist Variable typography (weight 500 at 13–14px), and soft control radii (`--radius-md: 8px`, `--radius-topbar-control: 7px`).

## Rules

- **Canvas:** Geometry is authored on a `0..20` coordinate grid and cropped to `viewBox="1.5 1.5 17 17"` (`width="20"`, `height="20"`) so glyphs fill ~86% of their CSS box, matching Myna's cropped frame and Lucide's optical size.
- **Live area:** `16 × 16` (`2` units inset on all sides of the `0..20` authoring grid). Circular and diagonal tips may extend up to `0.6` units past the square keyshape for optical balance.
- **Keyshapes:**
  - Square container: `13.2–14.4` wide (`rx: 2.3–2.7`)
  - Wide container (sidebars, cards, keyboard): `14.8–15.0 × 10.8–12.8` (`rx: 2.4–2.6`)
  - Tall container (mobile, cards): `9.5 × 14.8` (`rx: 2.5`)
  - Full circle: `r = 6.8` centered at `(10, 10)`
- **Weight:** `strokeWidth="1.35"` across the cropped `17 × 17` viewBox (equivalent to `~1.55` on `20 × 20`). Single-point dots (exclamation, info, list bullets, eyes) use `strokeWidth="2.0–2.2"` on a `0.01–0.02` horizontal stub so they stay crisp at 14px.
- **Caps & joins:** `strokeLinecap="round"`, `strokeLinejoin="round"`.
- **Tones:** Monochrome `currentColor` only (`fill="none"`). No inline `<mask>`, `<clipPath>`, `<filter>`, or hardcoded hex colors.
- **Minimum gaps:** At least `1.2` viewBox units between adjacent strokes so nothing fills in at `14px` (`--size-icon-sm`).
- **Overlapping shapes:** Back silhouettes (e.g. `Artifacts`, `Copy`, `MessagesSquare`) terminate cleanly at the front silhouette's edge rather than drawing through it.

## Sizes

- Display sizes come from the four-step icon scale only: `12px` (`--size-icon-xs`), `14px` (`--size-icon-sm`, the default for rows, menus and tabs), `16px` (`--size-icon-md`, icon buttons and top bar) and `18px` (`--size-icon-lg`).
- Gaps and silhouettes are visually verified at `14px` alongside `24–26px` inspection tiles on `#1c1c1a` (dark) surfaces.

## Decisions

- **Automations (`CalendarClock`):** Uses a clockwise open orbit arc with a tangent chevron and minimal clock hands instead of a calendar+clock compound glyph, which crowds at 14px.
- **Artifacts (`Package`):** Uses two overlapping rounded cards with the back card tilted slightly counter-clockwise so the silhouette reads cleanly at 14–16px.
- **Orchestrator (`OrchestratorIcon`):** Replaces rigid 90° org-chart elbows with smooth cubic curves branching from 1 parent node (`r=1.75`) to 3 child nodes (`r=1.45`), preserving the 1-to-3 hierarchy while matching the warm monoline family.
- **Settings vs. General (`Settings` vs. `Settings2`):** Main Settings uses a 6-lobe soft rounded gear (`r_inner=4.95`, `r_outer=7.05`) for clean silhouette legibility at 14px; General Settings uses two horizontal sliders with open circular knobs.
- **Long-tail icons:** Icons outside the primary visible chrome continue to fall back to `@mynaui/icons-react` / `lucide-react` at `1.5` stroke inside `app-icons.tsx`, which matches this set's optical weight.
- **Brand marks:** Official third-party marks (GitHub, Codex, VS Code, etc.) are intentionally kept out of this set.

## Neighbors

Render any newly drawn icon beside `Search`, `Package` (Artifacts), and `PanelLeft` at `14px` and `24px` to verify optical weight and corner softness.
