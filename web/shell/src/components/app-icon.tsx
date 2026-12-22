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

/** Arcade: a game controller. */
export const GamepadIcon: Component<{ size?: number }> = (props) => (
  <svg
    width={props.size ?? 20}
    height={props.size ?? 20}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    data-icon="gamepad"
  >
    <path d="M7 6h10a5 5 0 0 1 4.9 4.1l.9 5.2a2.9 2.9 0 0 1-5.1 2.3L15.5 15h-7l-2.2 2.6a2.9 2.9 0 0 1-5.1-2.3l.9-5.2A5 5 0 0 1 7 6z" />
    <line x1="8" y1="9" x2="8" y2="12" />
    <line x1="6.5" y1="10.5" x2="9.5" y2="10.5" />
    <line x1="15" y1="11.5" x2="15.01" y2="11.5" />
    <line x1="17.5" y1="9.5" x2="17.51" y2="9.5" />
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
