import { Show, createSignal, type Component } from 'solid-js';

/** The generic app icon: four rounded squares. */
export const GenericAppIcon: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 24}
    height={props.size ?? 24}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    data-icon="generic"
  >
    <rect x="3" y="3" width="7" height="7" rx="1.5" />
    <rect x="14" y="3" width="7" height="7" rx="1.5" />
    <rect x="3" y="14" width="7" height="7" rx="1.5" />
    <rect x="14" y="14" width="7" height="7" rx="1.5" />
  </svg>
);

/** Tile colours of apps without an icon; white text is readable on each (WCAG AA). */
export const TILE_COLORS = ['#0e7490', '#6d28d9', '#b45309', '#be123c', '#1d4ed8', '#4338ca', '#a21caf', '#047857'] as const;

/** An app's tile colour: always the same for the same name (FNV-1a hash). */
export function tileColor(name: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
  return TILE_COLORS[(hash >>> 0) % TILE_COLORS.length]!;
}

const initial = (label: string) => (/[\p{L}\p{N}]/u.exec(label)?.[0] ?? '').toUpperCase();

interface AppIconProps {
  /** The catalog name (slug), which picks the fallback colour. */
  name: string;
  label: string;
  src?: string;
  size?: number;
}

/** A catalog app's `icon_url`, or a coloured tile with its initial when that is missing or fails to load. */
const AppIcon: Component<AppIconProps> = (props) => {
  const [failed, setFailed] = createSignal(false);
  const size = () => props.size ?? 40;
  const custom = () => !!props.src && !failed();
  return (
    <span
      class="app-icon"
      aria-hidden="true"
      data-icon-tile={custom() ? undefined : tileColor(props.name)}
      style={{
        width: `${size()}px`,
        height: `${size()}px`,
        'font-size': `${Math.round(size() * 0.46)}px`,
        'background-color': custom() ? undefined : tileColor(props.name),
      }}
    >
      <Show when={custom()} fallback={initial(props.label) || <GenericAppIcon size={Math.round(size() * 0.6)} />}>
        <img
          src={props.src}
          alt=""
          width={size()}
          height={size()}
          loading="lazy"
          referrerpolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </Show>
    </span>
  );
};

export default AppIcon;
