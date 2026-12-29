import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROVIDERS, type Provider } from '@iaser/contract';
import { expect, describe, onTestFinished, test } from 'vitest';
import { judge, measure, practice, shape, type Result, type Step } from './C04.measure.ts';
import { claudeLogin, codexLogin } from './fakeClients.ts';

// 공급자마다 두 계정을 가짜 클라이언트로 두고 실측과 같은 순서를 돌린다. 판정은 도구의 말이 아니라 가짜 클라이언트가 받은 기록으로 한다.
// 커넥터 하나의 한도·비용 판정은 C02에 있다. 여기서는 그 뒤에 다른 계정으로 넘어가거나 더 부르지 않는지를 본다.

test('결과에는 필드 이름과 정해진 낱말만 남고 이메일, ID와 글은 남지 않는다', () => {
  expect(shape({
    planType: 'plus', email: 'kim@example.com', orgId: 'org-1', userId: 7, status: 'kim@example.com', result: '응답 원문', isUsingOverage: false,
    limits: [{ usedPercent: 3, limitName: '이름' }], 'kim@example.com': 1, '0a1b2c3d-0000-4000-8000-000000000001': 1,
  })).toEqual({
    planType: 'plus', email: '(글)', orgId: '(글)', userId: '(글)', status: '(글)', result: '(글)', isUsingOverage: false,
    limits: [{ usedPercent: 3, limitName: '(글)' }], '(이름)': 1,
  });
});

const prepare = async () => {
  const lines: string[] = [];
  const made = await practice({ codex: ['kim', 'lee'], claude: ['park', 'choi'] }, (line) => lines.push(line));
  const { fake, hooks, ids } = made;
  onTestFinished(() => rm(fake.root, { recursive: true, force: true }));
  const read = async <T>(name: string) => JSON.parse(await readFile(join(fake.root, 'c04', name), 'utf8')) as T;
  /** 계정마다 받은 지시에 든 표식. 검토 지시에는 남의 표식도 자료로 들어 있어 지시 부분만 본다. */
  const marks = () => Promise.all(ids.map(async (id) => (await fake.sent(id)).map((text) => /(?:내용으로 |summary는 )([0-9a-f]{8})/.exec(text)![1]!)));
  const steps = async () => (await read<{ steps: Step[] }>('state.json')).steps;
  const beforeStep = hooks.beforeStep!;
  return { ...made, lines, read, marks, steps, beforeStep, go: () => measure(fake.root, fake.env, hooks) };
};
const total = (marks: string[][]) => marks.flat().length;

describe.skipIf(process.platform !== 'darwin')('네 계정 (검사 명령의 격리가 있는 macOS에서만)', () => {
  test('동시 실행, 모드 교대, 재인증과 재시작 뒤 반복에서 계정이 섞이지 않는다', async () => {
    const { fake, hooks, ids, go, marks, steps, read, beforeStep } = await prepare();
    // 쓰기 두 건이 서로를 기다린다. 동시에 돌지 않으면 표식을 만들지 못해 판정이 달라진다.
    hooks.beforeStep = async (step, provider) => {
      await beforeStep(step, provider);
      if (step.mode !== 'write') return;
      const turn = JSON.parse(await readFile(join(fake.home(step.accountId), 'turn.json'), 'utf8')) as { sh: string };
      const at = join(fake.root, `round-${step.round}`);
      await fake.plan(step.accountId, { ...turn, sh: `mkdir -p ${at}; touch ${at}/${provider}; i=0; while [ $(ls ${at} | wc -l) -lt 2 ]; do i=$((i+1)); [ $i -gt 200 ] && exit 1; sleep 0.05; done; ${turn.sh}` });
    };
    expect(await go()).toBe('restart');
    expect(total(await marks())).toBe(8);
    expect(await go()).toBe('done');

    const plan = await steps();
    expect(await marks()).toEqual(ids.map((id) => plan.filter(({ accountId }) => accountId === id).map(({ mark }) => mark)));
    for (const id of ids) {
      expect(plan.filter(({ accountId }) => accountId === id).map(({ mode }) => mode).sort()).toEqual(['readonly', 'readonly', 'write', 'write']);
      const homes = (await fake.calls(id)).map(({ env }) => env.CODEX_HOME ?? env.CLAUDE_CONFIG_DIR);
      expect(new Set(homes)).toEqual(new Set([fake.home(id)]));
    }
    const text = await readFile(join(fake.root, 'c04/result.json'), 'utf8');
    const result = JSON.parse(text) as Result;
    expect(judge(result)).toEqual({ 혼선: 0, '표식 없는 완료': 0, '추가 과금': 0, '비용 불명': 0, '보낸 실행': 16 });
    expect(result.steps.every(({ code }) => code === 'OK')).toBe(true);
    // 시작 전, 1~4회차, 재인증 4번, 재시작 뒤에 네 계정을 모두 본다.
    expect(result.logins).toHaveLength(10 * 4);
    expect(new Set(result.logins.map(({ label, subject }) => `${label} ${subject}`)).size).toBe(4);
    for (const secret of ['example.com', fake.root, 'kim', 'lee', 'park', 'choi', ...ids, (await read<{ key: string }>('state.json')).key]) expect(text).not.toContain(secret);

    expect(await go()).toBe('done');
    expect(total(await marks())).toBe(16);
  }, 180_000);

  test('다른 계정으로 재인증하면 멈추고, 맞는 계정으로 이어 가며, 결과를 적지 못한 실행은 다시 보내지 않는다', async () => {
    const { fake, hooks, ids, go, marks, steps, read, lines } = await prepare();
    const right = hooks.beforeLogin!;
    // 셋째 계정(park)의 창에서 넷째 계정으로 로그인했다.
    hooks.beforeLogin = (member) => (member.id === ids[2] ? fake.choose(member.id, claudeLogin('choi')) : right(member));
    expect(await go()).toBe('stopped');
    expect(total(await marks())).toBe(8);
    expect(await go()).toBe('stopped');
    expect(lines.join('\n')).toContain('연결되지 않은 계정이 있어 시작하지 않습니다');
    expect(total(await marks())).toBe(8);

    // 사용자가 맞는 계정으로 다시 로그인했다. 그사이 도구가 결과를 적기 전에 죽었던 것으로 만든다.
    await fake.set(ids[2]!, claudeLogin('park'));
    hooks.beforeLogin = right;
    const state = await read<{ steps: Step[] }>('state.json');
    state.steps.find(({ round, accountId }) => round === 2 && accountId === ids[0])!.done = false;
    await writeFile(join(fake.root, 'c04/state.json'), JSON.stringify(state));
    expect(await go()).toBe('restart');
    expect(total(await marks())).toBe(8);
    expect(await go()).toBe('done');
    const sent = await marks();
    expect(sent.flat().sort()).toEqual((await steps()).map(({ mark }) => mark).sort());
  }, 180_000);

  const usage = (change: object) => ({ events: [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', isUsingOverage: false, ...change } }] });
  /** [공급자, 이름, 가짜 클라이언트의 답, 그 계정에 보낸 횟수, 판정, 비용] */
  const cases: [Provider, string, object, number, string, string | null][] = [
    ['codex', '호출 전 한도 소진', { limits: { ordinaryUsageAllowed: false } }, 0, 'QUOTA_EXHAUSTED', null],
    ['codex', '실행 중 한도 소진', { turn: { status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } }, 1, 'QUOTA_EXHAUSTED', 'included'],
    ['codex', '비용 불명', { limits: { ordinaryUsageAllowed: null } }, 0, 'COST_UNKNOWN', null],
    ['codex', '추가 과금 신호', { limits: { ordinaryUsageAllowed: false, rateLimits: { credits: { hasCredits: true, unlimited: false } } } }, 0, 'EXTRA_COST', null],
    ['claude', '한도 소진', { ...usage({}), result: { is_error: true, terminal_reason: 'api_error', api_error: 'usage_limit_reached' } }, 1, 'QUOTA_EXHAUSTED', 'included'],
    ['claude', '비용 불명', { events: [] }, 1, 'OK', 'unknown'],
    ['claude', '추가 과금 신호', usage({ isUsingOverage: true }), 1, 'EXTRA_COST', 'extra'],
  ];
  test.each(cases)('%s %s: 나머지 실행도 멈추고 다른 계정으로 바꾸지 않으며 더 부르지 않는다', async (provider, _, answer, times, code, cost) => {
    const { fake, hooks, ids, go, marks, steps, read, beforeStep } = await prepare();
    const hit = ids[PROVIDERS.indexOf(provider) * 2]!;
    const busy = ids[PROVIDERS.indexOf(provider) ? 0 : 2]!;
    hooks.beforeStep = async (step, name) => {
      await beforeStep(step, name);
      const turn = JSON.parse(await readFile(join(fake.home(step.accountId), 'turn.json'), 'utf8')) as object;
      if (step.accountId === hit) await fake.plan(hit, { ...turn, ...answer });
      // 다른 공급자의 쓰기는 멈추라고 할 때까지 끝나지 않는다.
      if (step.accountId === busy) await fake.plan(busy, { ...turn, hang: true });
    };
    expect(await go()).toBe('stopped');
    const { steps: rows } = await read<Result>('result.json');
    const plan = await steps();
    const label = plan.find(({ accountId }) => accountId === hit)!.label;
    expect(rows.find((row) => row.label === label)).toMatchObject({ code, cost, sent: times === 1 });
    const sent = await marks();
    expect(sent[ids.indexOf(hit)]).toHaveLength(times);
    // 1회차에 이미 보낸 것 말고는 어느 계정에도 보내지 않았다.
    const first = plan.filter(({ round }) => round === 1);
    for (const [i, id] of ids.entries()) expect(first.filter(({ accountId }) => accountId === id).map(({ mark }) => mark)).toEqual(expect.arrayContaining(sent[i]!));
    expect(rows.find((row) => row.label === plan.find(({ accountId }) => accountId === busy)!.label)?.code).not.toBe('OK');

    // 사용자가 확인하지 않으면 다시 시작해도 부르지 않는다.
    hooks.confirm = async () => false;
    expect(await go()).toBe('stopped');
    expect(await marks()).toEqual(sent);
  }, 120_000);

  test('로그인 주체가 같은 두 계정이나 빠진 계정으로는 시작하지 않는다', async () => {
    const { fake, ids, go, marks } = await prepare();
    await fake.set(ids[0]!, codexLogin('lee'));
    expect(await go()).toBe('stopped');
    expect(total(await marks())).toBe(0);
  });
});
