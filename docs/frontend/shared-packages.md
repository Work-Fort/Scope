# Shared Packages

Scope and all WorkFort service frontends (Sharkfin, Nexus, etc.) use **Voidable** (`https://voidable.dev`) for UI components and theming, shared via Module Federation singleton sharing.

> **Retired packages:** The legacy `@workfort/ui` (`wf-*`) and `@workfort/ui-{react,solid,svelte,vue}` packages have been retired and removed from this repository now that Scope, Sharkfin (`v0.11.0+`), and Nexus (`v0.13.0+`) have all migrated to Voidable.

---

## Module Federation Singletons (`web/shell/vite.config.ts`)

Scope's shell eagerly provides this shared singleton. Service MF remotes should mark `@voidable/ui` as `import: false` so they do not bundle a duplicate copy:

| Package | Version | Role |
|---|---|---|
| `@voidable/ui` | `^0.30.0` | Custom elements (`void-*`, Light DOM Lit 3) |

SolidJS is not shared: the shell runs Solid 2, and SolidJS remotes bundle their own `solid-js` (1.x or 2.x).

A remote built against another `@voidable/ui` version still loads and uses the shell's copy. Module Federation only logs a "does not satisfy the requirement" warning, which stops once the remote upgrades. Components newer than the shell's copy are missing, so release the shell before a remote that needs them: the media components (`void-dropzone`, `void-attachment-tray`, `void-file-chip`, `void-image`, `void-player`) need `0.27.0`, `allow-empty` on `void-compose-input` needs `0.28.0`, `progress-text` on `void-file-chip` and `download-src` on `void-image` need `0.29.0`, and the image lightbox's `<void-image-header>` and `<void-image-caption>` (and its `--void-image-scrim` setting) need `0.30.0`.

---

## `@voidable/ui` & `@voidable/theme`

Voidable ships framework-agnostic `void-*` custom elements in the Light DOM with zero visual CSS inside components—all styling comes from `--void-*` CSS custom properties in `@voidable/theme`.

### Theme Syncing

- Scope loads `@voidable/theme` (and the active theme CSS) globally and sets `data-theme="dark" | "light"` and `data-void-theme="<theme>"` on `<html>`.
- **Touch interface** (Settings > General) sets `data-void-touch="on"` on `<html>`, and removes it when it is off. Voidable then draws its controls bigger in every mounted app; a remote needs no code for it.
- **MF remotes** must **not** import `@voidable/theme` in their MF entry—they automatically inherit all `--void-*` tokens from the host shell. (Standalone `/ui/` entries served outside Scope can import `@voidable/theme` and render a standalone theme toggle when not embedded.)
- Remotes that need reactive theme awareness in JS can observe `document.documentElement` for `data-theme` attribute mutations via `MutationObserver`.

### CLI Helper

The `voidable` CLI (`0.13.1`) provides offline manifest reference and markup validation:

```bash
voidable ref <tag>        # Inspect attributes, events, parts, and examples
voidable check <path...>  # Validate <void-*> markup against the manifest
```

---

## Framework Setup & Typings

`@voidable/ui` ships native TypeScript JSX / template typings directly (the older `@voidable/ui-{solid,vue,svelte,angular}` helper packages are retired):

- **Solid 2.x** (the shell): Add `"types": ["vite/client", "@voidable/ui/types/solid2"]` and `"jsxImportSource": "@solidjs/web"` to `tsconfig.json`. Solid 2 has no `on:` namespace: bind `void-*` events with a `ref` that calls `addEventListener` (the shell's `voidOn` helper in `web/shell/src/lib/void-events.ts`), and set camelCase or non-primitive properties with `prop:`.
- **Solid 1.x**: Add `"types": ["vite/client", "@voidable/ui/types/solid"]` to `tsconfig.json`. Solid binds `<void-*>` custom elements and `on:void-*` events natively.
- **Vue**: Add `"types": ["@voidable/ui/types/vue"]` and configure `isCustomElement: (tag) => tag.startsWith('void-')`.
- **Svelte**: Add `"types": ["@voidable/ui/types/svelte"]`.
- **React**: Install `@voidable/ui-react` for React wrappers + `useTheme()`.

---

## `@workfort/auth` (removed)

The old email/password client. The shell no longer shares it, so a remote that declares it with `import: false` fails to mount. See [Authentication](./auth.md#workfortauth-is-no-longer-shared).
