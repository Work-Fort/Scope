import type { JSX } from 'solid-js';

declare module 'solid-js' {
  namespace JSX {
    interface ExplicitAttributes {
      'data-tauri-drag-region': string;
    }
    interface IntrinsicElements {
      'void-brand': JSX.HTMLAttributes<HTMLElement>;
      'void-spacer': JSX.HTMLAttributes<HTMLElement>;
    }
  }
}
