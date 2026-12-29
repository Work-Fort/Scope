import { defineConfig } from 'vitest/config';

// Apart from the shell's tests: the verifier runs in Node, not in a page.
export default defineConfig({ test: { environment: 'node', include: ['verifier/**/*.test.ts'] } });
