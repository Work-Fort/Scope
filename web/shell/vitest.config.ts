import { defineConfig } from 'vitest/config';
import solid from '@solidjs/vite-plugin';

// Separate from vite.config.ts so tests skip module federation and UnoCSS.
export default defineConfig({
  plugins: [
    solid(),
    {
      // Node loads Voidable itself: the Solid plugin has Vitest inline it, and Vite's transform for that (8.4.4)
      // takes a `let` in a class's `static {}` block for the import of the same name, which breaks `moveBefore`
      // of Voidable 0.64. Browsers and builds don't go through that transform.
      name: 'voidable-not-inlined',
      enforce: 'post',
      config(config) {
        const deps = config.test?.server?.deps;
        if (Array.isArray(deps?.inline)) deps.inline = deps.inline.filter((name) => name !== '@voidable/ui');
      },
    },
  ],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
    // Resolved for browsers, as here: Node alone would give it Solid's server build.
    server: { deps: { inline: [/@workfort\/ui/] } },
  },
  resolve: {
    conditions: ['development', 'browser'],
  },
});
