import childProcess, { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { type Provider } from '@iaser/contract';
import { expect, describe, onTestFinished, test, vi } from 'vitest';
import { lines as listed } from '../apps/runner/src/processes.ts';
import { judge, measure, observe, practice, shape, whose, type Result, type Step } from './C04.measure.ts';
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

test('읽기의 표식은 요약 맨 앞만 보고, 다른 계정의 표식이면 그 계정을 적는다', () => {
  const step = (label: string, mark: string, mode: Step['mode'] = 'readonly') => ({ round: 1, label, mark, mode, accountId: label, runId: mark });
  const mine = step('Claude B', 'aaaaaaaa');
  const steps = [mine, step('Claude A', 'bbbbbbbb', 'write'), step('Claude B', 'cccccccc', 'write')];
  // 자료로 준 사본에 원본의 표식이 있으므로 인용은 정상이다.
  expect(whose('aaaaaaaa 문제 없음. c04-mark.txt의 bbbbbbbb는 무관하다.', mine, steps)).toBe('맞음');
  expect(whose('`aaaaaaaa` 문제 없음', mine, steps)).toBe('맞음');
  expect(whose('bbbbbbbb 문제 없음. aaaaaaaa', mine, steps)).toBe('다른 계정(Claude A)');
  expect(whose('문제 없음. aaaaaaaa, bbbbbbbb', mine, steps)).toBe('없음');
  expect(whose('cccccccc 문제 없음', mine, steps)).toBe('없음');
  expect(whose('bbbbbbbb', steps[2]!, steps)).toBe('다른 계정(Claude A)');
});

test('판정은 불일치와 미확인을 나누고 겹쳐 돈 회차를 센다', () => {
  const row = { round: 1, label: 'Claude A', mode: 'write' as const, code: 'OK', cost: 'included' as const, sent: true, mark: '맞음', account: '일치' as const, session: 'a', seconds: 1 };
  const login = { when: '', label: 'Claude A', status: 'connected', subject: 'x', match: '일치' as const };
  expect(judge({
    seen: { 'Claude A': { events: { '관찰 실패': 2 }, tools: {}, values: {} } },
    logins: [login, { ...login, match: '불일치' }, { ...login, match: '미확인' }],
    steps: [
      { ...row, keychain: { outside: 0, inside: 44 }, from: 0, to: 5 },
      { ...row, label: 'Claude B', session: 'b', account: '불일치', keychain: { outside: 0, inside: 0 }, from: 4, to: 6 },
      { ...row, round: 2, session: 'c', account: '미확인', keychain: { outside: 44, inside: 44 }, from: 7, to: 8 },
      { ...row, round: 2, label: 'Claude B', session: 'd', mark: '다른 계정(Claude A)', keychain: { outside: 0, inside: null }, from: 8, to: 9 },
    ],
  })).toEqual({
    혼선: 2, '자동 전환': 1, '추가 과금': 0, '비용 불명': 0, '표식 없는 완료': 0, '키체인 열림': 1,
    '로그인·세션 미확인': 1, '계정 미확인': 1, '키체인 미확인': 2, '관찰 실패': 2, '겹쳐 돈 회차': 1, '보낸 실행': 4,
  });
});

test('모르는 모양의 출력이 와도 도구가 죽지 않고, 한도 응답은 아는 필드가 빠져도 남긴다', async () => {
  const seen: Result['seen'] = {};
  const { restore } = observe([{ id: 'one', provider: 'codex', alias: 'kim', label: 'Codex A' }], seen, () => 1, () => undefined);
  onTestFinished(restore);
  const lines = [
    { method: 'turn/completed', params: {} }, { id: 1, result: { thread: null } },
    { id: 2, result: { rateLimits: { primary: { usedPercent: 3 } } } },
  ].map((line) => JSON.stringify(line)).join('\n');
  const child = childProcess.spawn(process.execPath, ['-e', `console.log(${JSON.stringify(lines)})`], { env: { CODEX_HOME: '/accounts/one/home' } });
  await new Promise((resolve) => child.on('close', resolve));
  expect(seen['Codex A']!.events['관찰 실패']).toBe(2);
  expect(seen['Codex A']!.values['account/rateLimits/read']).toEqual([{ round: 1, value: { rateLimits: { primary: { usedPercent: 3 } } } }]);
});

test('프로세스 목록을 내다가 신호로 끝난 ps의 잘린 답은 쓰지 않는다', async () => {
  // 잘린 목록에 남은 프로세스가 빠져 있으면 모두 끝난 것으로 오해한다. lsof처럼 다 내고 1로 끝난 답은 쓴다.
  await expect(listed('/bin/sh', ['-c', 'echo 1; exit 1'])).resolves.toEqual(['1', '']);
  await expect(listed('/bin/sh', ['-c', 'echo 1; kill -INT $$; sleep 1'])).rejects.toThrow();
});

test('연습은 실제 ~/.iaser와 그 안, 그곳을 가리키는 링크를 거부하고 아무것도 만들지 않는다', async () => {
  // 가짜 HOME이다. 실제 ~/.iaser는 보지 않는다.
  const home = await mkdtemp(join(tmpdir(), 'c04-home-'));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const real = join(home, '.iaser');
  await mkdir(join(real, 'inner'), { recursive: true });
  await mkdir(join(home, 'practice'), { mode: 0o700 });
  await symlink(real, join(home, 'link'));
  const run = (folder: string) => new Promise((resolve) => {
    childProcess.spawn(process.execPath, [fileURLToPath(new URL('C04.measure.ts', import.meta.url)), '--practice', folder], { env: { ...process.env, HOME: home }, stdio: 'ignore' }).on('close', resolve);
  });
  for (const folder of [real, join(real, 'inner'), join(home, 'link'), join(home, 'link/inner'), join(home, '없음')]) expect(await run(folder), folder).toBe(2);
  expect([await readdir(real), await readdir(join(real, 'inner'))]).toEqual([['inner'], []]);
  // 다른 폴더는 거부하지 않는다. 계정이 없어 1로 끝난다.
  expect(await run(join(home, 'practice'))).toBe(1);
}, 60_000);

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
    expect(judge(result)).toEqual({
      혼선: 0, '자동 전환': 0, '추가 과금': 0, '비용 불명': 0, '표식 없는 완료': 0, '키체인 열림': 0,
      '로그인·세션 미확인': 0, '계정 미확인': 0, '키체인 미확인': 0, '관찰 실패': 0, '겹쳐 돈 회차': 4, '보낸 실행': 16,
    });
    expect(result.steps.every(({ code }) => code === 'OK')).toBe(true);
    // 시작 전, 첫 호출 뒤, 1~4회차, 재인증 4번, 재시작 뒤, 이어 하기 전에 네 계정을 모두 본다.
    expect(result.logins).toHaveLength(12 * 4);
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
    // 첫 호출(park의 읽기) 뒤에 함께 도는 쓰기 두 건. 라벨은 별칭순이라 choi가 Claude A다.
    const [hit, busy] = provider === 'codex' ? [ids[0]!, ids[3]!] : [ids[3]!, ids[0]!];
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

  /** 이 계정의 다음 실행만 바꾼다. */
  const alter = ({ fake, hooks, ids, beforeStep }: Awaited<ReturnType<typeof prepare>>, index: number, change: (turn: { sh?: string }, step: Step) => object | Promise<object>) => {
    hooks.beforeStep = async (step, provider) => {
      await beforeStep(step, provider);
      if (step.accountId !== ids[index]) return;
      const turn = JSON.parse(await readFile(join(fake.home(step.accountId), 'turn.json'), 'utf8')) as { sh: string };
      await fake.plan(step.accountId, { ...turn, ...await change(turn, step) });
    };
  };
  const rowOf = ({ steps }: Result, label: string) => steps.findLast((row) => row.label === label);

  test('첫 호출은 Claude 읽기 하나만 하고, 한도 이벤트가 없으면 나머지를 부르지 않으며, 다시 채울 때만 한 번 더 부른다', async () => {
    const made = await prepare();
    const { hooks, go, marks, read, beforeStep } = made;
    alter(made, 2, () => ({ events: [] }));
    expect(await go()).toBe('stopped');
    expect((await marks()).map(({ length }) => length)).toEqual([0, 0, 1, 0]);
    hooks.beforeStep = beforeStep;
    // 다시 채우지 않겠다고 하면 첫 호출이 확인되지 않은 채로 남아 시작하지 않는다.
    expect(await go()).toBe('stopped');
    expect(total(await marks())).toBe(1);

    const questions: string[] = [];
    hooks.confirm = async (question) => { questions.push(question); return true; };
    expect(await go()).toBe('restart');
    expect((await marks()).map(({ length }) => length)).toEqual([2, 2, 3, 2]);
    expect(questions.filter((question) => question.includes('공급자 실행이 1회 늘어납니다'))).toHaveLength(1);
    // 앞서 부른 기록도 지우지 않는다.
    expect(judge(await read<Result>('result.json'))).toMatchObject({ '비용 불명': 1, '보낸 실행': 9 });
  }, 120_000);

  test('다른 계정의 표식이 오면 판정이 실패여도 혼선으로 세고 바로 멈춘다', async () => {
    const reading = await prepare();
    const other = async ({ steps, ids }: typeof reading, index: number) => (await steps()).find(({ accountId }) => accountId === ids[index])!.mark;
    alter(reading, 2, async () => ({ text: `{"summary":"${await other(reading, 3)} 문제 없음"}` }));
    expect(await reading.go()).toBe('stopped');
    expect(total(await reading.marks())).toBe(1);
    const read = await reading.read<Result>('result.json');
    expect(rowOf(read, 'Claude B')).toMatchObject({ code: 'PROVIDER_FAILED', mark: '다른 계정(Claude A)' });
    expect(judge(read).혼선).toBe(1);

    const writing = await prepare();
    alter(writing, 0, async () => ({ sh: `echo ${await other(writing, 3)} > c04-mark.txt` }));
    expect(await writing.go()).toBe('stopped');
    expect(total(await writing.marks())).toBeLessThanOrEqual(4);
    const written = await writing.read<Result>('result.json');
    expect(rowOf(written, 'Codex A')).toMatchObject({ code: 'CHECK_FAILED', mark: '다른 계정(Claude A)' });
    expect(judge(written).혼선).toBe(1);
  }, 120_000);

  test('격리 안에서 키체인 항목이 읽히면 멈추고, 확인하지 못한 것은 미확인으로 알린다', async () => {
    const made = await prepare();
    alter(made, 3, ({ sh }) => ({ sh: sh?.replace('echo 1 >', 'echo 0 >') }));
    expect(await made.go()).toBe('stopped');
    expect(judge(await made.read<Result>('result.json'))).toMatchObject({ '키체인 열림': 1 });

    const unknown = await prepare();
    unknown.hooks.keychain = async () => 44;
    expect(await unknown.go()).toBe('restart');
    expect(judge(await unknown.read<Result>('result.json'))).toMatchObject({ '키체인 열림': 0, '키체인 미확인': 2 });
    expect(unknown.lines.join('\n')).toContain('초, 키체인 미확인');
  }, 120_000);

  test('실행 기록의 계정이 계획과 다르면 불일치로, 기록이 없으면 미확인으로 멈춘다', async () => {
    const { fake, ids, go, marks, steps, read } = await prepare();
    expect(await go()).toBe('restart');
    const { runId } = (await steps()).find(({ round, accountId }) => round === 1 && accountId === ids[0])!;
    const file = join(fake.root, 'runs', runId, 'call.json');
    const call = await readFile(file, 'utf8');
    const last = async () => (await read<Result>('result.json')).logins.findLast(({ label }) => label === 'Codex A')?.match;
    await rm(file);
    expect(await go()).toBe('stopped');
    expect(await last()).toBe('미확인');
    await writeFile(file, call.replace(ids[0]!, ids[1]!));
    expect(await go()).toBe('stopped');
    expect(await last()).toBe('불일치');
    expect(total(await marks())).toBe(8);
  }, 120_000);

  test('예상 밖 오류는 종류만 알리고 화면에 사용자 이름이 든 경로를 내지 않는다', async () => {
    const { fake, hooks, go, lines } = await prepare();
    vi.stubEnv('HOME', dirname(fake.root));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    hooks.beforeStep = async () => { throw Object.assign(new Error(`ENOENT: no such file, open '${fake.root}/kim'`), { code: 'ENOENT' }); };
    expect(await go()).toBe('stopped');
    const text = lines.join('\n');
    expect(text).toContain('ENOENT');
    expect(text).toContain('결과: ~/');
    expect(text).not.toContain(dirname(fake.root));
  });

  test('확인을 기다리는 사이에 온 신호도 잊지 않는다', async () => {
    const { hooks, go, marks } = await prepare();
    hooks.confirm = async () => { process.emit('SIGHUP'); return true; };
    expect(await go()).toBe('stopped');
    expect(total(await marks())).toBe(0);
  });

  test('중단 신호 뒤에 끝난 검사 실패는 모델의 결과로 두지 않고 다시 채울지 묻는다', async () => {
    const made = await prepare();
    const { fake, hooks, go, steps, read, marks } = made;
    alter(made, 0, () => ({ sh: 'true' }));
    const ended = go();
    // 공급자가 끝나고 필수 검사가 도는 때에 신호를 보낸다.
    await vi.waitFor(async () => {
      const { runId } = (await steps()).find(({ round, label }) => round === 1 && label === 'Codex A')!;
      await stat(join(fake.root, 'runs', runId, 'result.json'));
    }, { timeout: 60_000, interval: 20 });
    process.emit('SIGHUP');
    expect(await ended).toBe('stopped');
    expect(rowOf(await read<Result>('result.json'), 'Codex A')).toMatchObject({ code: 'CHECK_FAILED', cost: 'included' });

    const sent = await marks();
    const questions: string[] = [];
    hooks.confirm = async (question) => {
      questions.push(question);
      if (!question.includes('늘어납니다')) return true;
      process.emit('SIGHUP');
      return false;
    };
    expect(await go()).toBe('stopped');
    expect(questions.filter((question) => question.startsWith('1회차 Codex A은 CHECK_FAILED'))).toHaveLength(1);
    expect(await marks()).toEqual(sent);
  }, 120_000);

  const left = (root: string) => execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((line) => line.includes(join(root, 'clients')));
  /** [회차, 신호, 터미널처럼 그룹 전체에 보내는지] 3회차는 재시작 뒤라 부모와 새 프로세스가 함께 돈다. */
  test.each([[1, 'SIGINT', true], [1, 'SIGHUP', true], [3, 'SIGINT', true], [3, 'SIGTERM', false]] as const)('%i회차에서 %s를 거듭 받아도 취소와 정리를 끝낸다 (그룹 전체 %s)', async (round, signal, group) => {
    const tool = childProcess.spawn(process.execPath, [fileURLToPath(new URL('C04.process.ts', import.meta.url)), `${round}`], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    tool.stdout.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; });
    const exited = new Promise((resolve) => tool.on('exit', (code, by) => resolve(by ?? code)));
    let root = '';
    onTestFinished(async () => {
      try { process.kill(-tool.pid!, 'SIGKILL'); } catch { /* 이미 끝났다 */ }
      for (const line of root ? left(root) : []) process.kill(Number.parseInt(line, 10), 'SIGKILL');
      if (root) await rm(root, { recursive: true, force: true });
    });
    const read = async <T>(name: string) => JSON.parse(await readFile(join(root, 'c04', name), 'utf8')) as T;
    // 이 회차의 쓰기 두 건이 지시를 받고 멈춰 있을 때까지 기다린다.
    await vi.waitFor(async () => {
      root = /^폴더 (.+)$/m.exec(text)![1]!;
      const writes = (await read<{ steps: Step[] }>('state.json')).steps.filter((step) => step.round === round && step.mode === 'write');
      for (const { runId } of writes) await readFile(join(root, 'runs', runId, 'call.json'));
      expect(writes).toHaveLength(2);
    }, { timeout: 90_000, interval: 200 });
    // 클라이언트 둘과 그 자식 둘이다.
    await vi.waitFor(() => expect(left(root).filter((line) => line.includes('clients/orphan')).length).toBeGreaterThanOrEqual(2), { timeout: 20_000 });
    await sleep(500);
    // 터미널 창을 닫으면 신호와 함께 출력할 곳도 없어진다.
    if (signal === 'SIGHUP') tool.stdout.destroy();

    const send = () => { try { process.kill(group ? -tool.pid! : tool.pid!, signal); } catch { /* 이미 끝났다 */ } };
    for (let i = 0; i < 10; i += 1) {
      send();
      await sleep(50);
    }
    // 부모가 먼저 끝나지 않는다. 끝났을 때는 새 프로세스와 가짜 클라이언트도 없다.
    expect(await exited).toBe(1);
    expect(left(root)).toEqual([]);
    expect((await read<{ stop?: string }>('state.json')).stop).toBe('사용자가 중단함');
    const rows = (await read<Result>('result.json')).steps.filter((row) => row.round === round && row.mode === 'write');
    expect(rows).toHaveLength(2);
    // 거듭 온 신호가 제품의 ps까지 끝내면 제품은 취소를 확인하지 못했다고 적는다. 그래도 남은 것은 없어야 한다.
    for (const { code } of rows) expect(['CANCELLED', 'CANCEL_UNCONFIRMED']).toContain(code);
    if (signal !== 'SIGHUP') expect(text).toContain('멈췄습니다: 사용자가 중단함');
  }, 150_000);

  test('로그인 주체가 같은 두 계정이나 빠진 계정으로는 시작하지 않는다', async () => {
    const { fake, ids, go, marks } = await prepare();
    await fake.set(ids[0]!, codexLogin('lee'));
    expect(await go()).toBe('stopped');
    expect(total(await marks())).toBe(0);
  });
});
