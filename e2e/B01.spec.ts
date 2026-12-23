import { expect, test, type Page } from '@playwright/test';

const heading = (page: Page) => page.getByRole('heading', { level: 1, name: 'iaser에 로그인' });

test('첫 화면에 로고와 안내가 보이고 외부 요청이 없다', async ({ page, context, baseURL }) => {
  const requests: string[] = [];
  const errors: string[] = [];
  // context 이벤트에는 서비스 워커가 보낸 요청도 들어온다.
  context.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));

  await page.goto('/');
  await expect(page).toHaveTitle('iaser');
  await expect(page.getByRole('img', { name: 'iaser', exact: true })).toBeVisible();
  await expect(heading(page)).toBeVisible();
  // 계정 연결은 C01에서 만든다. 그 전에는 할 수 있는 일처럼 보이면 안 된다.
  await expect(page.getByText('계정 연결')).toHaveCount(0);

  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter((font) => font.status === 'loaded').map((font) => font.family);
  });
  expect(fonts.join()).toContain('Pretendard Variable');

  await page.evaluate(() => navigator.serviceWorker.ready);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((url) => new URL(url).origin !== baseURL)).toEqual([]);
  expect(errors).toEqual([]);
});

test('어두운 테마가 기본이고 라이트를 고르면 조작대의 색이 바뀌고 화소 벽은 어두운 채로 남는다', async ({ page }) => {
  // 운영체제 테마는 따르지 않는다.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  const accent = page.locator('.logo-accent');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(20, 21, 17)');
  await expect(accent).toHaveCSS('fill', 'rgb(220, 224, 74)');

  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(239, 236, 226)');
  await expect(heading(page)).toHaveCSS('color', 'rgb(31, 32, 28)');
  // 벽은 라이트에서도 어두운 계기다. 로고도 어두운 바탕의 색을 쓴다.
  await expect(page.getByRole('banner')).toHaveCSS('background-color', 'rgb(20, 21, 17)');
  await expect(accent).toHaveCSS('fill', 'rgb(220, 224, 74)');
});

test('manifest가 유효하고 아이콘 크기가 적힌 값과 같다', async ({ page }) => {
  await page.goto('/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  const manifest = await (await page.request.get(href!)).json();
  expect(manifest).toMatchObject({ name: 'iaser', lang: 'ko', start_url: '/', display: 'standalone' });
  expect(manifest.icons.map((icon: { sizes: string; purpose?: string }) => [icon.sizes, icon.purpose])).toEqual([
    ['192x192', undefined],
    ['512x512', undefined],
    ['512x512', 'maskable'],
  ]);
  for (const icon of manifest.icons) {
    const size = await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return `${image.naturalWidth}x${image.naturalHeight}`;
    }, icon.src as string);
    expect(size).toBe(icon.sizes);
  }
});

test('한 번 연 뒤에는 오프라인에서도 열리고 화면 파일만 저장한다', async ({ page, context }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);

  const response = await page.reload();
  expect(response?.fromServiceWorker()).toBe(true);
  await expect(heading(page)).toBeVisible();
  // 저장하지 않은 주소는 실패해야 실제로 끊긴 상태다.
  expect(await page.evaluate(() => fetch('/api/none').then(() => 'ok', () => 'failed'))).toBe('failed');

  await context.setOffline(false);
  await page.evaluate(() => fetch('/api/none'));
  const cached = await page.evaluate(async () => {
    const caches_ = await Promise.all((await caches.keys()).map(async (name) => (await caches.open(name)).keys()));
    return caches_.flat().map((request) => new URL(request.url).pathname);
  });
  expect(cached).toContain('/index.html');
  expect(cached.filter((path) => path.startsWith('/api/'))).toEqual([]);
});

test('Tauri 안에서는 서비스 워커를 등록하지 않는다', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { isTauri: true }));
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(heading(page)).toBeVisible();
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});
