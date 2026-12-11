import type { JSX } from 'solid-js';

declare module 'solid-js' {
  namespace JSX {
    interface IntrinsicElements {
      'void-brand': JSX.HTMLAttributes<HTMLElement>;
      'void-nav-links': JSX.HTMLAttributes<HTMLElement> & {
        orientation?: 'horizontal' | 'vertical';
      };
      'void-spacer': JSX.HTMLAttributes<HTMLElement>;
    }
  }
}
