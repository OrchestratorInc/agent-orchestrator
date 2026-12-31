# Orchestrator design foundations

[foundations.ts](foundations.ts) owns the Orchestrate palette for desktop and mobile, brand and status meanings, typography, spacing, radii, icons and motion. Each key is a CSS property without the leading `--`. The two colour columns are dark and light. The base scale has macOS and Interface v2 overrides. The Tailwind group includes display sizes and the line heights that distinguish `text-xs` and `text-sm` from their size-only aliases.

[palettes.ts](palettes.ts) holds the named themes and the existing Orchestrate picker swatches. Swatch hues can differ from operational colours.

Mobile reads [foundations.generated.ts](foundations.generated.ts) for its colours, status meanings, corners, title tracking, durations and easing. It keeps its own type, spacing, icon and touch sizes, and steps surfaces and corners up once for a phone: [themeDerive.ts](../../mobile/lib/themeDerive.ts) and [tokens.ts](../../mobile/lib/tokens.ts) hold those two steps.

## Change a foundation

Edit its value and description in [foundations.ts](foundations.ts). From the repository root with Node 24, regenerate and verify the four tracked outputs.

```sh
node packages/shared/theme/generate.mjs
node packages/shared/theme/generate.mjs --check
```

Commit the source and outputs together. The frontend CI lane checks the bytes of each file.

- [Desktop CSS](../../../frontend/src/styles/foundations.generated.css) loads through [tokens.css](../../../frontend/src/styles/tokens.css), which keeps component aliases and theme switching. The desktop file uses Tailwind directives.
- [TypeScript](foundations.generated.ts) exports `foundations` for direct imports and numeric motion, corner and tracking values for code that cannot read CSS.
- [Standalone CSS](foundations.css) needs no build tools. Dark is the default. Set `data-theme="light"` on the root for light, `data-ao-platform="darwin"` for system fonts and `data-new-desktop-ui` for Interface v2 geometry. Load Geist separately. Use `--background-hex` and the other `-hex` properties for sRGB.
- [JSON](foundations.json) has the same groups as TypeScript. For example, `dark.background.value` is the desktop expression and `dark.background.hex` is its sRGB equivalent. Eight-digit hex retains alpha. Dimensions preserve CSS units and formulas.

## Mirror in another repository

Pin a full commit SHA. Copy the standalone CSS or JSON from this directory at that revision, and keep surface-specific aliases separate. Have CI compare the local bytes with the pinned file. Also compare with the file on upstream main on a schedule so a stale pin fails even when the copy is clean. Update the pin and copy together.
