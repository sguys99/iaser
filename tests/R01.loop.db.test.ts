import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isResponse, type Operation, type Provider, type ResponseOf } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { runDaemon } from '../apps/runner/src/daemon.ts';
import { startRuns, type Runs } from '../apps/runner/src/loop.ts';
import { register, type TokenStore } from '../apps/runner/src/server.ts';
import { FIX, loopSetup } from './loopSetup.ts';
import {
  add, addFolder, api, approve, as, claim as claimMac, closeClients, createUser, find, key, ok, ready, registerBrowser, root, signInMfa, skipped, sql, startPairing,
  totp, type User,
} from './supabase.ts';

// 순환을 실제 DB와 가짜 클라이언트로 끝까지 잇는다. Linux에는 sandbox-exec가 없어 CI의 db 작업이 명령만 그대로 실행하는 대역을 그 자리에
// 둔다. 격리 자체는 macOS 작업의 C02, C03, R01.loop.test.ts가 본다.

describe.skipIf(!ready)(`실행 순환 (${ready ? '임시 Supabase' : skipped})`, () => {
  let user: User;
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let macId: string;
  let set: Awaited<ReturnType<typeof loopSetup>>;
  const running: { stop: () => Promise<unknown> }[] = [];

  beforeAll(async () => {
    const created = await createUser();
    user = created.user;
    browser = as(created.session.access_token);
    await registerBrowser(browser, '브라우저');
    const pairing = await startPairing();
    mac = as((await signInMfa(user)).access_token);
    ok(await approve(browser, pairing.code));
    macId = ok(await claimMac(mac, pairing)) as string;
  }, 120_000);
  beforeEach(async () => { set = await loopSetup(); });
  afterEach(async () => {
    for (const each of running.splice(0)) await each.stop();
    await set.remove();
  });
  afterAll(closeClients);

  const call = async <Op extends Operation>(op: Op, body: object) => {
    const response: unknown = ok(await browser.rpc(op, { v: 1, op, id: randomUUID(), ...body }));
    if (!isResponse(op, response)) throw new Error(`${op} 응답이 아니다: ${JSON.stringify(response)}`);
    return response as ResponseOf<Op>;
  };
  const state = (runId: string) => sql(`select state || coalesce(' ' || code, '') from public.runs where id = '${runId}'`);
  const soon = { timeout: 90_000, interval: 250 };
  const jobs = () => readdir(join(set.fake.root, 'jobs')).catch(() => []);

  /** 두 쪽에 모두 있는 계정, 신뢰한 폴더와 지시를 접수하는 함수. report면 연결 상태를 실행기의 보고에 맡긴다. */
  const setUp = async (deviceId = macId, report = false) => {
    const projectId = await add(browser, 'projects', { name: 'iaser' });
    const account = async (provider: Provider) => {
      const id = await add(browser, 'accounts', { device_id: deviceId, provider, alias: provider });
      if (!report) await sql(`update public.accounts set status = 'connected', checked_at = now() where id = '${id}'`);
      ok({ ...await browser.rpc('set_billing', { p_account_id: id, p_billing: 'included' }), data: true });
      await add(browser, 'project_accounts', { project_id: projectId, account_id: id, tools: ['read', 'edit'] });
      await set.account(id, provider);
      return id;
    };
    /** 신뢰한 작업 사본. */
    const folder = async () => {
      const made = await set.folder();
      await addFolder(browser, projectId, deviceId, made.scopeRef);
      return made;
    };
    const { workspace, scopeRef, base } = await folder();
    const submit = async (accountId: string, change: object = {}) => (await call('submit', {
      projectId, accountId, deviceId, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode: 'write',
      location: 'mac', scopeRef, baseVersion: base, checkSetRef: set.checkSetRef, deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘', ...change,
    })).runId;
    return { account, folder, workspace, submit };
  };

  /** 답을 잃거나 끊기는 연결. 서버는 요청을 처리했다. */
  const flaky = () => {
    const net = { lose: {} as Record<string, number>, down: false, sent: [] as { op: string; body: Record<string, unknown> }[] };
    const client = new Proxy(mac, {
      get: (target, name) => (name !== 'rpc' ? Reflect.get(target, name) as unknown : async (op: string, body: Record<string, unknown>) => {
        const offline = { data: null, error: { message: 'Error: OFFLINE' } };
        if (net.down) return offline;
        net.sent.push({ op, body });
        const answer = await target.rpc(op, body);
        if (!net.lose[op]) return answer;
        net.lose[op] -= 1;
        return offline;
      }),
    });
    return { net, client };
  };
  const start = async (client = mac): Promise<Runs> => {
    const runs = await startRuns({ root: set.fake.root, client, deviceId: macId, checks: new Map(), log: () => undefined, env: set.fake.env, connectors: set.connectors });
    running.push(runs);
    return runs;
  };

  test('등록한 상주 실행기가 접수된 쓰기와 검토를 스스로 받아 끝내고, 경로와 원문을 서버에 남기지 않는다', async () => {
    let token: string | undefined;
    const store: TokenStore = { read: async () => token, write: async (value) => { token = value; }, clear: async () => { token = undefined; } };
    const config = await register(set.fake.root, { url: api, key }, store, {
      ask: async () => user.email,
      askSecret: async (question) => (question.includes('비밀번호') ? user.password : totp(user.totpSecret)),
      say: (line) => {
        const code = line.match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)?.[0];
        if (code) setTimeout(() => void approve(browser, code).then(ok), 1_000);
      },
    });
    const { account, workspace, submit } = await setUp(config.deviceId, true);
    const [writer, reviewer] = [await account('codex'), await account('claude')];
    await set.fake.plan(reviewer, { text: JSON.stringify({ summary: '검토원문', findings: [] }) });
    const end = new AbortController();
    const done = runDaemon({ root: set.fake.root, config, store, env: set.fake.env, signal: end.signal, log: () => undefined });
    running.push({ stop: () => { end.abort(); return done; } });
    for (const id of [writer, reviewer]) await expect.poll(() => sql(`select status from public.accounts where id = '${id}'`), soon).toBe('connected');

    const write = await submit(writer);
    await expect.poll(() => state(write), soon).toBe('succeeded');
    const version = await sql(`select version from public.result_summaries where run_id = '${write}'`);
    expect(version).toMatch(/^h:/);
    const review = await submit(reviewer, { provider: 'claude', mode: 'readonly', baseVersion: version });
    await expect.poll(() => state(review), soon).toBe('succeeded');
    expect([await set.fake.sent(writer), await set.fake.sent(reviewer)].map(({ length }) => length)).toEqual([1, 1]);
    await expect.poll(jobs, soon).toEqual([]);
    for (const text of [workspace, set.fake.root, '메모.txt', '검토원문']) expect(await root(find(text)), text).toBe('');
  });

  test('선점, 허용과 결과의 답을 잃어 같은 요청이 두 번 가도 공급자에는 한 번만 보낸다', async () => {
    const { account, submit } = await setUp();
    const accountId = await account('codex');
    const { net, client } = flaky();
    net.lose = { claim: 1, dispatch: 2, progress: 1, result: 1 };
    const runId = await submit(accountId);
    const runs = await start(client);
    await expect.poll(async () => { runs.tick(); return state(runId); }, soon).toBe('succeeded');
    const ids = (op: string, field: string) => net.sent.filter((each) => each.op === op).map(({ body }) => body[field]);
    expect(ids('dispatch', 'id')).toHaveLength(3);
    expect(new Set(ids('dispatch', 'id')).size).toBe(1);
    await expect.poll(jobs, soon).toEqual([]);
    expect(new Set(ids('result', 'eventId')).size).toBe(1);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
    expect(await sql(`select count(*) from public.run_events where run_id = '${runId}' and state = 'dispatching'`)).toBe('1');
  });

  test('실행 중에 끊기고 실행기까지 다시 떠도, 끝난 결과를 이어서 보고하고 다시 실행하지 않는다', async () => {
    const { account, submit } = await setUp();
    const accountId = await account('codex');
    await set.fake.plan(accountId, { sh: 'sleep 3; echo 1 > 메모.txt' });
    const { net, client } = flaky();
    const runId = await submit(accountId);
    const runs = await start(client);
    await expect.poll(() => state(runId), soon).toBe('running');
    net.down = true;
    await expect.poll(async () => (await readdir(join(set.fake.root, 'runs', runId))), soon).toContain('changes.json');
    await runs.stop();
    expect(await state(runId)).toBe('running');
    await start();
    await expect.poll(() => state(runId), soon).toBe('succeeded');
    expect(await set.fake.sent(accountId)).toHaveLength(1);
  });

  test('결과 기록 없이 죽었으면 다시 보내지 않고 조회 대기에 두며, 사용자가 종료를 확인하면 정리한다', async () => {
    const { account, submit } = await setUp();
    const accountId = await account('codex');
    await set.fake.plan(accountId, { ...FIX, hang: true });
    const runId = await submit(accountId);
    const runs = await start();
    await expect.poll(() => state(runId), soon).toBe('running');
    await runs.stop();
    // 결과를 적기 전에 꺼진 Mac이 남기는 모습이다.
    await rm(join(set.fake.root, 'runs', runId, 'result.json'));
    const again = await start();
    await expect.poll(() => state(runId), soon).toMatch(/^reconciling/);
    await expect.poll(async () => (await call('lookup', { runId, afterSeq: 0 })).lookupSeq, soon).toBeGreaterThan(0);
    const { lookupSeq } = await call('lookup', { runId, afterSeq: 0 });
    await call('confirmStopped', { runId, inputVersion: 1, lookupSeq });
    expect(await state(runId)).toMatch(/^closed_unknown/);
    await expect.poll(async () => { again.tick(); return jobs(); }, soon).toEqual([]);
    expect(await set.fake.sent(accountId)).toHaveLength(1);
  });

  test('사용자의 취소와 긴급 중지는 돌고 있는 공급자를 멈춘 뒤 취소로 끝난다', async () => {
    const { account, folder, submit } = await setUp();
    const accountId = await account('codex');
    await set.fake.plan(accountId, { ...FIX, hang: true });
    const runs = await start();
    for (const cancel of [(runId: string) => call('cancel', { runId, inputVersion: 1 }), async () => ok(await browser.rpc('emergency_stop')) as unknown]) {
      // 앞의 시도가 사본을 바꿨으므로 새 사본에서 한다.
      const { scopeRef, base } = await folder();
      const runId = await submit(accountId, { scopeRef, baseVersion: base });
      await expect.poll(async () => { runs.tick(); return state(runId); }, soon).toBe('running');
      await cancel(runId);
      await expect.poll(async () => { runs.tick(); return state(runId); }, soon).toMatch(/^cancelled/);
      await expect.poll(jobs, soon).toEqual([]);
    }
    expect(await set.fake.sent(accountId)).toHaveLength(2);
  });
});
