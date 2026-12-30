import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Provider, State, StepInput } from '@iaser/contract';
import { addCheckSet, addFolder, findCheckSet, listFolders, removeFolder, scopeFolder } from '@iaser/runner';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { startRuns, type Runs } from '../apps/runner/src/loop.ts';
import { FIX, loopSetup } from './loopSetup.ts';

// 순환을 서버의 작은 대역과 함께 돌린다. 실제 DB와 도는 시험은 R01.loop.db.test.ts에 있다.

const deviceId = randomUUID();
let set: Awaited<ReturnType<typeof loopSetup>>;
const running: Runs[] = [];
beforeEach(async () => { set = await loopSetup(); });
afterEach(async () => {
  for (const runs of running.splice(0)) await runs.stop();
  await set.remove();
});

interface Run { runId: string; input: StepInput; state: State; code?: string; seq: number; epoch: number; cost: string; approval?: { id: string; cost: string } }

/** 규격 5장의 상태 전이 가운데 순환이 만나는 것만 흉내 낸다. */
function standIn() {
  const runs = new Map<string, Run>();
  const events = new Map<string, { body: string; answer: object }>();
  const state = {
    calls: [] as { op: string; body: Record<string, unknown> }[],
    /** 연산마다 처리한 뒤 답을 버릴 횟수. */
    lose: {} as Record<string, number>,
    down: false, refuseDispatch: false, denied: new Set<string>(), blocked: undefined as string | undefined, billing: 'included',
    /** 연산을 처리하기 바로 전에 부른다. */
    before: undefined as ((op: string, run?: Run) => unknown) | undefined,
  };
  const move = (run: Run, to: State, code?: string) => { Object.assign(run, { state: to, code, seq: run.seq + 1 }); };
  const status = (run: Run) => ({ seq: run.seq, state: run.state, ...(run.code && { code: run.code }) });
  const handle = (op: string, body: Record<string, unknown>): object | unknown[] | number => {
    if (op === 'next_steps') return [...runs.values()].filter((run) => run.state === 'queued').map(({ input }) => input.stepId);
    if (op === 'requeue_waiting') {
      const found = [...runs.values()].filter((run) => run.input.accountId === body.p_account_id && run.state === 'waiting' && run.code === body.p_code);
      for (const run of found) move(run, 'queued');
      return found.length;
    }
    const { id } = body;
    if (op === 'resolve') {
      const run = [...runs.values()].find(({ input }) => input.stepId === body.stepId)!;
      if (state.denied.has(run.input.stepId)) return { id, code: 'ACCESS_DENIED' };
      return { id, runId: run.runId, attempt: 1, ...status(run), ...(run.state === 'queued' && { input: run.input }) };
    }
    const run = runs.get(String(body.runId))!;
    const reject = (code: string) => ({ id, code, state: run.state, seq: run.seq });
    if (op === 'lookup') {
      return { id, ...status(run), events: [], ...(['reconciling', 'cancel_pending'].includes(run.state) && { lookupSeq: run.seq }), ...(run.state === 'dispatching' && { cost: run.cost }) };
    }
    if (op === 'claim') {
      if (state.blocked) return reject(state.blocked);
      if (run.state === 'queued') { move(run, 'claimed'); run.epoch += 1; }
      else if (run.state !== 'claimed') return reject('STALE_INPUT');
      return { id, ...status(run), epoch: run.epoch, leaseUntil: new Date(Date.now() + 60_000).toISOString(), ...(run.approval && { approvalId: run.approval.id }) };
    }
    if (op === 'dispatch') {
      if (run.state === 'dispatching') return state.refuseDispatch ? reject('STALE_INPUT') : { id, ...status(run) };
      if (run.state !== 'claimed') return reject('STALE_INPUT');
      const cost = [body.cost, state.billing].includes('extra') ? 'extra' : body.cost === 'included' && state.billing === 'included' ? 'included' : 'unknown';
      if (cost !== 'included' && !(run.approval && run.approval.id === body.approvalId && run.approval.cost === cost)) {
        move(run, 'waiting', cost === 'extra' ? 'EXTRA_COST' : 'COST_UNKNOWN');
        return { id, ...status(run) };
      }
      run.cost = cost;
      move(run, 'dispatching');
      return { id, ...status(run) };
    }
    const text = JSON.stringify({ ...body, id: undefined });
    const past = events.get(String(body.eventId));
    if (past) return past.body === text ? { ...past.answer, id } : reject('ID_CONFLICT');
    if (!['claimed', 'dispatching', 'running', 'reconciling', 'cancel_pending'].includes(run.state)) return reject('ALREADY_FINISHED');
    if (op === 'progress') move(run, run.state === 'cancel_pending' ? 'cancel_pending' : 'running');
    else if (op === 'cancelResult') move(run, 'cancelled');
    else if (op === 'result') {
      const { verified, failed } = body.summary as { verified: boolean; failed?: number };
      move(run, verified ? 'succeeded' : 'failed', verified ? undefined : failed ? 'CHECK_FAILED' : 'PROVIDER_FAILED');
    } else if (body.code === 'TIMEOUT') move(run, run.state === 'cancel_pending' ? 'cancel_pending' : 'reconciling', 'TIMEOUT');
    else if (body.code !== 'RESULT_UNKNOWN') {
      const waits = run.state === 'claimed' && ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED'].includes(String(body.code));
      move(run, waits ? 'waiting' : body.code === 'NOT_SENT' && run.state === 'cancel_pending' ? 'cancelled' : 'failed', String(body.code));
    }
    const answer = { id, ...status(run), ...(op === 'result' && { merge: 'held' }) };
    events.set(String(body.eventId), { body: text, answer });
    return answer;
  };
  const client = {
    rpc: async (op: string, body: Record<string, unknown> = {}) => {
      if (state.down) return { data: null, error: { message: 'Error: OFFLINE' } };
      await state.before?.(op, runs.get(String(body.runId)));
      state.calls.push({ op, body });
      const data = structuredClone(handle(op, body));
      if (state.lose[op]) {
        state.lose[op] -= 1;
        return { data: null, error: { message: 'Error: OFFLINE' } };
      }
      return { data, error: null };
    },
  } as unknown as SupabaseClient;
  return {
    client, state, move,
    submit: (input: Partial<StepInput> & Pick<StepInput, 'accountId' | 'scopeRef' | 'baseVersion'>): Run => {
      const run: Run = {
        runId: randomUUID(), state: 'queued', seq: 1, epoch: 0, cost: 'included',
        input: {
          projectId: randomUUID(), windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode: 'write',
          location: 'mac', deviceId, checkSetRef: set.checkSetRef, deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘', ...input,
        },
      };
      runs.set(run.runId, run);
      return run;
    },
    sent: (op: string) => state.calls.filter((call) => call.op === op).map(({ body }) => body),
  };
}

async function start(server: ReturnType<typeof standIn>) {
  const logs: string[] = [];
  const runs = await startRuns({ root: set.fake.root, client: server.client, deviceId, checks: new Map(), log: (line) => logs.push(line), env: set.fake.env, connectors: set.connectors });
  running.push(runs);
  return { runs, logs };
}
const account = async (provider: Provider = 'codex') => {
  const id = randomUUID();
  await set.account(id, provider);
  return id;
};
const until = (check: () => unknown, timeout = 40_000) => expect.poll(check, { timeout, interval: 50 });
const jobs = () => readdir(join(set.fake.root, 'jobs')).catch(() => []);

describe('등록', () => {
  test('폴더는 Git 저장소의 최상위만 링크를 풀어 등록하고, 넓은 곳은 거부한다', async () => {
    const { root } = set.fake;
    const { workspace, scopeRef } = await set.folder();
    expect(scopeRef).toMatch(/^[0-9a-f-]{36}$/);
    const link = join(root, '링크');
    await symlink(workspace, link);
    expect(await addFolder(root, link)).toEqual({ scopeRef, workspace, tools: [] });
    const other = await addFolder(root, workspace, ['/usr/bin']);
    expect(other.scopeRef).not.toBe(scopeRef);
    expect(await scopeFolder(root, other.scopeRef)).toEqual({ workspace, tools: ['/usr/bin'] });
    await mkdir(join(workspace, '하위'));
    for (const path of ['/', homedir(), join(homedir(), '..'), '/usr', root, join(root, 'accounts'), join(workspace, '하위'), '상대', '/없음']) {
      await expect(addFolder(root, path), path).rejects.toThrow('FOLDER_REFUSED');
    }
    await expect(addFolder(root, workspace, [homedir()])).rejects.toThrow('FOLDER_REFUSED');
    await removeFolder(root, scopeRef);
    await expect(scopeFolder(root, scopeRef)).rejects.toThrow('ACCESS_DENIED');
    await expect(removeFolder(root, scopeRef)).rejects.toThrow('FOLDER_NOT_FOUND');
    expect(Object.keys(await listFolders(root))).toEqual([other.scopeRef]);
    // 깨진 등록부를 빈 것으로 보고 덮어쓰지 않는다.
    await writeFile(join(root, 'folders.json'), '{');
    await expect(addFolder(root, workspace)).rejects.toThrow('FILE_BROKEN');
  });

  test('검사 목록의 참조는 내용으로 정하고, 없는 참조와 빈 목록은 받지 않는다', async () => {
    const { root } = set.fake;
    const ref = await addCheckSet(root, [['pnpm', 'test']]);
    expect(await addCheckSet(root, [['pnpm', 'test']])).toBe(ref);
    expect(await findCheckSet(root, ref)).toEqual([['pnpm', 'test']]);
    for (const value of [undefined, [], [[]], ['pnpm test'], [['']], [['a', 1]], {}]) await expect(addCheckSet(root, value)).rejects.toThrow('CHECKS_INVALID');
    for (const missing of ['checks1', 'toString']) await expect(findCheckSet(root, missing)).rejects.toThrow('CHECK_MISSING');
  });
});

describe('보내지 않는 단계', () => {
  test('등록하지 않은 폴더와 검사, 만든 기록이 없는 검토는 부르지 않고 이유를 보고한다', async () => {
    const server = standIn();
    const accountId = await account();
    const { scopeRef, base: baseVersion } = await set.folder();
    const cases = [
      server.submit({ accountId, scopeRef: 'scope1', baseVersion }), server.submit({ accountId, scopeRef, baseVersion, checkSetRef: 'checks1' }),
      server.submit({ accountId, scopeRef, baseVersion, mode: 'readonly' }),
    ];
    await start(server);
    await until(() => cases.map(({ state, code }) => `${state} ${code}`)).toEqual(['failed ACCESS_DENIED', 'failed CHECK_MISSING', 'failed CHECK_MISSING']);
    expect(await set.fake.sent(accountId)).toEqual([]);
    expect(server.sent('dispatch')).toEqual([]);
  });

  test('권한이 없는 단계는 되풀이해 묻지 않는다', async () => {
    const server = standIn();
    const { scopeRef, base: baseVersion } = await set.folder();
    const run = server.submit({ accountId: randomUUID(), scopeRef, baseVersion });
    server.state.denied.add(run.input.stepId);
    const { runs } = await start(server);
    for (let round = 1; round < 6; round += 1) {
      await until(() => server.sent('next_steps').length).toBeGreaterThanOrEqual(round);
      runs.tick();
    }
    expect(server.sent('resolve')).toHaveLength(1);
    expect(run.state).toBe('queued');
  });
});

// 검사 명령의 격리(sandbox-exec)는 macOS에만 있다.
describe.skipIf(process.platform !== 'darwin')('실행 (macOS에서만)', () => {
  const ready = async (provider: Provider = 'codex') => {
    const server = standIn();
    const accountId = await account(provider);
    const { scopeRef, workspace, base: baseVersion } = await set.folder();
    return { server, accountId, scopeRef, workspace, baseVersion, run: server.submit({ accountId, scopeRef, baseVersion, provider }) };
  };
  const hang = { ...FIX, hang: true };

  test('선점부터 결과까지 잇고, 이어서 접수한 검토를 같은 버전으로 실행하며, 경로와 원문은 보내지 않는다', async () => {
    const { server, accountId, scopeRef, workspace, run } = await ready();
    const { runs } = await start(server);
    await until(() => run.state).toBe('succeeded');
    expect(server.state.calls.map(({ op }) => op).filter((op) => ['claim', 'dispatch', 'progress', 'result', 'error'].includes(op))).toEqual(['claim', 'dispatch', 'progress', 'result']);
    const [result] = server.sent('result');
    expect(result).toMatchObject({ epoch: 1, inputVersion: 1, summary: { verified: true, changedFiles: 1, required: 1, passed: 1 } });
    await until(jobs).toEqual([]);

    const reviewer = await account('claude');
    await set.fake.plan(reviewer, { text: JSON.stringify({ summary: '좋음', findings: [] }) });
    const review = server.submit({ accountId: reviewer, provider: 'claude', mode: 'readonly', scopeRef, baseVersion: String(result!.version) });
    runs.tick();
    await until(() => review.state).toBe('succeeded');
    expect(server.sent('result')[1]).toMatchObject({ version: result!.version, summary: { verified: true, unchanged: true, findings: 0 } });
    expect([await set.fake.sent(accountId), await set.fake.sent(reviewer)].map((sent) => sent.length)).toEqual([1, 1]);
    expect(JSON.stringify(server.state.calls)).not.toMatch(new RegExp(`${workspace}|${set.fake.root}|메모|좋음`));
  });

  test('호출 허용의 답을 두 번 잃어도 한 번만 보낸다', async () => {
    const { server, accountId, run } = await ready();
    server.state.lose = { claim: 1, dispatch: 2, progress: 1, result: 1 };
    const { runs } = await start(server);
    await until(() => { runs.tick(); return run.state; }).toBe('succeeded');
    expect(new Set(server.sent('dispatch').map(({ id }) => id)).size).toBe(1);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
    expect(new Set(server.sent('result').map(({ eventId }) => eventId)).size).toBe(1);
  });

  test('허용받은 뒤 끊겨 확인하지 못했으면 보내지 않고, 다시 연결되면 폐기했다고 보고한다', async () => {
    const { server, accountId, run } = await ready();
    server.state.lose = { dispatch: 3 };
    const { runs } = await start(server);
    await until(() => { runs.tick(); return `${run.state} ${run.code}`; }).toBe('failed NOT_SENT');
    expect(await set.fake.sent(accountId)).toEqual([]);
    await until(jobs).toEqual([]);
  });

  test('허용을 거부당했으면 상태가 dispatching이어도 보내지 않는다', async () => {
    const { server, accountId, run } = await ready();
    Object.assign(server.state, { refuseDispatch: true, lose: { dispatch: 1 } });
    const { runs } = await start(server);
    await until(() => { runs.tick(); return `${run.state} ${run.code}`; }).toBe('failed NOT_SENT');
    expect(await set.fake.sent(accountId)).toEqual([]);
  });

  test('허용 바로 뒤에 취소되면 보내지 않는다', async () => {
    const { server, accountId, run } = await ready();
    server.state.before = (op, at) => { if (op === 'lookup' && at?.state === 'dispatching') server.move(at, 'cancel_pending'); };
    await start(server);
    await until(() => run.state).toBe('cancelled');
    expect(await set.fake.sent(accountId)).toEqual([]);
  });

  test('실행 중에 취소를 요청받으면 멈춘 것을 확인하고 보고한다', async () => {
    const { server, accountId, workspace, run } = await ready();
    await set.fake.plan(accountId, hang);
    const { runs } = await start(server);
    await until(() => run.state).toBe('running');
    await until(() => readdir(workspace)).toContain('메모.txt');
    server.move(run, 'cancel_pending', 'STOP_ACTIVE');
    runs.tick();
    await until(() => run.state).toBe('cancelled');
    expect(server.sent('cancelResult')).toEqual([expect.objectContaining({ outcome: 'stopped', sessionRef: expect.any(String) })]);
  });

  test('재현하는 동안 취소되면 선점하지 않는다', async () => {
    const { server, accountId, run } = await ready();
    run.input.checkSetRef = await addCheckSet(set.fake.root, [['/bin/sleep', '300']]);
    const { runs } = await start(server);
    await until(() => server.sent('resolve').length).toBe(1);
    await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    server.move(run, 'cancelled');
    runs.tick();
    const next = server.submit({ ...run.input, stepId: randomUUID(), checkSetRef: set.checkSetRef });
    await until(() => { runs.tick(); return next.state; }).toBe('succeeded');
    expect(server.sent('claim')).toHaveLength(1);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
  });

  test('끊긴 사이에 끝난 결과는 실행기를 다시 띄워도 같은 사건으로 보낸다', async () => {
    const { server, accountId, run } = await ready();
    const { runs } = await start(server);
    server.state.before = (op) => { if (op === 'result') server.state.down = true; };
    server.state.lose = { result: 1 };
    await until(() => server.state.down).toBe(true);
    const [file] = await jobs();
    await until(async () => JSON.parse(await readFile(join(set.fake.root, 'jobs', file!), 'utf8')).reports.length).toBe(1);
    await runs.stop();
    const { reports: [report] } = JSON.parse(await readFile(join(set.fake.root, 'jobs', file!), 'utf8'));
    Object.assign(server.state, { down: false, before: undefined });
    await start(server);
    await until(jobs).toEqual([]);
    expect(run.state).toBe('succeeded');
    expect(server.sent('result').at(-1)).toMatchObject(report.body);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
  });

  test('보낸 기록만 있고 결과가 없으면 다시 보내지 않고 그 구간의 결과를 모른다고 한 번만 알린다', async () => {
    const { server, accountId, workspace, baseVersion, run } = await ready();
    const { root } = set.fake;
    const sessionRef = randomUUID();
    Object.assign(run, { state: 'running', epoch: 1 });
    await mkdir(join(root, 'runs', run.runId), { recursive: true });
    await writeFile(join(root, 'runs', run.runId, 'call.json'), JSON.stringify({ runId: run.runId, accountId, provider: 'codex', sessionRef, sessionId: 's' }));
    await mkdir(join(root, 'jobs'));
    await writeFile(join(root, 'jobs', `${run.runId}.json`), JSON.stringify({
      runId: run.runId, epoch: 1, mode: 'write', provider: 'codex', inputVersion: 1, deadline: run.input.deadline, calledAt: Date.now(), reports: [],
      step: { runId: run.runId, accountId, workspace, tools: [], base: baseVersion, baseVersion, checks: [['/usr/bin/true']], checkSetRef: set.checkSetRef },
    }));
    const { runs } = await start(server);
    const told = () => server.sent('error').map(({ code, lookupSeq, sessionRef: ref }) => [code, lookupSeq, ref]);
    const once = [['TIMEOUT', undefined, sessionRef], ['RESULT_UNKNOWN', 2, sessionRef]];
    await until(told).toEqual(once);
    const rounds = server.sent('next_steps').length;
    for (let round = 1; round < 5; round += 1) {
      runs.tick();
      await until(() => server.sent('next_steps').length).toBeGreaterThanOrEqual(rounds + round);
    }
    expect(told()).toEqual(once);
    // 사용자가 종료를 확인하면 기록을 지운다.
    server.move(run, 'closed_unknown', 'RESULT_UNKNOWN');
    runs.tick();
    await until(jobs).toEqual([]);
    expect(await set.fake.sent(accountId)).toEqual([]);
  });

  test('실행 기록을 적지 못하면 호출을 허용받지 않고 끝낸다', async () => {
    const { server, accountId, run } = await ready();
    const { runs } = await start(server);
    await chmod(join(set.fake.root, 'jobs'), 0o500);
    try {
      await until(() => { runs.tick(); return `${run.state} ${run.code}`; }).toBe('failed NOT_SENT');
    } finally {
      await chmod(join(set.fake.root, 'jobs'), 0o700);
    }
    expect(server.sent('dispatch')).toEqual([]);
    expect(await set.fake.sent(accountId)).toEqual([]);
  });

  test('정지한 계정의 선점 거부에는 아무것도 보고하지 않고, 풀리면 같은 시도를 잇는다', async () => {
    const { server, run } = await ready();
    server.state.blocked = 'ACCOUNT_PAUSED';
    // 서버는 막힌 계정의 단계를 주지 않는다. 받은 뒤에 막힌 경우만 만든다.
    const { runs } = await start(server);
    await until(() => server.sent('claim').length).toBeGreaterThan(0);
    expect([run.state, server.sent('error'), await jobs()]).toEqual(['queued', [], []]);
    server.state.blocked = undefined;
    await until(() => { runs.tick(); return run.state; }).toBe('succeeded');
    expect(run.epoch).toBe(1);
  });

  test('한도 대기는 공식 클라이언트가 회복됐다고 답한 뒤에만 큐로 돌린다', async () => {
    const { server, accountId, run } = await ready();
    await set.fake.plan(accountId, { limits: { ordinaryUsageAllowed: false } });
    const { runs } = await start(server);
    await until(() => `${run.state} ${run.code}`).toBe('waiting QUOTA_EXHAUSTED');
    const asked = async () => (await set.fake.calls(accountId)).length;
    await until(asked).toBeGreaterThan(0);
    await new Promise((resolve) => { setTimeout(resolve, 3_000); });
    const before = await asked();
    for (let round = 0; round < 5; round += 1) runs.tick();
    await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    // 확인을 되풀이하지 않는다.
    expect([await asked(), server.sent('requeue_waiting'), run.state]).toEqual([before, [], 'waiting']);
    await set.fake.plan(accountId, FIX);
    runs.recheck();
    await until(() => run.state).toBe('succeeded');
    expect(server.sent('requeue_waiting')).toHaveLength(1);
    expect(run.epoch).toBe(2);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
  });

  test('서버가 승인을 쓴 비용으로 실행한다. 추가 비용을 승인하지 않은 Claude는 추가 사용에서 멈춘다', async () => {
    const { server, accountId, scopeRef, baseVersion, run } = await ready('claude');
    await set.fake.plan(accountId, { ...FIX, events: [{ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', isUsingOverage: true } }] });
    server.state.billing = 'extra';
    const { runs } = await start(server);
    await until(() => `${run.state} ${run.code}`).toBe('waiting EXTRA_COST');
    expect(await set.fake.sent(accountId)).toEqual([]);
    run.approval = { id: randomUUID(), cost: 'extra' };
    server.move(run, 'queued');
    await until(() => { runs.tick(); return run.state; }).toBe('succeeded');

    server.state.billing = 'included';
    const next = server.submit({ accountId, provider: 'claude', scopeRef, baseVersion: String(server.sent('result')[0]!.version) });
    expect(next.input.baseVersion).not.toBe(baseVersion);
    await until(() => { runs.tick(); return `${next.state} ${next.code}`; }).toBe('failed EXTRA_COST');
  });

  test('다른 계정은 함께 돌리고, 같은 계정과 같은 사본은 한 번에 하나만 돌린다', async () => {
    const { server, accountId, scopeRef, baseVersion, run } = await ready();
    const other = await account('claude');
    const [second, third] = [await set.folder(), await set.folder()];
    for (const id of [accountId, other]) await set.fake.plan(id, hang);
    const aside = server.submit({ accountId: other, provider: 'claude', scopeRef: second.scopeRef, baseVersion: second.base });
    const [sameAccount, sameFolder] = [server.submit({ accountId, scopeRef: third.scopeRef, baseVersion: third.base }), server.submit({ accountId: other, provider: 'claude', scopeRef, baseVersion })];
    const { runs } = await start(server);
    await until(() => [run.state, aside.state]).toEqual(['running', 'running']);
    runs.tick();
    expect([sameAccount.state, sameFolder.state]).toEqual(['queued', 'queued']);
    await set.fake.plan(accountId, FIX);
    server.move(run, 'cancel_pending');
    runs.tick();
    await until(() => sameAccount.state).toBe('succeeded');
    expect([run.state, aside.state, sameFolder.state]).toEqual(['cancelled', 'running', 'queued']);
  });

  test('실행기를 끄면 공급자를 멈추고, 다시 띄우면 남은 기록으로 끝낸다', async () => {
    const { server, accountId, run } = await ready();
    await set.fake.plan(accountId, hang);
    const { runs } = await start(server);
    await until(() => run.state).toBe('running');
    await runs.stop();
    expect(run.state).toBe('running');
    await start(server);
    await until(() => `${run.state} ${run.code}`).toBe('failed PROVIDER_FAILED');
    expect(await set.fake.sent(accountId)).toHaveLength(1);
    await rm(join(await realpath(set.fake.root), 'jobs'), { recursive: true });
  });
});
