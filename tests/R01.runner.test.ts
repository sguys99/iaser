import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, type Cost, type Provider } from '@iaser/contract';
import {
  checkAccount, claudeConnector, cleanUp, codexConnector, confirmVersion, discardRun, loginAccount, openClient, recoverReviewStep, recoverRun, recoverWriteStep, releaseAccount,
  runWriteStep, saveAccount, scopeFolder, writeJson, type ConnectorRun, type WriteStep,
} from '@iaser/runner';
import { copyExample } from '@iaser/testkit';
import { afterEach, describe, expect, test } from 'vitest';
import { running, stopAll } from '../apps/runner/src/processes.ts';
import { openReviewScope } from '../apps/runner/src/scope.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';
import { installed, mockApi, useReal } from './realClients.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const id = '00000000-0000-4000-8000-000000000001';
const runId = '00000000-0000-4000-8000-0000000000a1';
const nth = (n: number) => runId.replace('a1', `b${n}`);
const connect = { codex: codexConnector, claude: claudeConnector };
const login = { codex: codexLogin, claude: claudeLogin };
const mac = process.platform === 'darwin';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function prepare(provider: Provider) {
  const fake = await fakeClients();
  cleanups.push(() => rm(fake.root, { recursive: true, force: true }));
  fake.env.PATH = `${fake.env.PATH}${delimiter}${process.env.PATH}`;
  await saveAccount(fake.root, { id, provider, alias: '회사' });
  await fake.choose(id, login[provider]('kim'));
  expect(await loginAccount(fake.root, id, () => Promise.resolve(true), fake.env)).toBe('connected');
  const example = await copyExample();
  cleanups.push(example.remove);
  const workspace = await realpath(example.workspace);
  const run: ConnectorRun = { runId, accountId: id, mode: 'write', instruction: '고쳐 줘.', workspace };
  const step: WriteStep = { runId, accountId: id, instruction: '고쳐 줘.', workspace, base: example.base, baseVersion: example.base, checks: [['/usr/bin/true']], checkSetRef: 'checks1' };
  return { fake, run, step, workspace, base: example.base, connector: connect[provider](fake.root, fake.env), file: (...path: string[]) => join(fake.root, 'runs', runId, ...path) };
}
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const there = (path: string) => access(path).then(() => true, () => false);

describe.each(PROVIDERS)('%s 계정 확인', (provider) => {
  test('한 번 답하지 못한 것은 다시 묻고, 거듭 실패하면 이유와 함께 확인 실패로 두며, 로그아웃은 바로 믿는다', async () => {
    const { fake } = await prepare(provider);
    const asked = async () => (await fake.calls(id)).filter(({ args }) => /status|app-server/.test(args)).length;
    const check = () => checkAccount(fake.root, id, fake.env);
    await writeFile(join(fake.home(id), 'flaky'), '');
    const before = await asked();
    expect(await check()).toMatchObject({ status: 'connected' });
    expect(await asked()).toBe(before + 2);
    await fake.set(id, { raw: '{"이메일": "kim@example.com"' });
    expect(await check()).toMatchObject({ status: 'unconfirmed', note: 'BAD_ANSWER' });
    expect(await asked()).toBe(before + 4);
    await fake.set(id, provider === 'codex' ? { account: null } : { loggedIn: false });
    expect(await check()).toMatchObject({ status: 'signed_out' });
    await fake.set(id, login[provider]('lee'));
    expect(await check()).toMatchObject({ status: 'mismatch' });
    expect(await asked()).toBe(before + 6);
  });
});

test('모르는 요금제의 Codex는 연결할 때 알린다', async () => {
  const { fake } = await prepare('codex');
  const plan = (planType: unknown) => fake.set(id, codexLogin('kim', { account: { type: 'chatgpt', email: 'kim@example.com', planType } }));
  for (const [name, note] of [['plus', undefined], ['self_serve_business_prolite', undefined], ['self_serve_business_usage_based', 'PLAN_self_serve_business_usage_based'], ['a b@c', 'PLAN_unknown'], [null, 'PLAN_null']] as const) {
    await plan(name);
    expect(await checkAccount(fake.root, id, fake.env), String(name)).toMatchObject({ status: 'connected' });
    expect((await checkAccount(fake.root, id, fake.env)).note, String(name)).toBe(note);
  }
});

test('전용 클라이언트를 받지 못한 이유를 정한 낱말로 남긴다', async () => {
  const { fake } = await prepare('codex');
  const server = createServer((request, response) => response.writeHead(request.url === '/none' ? 404 : 200).end('배포본 아님'));
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  cleanups.push(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [version, url, reason] of [['1', `${origin}/none`, 'HTTP_404'], ['2', `${origin}/bad`, 'HASH_MISMATCH'], ['3', 'http://127.0.0.1:1/x', 'CONNECT_FAILED']] as const) {
    const open = () => openClient(fake.root, 'codex', { version, url, sha512: 'x', bin: 'codex' }).then(() => '', ({ message, cause }: Error) => `${message} ${(cause as Error | undefined)?.message}`);
    await expect.poll(open, { timeout: 10_000 }).toBe(`NOT_SENT ${reason}`);
  }
});

describe.each(PROVIDERS)('%s 전송', (provider) => {
  test('준비를 마치고 기록하기 전에 허용을 묻고, 거부하면 보내지 않으며, 허용하면 한 번만 보내고 시작을 알린다', async () => {
    const { fake, run, connector, file } = await prepare(provider);
    const asked: [Cost, boolean][] = [];
    const permit = async (cost: Cost) => {
      asked.push([cost, await there(file())]);
      if (asked.length === 1) throw new Error('COST_UNKNOWN');
      return cost;
    };
    await expect(connector.start({ ...run, permit })).rejects.toThrow('COST_UNKNOWN');
    expect(await fake.sent(id)).toEqual([]);
    const refs: string[] = [];
    const result = await connector.start({ ...run, permit, onStart: (ref) => { refs.push(ref); throw new Error('서버 끊김'); } });
    expect(result.stop.reason).toBe('finished');
    expect(refs).toEqual([result.sessionRef]);
    // 이미 보낸 시도로는 허용도 묻지 않는다.
    await expect(connect[provider](fake.root, fake.env).start({ ...run, permit })).rejects.toThrow('RESULT_UNKNOWN');
    expect(asked).toEqual([['included', false], ['included', false]]);
    expect(await fake.sent(id)).toHaveLength(1);
  });

  test('허용받은 뒤 취소되거나 기록하지 못하면 버린 기록을 남기고 다시는 보내지 않는다', async () => {
    const { fake, run, connector } = await prepare(provider);
    const cancel = new AbortController();
    await expect(connector.start({ ...run, signal: cancel.signal, permit: (cost) => { cancel.abort(); return Promise.resolve(cost); } })).rejects.toThrow('NOT_SENT');
    expect(await Promise.all([discardRun(fake.root, runId), discardRun(fake.root, runId)])).toContain(true);
    expect(await discardRun(fake.root, runId)).toBe(true);
    await expect(connector.start(run)).rejects.toThrow('RESULT_UNKNOWN');
    expect(await recoverRun(fake.root, connector, runId)).toBe('NOT_SENT');
    // runs를 만들지 못하는 디스크.
    await rm(join(fake.root, 'runs'), { recursive: true });
    expect(await connector.start({ ...run, runId: nth(1), permit: async (cost) => { await mkdir(join(fake.root, 'runs')); await symlink('/없음', join(fake.root, 'runs', nth(1))); return cost; } })
      .catch((error: Error) => error.message)).toBe('RESULT_UNKNOWN');
    expect(await fake.sent(id)).toEqual([]);

    expect((await connector.start({ ...run, runId: nth(2) })).stop.reason).toBe('finished');
    expect(await discardRun(fake.root, nth(2))).toBe(false);
    expect(await recoverRun(fake.root, connector, nth(2))).toMatchObject({ stop: { reason: 'finished' } });
  });

  test('실행하는 동안에는 다시 로그인하지 못하고, 로그인하는 동안에는 실행하지 않는다', async () => {
    const { fake, run, connector, workspace } = await prepare(provider);
    const again = () => loginAccount(fake.root, id, () => Promise.resolve(true), fake.env);
    await fake.plan(id, { sh: 'touch 시작함', hang: true });
    const cancel = new AbortController();
    const started = connector.start({ ...run, signal: cancel.signal });
    await expect.poll(() => readdir(workspace), { timeout: 20_000 }).toContain('시작함');
    await expect(again()).rejects.toThrow('ACCOUNT_BUSY');
    cancel.abort();
    expect((await started).stop.reason).toBe('cancelled');

    await fake.choose(id, login[provider]('kim'));
    await writeFile(join(fake.home(id), 'hold'), '');
    const pending = again();
    await expect.poll(async () => (await fake.calls(id)).at(-1)!.args).toMatch(/login/);
    await expect(connector.start({ ...run, runId: nth(1) })).rejects.toThrow('ACCOUNT_MISMATCH');
    await rm(join(fake.home(id), 'hold'));
    expect(await pending).toBe('connected');
    await fake.plan(id, {});
    expect((await connector.start({ ...run, runId: nth(1) })).stop.reason).toBe('finished');
  });

  test('계정을 해제하면 실행을 끝내고 실제 세션 ID를 지우며, 다시 보내지 않는다', async () => {
    const { fake, run, connector, workspace, file } = await prepare(provider);
    await fake.plan(id, { sh: 'touch 시작함', hang: true });
    const started = connector.start(run);
    await expect.poll(() => readdir(workspace), { timeout: 20_000 }).toContain('시작함');
    expect((await json(file('call.json'))).sessionId).toBeTruthy();
    expect(await releaseAccount(fake.root, id, fake.env)).toBe(true);
    expect((await started).stop.reason).toBe('cancelled');
    expect(await json(file('call.json'))).toEqual({ runId, accountId: id, provider, sessionRef: expect.any(String) });
    await expect(connector.start(run)).rejects.toThrow('RESULT_UNKNOWN');
    expect(await fake.sent(id)).toHaveLength(1);
  });

  test('실행기가 죽은 뒤 남은 공급자와 임시 폴더만 치우고, 살아 있거나 다른 등록부의 것은 둔다', async () => {
    const { fake, run, connector, workspace, file } = await prepare(provider);
    await fake.plan(id, { sh: `'${process.execPath}' -e 'require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000)' >/dev/null 2>&1 &
      until [ -s pid ]; do sleep 0.05; done`, hang: true, deaf: true });
    const index = JSON.stringify(join(repo, 'apps/runner/src/index.ts'));
    const runner = spawn(process.execPath, ['--input-type=module', '-e', `import { ${provider}Connector as open } from ${index};
      await open(${JSON.stringify(fake.root)}, ${JSON.stringify(fake.env)}).start(${JSON.stringify(run)});`], { stdio: 'ignore' });
    cleanups.push(() => runner.kill('SIGKILL'));
    await expect.poll(() => readFile(join(workspace, 'pid'), 'utf8').catch(() => ''), { timeout: 20_000 }).not.toBe('');
    const pid = Number(await readFile(join(workspace, 'pid'), 'utf8'));
    cleanups.push(() => running(pid) && process.kill(pid, 'SIGKILL'));
    const names = await readdir(join(fake.root, 'temps'));
    expect(names).toHaveLength(provider === 'claude' ? 2 : 1);
    const temps = async () => (await readdir('/tmp')).filter((name) => names.includes(name)).sort();
    const left = await temps();
    expect(left).toEqual(names.sort());
    // 실행기가 살아 있으면 건드리지 않는다.
    expect(await cleanUp(fake.root)).toBe(true);
    expect([running(pid), await temps()]).toEqual([true, left]);

    runner.kill('SIGKILL');
    await once(runner, 'exit');
    const other = await fakeClients();
    cleanups.push(() => rm(other.root, { recursive: true, force: true }));
    expect(await cleanUp(other.root)).toBe(true);
    expect([running(pid), await temps()]).toEqual([true, left]);
    // 사용자가 직접 띄운 평소 CLI. 표식이 없다.
    const own = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', provider], { cwd: workspace, stdio: 'ignore' });
    cleanups.push(() => own.kill('SIGKILL'));

    expect(await cleanUp(fake.root)).toBe(true);
    expect([running(pid), running(own.pid!), await temps()]).toEqual([false, true, []]);
    expect(await readdir(join(fake.root, 'temps'))).toEqual([]);
    expect(await there(file('call.json'))).toBe(true);
    expect(await recoverRun(fake.root, connector, runId)).toBe('RESULT_UNKNOWN');
    expect(await fake.sent(id)).toHaveLength(1);
  });

  test('치우지 않았어도 call.json의 참조로 그 시도의 공급자를 끝낸 뒤에 답한다', async () => {
    const { fake, connector, file } = await prepare(provider);
    const sessionRef = nth(9);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: { IASER_RUN: `${sessionRef}.00000000.1` } });
    cleanups.push(() => child.kill('SIGKILL'));
    await mkdir(file(), { recursive: true });
    await writeFile(file('call.json'), JSON.stringify({ runId, accountId: id, provider, sessionRef, sessionId: 's' }));
    await writeFile(file('result.json'), JSON.stringify({ sessionRef, cost: 'included', output: '', stop: { reason: 'finished', evidence: '' } }));
    const exited = once(child, 'exit');
    expect(await recoverRun(fake.root, connector, runId)).toMatchObject({ sessionRef });
    expect(await exited).toEqual([null, 'SIGKILL']);
  });
});

test('Claude의 거부된 도구는 이름만 남긴다', async () => {
  const { fake, run, connector, file } = await prepare('claude');
  const denied = (tool_name: string) => ({ type: 'system', subtype: 'permission_denied', tool_name, message: 'SECRET' });
  await fake.plan(id, { events: [denied('Bash'), denied('Bash'), denied('cat SECRET')], result: { permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'SECRET' } }] } });
  expect(await connector.start(run)).toMatchObject({ denied: ['Bash', '알 수 없음'], stop: { reason: 'finished' } });
  expect(await readFile(file('result.json'), 'utf8')).not.toContain('SECRET');
});

test('같은 기록을 한꺼번에 적어도 실패하거나 반쪽이 보이지 않는다', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'iaser-json-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'job.json');
  for (let round = 0; round < 20; round += 1) {
    await Promise.all(Array.from({ length: 8 }, (_, at) => writeJson(path, { at, text: 'x'.repeat(at * 5_000) })));
    const { at, text } = JSON.parse(await readFile(path, 'utf8')) as { at: number; text: string };
    expect(text).toHaveLength(at * 5_000);
  }
  expect(await readdir(dir)).toEqual(['job.json']);
});

// C04에서 쓰기 실행마다 거부된 Bash의 모양. 네 번 모두 zsh에만 있는 `${(f)이름}`을 썼다.
test.skipIf(!mac || !installed('claude'))('실제 Claude Code는 풀이할 수 없는 zsh 확장이 든 명령만 거부하고, 반복문은 돌린다', async () => {
  const { fake, run, connector } = await prepare('claude');
  const bash = (command: string) => ({ tool: 'Bash', args: { command, description: '파일 보기' } });
  const loop = (list: string) => bash(`f=$(git ls-files | grep json); for i in ${list}; do echo "본것 $i"; done`);
  const api = await mockApi([loop('$(git ls-files | grep json)'), loop('$f'), loop('${(f)f}')]);
  cleanups.push(api.close);
  await useReal(fake, 'claude', installed('claude')!, api.port, 'kim');
  expect(await connector.start(run)).toMatchObject({ denied: ['Bash'], stop: { reason: 'finished' } });
  expect(api.outputs.map((output) => [output.includes('본것 package.json'), output.includes('has been denied')])).toEqual([[true, false], [true, false], [false, true]]);
});

test('Claude는 추가 비용을 허용받았을 때만 추가 사용으로 이어 간다', async () => {
  const { fake, run, connector } = await prepare('claude');
  await fake.plan(id, { events: [{ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', isUsingOverage: true } }] });
  expect(await connector.start({ ...run, permit: () => Promise.resolve('unknown') })).toMatchObject({ cost: 'extra', stop: { reason: 'failed', code: 'EXTRA_COST' } });
  expect(await connector.start({ ...run, runId: nth(1), permit: () => Promise.resolve('extra') })).toMatchObject({ cost: 'extra', stop: { reason: 'finished' } });
});

describe('Codex의 비용과 도구', () => {
  const credits = (change: object = {}) => ({ credits: { hasCredits: false, unlimited: false, balance: null, ...change } });

  test('포함 사용량이 남아도 크레딧이 있으면 추가 비용으로, 알려 주지 않으면 모르는 비용으로 묻고 허용한 조건에서만 보낸다', async () => {
    const { fake, run, connector } = await prepare('codex');
    for (const [limits, cost, code] of [
      [{ rateLimits: credits({ hasCredits: true }) }, 'extra', 'EXTRA_COST'],
      [{ rateLimits: credits({ unlimited: true }) }, 'extra', 'EXTRA_COST'],
      [{ rateLimitsByLimitId: { other: credits({ hasCredits: true }) } }, 'extra', 'EXTRA_COST'],
      [{ rateLimits: { credits: null } }, 'unknown', 'COST_UNKNOWN'],
      [{ rateLimits: { ...credits(), spendControlReached: true } }, undefined, 'QUOTA_EXHAUSTED'],
    ] as const) {
      await fake.plan(id, { limits });
      await expect(connector.start(run), JSON.stringify(limits)).rejects.toThrow(code);
      const asked: Cost[] = [];
      await expect(connector.start({ ...run, permit: (each) => { asked.push(each); return Promise.resolve('included'); } })).rejects.toThrow(code);
      expect(asked).toEqual(cost ? [cost] : []);
    }
    expect(await fake.sent(id)).toEqual([]);
    await fake.plan(id, { limits: { rateLimits: credits({ hasCredits: true }) }, notify: [{ method: 'account/rateLimits/updated', params: { rateLimits: credits({ hasCredits: true }) } }] });
    expect(await connector.start({ ...run, permit: (cost) => Promise.resolve(cost) })).toMatchObject({ cost: 'extra', stop: { reason: 'finished' } });
    expect(await fake.sent(id)).toHaveLength(1);
  });

  const limits = (rateLimits: object) => ({ method: 'account/rateLimits/updated', params: { rateLimits } });
  const item = (type: string) => ({ method: 'item/started', params: { item: { type, command: 'SECRET' } } });
  test.each<[string, object[], 'write' | 'readonly', string, string | undefined]>([
    ['크레딧이 생기면', [limits(credits({ hasCredits: true }))], 'write', 'EXTRA_COST', 'rate limits updated'],
    ['한도에 닿으면', [limits({ credits: null, rateLimitReachedType: 'rate_limit_reached' })], 'write', 'QUOTA_EXHAUSTED', 'rate limits updated'],
    ['허용하지 않은 도구가 나오면', [item('commandExecution'), item('webSearch')], 'write', 'ACCESS_DENIED', 'item webSearch'],
  ])('실행 중에 %s 바로 끝낸다', async (_, notify, mode, code, evidence) => {
    const { fake, run, connector } = await prepare('codex');
    await fake.plan(id, { notify, hang: true });
    const result = await connector.start({ ...run, mode });
    expect(result).toMatchObject({ stop: { reason: 'failed', code, evidence } });
    expect(result.cost).not.toBe('included');
    expect(JSON.stringify(result)).not.toContain('SECRET');
    // 완료 알림이 바로 뒤따라와도 완료로 두지 않는다. 한도에 닿은 것만은 이미 끝난 일을 버릴 까닭이 아니다.
    if (code === 'QUOTA_EXHAUSTED') return;
    await fake.plan(id, { notify: [...notify, { method: 'turn/completed', params: { turn: { status: 'completed' } } }], hang: true });
    expect(await connector.start({ ...run, runId: nth(1), mode })).toMatchObject({ stop: { reason: 'failed', code, evidence } });
  });

  test('평소의 한도 알림과 허용한 도구로는 멈추지 않는다', async () => {
    const { fake, run, connector } = await prepare('codex');
    await fake.plan(id, { notify: [
      limits({ ...credits(), primary: { usedPercent: 5 }, rateLimitReachedType: null, spendControlReached: false }), limits({ credits: null }),
      ...['userMessage', 'agentMessage', 'reasoning', 'commandExecution', 'fileChange'].map(item),
    ] });
    expect(await connector.start(run)).toMatchObject({ cost: 'included', stop: { reason: 'finished' } });
  });
});

test('프로세스 목록을 한 번 읽지 못해도 제한 시간 안에서 다시 읽는다', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanups.push(() => child.kill('SIGKILL'));
  let times = 0;
  expect(await stopAll(() => {
    times += 1;
    return times % 2 ? Promise.reject(new Error('ps')) : Promise.resolve(running(child.pid!) ? [child.pid!] : []);
  })).toBe(true);
  expect(running(child.pid!)).toBe(false);
  expect(await stopAll(() => Promise.reject(new Error('ps')))).toBe(false);
}, 20_000);

test('등록한 폴더만 실행하고, 링크로 바뀌었거나 모르는 참조면 거부한다', async () => {
  const { fake, workspace } = await prepare('codex');
  const folder = (ref: string) => scopeFolder(fake.root, ref);
  await expect(folder('scope1')).rejects.toThrow('ACCESS_DENIED');
  const link = join(fake.root, '링크');
  await symlink(workspace, link);
  const at = (path: string, ...tools: string[]) => ({ workspace: path, tools });
  await writeFile(join(fake.root, 'folders.json'), JSON.stringify({
    scope1: at(workspace, '/usr/bin'), scope2: at(link), scope3: at('../x'), scope4: at(join(fake.root, 'accounts')), scope5: at('/없음'), scope6: workspace, scope7: at(workspace, link), scope8: at('/'),
  }));
  expect(await folder('scope1')).toEqual(at(workspace, '/usr/bin'));
  for (const ref of ['scope2', 'scope3', 'scope4', 'scope5', 'scope6', 'scope7', 'scope8', 'scope9', 'toString', '__proto__']) await expect(folder(ref), ref).rejects.toThrow('ACCESS_DENIED');
  await writeFile(join(fake.root, 'folders.json'), '{');
  await expect(folder('scope1')).rejects.toThrow('ACCESS_DENIED');
});

test('결과를 내기 직전에 사본이 바뀌었거나 식별할 수 없으면 VERSION_CHANGED다', async () => {
  const { workspace, base } = await prepare('codex');
  expect(await confirmVersion(workspace, base, base)).toBeUndefined();
  await mkdir(join(workspace, '하위/.git'), { recursive: true });
  expect(await confirmVersion(workspace, base, base)).toBe('VERSION_CHANGED');
});

test('중단된 검토는 판정까지 적었을 때만 그 판정을 쓰고, 아니면 다시 부르지 않고 끝낸다', async () => {
  const { fake, connector, file } = await prepare('codex');
  const recover = () => recoverReviewStep(fake.root, connector, runId);
  const sessionRef = nth(9);
  await mkdir(file(), { recursive: true });
  await writeFile(file('call.json'), JSON.stringify({ runId, accountId: id, provider: 'codex', sessionRef, sessionId: 's' }));
  expect(await recover()).toEqual({ code: 'RESULT_UNKNOWN' });
  await writeFile(file('result.json'), JSON.stringify({ sessionRef, cost: 'included', output: '', stop: { reason: 'finished', evidence: '' } }));
  expect(await recover()).toMatchObject({ code: 'CHECK_MISSING', result: { sessionRef } });
  const review = { facts: { sessionRef, unchanged: true }, opinion: { summary: '', findings: [{ path: 'a', line: null, blocking: true, message: '' }] } };
  await writeFile(file('review.json'), JSON.stringify(review));
  expect(await recover()).toMatchObject({ summary: { verified: true, findings: 1, blocking: 1 } });
  expect((await recover()).code).toBeUndefined();
  await writeFile(file('review.json'), JSON.stringify({ ...review, facts: { sessionRef, unchanged: false } }));
  expect(await recover()).toMatchObject({ code: 'WRITE_DETECTED' });
  expect(await fake.sent(id)).toEqual([]);
});

test('임시 폴더는 이 등록부에 적은 것만 치운다', async () => {
  const { fake } = await prepare('codex');
  const scope = await openReviewScope(fake.root);
  const [foreign, victim] = [await mkdtemp('/tmp/iaser-'), join(fake.root, '남의 폴더')];
  cleanups.push(() => rm(foreign, { recursive: true, force: true }));
  await mkdir(victim);
  await writeFile(join(fake.root, 'temps', '남의 폴더'), String(process.pid));
  // 자기 번호의 폴더는 아직 실행을 시작하지 않은 실행기가 부르므로 지난 실행기의 것이다.
  expect(await cleanUp(fake.root)).toBe(true);
  expect([await there(scope.temp), await there(foreign), await there(victim)]).toEqual([false, true, true]);
});

// 검사 명령의 격리(sandbox-exec)는 macOS에만 있다.
describe.skipIf(!mac)('검사 (macOS에서만)', () => {
  const second = '[ -f 메모.txt ] || exit 1; touch "$TMPDIR/x"; exec sleep 300';

  test('검사 중에 취소하면 검사를 끝내고 취소로 답한다', async () => {
    const { fake, connector, step, workspace, file } = await prepare('codex');
    await fake.plan(id, { sh: 'echo 1 > 메모.txt' });
    const cancel = new AbortController();
    const outcome = runWriteStep(fake.root, connector, { ...step, checks: [['/bin/sh', '-c', second]], signal: cancel.signal }, fake.env);
    await expect.poll(() => there(file('verify.json')), { timeout: 30_000 }).toBe(true);
    await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    const since = Date.now();
    cancel.abort();
    expect(await outcome).toMatchObject({ code: 'CANCELLED', result: { stop: { reason: 'finished' } }, logs: [{ exitCode: 1 }] });
    expect(Date.now() - since).toBeLessThan(10_000);
    expect(await readdir(workspace)).toContain('메모.txt');
  });

  test('재현하는 동안 취소하면 바로 멈추고 보내지 않는다', async () => {
    const { fake, connector, step } = await prepare('codex');
    const cancel = new AbortController();
    const outcome = runWriteStep(fake.root, connector, { ...step, checks: [['/bin/sleep', '300']], signal: cancel.signal }, fake.env);
    setTimeout(() => cancel.abort(), 1_500);
    expect(await outcome).toMatchObject({ code: 'NOT_SENT' });
    expect(await fake.sent(id)).toEqual([]);
  });

  test('FIFO를 남기거나 검사 기록을 적지 못하면 규격의 코드로 실패한다', async () => {
    const { fake, connector, step, workspace } = await prepare('codex');
    await fake.plan(id, { sh: 'mkfifo 관' });
    expect(await runWriteStep(fake.root, connector, step, fake.env)).toMatchObject({ code: 'PROVIDER_FAILED', cause: expect.any(Error) });
    await rm(join(workspace, '관'));
    await fake.plan(id, { sh: `echo 1 > 메모.txt; rm -r '${fake.root}/checks'; touch '${fake.root}/checks'` });
    expect(await runWriteStep(fake.root, connector, { ...step, runId: nth(1) }, fake.env)).toMatchObject({ code: 'CHECK_MISSING', cause: { code: expect.any(String) } });
  });

  test('검사 중에 죽은 쓰기는 공급자를 다시 부르지 않고 검사부터 이어 가며, 사본이 바뀌었으면 끝낸다', async () => {
    const { fake, connector, step, workspace, file } = await prepare('codex');
    await fake.plan(id, { sh: 'echo 1 > 메모.txt' });
    const slow = { ...step, checks: [['/bin/sh', '-c', second]] as const };
    const runner = spawn(process.execPath, ['--input-type=module', '-e', `import { codexConnector, runWriteStep } from ${JSON.stringify(join(repo, 'apps/runner/src/index.ts'))};
      const env = ${JSON.stringify(fake.env)};
      await runWriteStep(${JSON.stringify(fake.root)}, codexConnector(${JSON.stringify(fake.root)}, env), ${JSON.stringify(slow)}, env);`], { stdio: 'ignore' });
    cleanups.push(() => runner.kill('SIGKILL'));
    await expect.poll(() => there(file('verify.json')), { timeout: 30_000 }).toBe(true);
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    runner.kill('SIGKILL');
    await once(runner, 'exit');
    const fast = { ...step, checks: [['/bin/sh', '-c', '[ -f 메모.txt ]']] as const };
    // 사본에 남은 시스템 프로그램은 환경 변수가 보이지 않아 누구 것인지 모른다. 끝내지 않고 결과도 정하지 않는다.
    expect(await recoverWriteStep(fake.root, connector, fast, fake.env)).toMatchObject({ code: 'RESULT_UNKNOWN' });
    const { orphans } = await import('../apps/runner/src/processes.ts');
    const left = await orphans([workspace]);
    expect(left).toHaveLength(1);
    process.kill(left[0]!, 'SIGKILL');
    await expect.poll(() => running(left[0]!)).toBe(false);

    const outcome = await recoverWriteStep(fake.root, connector, fast, fake.env);
    expect(outcome).toMatchObject({ summary: { verified: true, changedFiles: 1, passed: 1 }, evidence: { reproduction: { exitCode: 1 } } });
    expect(outcome.code).toBeUndefined();
    await writeFile(join(workspace, '메모.txt'), '사용자가 고침');
    expect(await recoverWriteStep(fake.root, connector, fast, fake.env)).toMatchObject({ code: 'VERSION_CHANGED' });
    await rm(file('verify.json'));
    expect(await recoverWriteStep(fake.root, connector, fast, fake.env)).toMatchObject({ code: 'CHECK_MISSING' });
    expect(await fake.sent(id)).toHaveLength(1);
    expect(await cleanUp(fake.root)).toBe(true);
  });
});
