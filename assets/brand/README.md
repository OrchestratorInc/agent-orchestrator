# Brand mark

Every Orchestrator icon, logo and mascot image comes from two sources. Change
a source, rerun the script, and commit the outputs. Never edit an output by
hand.

| Source | What it holds |
| --- | --- |
| The `Ruto` section of [`scripts/generate-brand-assets.swift`](../../scripts/generate-brand-assets.swift) | Ruto, the mark, drawn flat on a 1024 grid: the body's outline, the eyes, the baton, the colours, the name "Orchestrator" as Geist SemiBold outlines for the lockups, and the depth Ruto has in the app icon. |
| [`AO.icon/icon.json`](AO.icon/icon.json) | The app icon, an Apple Icon Composer document: the tile and where Ruto sits on it. There is one icon, the same in light and in dark mode. The tile is written twice, as the default and for the dark appearance, only because with a default alone the system derives a greyer tile in dark mode; the script stops if the two differ or if a layer changes with the appearance. The tinted and clear styles are the system's, drawn from this icon when a user picks them. Both layers are glass, with a specular edge and a shadow, on top of the depth the script draws into the Ruto layer. Open `AO.icon` in Icon Composer to tune it; its `Assets/` layers are written by the script. |

```sh
swift scripts/generate-brand-assets.swift
```

Needs macOS 26 or later with Xcode 26 or later: it renders with Icon Composer's
`ictool`, compiles with `actool` and packs with `iconutil`. Runs in a few
seconds and writes the same bytes every time. `frontend/assets/Assets.car` is
the exception: `actool` output changes on every compile, so it is only rebuilt
when the bundle changes, tracked by `Assets.car.sha256`.

Without such a Mac, open a pull request: the Brand assets workflow
([`.github/workflows/brand-assets.yml`](../../.github/workflows/brand-assets.yml))
runs the script on a macOS 26 runner for any pull request that changes a
source, drafts included. It uploads everything the script wrote as the
`brand-assets` artifact, and the icon rendered in every system appearance as
`app-icon-appearances`, then fails while the committed outputs differ. Download
the artifact (`gh run download <run id> -n brand-assets`), copy it over the
repository root and commit.

## Using the mark

Ruto is the logo. The files are in this folder:

| File | Use |
| --- | --- |
| `ruto.svg` | The colour mark on light backgrounds. |
| `ruto-on-dark.svg` | The colour mark on dark backgrounds. |
| `ruto-one-colour-on-dark.svg` | One colour on dark: solid white, with the eyes as holes. There is no one-colour mark for light backgrounds: on light, use the colour mark. |
| `lockup-horizontal-on-{light,dark}.svg` | Ruto beside the name. |
| `lockup-stacked-on-{light,dark}.svg` | Ruto above the name, for square spaces. |
| `favicon.svg` | Browser tabs. The baton follows the browser's light or dark scheme. |

- **Align to the body, not the box.** The baton rises above Ruto's head, so
  the middle of everything he covers sits above the middle of his body, and a
  mark centred on it looks low beside text. Every mark file is therefore a
  square with the body, head to feet, in the middle from top to bottom: the
  baton rises into the space above and the same space is left empty below.
  Centre the file on the text's line and it is right. Do not crop a file to
  Ruto or nudge it by hand. Drawing him yourself, put the middle of the body
  (y 543.5 on the 1024 grid) on the middle of the text.
- **Lockups:** side by side, the middle of the body meets the name's optical
  centre, halfway between the middle of its capitals and of its lowercase, and
  that line is the middle of the file. Stacked, the name is centred under the
  body, not under the baton, and that line is the middle of the file.

- **Body:** one flat colour, Sky, on every background. No gradient, gloss,
  highlight, chamfered rim or outline, and no other body colour. The app icon
  is the one exception.
- **Eyes:** always filled, in Ink. They are never holes on a light background.
  Only the one-colour mark for dark backgrounds cuts them out. There is no
  one-colour mark for light backgrounds: on light, use the colour mark.
- **Baton:** the only part that changes with the background: Ink on light,
  white on dark.
- **Name:** "Orchestrator" in Geist SemiBold, tracking -0.02em: Ink on light,
  white on dark. The lockups carry it as outlines, so they need no font.
- **App icon:** the same outline with the white baton, 78% of the width of a
  near-black tile shaded from `#1a1919` at the top to `#030303` at the bottom.
  The tile is darker than Graphite on purpose, and is the icon's own colour.
  Here, and only here, Ruto has depth, as if lit from the top left: the face
  shades from light to deep Sky around `#43B8F9`, the top and left edges are
  lit, the bottom and right ones shaded, and the eyes sit in a recess, still
  solid Ink. On Apple platforms the system's glass adds a lit edge and a soft
  shadow. Every app icon file has this Ruto; no other file does. There is one
  icon: it is the same in light and in dark mode, with no light tile.
- **Clear space:** two eye-widths on every side (an eye is 48 units wide on the
  1024 grid). The lockup files include it.
- **Smallest size:** 16 px wide.
- **Never:** hollow eyes on a light background, the retired pastel mascot,
  gloss, gradients or outlines drawn into the mark outside the app icon, or a
  body in any colour other than Sky.

| Colour | Value | Use |
| --- | --- | --- |
| Sky | `#43B8F9` | Ruto's body, always |
| Ink | `#121111` | Eyes; baton and name on light |
| White | `#f6f5f4` | Baton and name on dark |
| Paper | `#fbfaf9` | Light background |
| Graphite | `#1c1b1a` | Dark background |

## Outputs

| File | Used by |
| --- | --- |
| `ruto.svg`, `ruto-on-dark.svg`, `ruto-one-colour-on-dark.svg` | The marks (see "Using the mark"): coordinates on the 1024 grid, in a square view box as wide as Ruto. `ruto.svg` is the vector source of truth for everything below, with the parts in two groups, `baton` and `body`; `packages/mobile/lib/rutoArt.ts` copies the two colour marks. |
| `lockup-{horizontal,stacked}-on-{light,dark}.svg`, `favicon.svg` | The lockups and the favicon source. Nothing in this repository reads them yet. |
| `AO.icon/Assets/{ruto,baton}.svg` | The Icon Composer layers. |
| `frontend/assets/Assets.car` | macOS 26+ app icon, named by `CFBundleIconName` in `frontend/forge.config.ts`. |
| `frontend/assets/icon.icns` | App icon before macOS 26, the dmg volume icon and the dictation helper. The dark tile rendered at the 824 pt macOS icon body with the standard drop shadow, 16 to 1024 px. |
| `frontend/assets/icon.png`, `icon.ico` | Linux packages and window icon, Windows installer and executable. |
| `frontend/assets/icon-dev.png`, `icon-dev.icns` | Dock and bundle icon of unpackaged (dev) runs: Ruto in orange with a DEV badge. |
| `frontend/assets/ao-mascot.svg`, `ao-mascot-on-dark.svg` | App UI: sidebar brand, startup loader, first run. A square in which Ruto fills 80% of the width. `AOMascot` shows the on-dark file in dark themes. |
| `frontend/assets/ao-logo.svg`, `assets/ao-logo.svg`, `frontend/src/docs/public/docs/ao-logo.svg` | The sign-in page, the copy the website mirrors and the manual's header. A square in which Ruto fills 92% of the width. The baton follows the page's light or dark scheme. |
| `frontend/assets/ao-logo-on-dark.svg` | The manual's Open Graph images, which are always dark. |
| `frontend/assets/tray*Template*.png` | Menu bar template icons, drawn by `frontend/scripts/generate-awake-tray-icon.swift` from a silhouette the script passes it. |
| `frontend/src/renderer/assets/ao-qr-logo.png` | Centre of the Connect Mobile QR code, on white. |
| `frontend/src/browser-extension/icons/icon-*.png` | AO Browser Bridge extension. 16 and 32 px are the mark alone, as wide as the square, with the Ink baton; 48 and 128 px are the tile. |
| `docs/assets/readme/logo.png` | Repository README header (192 px for a 96 pt slot). |
| `packages/mobile/assets/AO.icon` | iOS icon (Expo builds it from the bundle). |
| `packages/mobile/assets/icon.png` | Expo fallback icon: full-bleed square, no rounding, no alpha. |
| `packages/mobile/assets/android-icon-{background,foreground,monochrome}.png` | Android adaptive icon. The foreground and monochrome layers are scaled so Ruto stays inside the 66 dp safe zone. |
| `packages/mobile/assets/notification-icon.png` | Android notification icon (white silhouette). |
| `packages/mobile/assets/splash-icon.png`, `favicon.png` | Splash screen and web favicon. |
| `packages/mobile/assets/mascot.png`, `mascot-on-dark.png` | Mobile, where Ruto sits in a row or a tile (onboarding, the notification picture), by theme (`useMascot` in `lib/ui.tsx`). A square with the body in the middle. |
| `assets/social/ruto-twitter-avatar.png` | Profile picture for social accounts: the app icon's Ruto on its tile, full-bleed, inside a round crop. Uploaded by hand (see [`assets/social`](../social/README.md)). |
| `packages/mobile/assets/mascot-tight.png`, `mascot-tight-on-dark.png` | Mobile, where text sits right under Ruto's feet (the connection lamp in empty states, the device screen): cropped to Ruto, so not for use beside text. |

To see the iOS icon in every appearance, as a device draws it, run
`packages/mobile/scripts/preview-icon.sh`.

Icons the system tints (the menu bar templates, Android's monochrome and
notification icons) are one silhouette with the eyes cut out.

## Outside this repository

orchestrator.inc serves `/ao-logo.svg` (docs header logo) as a byte-for-byte
copy of `assets/ao-logo.svg`, kept as `public/ao-logo.svg` in the website
repository. Copy the file there again whenever it changes here.

These still show the previous artwork and need a manual update from the
outputs above:

- orchestrator.inc: `/favicon.svg` (docs favicon), from `assets/ao-logo.svg`.
- The X and GitHub organization avatars, from
  [`assets/social/ruto-twitter-avatar.png`](../social/ruto-twitter-avatar.png).
- App Store and Google Play listing icons and screenshots, which come from the
  next mobile build.
