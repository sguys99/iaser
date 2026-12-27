import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { devices, expect, test as base, type Locator, type Page } from '@playwright/test';
import { FONT } from '../apps/web/src/pixels.ts';
import { CODE, EMAIL, FakeSupabase, HOST, PAIRING, PASSWORD, SECRET } from './supabase.ts';

// 서비스 워커를 거친 요청은 가로챌 수 없다. 저장 여부는 서비스 워커를 켠 시험에서 따로 본다.
const test = base.extend<{ server: FakeSupabase }>({
  serviceWorkers: 'block',
  server: async ({ context }, use) => use(await new FakeSupabase().attach(context)),
});

const title = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const digit = (page: Page, n: number) => page.getByRole('textbox', { name: `${n}번째 숫자` });
/** 화소 벽. 그림의 이름이 기기마다 이어진 정도를 말한다. */
const wall = (page: Page) => page.locator('canvas');
const table = (page: Page) => page.getByRole('list', { name: '등록한 기기' });

async function signIn(page: Page, password = PASSWORD, email = EMAIL) {
  await expect(title(page, 'iaser에 로그인')).toBeVisible();
  await page.getByLabel('이메일').fill(email);
  await page.getByLabel('비밀번호').fill(password);
  await page.keyboard.press('Enter');
}
async function enterCode(page: Page, code = CODE) {
  await digit(page, 1).focus();
  await page.keyboard.type(code);
  await page.keyboard.press('Enter');
}
/** Mac과 인증 앱 두 개를 이미 등록한 사용자가 연결 상태까지 들어간다. */
async function enter(page: Page, server: FakeSupabase) {
  server.addTwoApps();
  const mac = server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await expect(title(page, '연결 상태')).toBeVisible();
  return mac;
}

test('처음 연결: 로그인, 인증 앱 등록, 예비 앱 권유, Mac 등록을 거쳐 연결 상태에 이른다', async ({ page, server }) => {
  const leaks: string[] = [];
  // 앞의 test.extend가 서비스 워커를 막아 생기는 안내는 뺀다.
  page.on('console', (message) => message.text().startsWith('Service Worker registration blocked') || leaks.push(message.text()));
  page.on('pageerror', (error) => leaks.push(error.message));
  await page.goto('/');
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 로그인할 차례, iaser 서버: 로그인하면 이어집니다, Mac: 등록 전');
  await expect(page.getByLabel('이메일')).toBeFocused();
  await signIn(page);

  await expect(title(page, '인증 앱 등록')).toBeVisible();
  await expect(page.getByRole('img', { name: '첫 인증 앱 등록용 QR 코드' })).toHaveJSProperty('naturalWidth', 147);
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 비밀번호 확인, iaser 서버: 인증 앱 코드 확인 전');
  await expect(digit(page, 1)).toBeFocused();
  await button(page, '설정 키로 등록').click();
  await expect(page.getByRole('code').filter({ hasText: SECRET })).toHaveText(SECRET);
  await button(page, 'QR 코드로 등록').click();
  await enterCode(page);

  await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeFocused();
  await button(page, '건너뛰고 Mac 등록').click();

  await expect(title(page, 'Mac에 표시된 코드 입력')).toBeVisible();
  await expect(wall(page)).toHaveAccessibleName('입력할 코드 자리. 8자리 남음');
  await page.getByLabel('Mac 등록 코드').fill(PAIRING.toLowerCase().slice(0, 7));
  await expect(wall(page)).toHaveAccessibleName('입력한 코드 HV4K-9Q. 2자리 남음');
  await page.getByLabel('Mac 등록 코드').fill(PAIRING.toLowerCase());
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('기기 이름')).toHaveValue('작업용 Mac');
  await expect(wall(page)).toHaveAccessibleName(`입력한 코드 ${PAIRING}`);
  await expect(page.getByText('macOS, 실행기 0.1.0')).toBeVisible();
  await page.keyboard.press('Enter');
  // 승인만으로는 끝나지 않는다. Mac이 등록을 마쳐 서버 목록에 나타나야 다음으로 간다.
  await expect(title(page, '이제 Mac에서 로그인하세요')).toBeFocused();
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 연결됨, iaser 서버: 코드 승인, 작업용 Mac: Mac에서 로그인하세요');
  await expect(page.getByRole('list', { name: 'Mac 등록에 남은 일' }).locator('[aria-current="step"]')).toContainText('Mac에서 비밀번호와 인증 앱 코드 입력');
  await expect(page.getByText(/^9분\d+초$/)).toBeVisible();
  server.addDevice('mac', '작업용 Mac');

  await expect(title(page, 'Mac 등록을 마쳤습니다')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('계정 연결은 아직 지원하지 않습니다.')).toBeVisible();
  await button(page, '연결 상태 보기').click();
  await expect(title(page, '연결 상태')).toBeFocused();
  // 실행기가 켜져 있는지는 모르므로 연결됐다고 하지 않는다.
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 연결됨, iaser 서버: 연결됨, 작업용 Mac: 등록됨, 접속 여부 모름');
  await expect(table(page)).toContainText('작업용 Mac');
  await page.reload();
  await expect(title(page, '연결 상태')).toBeVisible();

  // 비밀번호, 코드, 설정 키와 토큰이 주소나 콘솔에 남지 않는다.
  const seen = [...server.requests, ...leaks, page.url()].join('\n');
  for (const secret of [PASSWORD, CODE, SECRET, PAIRING, 'eyJ']) expect(seen).not.toContain(secret);
  expect(leaks).toEqual([]);
});

test('비밀번호가 틀리면 입력을 남기고 알리며, 빈칸은 서버에 보내지 않는다', async ({ page, server }) => {
  await page.goto('/');
  await button(page, '로그인').click();
  await expect(page.getByRole('alert')).toHaveText('이메일과 비밀번호를 모두 입력하세요.');
  expect(server.requests).toEqual([]);

  await signIn(page, 'wrong');
  await expect(page.getByRole('alert')).toHaveText('이메일이나 비밀번호가 맞지 않습니다. 확인하고 다시 입력하세요.');
  await expect(page.getByLabel('이메일')).toHaveValue(EMAIL);
  await expect(page.getByLabel('비밀번호')).toHaveAttribute('aria-invalid', 'true');
});

test('인증 앱 코드: 틀린 코드, 모자란 자리, 붙여 넣기, 키보드 이동', async ({ page, server }) => {
  server.addTwoApps();
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await expect(title(page, '인증 앱 코드')).toBeVisible();

  await enterCode(page, '123');
  await expect(page.getByRole('alert')).toHaveText('6자리를 모두 입력하세요.');
  await expect(digit(page, 4)).toBeFocused();
  await page.keyboard.type('999');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('코드가 맞지 않습니다.');
  await expect(digit(page, 1)).toBeFocused();
  await expect(digit(page, 1)).toHaveValue('1');
  await expect(digit(page, 1)).toHaveAttribute('aria-invalid', 'true');

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Backspace');
  await expect(digit(page, 2)).toHaveValue('');
  await page.keyboard.press('Backspace');
  await expect(digit(page, 1)).toBeFocused();
  await expect(digit(page, 1)).toHaveValue('');

  // 자동 완성은 첫 칸에 6자리를 한꺼번에 넣는다.
  await digit(page, 1).fill('135791');
  await expect(digit(page, 6)).toHaveValue('1');
  await button(page, '다른 인증 앱 사용').click();
  await expect(page.getByRole('group', { name: '예비 인증 앱의 6자리 코드' })).toBeVisible();
  await expect(digit(page, 1)).toBeFocused();
  await digit(page, 3).evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text', text);
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, '246 810');
  await page.keyboard.press('Enter');
  await expect(title(page, '연결 상태')).toBeVisible();
  // 확인에 쓴 인증 앱이 고른 것과 같다.
  expect(server.requests.filter((request) => request.includes(`${server.factors[1]!.id}/verify`))).toHaveLength(1);
});

test('다시 로그인할 때는 벽에서 Mac을 빼고, 인증 앱이 하나뿐이면 예비 앱을 권한다', async ({ page, server }) => {
  await enter(page, server);
  server.trusted.pop();
  server.factors.pop();
  await button(page, '로그아웃').click();
  await signIn(page);
  await expect(title(page, '인증 앱 코드')).toBeVisible();
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 비밀번호 확인, iaser 서버: 인증 앱 코드 확인 전');
  await enterCode(page);
  await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeVisible();
  await expect(wall(page)).toHaveAccessibleName('첫 인증 앱: 등록됨, iaser 서버: 둘 중 하나로 로그인, 예비 인증 앱: 비어 있음');

  await button(page, '예비 인증 앱 등록').click();
  await expect(title(page, '예비 인증 앱 등록')).toBeVisible();
  await enterCode(page);
  await expect(title(page, '연결 상태')).toBeVisible();
  expect(server.factors.map((factor) => [factor.friendly_name, factor.status])).toEqual([['첫 인증 앱', 'verified'], ['예비 인증 앱', 'verified']]);

  // 두 개를 등록하면 더 권하지 않는다.
  await button(page, '로그아웃').click();
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 로그인할 차례, iaser 서버: 로그인하면 이어집니다');
  await signIn(page);
  await enterCode(page);
  await expect(title(page, '연결 상태')).toBeVisible();
  // 로그아웃한 브라우저는 남기되 끝난 것으로 표시하고 이어진 기기로 세지 않는다.
  await expect(wall(page)).toHaveAccessibleName(/, 다른 브라우저 2대: 로그인 끝남$/);
  await expect(table(page).getByRole('listitem').filter({ hasText: '로그인 끝남' })).toHaveCount(2);
  await expect(table(page).getByRole('listitem').filter({ hasNotText: '로그인 끝남' })).toHaveCount(2);
});

test('예비 앱을 신뢰하게 하지 못하면 마친 것처럼 보이지 않고 다시 시도할 수 있다', async ({ page, server }) => {
  server.trustFails = true;
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await button(page, '예비 인증 앱 등록').click();
  await expect(title(page, '예비 인증 앱 등록')).toBeVisible();
  await enterCode(page);
  await expect(title(page, '이 인증 앱을 직접 추가했나요?')).toBeFocused();
  await button(page, '예비 인증 앱 등록 마치기').click();
  await expect(page.getByRole('alert')).toContainText('등록을 마치지 못했습니다.');
  server.trustFails = false;
  await button(page, '예비 인증 앱 등록 마치기').click();
  await expect(page.getByLabel('Mac 등록 코드')).toBeVisible();
  expect(server.trusted.map(({ factor }) => factor)).toEqual(server.factors.map(({ id }) => id));
  // 브라우저 등록이 예비 앱 확인보다 먼저다.
  const at = (part: string) => server.requests.findIndex((request) => request.startsWith('POST') && request.includes(part));
  expect(at('register_browser')).toBeLessThan(at(`${server.factors[1]!.id}/verify`));
});

test('신뢰하지 않는 인증 앱으로는 기기를 등록할 수 없고 첫 인증 앱으로 이어진다', async ({ page, server }) => {
  server.addTwoApps();
  server.trusted.pop();
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await button(page, '다른 인증 앱 사용').click();
  await enterCode(page);
  await expect(page.getByRole('alert')).toContainText('새 기기를 등록할 수 없습니다. 처음 등록한 인증 앱을 사용하세요.');
  await button(page, '첫 인증 앱 사용').click();
  await enterCode(page);
  // 신뢰하지 않는 앱을 숨기지 않는다.
  await expect(title(page, '이 인증 앱을 직접 추가했나요?')).toBeVisible();
  await button(page, '건너뛰고 연결 상태 보기').click();
  await expect(title(page, '연결 상태')).toBeVisible();
  expect(server.trusted).toHaveLength(1);
});

test('신뢰하지 않는 인증 앱이 여럿이면 고른 하나만 승인한다', async ({ page, server }) => {
  server.addTwoApps();
  server.trusted.pop();
  const planted = server.addFactor('verified', '남이 넣은 앱');
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  const finish = button(page, '예비 인증 앱 등록 마치기');
  await expect(finish).toHaveCount(2);
  await expect(wall(page)).toHaveAccessibleName(/다른 인증 앱 2개: 등록을 마치지 않음$/);
  await finish.first().click();
  await expect(finish).toHaveCount(1);
  expect(server.trusted.map(({ factor }) => factor)).not.toContain(planted.id);
  await button(page, '건너뛰고 연결 상태 보기').click();
  await expect(title(page, '연결 상태')).toBeVisible();
  expect(server.trusted).toHaveLength(2);
});

test('등록한 기기가 있으면 연결 상태의 시각 열이 줄마다 같은 자리에 있다', async ({ page, server }) => {
  server.addTwoApps();
  server.addDevice('mac', '작업용 Mac');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await expect(title(page, '연결 상태')).toBeVisible();
  const lefts = await table(page).locator('li > :nth-child(3)').evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().left)));
  expect(lefts).toHaveLength(2);
  expect(new Set(lefts).size).toBe(1);
});

test('예비 앱 권유를 건너뛰면 그대로 연결 상태로 간다', async ({ page, server }) => {
  server.addFactor('verified');
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await button(page, '건너뛰고 연결 상태 보기').click();
  await expect(title(page, '연결 상태')).toBeVisible();
  // 새로 고침은 로그인이 아니므로 다시 권하지 않는다.
  await page.reload();
  await expect(title(page, '연결 상태')).toBeVisible();
});

test('확인하지 않은 등록이 남아 있거나 QR 코드의 유효 시간이 지나면 새로 만든다', async ({ page, server }) => {
  const stale = server.addFactor('unverified');
  await page.goto('/');
  await signIn(page);
  await expect(title(page, '인증 앱 등록')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('새로 만들었습니다.');
  expect(server.factors).toHaveLength(1);
  expect(server.factors[0]!.id).not.toBe(stale.id);

  // 서버가 확인하지 않은 등록을 시간이 지나 지웠다.
  server.factors = [];
  await enterCode(page);
  await expect.poll(() => server.factors.length).toBe(1);
  await expect(digit(page, 1)).toHaveValue('');
  await enterCode(page, '000000');
  await expect(page.getByRole('alert')).toContainText('시간을 자동 설정으로 바꾸세요.');
  await enterCode(page);
  await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeVisible();
});

test('Mac 등록 코드: 형식이 다르면 보내지 않고, 틀리거나 여러 번 틀리면 알린다', async ({ page, server }) => {
  await enter(page, server);
  await button(page, 'Mac 등록').click();
  const input = page.getByLabel('Mac 등록 코드');
  await input.fill('HV4K');
  await button(page, '코드 확인').click();
  await expect(page.getByRole('alert')).toContainText('8자리');
  expect(server.failures).toBe(0);
  await input.fill('AAAA-AAAA');
  await button(page, '코드 확인').click();
  await expect(page.getByRole('alert')).toContainText('유효 시간이 지났습니다.');
  await expect(input).toHaveAttribute('aria-invalid', 'true');

  // 이름을 정하는 사이에 코드가 만료되면 코드 입력으로 돌아온다.
  await input.fill(PAIRING);
  await button(page, '코드 확인').click();
  await page.getByLabel('기기 이름').fill('a/b');
  await button(page, '등록하고 연결 확인').click();
  await expect(page.getByRole('alert')).toContainText('빗금');
  server.pairingLive = false;
  await page.getByLabel('기기 이름').fill('작업실 Mac');
  await button(page, '등록하고 연결 확인').click();
  await expect(input).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('유효 시간이 지났습니다.');

  server.failures = 5;
  await button(page, '코드 확인').click();
  await expect(page.getByRole('alert')).toContainText('10분 뒤에');
  await button(page, '취소').click();
  await expect(title(page, '연결 상태')).toBeVisible();
});

test('Mac을 원격 해제하면 서버 목록으로 결과를 확인하고, 취소하면 초점이 돌아온다', async ({ page, server }) => {
  const mac = await enter(page, server);
  const open = button(page, '작업용 Mac 원격 해제');
  await open.click();
  await expect(title(page, '작업용 Mac을 해제할까요?')).toBeFocused();
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 그대로, iaser 서버: 이 Mac의 로그인을 끝냄, 작업용 Mac: 해제할 기기');
  await button(page, '취소').click();
  await expect(open).toBeFocused();
  expect(mac.revoked_at).toBeNull();

  await open.click();
  await button(page, '원격 해제').click();
  await expect(title(page, '작업용 Mac을 해제했습니다')).toBeFocused();
  expect(mac.revoked_at).not.toBeNull();
  await expect(wall(page)).toHaveAccessibleName(/작업용 Mac: 해제됨$/);
  await button(page, '닫기').click();
  await expect(title(page, '연결 상태')).toBeFocused();
  await expect(table(page)).not.toContainText('작업용 Mac');
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 연결됨, iaser 서버: 연결됨');
});

test('다른 브라우저를 해제할 때 해제할 대상을 이 브라우저라고 부르지 않는다', async ({ page, server }) => {
  const phone = server.addDevice('browser', 'iPhone의 Safari');
  await enter(page, server);
  await button(page, 'iPhone의 Safari 원격 해제').click();
  await expect(title(page, 'iPhone의 Safari를 해제할까요?')).toBeFocused();
  // 이 브라우저는 지금 쓰는 브라우저 하나뿐이고 그대로 남는다.
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 그대로, iaser 서버: 그 브라우저의 로그인을 끝냄, iPhone의 Safari: 해제할 기기, 작업용 Mac: 등록됨, 접속 여부 모름');
  const main = page.getByRole('main');
  await expect(main).toContainText('서버가 그 브라우저의 로그인을 바로 끝냅니다.');
  await expect(main).toContainText('그 브라우저는 서버의 기록을');
  await expect(main).toContainText('그 브라우저에서 추가한 예비 인증 앱으로는');
  await expect(main).not.toContainText('이 브라우저');

  await button(page, '원격 해제').click();
  await expect(title(page, 'iPhone의 Safari를 해제했습니다')).toBeFocused();
  expect(phone.revoked_at).not.toBeNull();
  await expect(wall(page)).toHaveAccessibleName(/^이 브라우저: 그대로, .*iPhone의 Safari: 해제됨/);
  await expect(main).toContainText('서버가 그 브라우저의 로그인을 끝냈습니다.');
  await expect(main).not.toContainText('이 브라우저');
});

test('다른 기기에서 이 브라우저를 해제하면 로그인으로 돌아가 이유를 알린다', async ({ page, server }) => {
  await enter(page, server);
  server.revoke(server.devices.find((device) => device.kind === 'browser')!);
  await expect(page.getByText('서버가 이 기기의 로그인을 끝냈습니다.')).toBeVisible({ timeout: 10_000 });
  await expect(wall(page)).not.toHaveAccessibleName(/Mac/);
  expect(await page.evaluate(() => localStorage.getItem('iaser.auth'))).toBeNull();
});

test('세션이 만료되면 만료를 알리고 다시 로그인할 수 있다', async ({ page, server }) => {
  server.tokenSeconds = 1;
  server.addFactor('verified');
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await expect(title(page, '인증 앱 코드')).toBeVisible();
  server.sessions.clear();
  await page.waitForTimeout(1_500);
  await page.reload();
  await expect(page.getByText('로그인이 끝났습니다.')).toBeVisible();
  server.tokenSeconds = 3600;
  await signIn(page);
  await expect(title(page, '인증 앱 코드')).toBeVisible();
});

test('끊기면 입력과 로그인을 지우지 않고 알리며, 돌아오면 이어서 쓴다', async ({ page, server }) => {
  await page.goto('/');
  server.down = true;
  await signIn(page);
  await expect(page.getByRole('alert')).toContainText('서버에 연결하지 못했습니다.');
  await expect(page.getByLabel('비밀번호')).toHaveValue(PASSWORD);
  await expect(page.getByLabel('비밀번호')).toHaveAttribute('aria-invalid', 'false');
  server.down = false;
  await enter(page, server);

  server.down = true;
  await expect(wall(page)).toHaveAccessibleName(/iaser 서버: 연결 끊김, 작업용 Mac: 지금 확인할 수 없음/, { timeout: 10_000 });
  await expect(title(page, '서버와 연결이 끊겼습니다')).toBeVisible();
  await expect(page.getByRole('status')).toContainText('인터넷 연결을 확인하세요.');
  await expect(page.getByText('마지막 확인')).toBeVisible();
  await button(page, '작업용 Mac 원격 해제').click();
  await button(page, '원격 해제').click();
  await expect(page.getByRole('alert')).toContainText('서버에 연결하지 못했습니다.');
  await expect(page.getByRole('alert')).toContainText('해제하지 못했습니다.');
  await page.reload();
  await expect(title(page, '서버에 연결하지 못했습니다')).toBeVisible();
  server.down = false;
  await button(page, '다시 시도').click();
  await expect(title(page, '연결 상태')).toBeVisible();
  await expect(wall(page)).toHaveAccessibleName(/iaser 서버: 연결됨/);
});

test('기기 목록의 답이 주기보다 늦어도 해제를 반영하고, 해제 뒤에는 해제 전의 답을 결과로 쓰지 않는다', async ({ page, server }) => {
  test.setTimeout(60_000);
  await enter(page, server);
  const other = server.addDevice('mac', '서재 Mac');
  await expect(table(page)).toContainText('서재 Mac', { timeout: 10_000 });
  server.listDelay = 6_000;
  server.revoke(other);
  await expect(table(page)).not.toContainText('서재 Mac', { timeout: 20_000 });

  await button(page, '작업용 Mac 원격 해제').click();
  await button(page, '원격 해제').click();
  await expect(title(page, '작업용 Mac을 해제했습니다')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(7_000);
  await expect(title(page, '작업용 Mac을 해제했습니다')).toBeVisible();
  await button(page, '닫기').click();
  await expect(table(page)).not.toContainText('작업용 Mac');
});

test('서버가 답하지 않으면 연결됨으로 남지 않는다', async ({ page, server }) => {
  test.setTimeout(60_000);
  await enter(page, server);
  server.listSilent = true;
  await expect(wall(page)).toHaveAccessibleName(/연결 끊김/, { timeout: 25_000 });
  server.listSilent = false;
  await expect(wall(page)).not.toHaveAccessibleName(/연결 끊김/, { timeout: 10_000 });
});

test('다른 탭에서 로그아웃하면 이유를 알리고, 다시 로그인하면 새 기기를 이 브라우저로 표시한다', async ({ page, context, server }) => {
  await enter(page, server);
  const other = await context.newPage();
  await other.goto('/');
  await expect(title(other, '연결 상태')).toBeVisible();
  // 이 탭은 가려져 있어 다른 탭의 로그아웃과 로그인을 나중에 한꺼번에 안다.
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
  await button(other, '로그아웃').click();
  await signIn(other);
  await enterCode(other);
  await expect(title(other, '연결 상태')).toBeVisible();
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: false }));
  // 지금 브라우저에는 해제 단추가 없으므로 남은 하나는 로그인이 끝난 옛 기기여야 한다.
  const others = page.getByRole('button', { name: / 원격 해제$/ }).and(page.getByRole('button', { name: /Chrome/ }));
  await expect(others).toHaveCount(1, { timeout: 10_000 });
  await expect(others).toHaveAccessibleDescription(/로그인 끝남/, { timeout: 10_000 });

  await button(other, '로그아웃').click();
  await expect(page.getByText('다른 탭에서 로그아웃했거나')).toBeVisible({ timeout: 10_000 });
});

test('끊김이 아닌 오류 화면에서는 로그아웃해 빠져나온다', async ({ page, server }) => {
  await enter(page, server);
  server.userFails = true;
  await page.reload();
  await expect(title(page, '상태를 확인하지 못했습니다')).toBeVisible();
  await button(page, '로그아웃').click();
  await expect(title(page, 'iaser에 로그인')).toBeVisible();
});

test('다른 계정으로 로그인한 뒤 확인에 실패해도 앞 계정의 이메일을 보이지 않는다', async ({ page, context, server }) => {
  await enter(page, server);
  const shown = page.getByRole('banner').getByRole('code');
  await expect(shown).toHaveText('u•••@example.com');
  await button(page, '로그아웃').click();
  server.email = 'next@example.com';
  server.userFails = true;
  await signIn(page, PASSWORD, server.email);
  await expect(title(page, '상태를 확인하지 못했습니다')).toBeVisible();
  await expect(shown).toHaveText('n•••@example.com');
  // 끊겨서 세션의 주인을 확인하지 못하면 아무 이메일도 보이지 않는다.
  await context.setOffline(true);
  await button(page, '다시 시도').click();
  await expect(title(page, '서버에 연결하지 못했습니다')).toBeVisible();
  await expect(shown).toHaveCount(0);
});

test('다른 탭이 계정을 바꾼 뒤 확인에 실패해도 앞 계정의 이메일을 보이지 않는다', async ({ page, context, server }) => {
  await enter(page, server);
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: true }));
  const other = await context.newPage();
  await other.goto('/');
  await button(other, '로그아웃').click();
  server.email = 'next@example.com';
  await signIn(other, PASSWORD, server.email);
  await enterCode(other);
  await expect(title(other, '연결 상태')).toBeVisible();
  server.userFails = true;
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, value: false }));
  await expect(title(page, '상태를 확인하지 못했습니다')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('banner').getByRole('code')).toHaveText('n•••@example.com');
});

for (const [name, minutes] of [['빨라도', 120], ['느려도', -120]] as const) {
  test(`기기 시계가 두 시간 ${name} 로그인하고, 토큰을 되풀이해 갱신하지 않는다`, async ({ page, server }) => {
    server.tokenSeconds = 600;
    await page.addInitScript((shift) => {
      const now = Date.now;
      Date.now = () => now() + shift;
    }, minutes * 60_000);
    await enter(page, server);
    await page.waitForTimeout(6_000);
    await expect(title(page, '연결 상태')).toBeVisible();
    expect(server.requests.filter((request) => request.includes('grant_type=refresh_token'))).toEqual([]);
  });
}

test('이름이 같은 기기는 등록 시각으로 구별하고, 쓰는 이름으로는 등록하지 않는다', async ({ page, server }) => {
  const mac = await enter(page, server);
  mac.created_at = '2026-12-20T01:02:00Z';
  const at = await page.evaluate((iso) => new Date(iso).toLocaleString('sv-SE').slice(5, 16).replace('-', '.'), mac.created_at);
  await expect(button(page, '작업용 Mac 원격 해제')).toHaveAccessibleDescription(new RegExp(at.replace('.', '\\.')), { timeout: 10_000 });
  await button(page, '작업용 Mac 원격 해제').click();
  await expect(button(page, '원격 해제')).toHaveAccessibleDescription(new RegExp(`작업용 Mac.*${at.replace('.', '\\.')}`));
  await button(page, '취소').click();

  await button(page, 'Mac 등록').click();
  await page.getByLabel('Mac 등록 코드').fill(PAIRING);
  await page.keyboard.press('Enter');
  await button(page, '등록하고 연결 확인').click();
  await expect(page.getByRole('alert')).toContainText('이미 쓰는 이름입니다.');
  expect(server.pairingLive).toBe(true);
});

test('승인의 답을 잃고 다시 눌러도 틀린 코드라고 하지 않는다', async ({ page, server }) => {
  await enter(page, server);
  await button(page, 'Mac 등록').click();
  await page.getByLabel('Mac 등록 코드').fill(PAIRING);
  await page.keyboard.press('Enter');
  await page.getByLabel('기기 이름').fill('서재 Mac');
  server.approveLost = true;
  await button(page, '등록하고 연결 확인').click();
  await expect(page.getByRole('alert')).toContainText('서버에 연결하지 못했습니다.');
  server.approveLost = false;
  await button(page, '등록하고 연결 확인').click();
  await expect(page.getByRole('alert')).toContainText('앞서 보낸 승인이 처리됐을 수 있습니다.');
});

test('이 기기의 시계가 틀리면 코드의 남은 시간을 지어내거나 지났다고 하지 않는다', async ({ page, server }) => {
  await page.addInitScript(() => {
    const now = Date.now;
    Date.now = () => now() + 7_200_000;
  });
  await enter(page, server);
  await button(page, 'Mac 등록').click();
  await page.getByLabel('Mac 등록 코드').fill(PAIRING);
  await page.keyboard.press('Enter');
  await page.getByLabel('기기 이름').fill('서재 Mac');
  await page.keyboard.press('Enter');
  await expect(title(page, '이제 Mac에서 로그인하세요')).toBeVisible();
  await expect(page.getByText('이 코드를 쓸 수 있는 시간')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('코드의 시간이 지난 것으로 보여도 단정하지 않고, 등록을 마친 화면도 끊기면 연결됨으로 남지 않는다', async ({ page, server }) => {
  await enter(page, server);
  await button(page, 'Mac 등록').click();
  await page.getByLabel('Mac 등록 코드').fill(PAIRING);
  await page.keyboard.press('Enter');
  await page.getByLabel('기기 이름').fill('서재 Mac');
  await page.keyboard.press('Enter');
  await expect(page.getByText('이 코드를 쓸 수 있는 시간')).toBeVisible();
  // 코드를 확인한 뒤 이 기기의 시계만 앞으로 간 것과 같다. 서버는 아직 코드를 받는다.
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 660_000;
  });
  await expect(page.getByRole('alert')).toContainText('지났을 수 있습니다. Mac에서 로그인이 되지 않으면 새 코드를 받아');
  await expect(wall(page)).toHaveAccessibleName(/서재 Mac: Mac에서 로그인하세요$/);
  server.down = true;
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 인터넷 연결 확인, iaser 서버: 연결 끊김, 서재 Mac: 지금 확인할 수 없음', { timeout: 10_000 });

  server.down = false;
  server.addDevice('mac', '서재 Mac');
  await expect(title(page, 'Mac 등록을 마쳤습니다')).toBeVisible({ timeout: 10_000 });
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 연결됨, iaser 서버: 연결됨, 서재 Mac: 등록됨, 접속 여부 모름');
  server.down = true;
  await expect(wall(page)).toHaveAccessibleName('이 브라우저: 인터넷 연결 확인, iaser 서버: 연결 끊김, 서재 Mac: 지금 확인할 수 없음', { timeout: 10_000 });
});

test('인증 앱이 셋이면 전환 링크가 말한 앱으로 간다', async ({ page, server }) => {
  server.addTwoApps();
  server.addFactor('verified', '셋째 앱');
  await page.goto('/');
  await signIn(page);
  const app = (name: string) => page.getByRole('group', { name: `${name}의 6자리 코드`, exact: true });
  await button(page, '다른 인증 앱 사용').click();
  await expect(app('예비 인증 앱 1')).toBeVisible();
  await button(page, '다른 인증 앱 사용').click();
  await expect(app('예비 인증 앱 2')).toBeVisible();
  await enterCode(page);
  await expect(page.getByRole('alert')).toContainText('README');
  await button(page, '첫 인증 앱 사용').click();
  await expect(app('인증 앱')).toBeVisible();
});

test('다른 탭이 등록을 새로 시작해도 방금 확인한 인증 앱을 지우지 않는다', async ({ page, context, server }) => {
  await page.goto('/');
  await signIn(page);
  await expect(title(page, '인증 앱 등록')).toBeVisible();
  let release = () => {};
  server.holdDelete = new Promise((resolve) => (release = resolve));
  const other = await context.newPage();
  await other.goto('/');
  await expect.poll(() => server.requests.some((request) => request.startsWith('DELETE'))).toBe(true);
  await enterCode(page);
  await page.waitForTimeout(500);
  release();
  await expect(other.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(server.verifiedDeleted).toBe(0);
});

test('다른 탭이 인증 앱 작업을 끝내지 않으면 30초 뒤에 멈추고 할 일을 알린다', async ({ page, context, server }) => {
  test.setTimeout(60_000);
  const stuck = await context.newPage();
  await stuck.goto('/');
  await stuck.evaluate(() => void navigator.locks.request('iaser.factors', () => new Promise(() => {})));
  await page.goto('/');
  await signIn(page);
  await expect(page.getByRole('heading', { level: 1, name: '상태를 확인하지 못했습니다' })).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText('탭을 닫고 다시 시도하세요.')).toBeVisible();
  expect(server.factors).toEqual([]);
  await stuck.close();
  await button(page, '다시 시도').click();
  await expect(title(page, '인증 앱 등록')).toBeVisible();
});

test('저장된 로그인이 깨져 있으면 없는 것으로 보고 다시 로그인할 수 있다', async ({ page, server }) => {
  server.addFactor('verified');
  await page.goto('/');
  await page.evaluate(() => localStorage.setItem('iaser.auth', '{"access_token":'));
  await page.reload();
  await signIn(page);
  await expect(title(page, '인증 앱 코드')).toBeVisible();
});

test('서버의 답을 기다리는 단추는 진행 중임을 알린다', async ({ page, server }) => {
  server.addFactor('verified');
  server.addDevice('mac', '작업용 Mac');
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeVisible();
  server.listDelay = 1_000;
  await button(page, '건너뛰고 연결 상태 보기').click();
  await expect(button(page, '확인 중')).toHaveAttribute('aria-busy', 'true');
  await expect(title(page, '연결 상태')).toBeVisible();
});

test.describe('QR 코드', () => {
  // 실제 QR 코드는 모듈이 더 많아 한 모듈이 정수 픽셀로 떨어지지 않는다. 배율로 같은 조건(8.8px)을 만든다.
  test.use({ deviceScaleFactor: 1.5 });

  test('서버가 주는 작은 QR 코드도 모듈 사이에 틈이 없다', async ({ page, server }) => {
    await page.goto('/');
    await signIn(page);
    await expect(title(page, '인증 앱 등록')).toBeVisible();
    const shot = (await page.getByRole('img', { name: /QR 코드/ }).screenshot()).toString('base64');
    expect(server.factors).toHaveLength(1);
    // 왼쪽 위 위치 표시의 맨 윗줄 7모듈은 모두 검은색이다. 한 줄에 다른 색이 섞이면 틈이다.
    const colors = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
      const draw = canvas.getContext('2d')!;
      draw.drawImage(image, 0, 0);
      const size = image.width / 49;
      const line = draw.getImageData(Math.ceil(size * 4) + 1, Math.round(size * 4.5), Math.floor(size * 7) - 2, 1).data;
      return [...new Set(Array.from({ length: line.length / 4 }, (_, i) => line.slice(i * 4, i * 4 + 3).join()))];
    }, shot);
    expect(colors).toEqual(['31,32,28']);
  });
});

for (const width of [320, 390]) {
  test(`${width} 폭에서 누르는 것은 모두 높이가 44px 이상이다`, async ({ page, server }) => {
    await page.setViewportSize({ width, height: 760 });
    const small = () => page.locator('button, a, input').evaluateAll((items) => items
      .map((item) => ({ name: item.textContent || item.getAttribute('aria-label') || item.id, box: item.getBoundingClientRect() }))
      .filter(({ box }) => box.height < 44 || box.width < 44).map(({ name, box }) => `${name} ${box.width}x${box.height}`));
    await page.goto('/');
    await expect(title(page, 'iaser에 로그인')).toBeVisible();
    expect(await small()).toEqual([]);
    await signIn(page);
    await expect(title(page, '인증 앱 등록')).toBeVisible();
    expect(await small()).toEqual([]);
    await button(page, '설정 키로 등록').click();
    expect(await small()).toEqual([]);
    await button(page, 'QR 코드로 등록').click();
    await enterCode(page);
    await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeVisible();
    expect(await small()).toEqual([]);
    await button(page, '건너뛰고 Mac 등록').click();
    await expect(page.getByLabel('Mac 등록 코드')).toBeVisible();
    expect(await small()).toEqual([]);
    server.addDevice('mac', '작업용 Mac');
    await button(page, '나중에 등록').click();
    await button(page, '작업용 Mac 원격 해제').click({ timeout: 10_000 });
    expect(await small()).toEqual([]);
  });
}

for (const [width, height] of [[844, 390], [667, 375]] as const) {
  test(`${width}×${height} 가로 휴대폰에서 제목과 첫 입력이 첫 화면에 보이고 QR 코드는 찍을 수 있다`, async ({ page, server }) => {
    await page.setViewportSize({ width, height });
    const inView = async (name: string, input: Locator) => {
      await expect(title(page, name)).toBeInViewport({ ratio: 1 });
      await expect(input).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => [scrollY, document.documentElement.scrollWidth])).toEqual([0, width]);
    };
    await page.goto('/');
    await inView('iaser에 로그인', page.getByLabel('이메일'));
    await signIn(page);
    await expect(title(page, '인증 앱 등록')).toBeVisible();
    await inView('인증 앱 등록', digit(page, 1));
    const qr = page.getByRole('img', { name: '첫 인증 앱 등록용 QR 코드' });
    await expect(qr).toBeInViewport({ ratio: 1 });
    expect((await qr.boundingBox())!.width).toBeGreaterThanOrEqual(240);
    await enterCode(page);
    await button(page, '건너뛰고 Mac 등록').click();
    await inView('Mac에 표시된 코드 입력', page.getByLabel('Mac 등록 코드'));
    server.addDevice('mac', '작업용 Mac');
    await button(page, '나중에 등록').click();
    // 그림을 접어도 기기의 상태는 글로 남는다.
    await expect(page.getByRole('banner').getByText('등록됨, 접속 여부 모름').or(page.getByRole('banner').getByText('접속 여부 모름', { exact: true })).filter({ visible: true })).toBeInViewport({ ratio: 1, timeout: 10_000 });
    await button(page, '로그아웃').click();
    await signIn(page);
    await expect(title(page, '인증 앱 코드')).toBeVisible();
    await inView('인증 앱 코드', digit(page, 1));
  });
}

test('Mac 등록을 미루면 새로 고치거나 다시 로그인해도 바로 연결 상태가 나온다', async ({ page, server }) => {
  server.addTwoApps();
  await page.goto('/');
  await signIn(page);
  await enterCode(page);
  await expect(title(page, 'Mac에 표시된 코드 입력')).toBeVisible();
  await page.reload();
  await expect(title(page, 'Mac에 표시된 코드 입력')).toBeVisible();
  await button(page, '나중에 등록').click();
  await expect(title(page, '연결 상태')).toBeVisible();
  await page.reload();
  await expect(title(page, '연결 상태')).toBeVisible();
  await expect(button(page, 'Mac 등록')).toBeVisible();
  await button(page, '로그아웃').click();
  await signIn(page);
  await enterCode(page);
  await expect(title(page, '연결 상태')).toBeVisible();
});

test('세로로 든 작은 휴대폰에서는 주소창이 보여 창이 낮아져도 벽의 그림을 접지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 553 });
  await page.goto('/');
  await expect(title(page, 'iaser에 로그인')).toBeVisible();
  expect((await page.getByRole('banner').boundingBox())!.height).toBe(280);
});

test('휴대폰 벽도 등록한 Mac의 접속 여부를 모른다고 말한다', async ({ page, server }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await enter(page, server);
  const state = page.getByRole('banner').getByText('접속 여부 모름', { exact: true });
  await expect(state).toBeVisible();
  expect(await state.evaluate((item) => item.scrollWidth <= item.clientWidth)).toBe(true);
});

test('긴 이름과 좁은 창에서도 화면이 옆으로 넘치지 않는다', async ({ page, server }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const long = '회의실 옆 자료 정리와 야간 빌드를 함께 맡는 아주 긴 이름의 맥북 프로 16인치 2023년형 예비 기기';
  server.addDevice('mac', long);
  server.addDevice('browser', 'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW');
  await enter(page, server);
  await button(page, `${long} 원격 해제`).click();
  const width = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  expect(await width()).toBe(320);
  await button(page, '취소').click();
  await button(page, 'Mac 등록').click();
  expect(await width()).toBe(320);
});

test('화소 글자는 등록 코드에 쓰는 글자를 빠짐없이 서로 다르게 그린다', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261222000000_devices_projects.sql', import.meta.url), 'utf8');
  const alphabet = /c_alphabet constant text := '(\w+)'/.exec(sql)![1]!;
  expect(Object.keys(FONT).sort()).toEqual([...alphabet].sort());
  expect(new Set(Object.values(FONT)).size).toBe(alphabet.length);
  for (const glyph of Object.values(FONT)) expect(glyph).toMatch(/^([01][0-9a-f]\/){6}[01][0-9a-f]$/);
});

test('화소 벽은 창 크기와 화면 배율에 맞춰 다시 그리고, 움직임 줄이기에서는 처음부터 켜져 있다', async ({ page, server }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await enter(page, server);
  // 이 브라우저와 서버 사이에는 둘을 잇는 선만 있다. 켜진 화소는 글자색(#EFECE2)이다.
  const wire = () => wall(page).evaluate((canvas: HTMLCanvasElement) => {
    const { width, height } = canvas;
    const { data } = canvas.getContext('2d')!.getImageData(width * 0.34, height * 0.47, width * 0.05, height * 0.04);
    return { ratio: Math.round((width / canvas.clientWidth) * 10) / 10, lit: data.some((red, i) => i % 4 === 0 && red === 239) };
  });
  for (const width of [1280, 1440, 900, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(wire).toEqual({ ratio: 2, lit: true });
  }
});

test('서비스 워커가 있어도 API 응답을 저장하지 않는다', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  const server = await new FakeSupabase().attach(context);
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await enter(page, server);
  const cached = await page.evaluate(async () =>
    (await Promise.all((await caches.keys()).map(async (name) => (await caches.open(name)).keys()))).flat().map((request) => request.url));
  expect(cached.length).toBeGreaterThan(0);
  expect(cached.filter((url) => url.startsWith(HOST))).toEqual([]);
  await context.close();
});

test('데스크톱 앱의 CSP에서도 로그인과 QR 코드가 막히지 않는다', async ({ page, server, baseURL }) => {
  const config = JSON.parse(readFileSync(new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const csp = (config.app.security.csp as string).replace('https://*.supabase.co', HOST);
  expect(csp).toContain(HOST);
  const errors: string[] = [];
  page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
  await page.route(`${baseURL}/`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.goto('/');
  await signIn(page);
  await expect(page.getByRole('img', { name: '첫 인증 앱 등록용 QR 코드' })).toHaveJSProperty('naturalWidth', 147);
  expect(server.factors).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('환경 변수가 없으면 빠진 이름을 화면에 알린다', async ({ page, baseURL }, info) => {
  const out = info.outputPath('no-env');
  execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', out], {
    cwd: fileURLToPath(new URL('../apps/web', import.meta.url)),
    env: { ...process.env, VITE_SUPABASE_URL: '', VITE_SUPABASE_PUBLISHABLE_KEY: '' },
  });
  const files = readdirSync(out, { recursive: true }) as string[];
  await page.route(`${baseURL}/**`, (route) => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    return files.includes(path) ? route.fulfill({ path: `${out}/${path}` }) : route.fulfill({ status: 404 });
  });
  await page.goto('/');
  await expect(title(page, '서버 설정이 필요합니다')).toBeVisible();
  await expect(page.getByRole('main').getByRole('listitem')).toHaveText(['VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY']);
});

test.describe('휴대폰', () => {
  const { viewport, userAgent, isMobile, hasTouch } = devices['Pixel 7'];
  test.use({ viewport, userAgent, isMobile, hasTouch });

  test('설정 키 복사로 시작하고, 복사하지 못해도 등록할 수 있다', async ({ page, context, server }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    await signIn(page);
    await expect(button(page, '설정 키 복사')).toBeFocused();
    await button(page, '설정 키 복사').tap();
    await expect(page.getByRole('status')).toContainText('설정 키를 복사했습니다.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SECRET);

    await button(page, '설정 키 다시 보기').tap();
    await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new Error('막힘'))));
    await button(page, '설정 키 복사').tap();
    await expect(page.getByRole('alert')).toContainText('복사하지 못했습니다.');
    await enterCode(page);
    await expect(title(page, '예비 인증 앱도 등록할까요?')).toBeVisible();
    expect(server.factors[0]!.status).toBe('verified');
  });
});
