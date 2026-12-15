import type { JSX } from 'solid-js';

declare module 'solid-js' {
  namespace JSX {
    interface ExplicitAttributes {
      'data-tauri-drag-region': string;
    }
    interface IntrinsicElements {
      'void-brand': JSX.HTMLAttributes<HTMLElement>;
      'void-spacer': JSX.HTMLAttributes<HTMLElement>;
      'void-rows': JSX.HTMLAttributes<HTMLElement>;
      'void-row': JSX.HTMLAttributes<HTMLElement>;
      'void-row-text': JSX.HTMLAttributes<HTMLElement>;
    }
  }
}
