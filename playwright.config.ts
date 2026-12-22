import { defineConfig, devices } from '@playwright/test';

const url = 'http://localhost:4173';

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: !!process.env.CI,
  use: { baseURL: url },
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }],
  // 서비스 워커는 빌드한 결과에만 있으므로 개발 서버가 아니라 새로 빌드한 웹을 띄운다.
  webServer: {
    command: 'pnpm --filter @iaser/web run build && pnpm --filter @iaser/web run preview --port 4173 --strictPort',
    url,
    reuseExistingServer: false,
  },
});
