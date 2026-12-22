import type { Component } from 'solid-js';

const Unavailable: Component<{ label: string; message?: string }> = (props) => {
  return (
    <div class="shell-unavailable">
      <void-error-fallback
        heading={`${props.label} is unavailable`}
        message={props.message ?? 'This service is not running or has no UI.'}
      />
    </div>
  );
};

export default Unavailable;
