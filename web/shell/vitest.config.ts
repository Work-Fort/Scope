import { defineConfig } from 'vitest/config';
import solid from '@solidjs/vite-plugin';

// Separate from vite.config.ts so tests skip module federation and UnoCSS.
export default defineConfig({
  plugins: [solid()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test-setup.ts'],
  },
  resolve: {
    conditions: ['development', 'browser'],
  },
});
