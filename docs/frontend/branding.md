# Branding: app icons

Scope's app logo is the WorkFort "Star-Fort Citadel". The master art is
`src-tauri/icons/workfort-logo.svg`; every bitmap icon is generated from it.

| 32 px | 512 px |
| --- | --- |
| ![Icon at 32 px](./images/branding-icon-32.png) | ![Icon at 512 px](./images/branding-icon-512.png) |

## Where the icons are used

- **Desktop bundle:** `src-tauri/icons/` (`32x32.png`, `64x64.png`, `128x128.png`, `128x128@2x.png`,
  `icon.png`, `icon.ico`, `icon.icns`), listed in `src-tauri/tauri.conf.json`.
- **Linux install:** `aur/PKGBUILD` installs the PNGs as the `workfort` hicolor icon (32 to 512 px), which
  `src-tauri/linux/workfort.desktop` (`Icon=workfort`) and desktop notifications (`auto_icon()`) use.
- **Android launcher:** `mipmap-*/ic_launcher*.png` (legacy) and the adaptive icon in
  `mipmap-anydpi-v26/`: foreground `mipmap-*/ic_launcher_foreground.png`, background
  `drawable/ic_launcher_background.xml` (#0F172A). The art sits inside the 66 dp safe zone.
- **Android notifications:** `drawable/ic_stat_workfort.xml`, the outer star-fort drawn as white outlines
  of its two offset hexagons on a transparent background (small icons must be single-color). Filled, the
  hexagons merge into a 12-point blob at status-bar size. The strokes are 8 of 256 wide: the star points
  between the hexagons are only ~15 units deep, and wider strokes close them up into a plain ring.

| Adaptive icon, round mask | Adaptive icon, square mask | Notification small icon |
| --- | --- | --- |
| ![Round mask](./images/branding-android-adaptive-round.png) | ![Square mask](./images/branding-android-adaptive-square.png) | ![Outlined star-fort](./images/branding-android-notification-silhouette.png) |

The dashed circle in the mask previews marks the adaptive-icon safe zone.

## Regenerating

Use the Tauri CLI (`web/shell/node_modules/.bin/tauri`, after `pnpm install` in `web/`):

1. Desktop: `tauri icon src-tauri/icons/workfort-logo.svg -o <tmp>` and copy the desktop files above.
2. Android foreground: wrap the SVG's contents in a `viewBox="0 0 108 108"` SVG with
   `transform="translate(22 22) scale(0.25)"` (keeps the art inside the safe zone), then run `tauri icon`
   with a manifest `{ "default": "workfort-logo.svg", "bg_color": "#0F172A", "android_fg": "<wrapper>.svg",
   "android_fg_scale": 100 }` and copy `android/mipmap-*/`. Tauri renders the hdpi legacy icons at 49 px;
   render them at 72 px instead (`tauri icon workfort-logo.svg -p 72`).
3. Notification small icon: edit `drawable/ic_stat_workfort.xml` by hand. To render the docs image, turn
   its two paths into an SVG (`fill="none" stroke="#FFFFFF" stroke-width="8" stroke-linejoin="round"`,
   `viewBox="0 0 256 256"` on a `#475569` rect) and render it at 512 px (for example with `resvg`). Check
   it at 24, 48, 72 and 96 px on dark and light backgrounds before you commit a change.
