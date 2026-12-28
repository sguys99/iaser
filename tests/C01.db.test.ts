import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNT_STATUSES, isRejection, isResponse, type Operation, type RequestOf, type ResponseOf } from '@iaser/contract';
import { loginAccount, openAccount } from '@iaser/runner';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { poke, runDaemon } from '../apps/runner/src/daemon.ts';
import { register, type TokenStore } from '../apps/runner/src/server.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';
import {
  add, addAccount, api, approve, as, claim as claimMac, closeClients, createUser, key, ok, ready, registerBrowser, signInMfa, skipped, sql, startPairing,
  totp, type User,
} from './supabase.ts';

describe.skipIf(!ready)(`계정 연결 (${ready ? '임시 Supabase' : skipped})`, () => {
  let user: User;
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let macId: string;

  const addMac = async () => {
    const pairing = await startPairing();
    const client = as((await signInMfa(user)).access_token);
    ok(await approve(browser, pairing.code));
    return { client, id: ok(await claimMac(client, pairing)) as string };
  };
  /** 새 계정과, 그 계정만 쓰는 프로젝트. */
  const setUp = async (deviceId = macId) => {
    const accountId = await addAccount(browser, deviceId);
    const projectId = await add(browser, 'projects', { name: 'iaser' });
    await add(browser, 'project_folders', { project_id: projectId, device_id: deviceId });
    await add(browser, 'project_accounts', { project_id: projectId, account_id: accountId, tools: ['read', 'edit'] });
    return { accountId, projectId, deviceId };
  };
  type Target = Awaited<ReturnType<typeof setUp>>;
  const instruction = (target: Target, mode: 'write' | 'readonly' = 'write'): Omit<RequestOf<'submit'>, 'v' | 'op' | 'id'> => ({
    ...target, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode, location: 'mac',
    scopeRef: 'scope1', baseVersion: 'b1', checkSetRef: 'checks1', deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘',
  });
  const post = async (op: Operation, body: object): Promise<unknown> =>
    ok(await (['claim', 'dispatch', 'cancelResult'].includes(op) ? mac : browser).rpc(op, { v: 1, op, id: randomUUID(), ...body }));
  const call = async <Op extends Operation>(op: Op, body: object) => {
    const response = await post(op, body);
    if (!isResponse(op, response)) throw new Error(`${op} 응답이 아니다: ${JSON.stringify(response)}`);
    return response as ResponseOf<Op>;
  };
  const refuse = async (op: Operation, body: object) => {
    const response = await post(op, body);
    expect(isRejection(response), JSON.stringify(response)).toBe(true);
    return response as { code: string; state?: string };
  };
  const start = async (target: Target, mode?: 'readonly') => (await call('submit', instruction(target, mode))).runId;
  const claim = (runId: string) => call('claim', { runId, deviceId: macId });
  const move = (runId: string, state: string) => sql(`select private.record_event('${runId}', '${state}')`);
  const state = (runId: string) => sql(`select state || coalesce(' ' || code, '') from public.runs where id = '${runId}'`);
  const running = async (target: Target, mode?: 'readonly') => {
    const runId = await start(target, mode);
    await move(runId, 'running');
    return runId;
  };
  const report = (accountId: string, status: string, login: string | null = null, client = mac) =>
    client.rpc('report_account', { p_account_id: accountId, p_status: status, p_login: login });
  const pause = async (accountId: string, paused: boolean) =>
    expect((await browser.rpc('pause_account', { p_account_id: accountId, p_paused: paused })).error).toBeNull();
  const release = (accountId: string, client = browser) => client.rpc('release_account', { p_account_id: accountId });
  const audit = (accountId: string) => sql(`select string_agg(action || ' ' || result, ',' order by id) from private.audit_log where target_id = '${accountId}'`);

  beforeAll(async () => {
    const created = await createUser();
    user = created.user;
    browser = as(created.session.access_token);
    await registerBrowser(browser, '브라우저');
    ({ client: mac, id: macId } = await addMac());
  }, 120_000);
  afterAll(closeClients);

  test('연결 상태는 그 Mac만 보고하고, 정지·재개·해제는 브라우저만 하며, 직접 바꾸거나 지울 수 없다', async () => {
    const { accountId } = await setUp();
    const other = await addMac();
    const stranger = await createUser();
    const strangerBrowser = as(stranger.session.access_token);
    await registerBrowser(strangerBrowser, '다른 사용자');
    const unregistered = as((await signInMfa(user)).access_token);

    for (const [name, client, message] of [
      ['브라우저', browser, 'DEVICE_NOT_ALLOWED'], ['다른 Mac', other.client, 'ACCOUNT_NOT_FOUND'],
      ['다른 사용자', strangerBrowser, 'DEVICE_NOT_ALLOWED'], ['미등록 세션', unregistered, 'DEVICE_NOT_ALLOWED'],
    ] as const) expect((await report(accountId, 'mismatch', null, client)).error?.message, name).toBe(message);
    for (const [name, client, message] of [
      ['Mac', mac, 'DEVICE_NOT_ALLOWED'], ['다른 사용자', strangerBrowser, 'ACCOUNT_NOT_FOUND'], ['미등록 세션', unregistered, 'DEVICE_NOT_ALLOWED'],
    ] as const) {
      expect((await release(accountId, client)).error?.message, name).toBe(message);
      for (const paused of [true, false]) {
        expect((await client.rpc('pause_account', { p_account_id: accountId, p_paused: paused })).error?.message, name).toBe(message);
      }
    }
    for (const client of [browser, mac]) {
      for (const change of [{ status: 'connected' }, { paused_at: null }, { released_at: null }, { login_hint: 'd•••@example.com' }, { checked_at: null }]) {
        expect((await client.from('accounts').update(change).eq('id', accountId)).error?.code, JSON.stringify(change)).toBe('42501');
      }
      expect((await client.from('accounts').delete().eq('id', accountId)).error?.code).toBe('42501');
    }
    expect(await sql(`select status || ' ' || (paused_at is null and released_at is null) from public.accounts where id = '${accountId}'`)).toBe('connected true');

    // 가리지 않은 식별자, 경로와 정하지 않은 상태는 저장하지 않는다. 오류에도 받은 값을 싣지 않는다.
    for (const login of ['dev@example.com', 'de•••@example.com', 'd•••@/Users/dev', 'd•••@example.com 추가']) {
      const { error } = await report(accountId, 'connected', login);
      expect(error?.code, login).toBe('23514');
      expect(JSON.stringify(error)).not.toContain(login);
    }
    expect((await report(accountId, 'free')).error?.code).toBe('23514');
    expect((await report(accountId, 'unchecked')).error?.message).toBe('STATUS_INVALID');

    expect((await report(accountId, 'connected', 'd•••@example.com')).error).toBeNull();
    // 다른 주체로 로그인돼도 처음 연결한 식별자가 남는다.
    expect((await report(accountId, 'mismatch')).error).toBeNull();
    expect((await report(accountId, 'mismatch')).error).toBeNull();
    expect(ok(await browser.from('accounts').select('status, login_hint').eq('id', accountId).single())).toEqual({ status: 'mismatch', login_hint: 'd•••@example.com' });
    expect(Date.now() - Date.parse((ok(await browser.from('accounts').select('checked_at').eq('id', accountId).single()) as { checked_at: string }).checked_at)).toBeLessThan(60_000);
    // 감사 기록은 상태가 바뀔 때만 남긴다.
    expect(await audit(accountId)).toBe('report_account MISMATCH');
    expect((await sql(`select pg_get_constraintdef(oid) from pg_constraint where conname = 'account_status_check'`)).match(/'\w+'/g)?.map((name) => name.slice(1, -1)).sort())
      .toEqual([...ACCOUNT_STATUSES].sort());
  });

  test('정지했거나 연결을 확인하지 못한 계정은 접수·큐·선점·호출을 모두 막고, 풀리면 같은 시도를 한 번만 호출한다', async () => {
    const target = await setUp();
    const { accountId } = target;
    expect((await browser.rpc('set_billing', { p_account_id: accountId, p_billing: 'included' })).error).toBeNull();
    const set = (status: string) => sql(`update public.accounts set status = '${status}' where id = '${accountId}'`);
    const cases: [string, () => Promise<unknown>, () => Promise<unknown>, string][] = [
      ['일시 정지', () => pause(accountId, true), () => pause(accountId, false), 'ACCOUNT_PAUSED'],
      ...ACCOUNT_STATUSES.filter((status) => status !== 'connected').map((status) =>
        [status, () => set(status), () => set('connected'), status === 'signed_out' ? 'AUTH_EXPIRED' : 'ACCOUNT_MISMATCH'] as [string, () => Promise<unknown>, () => Promise<unknown>, string]),
    ];
    for (const [name, block, unblock, code] of cases) {
      const input = instruction(target);
      const { runId: queued } = await call('submit', input);
      const claimed = await start(target);
      const { epoch } = await claim(claimed);
      const active = await running(target);
      await block();
      expect((await refuse('submit', instruction(target))).code, name).toBe(code);
      expect((await refuse('submit', { ...input, inputVersion: 2 })).code, name).toBe(code);
      // 이미 접수한 지시의 재전송에는 기존 시도를 알린다.
      expect((await call('submit', input)).runId, name).toBe(queued);
      expect(ok(await mac.rpc('next_steps')), name).toEqual([]);
      expect(await refuse('claim', { runId: queued, deviceId: macId }), name).toMatchObject({ code, state: 'queued' });
      expect(await refuse('dispatch', { runId: claimed, epoch, cost: 'included' }), name).toMatchObject({ code, state: 'claimed' });
      // 진행 중인 실행은 그대로 둔다.
      expect(await state(active), name).toBe('running');
      expect(await sql(`select count(*) from public.runs where dispatched_at is not null and id in ('${queued}', '${claimed}')`), name).toBe('0');

      await unblock();
      expect(ok(await mac.rpc('next_steps')), name).toContain(input.stepId);
      const { epoch: again } = await claim(queued);
      expect((await call('dispatch', { runId: queued, epoch: again, cost: 'included' })).state, name).toBe('dispatching');
      expect((await call('dispatch', { runId: claimed, epoch, cost: 'included' })).state, name).toBe('dispatching');
    }
  });

  test('해제하면 대기는 끝내고 진행 중에는 취소를 요청하며, 기록이 지워질 때까지 별칭을 남긴다', async () => {
    const target = await setUp();
    const { accountId } = target;
    const input = instruction(target);
    const { runId: queued } = await call('submit', input);
    const claimed = await start(target);
    const { epoch } = await claim(claimed);
    expect((await browser.rpc('set_billing', { p_account_id: accountId, p_billing: 'included' })).error).toBeNull();
    const active = await start(target);
    await claim(active);
    await call('dispatch', { runId: active, epoch: 1, cost: 'included' });
    // 다른 계정은 영향을 받지 않는다.
    const other = await running(await setUp());
    expect((await release(accountId)).error).toBeNull();
    expect((await release(accountId)).error?.message).toBe('ACCOUNT_NOT_FOUND');
    expect(await Promise.all([queued, claimed, active, other].map(state))).toEqual(['failed ACCESS_DENIED', 'failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED', 'running']);

    expect((await refuse('submit', input)).code).toBe('ACCESS_DENIED');
    expect((await refuse('submit', { ...input, inputVersion: 2 })).code).toBe('ACCESS_DENIED');
    expect((await refuse('submit', instruction(target))).code).toBe('ACCESS_DENIED');
    expect((await refuse('claim', { runId: queued, deviceId: macId })).code).toBe('ALREADY_FINISHED');
    expect((await refuse('dispatch', { runId: claimed, epoch, cost: 'included' })).code).toBe('ALREADY_FINISHED');
    // 늦은 보고, 재개와 권한 추가로 되살아나지 않는다.
    expect((await report(accountId, 'connected')).error?.message).toBe('ACCOUNT_NOT_FOUND');
    expect((await browser.rpc('pause_account', { p_account_id: accountId, p_paused: false })).error?.message).toBe('ACCOUNT_NOT_FOUND');
    ok(await browser.from('project_accounts').update({ tools: ['read', 'edit', 'test'] }).eq('account_id', accountId).select());
    expect((await refuse('submit', instruction(target))).code).toBe('ACCESS_DENIED');
    // 그 Mac은 진행 중이던 실행의 중단을 보고할 수 있다.
    expect((await call('cancelResult', { runId: active, epoch: 1, eventId: randomUUID(), outcome: 'stopped' })).state).toBe('cancelled');

    const left = () => sql(`select count(*) from public.accounts where id = '${accountId}'`);
    await sql('select private.expire_records()');
    expect(await left()).toBe('1');
    expect(ok(await browser.from('accounts').select('alias').eq('id', accountId).single())).toEqual({ alias: '코덱스-개발' });
    expect((await browser.rpc('delete_project_records', { p_project_id: target.projectId })).error).toBeNull();
    expect(await left()).toBe('1');
    await sql('select private.expire_records()');
    expect(await left()).toBe('0');
    expect(await audit(accountId)).toBe('set_billing INCLUDED,release_account OK');
  });

  test('실행 중에 계정 권한이나 폴더를 거두면 그 프로젝트의 해당 실행에만 취소를 요청한다', async () => {
    const setTools = (projectId: string, tools: string[]) => browser.from('project_accounts').update({ tools }).eq('project_id', projectId).select();
    const cancelled = 'cancel_pending ACCESS_DENIED';
    const [target, other] = [await setUp(), await setUp()];
    const [write, readonly, queued, elsewhere] = [await running(target), await running(target, 'readonly'), await start(target), await running(other)];
    ok(await setTools(target.projectId, ['read', 'edit', 'test']));
    expect(await state(write)).toBe('running');
    ok(await setTools(target.projectId, ['read']));
    expect(await Promise.all([write, readonly, queued, elsewhere].map(state))).toEqual([cancelled, 'running', 'queued', 'running']);
    // 호출 전인 시도는 선점할 때 끝난다.
    expect(await refuse('claim', { runId: queued, deviceId: macId })).toMatchObject({ state: 'failed', code: 'ACCESS_DENIED' });
    ok(await browser.from('project_accounts').delete().eq('project_id', target.projectId).select());
    expect(await state(readonly)).toBe(cancelled);
    ok(await browser.from('project_folders').delete().eq('project_id', other.projectId).select());
    expect(await state(elsewhere)).toBe(cancelled);
    // 다시 허용해도 취소를 요청한 시도는 되살아나지 않는다.
    await add(browser, 'project_folders', { project_id: other.projectId, device_id: macId });
    expect(await state(elsewhere)).toBe(cancelled);
    // Mac은 권한을 거두거나 줄 수 없다.
    expect((await mac.from('project_accounts').update({ tools: [] }).eq('project_id', other.projectId)).error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect(await sql(`select tools::text from public.project_accounts where project_id = '${other.projectId}'`)).toBe('{read,edit}');
  });

  test('접수와 호출이 권한 철회, 해제, 프로젝트 삭제와 겹쳐도 교착하지 않고, 철회 뒤에 호출이 남지 않는다', async () => {
    for (let round = 0; round < 4; round += 1) {
      const target = await setUp();
      expect((await browser.rpc('set_billing', { p_account_id: target.accountId, p_billing: 'included' })).error).toBeNull();
      const runs = await Promise.all(Array.from({ length: 3 }, async () => {
        const runId = await start(target);
        return { runId, epoch: (await claim(runId)).epoch };
      }));
      const empty = await setUp();
      const results = await Promise.all([
        ...runs.map(({ runId, epoch }) => mac.rpc('dispatch', { v: 1, op: 'dispatch', id: randomUUID(), runId, epoch, cost: 'included' })),
        round % 2 ? release(target.accountId) : browser.from('project_accounts').delete().eq('project_id', target.projectId),
        browser.rpc('submit', { v: 1, op: 'submit', id: randomUUID(), ...instruction(empty) }),
        browser.from('projects').delete().eq('id', empty.projectId),
        sql('select private.expire_records()').then(() => ({ error: null })),
      ]);
      // 접수가 먼저면 프로젝트 삭제는 기록이 남아 거부된다.
      expect(results.map(({ error }) => error?.code).filter((code) => code && code !== '23503')).toEqual([]);
      for (const { runId } of runs) expect(await state(runId)).toMatch(/^(failed|cancel_pending) ACCESS_DENIED$/);
    }
  });

  test('Mac이 코드로 등록하고, 상주 실행기가 계정 추가·재인증·해제를 맞추며, 기기를 해제하면 스스로 끝난다', async () => {
    const fake = await fakeClients();
    onTestFinished(() => rm(fake.root, { recursive: true, force: true }));
    let token: string | undefined;
    const store: TokenStore = { read: async () => token, write: async (value) => { token = value; }, clear: async () => { token = undefined; } };
    const said: string[] = [];
    // Edge Function이 돌려준 코드를 사람이 브라우저에 옮기는 일을 대신한다.
    const config = await register(fake.root, { url: api, key }, store, {
      ask: async () => user.email,
      askSecret: async (question) => (question.startsWith('비밀번호') ? user.password : totp(user.totpSecret)),
      say: (line) => {
        said.push(line);
        const code = line.match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)?.[0];
        if (code) setTimeout(() => void approve(browser, code).then(ok), 1_000);
      },
    });
    expect(ok(await browser.from('devices').select('kind, live').eq('id', config.deviceId).single())).toEqual({ kind: 'mac', live: true });
    expect((await stat(join(fake.root, 'config.json'))).mode & 0o777).toBe(0o600);
    // 화면에 띄운 글에는 비밀번호, 교환 비밀값과 토큰이 없다.
    expect(said.join('\n')).not.toMatch(new RegExp(`${user.password}|${token}|[0-9a-f]{64}`));
    const prompt = { ask: async () => '', askSecret: async () => '', say: () => undefined };
    await expect(register(fake.root, config, store, prompt, config)).rejects.toThrow('ALREADY_REGISTERED');

    const logs: string[] = [];
    const daemon = (signal?: AbortSignal) => runDaemon({ root: fake.root, config, store, env: fake.env, signal, log: (line) => logs.push(line) });
    const first = new AbortController();
    const stopped = daemon(first.signal);
    const status = async (id: string) => (ok(await browser.from('accounts').select('status, login_hint').eq('id', id).single()) as { status: string; login_hint: string | null });
    const soon = { timeout: 90_000, interval: 500 };
    const accounts = await Promise.all((['codex', 'claude'] as const).map((provider) => add(browser, 'accounts', { device_id: config.deviceId, provider, alias: provider })));
    const [codex, claude] = accounts as [string, string];
    for (const id of accounts) await expect.poll(async () => (await status(id)).status, soon).toBe('signed_out');

    const login = async (id: string, next: object) => {
      await fake.choose(id, next);
      const result = await loginAccount(fake.root, id, async () => true, fake.env);
      expect(await poke(fake.root)).toBe(true);
      return result;
    };
    expect(await login(codex, codexLogin('dev'))).toBe('connected');
    expect(await login(claude, claudeLogin('review'))).toBe('connected');
    await expect.poll(() => status(codex), soon).toEqual({ status: 'connected', login_hint: 'd•••@example.com' });
    await expect.poll(() => status(claude), soon).toEqual({ status: 'connected', login_hint: 'r•••@example.com' });
    // 원래 식별자는 DB 어디에도 없다.
    expect(await sql(`select count(*) from public.accounts a where a::text ~ 'dev@|review@|user-dev|ws-dev|org-review|${fake.root}'`)).toBe('0');

    expect(await login(codex, codexLogin('private'))).toBe('mismatch');
    await expect.poll(() => status(codex), soon).toEqual({ status: 'mismatch', login_hint: 'd•••@example.com' });
    expect((await status(claude)).status).toBe('connected');

    // 실행기를 다시 시작해도 저장한 토큰으로 이어지고 고정한 주체가 그대로다.
    first.abort();
    expect(await stopped).toBe('stopped');
    const second = daemon();
    await expect.poll(() => poke(fake.root), soon).toBe(true);
    expect(await login(codex, codexLogin('dev'))).toBe('connected');
    await expect.poll(async () => (await status(codex)).status, soon).toBe('connected');
    expect((await openAccount(fake.root, claude, fake.env)).home).toBe(fake.home(claude));

    expect((await release(claude)).error).toBeNull();
    await expect.poll(async () => logs.some((line) => line === 'claude: 해제하고 로그아웃했습니다.'), soon).toBe(true);
    await expect(openAccount(fake.root, claude, fake.env)).rejects.toThrow('ACCESS_DENIED');
    expect((await openAccount(fake.root, codex, fake.env)).home).toBe(fake.home(codex));

    expect((await browser.rpc('revoke_device', { p_device_id: config.deviceId })).error).toBeNull();
    expect(await second).toBe('ended');
    // 기기 해제는 계정 해제가 아니다. 이 Mac의 공급자 로그인은 그대로 둔다.
    expect((await fake.calls(codex)).map(({ args }) => args)).not.toContain('logout');
    expect(logs.join('\n')).not.toMatch(/@example\.com|SERVER_FAILED|LOCAL_FAILED/);
  }, 300_000);
});
