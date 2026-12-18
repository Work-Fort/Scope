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

/** A catalog app's `icon_url`, or the generic icon when it is missing or fails to load. */
const AppIcon: Component<{ src?: string; size?: number }> = (props) => {
  const [failed, setFailed] = createSignal(false);
  return (
    <span class="app-icon" style={{ width: `${props.size ?? 40}px`, height: `${props.size ?? 40}px` }}>
      <Show when={props.src && !failed()} fallback={<GenericAppIcon size={Math.round((props.size ?? 40) * 0.6)} />}>
        <img
          src={props.src}
          alt=""
          width={props.size ?? 40}
          height={props.size ?? 40}
          loading="lazy"
          referrerpolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </Show>
    </span>
  );
};

export default AppIcon;
