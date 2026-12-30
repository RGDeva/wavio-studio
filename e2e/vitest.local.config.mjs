import { defineConfig } from 'vitest/config';

// Opt in separately: this suite needs a disposable, running local Web stack.
export default defineConfig({
  test: {
    include: ['e2e/remote.local.test.js'],
    testTimeout: 30000,
  },
});
