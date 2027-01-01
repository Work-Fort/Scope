# Branding: app icons

Scope's app logo is the WorkFort icon: a white fort with a gold core on a teal tile. It has two versions, and
every bitmap icon is generated from them:

- **Full**, `packaging/icons/workfort-icon.svg`: with the thin lines of the star-fort. For more than about 30 px.
- **Small**, `packaging/icons/workfort-icon-small.svg`: a larger fort without the lines. For about 30 px or less
  on screen.

`web/shell/src/assets/` has copies of both for the web shell.

| 32 px (small version) | 512 px (full version) |
| --- | --- |
| ![Icon at 32 px](./images/branding-icon-32.png) | ![Icon at 512 px](./images/branding-icon-512.png) |

## Where the icons are used

- **Desktop bundle:** `packaging/icons/` (`32x32.png`, `64x64.png`, `128x128.png`, `128x128@2x.png`,
  `icon.png`, `icon.ico`, `icon.icns`). `32x32.png` and the 16, 24 and 32 px images in `icon.ico` and `icon.icns`
  are the small version.
- **Tray and menu bar:** `packaging/icons/tray/`, with copies in `go/scope/internal/desktop/icons/` that the
  desktop app embeds. Linux and Windows show the small version in color (`tray-64.png`); macOS tints a
  single-color fort (`tray-template-64.png`, from `tray-template.svg`).
- **Web shell:** the welcome screen shows the full version at 96 px. The browser request, new browser and share
  files windows (30 px) and the browser tab (`web/shell/index.html`) show the small one.
- **Linux install:** `aur/PKGBUILD` installs the PNGs as the `workfort` hicolor icon (32 to 512 px), which
  `packaging/linux/workfort.desktop` (`Icon=workfort`) uses.
- **Android launcher:** `mipmap-*/ic_launcher*.png` (legacy) and the adaptive icon in
  `mipmap-anydpi-v26/`: foreground `mipmap-*/ic_launcher_foreground.png`, background
  `drawable/ic_launcher_background.xml` (the tile's gradient). Their art is `packaging/icons/android/`. The
  star-fort sits inside the 66 dp safe zone.
- **Android notifications:** `drawable/ic_stat_workfort.xml`, the fort in one color on a transparent background
  (small icons must be single-color). Android tints it, white on dark and dark gray on light. It is the fort of the
  macOS menu bar icon, slightly smaller.

| Adaptive icon, round mask | Adaptive icon, square mask | Notification small icon |
| --- | --- | --- |
| ![Round mask](./images/branding-android-adaptive-round.png) | ![Square mask](./images/branding-android-adaptive-square.png) | ![One-color fort](./images/branding-android-notification-silhouette.png) |

The mask previews show the middle 72 of the icon's 108 dp, as launchers do. The dashed circle marks the
adaptive-icon safe zone.

## Regenerating

Render the SVGs with any renderer (for example `resvg`):

1. Desktop: render the SVGs at the sizes above, and make `icon.ico` (16, 24, 32, 48, 64 and 256 px) and
   `icon.icns` (16 to 1024 px) of them. Use the small version up to 32 px and the full version above.
2. Android: render `packaging/icons/android/android-foreground.svg` at 108, 162, 216, 324 and 432 px (mdpi to
   xxxhdpi) into `android/app/src/main/res/mipmap-*/ic_launcher_foreground.png`. When the gradient in
   `android-background.svg` changes, copy it to `drawable/ic_launcher_background.xml` by hand. The legacy icons are
   48, 72, 96, 144 and 192 px: `ic_launcher.png` is the full version, 38 of 48 wide, and `ic_launcher_round.png` the
   middle 72 dp of background and foreground in a circle, 44 of 48 wide.
3. Tray and menu bar: run `python3 packaging/icons/tray/generate.py`. It needs only Python, and writes both folders.
4. Notification small icon: edit `drawable/ic_stat_workfort.xml` by hand. To render the docs image, take the SVG
   `packaging/icons/tray/tray-template.svg` with `scale(2.5)` instead of `scale(2.6)` and a white fill, on a
   `#475569` rect, and render it at 512 px. Check it at 24, 48, 72 and 96 px on dark and light backgrounds before
   you commit a change.
