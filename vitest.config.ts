import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', '{apps,packages}/*/src/**/*.test.{ts,tsx}'],
    // 예제 복사본에서 pnpm·git을 실제로 실행한다.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
