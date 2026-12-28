import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['test/*.e2e.ts'], bail: 1, testTimeout: 60_000, hookTimeout: 60_000 } });
