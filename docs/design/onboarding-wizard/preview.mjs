// Serves the mock-up and prints its address. Run from the repo root: node docs/design/onboarding-wizard/preview.mjs
import { serve } from './serve.mjs';

const { base } = await serve(5173);
console.log(`Open ${base}`);
console.log(`Try ${base}?screen=provider&scheme=light  (Ctrl+C to stop)`);
