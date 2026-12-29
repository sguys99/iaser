import { randomUUID } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ACCOUNT_STATUSES, isRejection, isResponse, type Operation, type RequestOf, type ResponseOf } from '@iaser/contract';
import { loginAccount, openAccount } from '@iaser/runner';
import type { SupabaseClient } from '@supabase/supabase-js';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { poke, runDaemon } from '../apps/runner/src/daemon.ts';
import { register, type TokenStore } from '../apps/runner/src/server.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';
import { expectCaught, expectFunctionCaught, type Mutant } from './mutants.ts';
import {
  add, addAccount, api, approve, as, claim as claimMac, closeClients, createUser, find, holdLock, key, ok, ready, registerBrowser, root, signIn, signInMfa,
  skipped, sql, startPairing, totp, type User,
} from './supabase.ts';

describe.skipIf(!ready)(`계정 연결 (${ready ? '임시 Supabase' : skipped})`, () => {
  let user: User;
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let macId: string;

  const addMac = async (owner = user, approver = browser) => {
    const pairing = await startPairing();
    const client = as((await signInMfa(owner)).access_token);
    ok(await approve(approver, pairing.code));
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
  /** 브라우저와 Mac을 가진 다른 사용자. 프로젝트는 없다. */
  const addStranger = async () => {
    const created = await createUser();
    const client = as(created.session.access_token);
    await registerBrowser(client, '다른 사용자');
    return { browser: client, mac: await addMac(created.user, client) };
  };
  const instruction = (target: Target, mode: 'write' | 'readonly' = 'write'): Omit<RequestOf<'submit'>, 'v' | 'op' | 'id'> => ({
    ...target, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode, location: 'mac',
    scopeRef: 'scope1', baseVersion: 'b1', checkSetRef: 'checks1', deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘',
  });
  const post = async (op: Operation, body: object): Promise<unknown> =>
    ok(await (['resolve', 'claim', 'dispatch', 'cancelResult'].includes(op) ? mac : browser).rpc(op, { v: 1, op, id: randomUUID(), ...body }));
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

  test('C04 안내문의 SQL은 등록된 Mac이 하나일 때만 세 계정을 한 번 추가하고 적은 별칭만 해제한다', async () => {
    const guide = await readFile(new URL('../docs/c04-accounts.md', import.meta.url), 'utf8');
    const [block, release] = [...guide.matchAll(/```sql\n([\s\S]*?)```/g)].map(([, text]) => text!);
    // 같은 DB의 다른 시험이 등록한 Mac은 이 트랜잭션에서만 해제한다.
    const alone = `begin; update public.devices set revoked_at = now() where kind = 'mac' and revoked_at is null and id <> '${macId}';`;
    const made = 'codex|codex-a\nclaude|claude-a\nclaude|claude-b';
    expect(await sql(`${alone} ${block} ${block} select count(*) from public.accounts where device_id = '${macId}' and user_id = '${user.id}' and status = 'unchecked'; rollback;`)).toBe(`${made}\n3`);
    // 해제는 적은 별칭 하나만 하고, 같은 별칭을 다시 추가할 수 있다.
    expect(await sql(`${alone} ${block} ${release} ${release} ${block} select count(*) from public.accounts where device_id = '${macId}' and released_at is null; rollback;`))
      .toBe(`${made}\nclaude|claude-b\nclaude|claude-b\n3`);
    const { id: other } = await addMac();
    expect(await sql(`begin; ${block} rollback;`)).toBe('');
    // Mac이 둘이면 같은 별칭이 양쪽에 있어도 하나도 해제하지 않는다.
    const both = `from public.devices where id in ('${macId}', '${other}')`;
    expect(await sql(`begin; insert into public.accounts (user_id, device_id, provider, alias) select user_id, id, 'claude', 'claude-b' ${both}; ${release}
      select count(*) from public.accounts where alias = 'claude-b' and released_at is null and device_id in (select id ${both}); rollback;`)).toBe('2');
  });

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
    // 도메인 자리에 적은 비밀값. 저장소의 비밀값 검사에 걸리지 않게 나눠 적는다.
    const secretLogin = `d•••@${['AK', 'IA'].join('')}${'ABCD1234'.repeat(2)}`;
    const leaked = await report(accountId, 'connected', secretLogin);
    expect(leaked.error?.message).toBe('LOGIN_INVALID');
    expect(JSON.stringify(leaked.error)).not.toContain(secretLogin);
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
      const resolve = () => call('resolve', { stepId: input.stepId, deviceId: macId });
      expect((await resolve()).input?.instruction, name).toBe(input.instruction);
      await block();
      const blocked = await resolve();
      expect([blocked.state, blocked.input], name).toEqual(['queued', undefined]);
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
      expect((await resolve()).input?.instruction, name).toBe(input.instruction);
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
    const unused = await addAccount(browser, macId);
    await sql('select private.expire_records()');
    // 해제하지 않은 계정은 기록이 없어도 지우지 않는다.
    expect(await sql(`select count(*) from public.accounts where id = '${unused}'`)).toBe('1');
    expect(await left()).toBe('1');
    expect(ok(await browser.from('accounts').select('alias').eq('id', accountId).single())).toEqual({ alias: '코덱스-개발' });
    expect((await browser.rpc('delete_project_records', { p_project_id: target.projectId })).error).toBeNull();
    expect(await left()).toBe('1');
    await sql('select private.expire_records()');
    expect(await left()).toBe('0');
    expect(await audit(accountId)).toBe('set_billing INCLUDED,release_account OK');

    // 프로젝트가 하나도 없는 사용자의 해제한 계정도 지운다.
    const { browser: theirs, mac: theirMac } = await addStranger();
    const alone = await addAccount(theirs, theirMac.id);
    expect((await release(alone, theirs)).error).toBeNull();
    await sql('select private.expire_records()');
    expect(await sql(`select count(*) from public.accounts where id = '${alone}'`)).toBe('0');
  });

  test('해제된 기기, 다중 인증을 마치지 않은 세션과 다른 사용자의 기기는 보고·정지·재개·해제를 할 수 없고, Mac은 정지를 풀지 못한다', async () => {
    const { accountId } = await setUp();
    const other = await addMac();
    const phone = as((await signInMfa(user)).access_token);
    const phoneId = await registerBrowser(phone, '휴대폰');
    const onOther = await addAccount(browser, other.id);
    for (const id of [other.id, phoneId]) expect((await browser.rpc('revoke_device', { p_device_id: id })).error).toBeNull();
    const stranger = await addStranger();
    // 기기를 해제하면 등록하지 않은 세션도 지워지므로 그 뒤에 로그인한다.
    const single = as((await signIn(user)).session.access_token);
    const all = [
      ['해제된 Mac', other.client], ['해제된 브라우저', phone], ['비밀번호만 넣은 세션', single], ['로그인하지 않음', as(null)],
      ['다른 사용자의 Mac', stranger.mac.client], ['다른 사용자의 브라우저', stranger.browser],
    ] as const;
    await pause(accountId, true);
    const view = () => sql(`select string_agg(a::text, ' ' order by a.id) from public.accounts a where a.id in ('${accountId}', '${onOther}')`);
    const before = await view();
    for (const [name, client] of all) {
      for (const id of [accountId, onOther]) {
        const errors = [await report(id, 'connected', 'd•••@example.com', client), await release(id, client),
          await client.rpc('pause_account', { p_account_id: id, p_paused: false }), await client.rpc('pause_account', { p_account_id: id, p_paused: true })];
        for (const { error } of errors) expect([error?.code, error?.message].join(' '), name).toMatch(/^(42501 |P0001 ACCOUNT_NOT_FOUND$)/);
      }
    }
    expect(await view()).toBe(before);
    // 그 Mac의 보고는 받지만 정지는 그대로다. 행을 다시 넣어 덮을 수도 없다.
    expect((await report(accountId, 'connected')).error).toBeNull();
    expect((await mac.from('accounts').upsert({ id: accountId, device_id: macId, provider: 'codex', alias: 'x' })).error?.code).toBe('42501');
    expect((await browser.from('accounts').upsert({ id: accountId, device_id: macId, provider: 'codex', alias: 'x', released_at: null })).error?.code).toBe('42501');
    expect(await sql(`select paused_at is not null from public.accounts where id = '${accountId}'`)).toBe('t');
  });

  test('해제한 계정의 시도는 어떤 재전송과 승인으로도 되살아나지 않고, 같은 별칭의 새 계정은 이어받지 않는다', async () => {
    const target = await setUp();
    const { accountId } = target;
    /** 같은 요청을 그대로 다시 보낼 수 있게 요청 ID를 남긴다. */
    const sent: [SupabaseClient, Operation, object][] = [];
    const send = async (client: SupabaseClient, op: Operation, body: object) => {
      const request = { v: 1, op, id: randomUUID(), ...body };
      sent.push([client, op, request]);
      return ok(await client.rpc(op, request)) as { runId: string; epoch: number };
    };
    const submitted = async () => {
      const input = instruction(target);
      return { input, runId: (await send(browser, 'submit', input)).runId };
    };
    const ask = async () => {
      const { runId } = await submitted();
      const { epoch } = await send(mac, 'claim', { runId, deviceId: macId });
      await send(mac, 'dispatch', { runId, epoch, cost: 'unknown' });
      const { approvalId, bindingRef } = (await call('lookup', { runId, afterSeq: 0 })).pendingApproval!;
      return { runId, approvalId, bindingRef };
    };
    const [queued, waiting, granted] = [await submitted(), await ask(), await ask()];
    const claimed = (await submitted()).runId;
    await send(mac, 'claim', { runId: claimed, deviceId: macId });
    await send(browser, 'decide', { ...granted, decision: 'approve' });
    const runs = [queued.runId, waiting.runId, granted.runId, claimed];
    const listed = `('${runs.join("', '")}')`;

    expect((await release(accountId)).error).toBeNull();
    const view = () => sql(`select string_agg(r::text, ' ' order by r.id) || (select string_agg(a.state, ' ') from public.approvals a where a.run_id in ${listed})
      from public.runs r where r.id in ${listed}`);
    const before = await view();
    expect(await Promise.all(runs.map(state))).toEqual(Array(4).fill('failed ACCESS_DENIED'));
    expect(await sql(`select string_agg(distinct state, ' ') from public.approvals where run_id in ${listed}`)).toBe('void');
    // 처리했던 요청의 재전송과 새 요청.
    for (const [client, op, request] of sent) {
      ok(await client.rpc(op, request));
      ok(await client.rpc(op, { ...request, id: randomUUID() }));
    }
    for (const { runId, approvalId, bindingRef } of [waiting, granted]) {
      expect((await refuse('decide', { runId, approvalId, bindingRef, decision: 'approve' })).code).toBe('ALREADY_FINISHED');
      expect((await refuse('dispatch', { runId, epoch: 1, cost: 'included', approvalId })).code).toBe('ALREADY_FINISHED');
    }
    expect((await browser.rpc('retry', { v: 1, op: 'retry', id: randomUUID(), runId: queued.runId })).error?.code).toBe('PGRST202');
    await sql('select private.expire_runs()');
    expect(ok(await mac.rpc('next_steps'))).not.toContain(queued.input.stepId);
    expect(await view()).toBe(before);
    expect(await sql(`select count(*) from public.runs r where r.id in ${listed} and r.dispatched_at is not null`)).toBe('0');
    expect(await sql(`select count(*) from pgmq.q_steps q join public.runs r on r.step_id::text = q.message ->> 'stepId' where r.id in ${listed}`)).toBe('0');

    const accountAgain = await addAccount(browser, macId);
    expect(accountAgain).not.toBe(accountId);
    const again = { ...queued.input, inputVersion: 2, accountId: accountAgain };
    // 권한은 별칭이 아니라 계정에 붙는다. 새로 허용하기 전에는 쓸 수 없다.
    expect((await refuse('submit', again)).code).toBe('ACCESS_DENIED');
    await add(browser, 'project_accounts', { project_id: target.projectId, account_id: accountAgain, tools: ['read', 'edit'] });
    const { runId } = await call('submit', again);
    expect(await sql(`select session_ref is null and epoch = 0 and seq > 0 from public.runs where id = '${runId}'`)).toBe('t');
    expect((await refuse('submit', queued.input)).code).toBe('ACCESS_DENIED');
    expect(await sql(`select i.account_id from public.runs r join public.step_inputs i on (i.step_id, i.input_version) = (r.step_id, r.input_version) where r.id = '${queued.runId}'`)).toBe(accountId);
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
    // 로그아웃한 Mac의 실행은 상관없는 계정의 권한이나 폴더를 바꿔도 취소하지 않는다. 자기 권한을 거두면 취소한다.
    const [near, far] = [await setUp(), await addMac()];
    const farAccount = await addAccount(browser, far.id);
    await add(browser, 'project_folders', { project_id: near.projectId, device_id: far.id });
    await add(browser, 'project_accounts', { project_id: near.projectId, account_id: farAccount, tools: ['read', 'edit'] });
    const spare = await add(browser, 'project_folders', { project_id: near.projectId, device_id: far.id });
    const elseTarget = { ...near, accountId: farAccount, deviceId: far.id };
    const [apart, apartReadonly] = [await running(elseTarget), await running(elseTarget, 'readonly')];
    await sql(`delete from auth.sessions s using public.devices d where d.session_id = s.id and d.id = '${far.id}'`);
    ok(await setTools(near.projectId, ['read']).eq('account_id', near.accountId));
    ok(await browser.from('project_folders').delete().eq('project_id', near.projectId).eq('device_id', macId).select());
    expect(await state(apart)).toBe('running');
    // 자기 계정이라도 필요한 권한이 남아 있으면 취소하지 않는다. 같은 값, 도구 추가, 폴더 둘 중 하나 제거.
    for (const tools of [['read', 'edit'], ['read', 'edit', 'test']]) ok(await setTools(near.projectId, tools).eq('account_id', farAccount));
    ok(await browser.from('project_folders').delete().eq('id', spare).select());
    expect(await Promise.all([apart, apartReadonly].map(state))).toEqual(['running', 'running']);
    ok(await setTools(near.projectId, ['read']).eq('account_id', farAccount));
    expect(await Promise.all([apart, apartReadonly].map(state))).toEqual([cancelled, 'running']);
    ok(await browser.from('project_folders').delete().eq('project_id', near.projectId).eq('device_id', far.id).select());
    expect(await state(apartReadonly)).toBe(cancelled);
    // 같은 프로젝트에 다른 계정의 권한이나 다른 기기의 폴더가 남아 있어도 취소한다. 폴더 둘을 한 번에 지워도 마찬가지다.
    const both = await setUp();
    for (const device_id of [macId, far.id]) await add(browser, 'project_folders', { project_id: both.projectId, device_id });
    const second = await addAccount(browser, macId);
    await add(browser, 'project_accounts', { project_id: both.projectId, account_id: second, tools: ['read', 'edit'] });
    const [first, last] = [await running(both), await running({ ...both, accountId: second })];
    ok(await browser.from('project_accounts').delete().eq('account_id', both.accountId).select());
    expect(await Promise.all([first, last].map(state))).toEqual([cancelled, 'running']);
    ok(await browser.from('project_folders').delete().eq('project_id', both.projectId).eq('device_id', macId).select());
    expect(await state(last)).toBe(cancelled);
    // Mac은 권한을 거두거나 줄 수 없다.
    expect((await mac.from('project_accounts').update({ tools: [] }).eq('project_id', other.projectId)).error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect(await sql(`select tools::text from public.project_accounts where project_id = '${other.projectId}'`)).toBe('{read,edit}');
  });

  test('잠금을 기다리던 접수·선점·호출과 정지·해제·권한 철회·폴더 제거는 앞선 변경이 끝난 뒤의 상태로 판정한다', async () => {
    const changes = (target: Target): [string, string, () => PromiseLike<{ error: unknown }>][] => [
      ['정지', `update public.accounts set paused_at = now() where id = '${target.accountId}'`, () => browser.rpc('pause_account', { p_account_id: target.accountId, p_paused: true })],
      ['해제', `update public.accounts set released_at = now() where id = '${target.accountId}'`, () => release(target.accountId)],
      ['권한 철회', `delete from public.project_accounts where project_id = '${target.projectId}'`, () => browser.from('project_accounts').delete().eq('project_id', target.projectId)],
      ['폴더 제거', `delete from public.project_folders where project_id = '${target.projectId}'`, () => browser.from('project_folders').delete().eq('project_id', target.projectId)],
    ];
    for (const index of [0, 1, 2, 3]) {
      const target = await setUp();
      const [name, change] = changes(target)[index]!;
      expect((await browser.rpc('set_billing', { p_account_id: target.accountId, p_billing: 'included' })).error).toBeNull();
      const [queued, claimed] = [await start(target), await start(target)];
      const { epoch } = await claim(claimed);
      const first = await holdLock(user.id, change);
      const late = await Promise.all([
        post('submit', instruction(target)), post('claim', { runId: queued, deviceId: macId }), post('dispatch', { runId: claimed, epoch, cost: 'included' }),
      ]) as { code?: string }[];
      await first.done;
      expect(late.map(({ code }) => code), name).toEqual(Array(3).fill(index ? 'ACCESS_DENIED' : 'ACCOUNT_PAUSED'));
      expect(await Promise.all([queued, claimed].map(state)), name).toEqual(index ? Array(2).fill('failed ACCESS_DENIED') : ['queued', 'claimed']);

      // 호출 허용이 먼저 확정되면 기다리던 변경이 그 시도에도 취소를 요청한다. 정지는 그대로 둔다.
      const again = await setUp();
      const called = await start(again);
      await claim(called);
      const calling = await holdLock(user.id, `select private.record_event('${called}', 'dispatching')`);
      expect((await changes(again)[index]![2]()).error, name).toBeNull();
      await calling.done;
      expect(await state(called), name).toBe(index ? 'cancel_pending ACCESS_DENIED' : 'dispatching');
    }
  });

  test('잠금을 기다리는 동안 해제된 기기의 보고·정지·재개·해제·권한 변경은 거부한다', async () => {
    const [phone, other] = [as((await signInMfa(user)).access_token), await addMac()];
    const phoneId = await registerBrowser(phone, '휴대폰');
    const [target, empty, onOther] = [await setUp(), await setUp(), await addAccount(browser, other.id)];
    const paused = await addAccount(browser, macId);
    await pause(paused, true);
    const ids = [target.accountId, paused, onOther].join("', '");
    const view = () => sql(`select (select string_agg(a::text, ' ' order by a.id) from public.accounts a where a.id in ('${ids}'))
      || (select count(*) from public.project_accounts where project_id = '${target.projectId}') || (select count(*) from public.project_folders where project_id = '${target.projectId}')
      || (select count(*) from public.projects where id = '${empty.projectId}')`);
    const before = await view();
    const revoking = await holdLock(user.id, `update public.devices set revoked_at = now() where id in ('${phoneId}', '${other.id}')`);
    const late = await Promise.all([
      phone.rpc('pause_account', { p_account_id: target.accountId, p_paused: true }), phone.rpc('pause_account', { p_account_id: paused, p_paused: false }),
      release(target.accountId, phone), report(onOther, 'mismatch', null, other.client),
      phone.from('project_accounts').update({ tools: ['read'] }).eq('project_id', target.projectId), phone.from('project_accounts').delete().eq('project_id', target.projectId),
      phone.from('project_folders').delete().eq('project_id', target.projectId), phone.from('projects').delete().eq('id', empty.projectId),
    ]);
    await revoking.done;
    expect(late.map(({ error }) => error?.message)).toEqual(Array(8).fill('DEVICE_NOT_ALLOWED'));
    expect(await view()).toBe(before);
  });

  test('프로젝트 삭제는 행을 잠그기 전에 차례를 기다려 접수와 교착하지 않는다', async () => {
    const { projectId } = await setUp();
    // 접수는 사용자 잠금을 쥔 채 프로젝트 행을 붙잡는다. 그 사이에 삭제가 온다.
    const submitting = await holdLock(user.id, `select pg_sleep(0.7); select 1 from public.projects where id = '${projectId}' for key share`);
    expect((await browser.from('projects').delete().eq('id', projectId)).error).toBeNull();
    await submitting.done;
  });

  test('승인한 호출이 정지·해제·권한 철회·폴더 제거, 결정, 보고, 예약 작업과 겹쳐도 원시 오류와 취소 누락이 없다', async () => {
    for (let round = 0; round < 8; round += 1) {
      const target = await setUp();
      const ask = async () => {
        const runId = await start(target);
        await call('dispatch', { runId, epoch: (await claim(runId)).epoch, cost: 'unknown' });
        const { approvalId, bindingRef } = (await call('lookup', { runId, afterSeq: 0 })).pendingApproval!;
        return { runId, approvalId, bindingRef, decision: 'approve' };
      };
      const approved = [await ask(), await ask(), await ask()];
      for (const asked of approved) {
        await call('decide', asked);
        expect((await claim(asked.runId)).approvalId).toBe(asked.approvalId);
      }
      const [undecided, queued] = [await ask(), await start(target)];
      const change = [
        () => browser.rpc('pause_account', { p_account_id: target.accountId, p_paused: true }), () => release(target.accountId),
        () => browser.from('project_accounts').delete().eq('project_id', target.projectId), () => browser.from('project_folders').delete().eq('project_id', target.projectId),
      ][round % 4]!;
      const quiet = (query: string) => sql(query).then(() => ({ error: null }));
      const results = await Promise.all([
        ...approved.map(({ runId, approvalId }) => mac.rpc('dispatch', { v: 1, op: 'dispatch', id: randomUUID(), runId, epoch: 2, cost: 'unknown', approvalId })),
        sleep(round * 4).then(change), report(target.accountId, 'connected', 'd•••@example.com'),
        browser.rpc('decide', { v: 1, op: 'decide', id: randomUUID(), ...undecided }), mac.rpc('claim', { v: 1, op: 'claim', id: randomUUID(), runId: queued, deviceId: macId }),
        browser.rpc('submit', { v: 1, op: 'submit', id: randomUUID(), ...instruction(target) }), mac.rpc('next_steps'),
        quiet('select private.expire_records()'), quiet('select private.expire_runs()'),
      ]);
      // 해제가 앞서면 보고는 없는 계정으로 거부된다. 그 밖의 오류는 없다.
      expect(results.map(({ error }) => error?.message).filter((message) => message && message !== 'ACCOUNT_NOT_FOUND'), `${round}`).toEqual([]);
      for (const { runId, approvalId } of approved) {
        // 호출을 허용한 시도만 승인을 쓴다. 정지는 쓰지 않은 승인을 남기고 나머지는 폐기한다.
        expect(await sql(`select r.state || ' ' || (r.dispatched_at is not null) || ' ' || a.state from public.runs r join public.approvals a on a.id = '${approvalId}' where r.id = '${runId}'`), `${round}`)
          .toMatch(round % 4 ? /^(failed false void|cancel_pending true consumed)$/ : /^(claimed false granted|dispatching true consumed)$/);
      }
      expect(await sql(`select count(*) from public.runs where id in ('${undecided.runId}', '${queued}') and dispatched_at is not null`)).toBe('0');
    }
  }, 180_000);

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
    let previous: string | undefined;
    const store: TokenStore = { read: async () => token, write: async (value) => { [previous, token] = [token, value]; }, clear: async () => { token = undefined; } };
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
    // 서버가 토큰을 바꾼 뒤 이 Mac에 적기 전에 죽었어도, 직전 토큰으로 이어진다. 10초는 서버가 재사용을 무조건 봐주는 시간이다.
    expect(previous).toBeTruthy();
    token = previous;
    await sleep(11_000);
    const second = daemon();
    await expect.poll(() => poke(fake.root), soon).toBe(true);
    expect(await login(codex, codexLogin('dev'))).toBe('connected');
    await expect.poll(async () => (await status(codex)).status, soon).toBe('connected');
    expect((await openAccount(fake.root, claude, fake.env)).home).toBe(fake.home(claude));

    // 원래 식별자와 이 Mac의 경로는 DB, 큐, 감사 기록 어디에도 없고 알림은 비어 있다.
    for (const text of ['dev@example.com', 'review@example.com', 'private@example.com', 'user-dev', 'ws-dev', 'org-review', fake.root]) expect(await root(find(text)), text).toBe('');
    expect(await root(`select distinct event || ' ' || (payload - 'id')::text from realtime.messages where topic = 'device:${config.deviceId}' and event = 'accounts_changed'`)).toBe('accounts_changed {}');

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

/** 시험의 검출력. 핵심 방어를 하나씩 깨고 맡은 시험이 실패하는지 본다. '고치기 전'은 이 시험으로 찾은 결함이다. */
const PERMISSION = '연결 상태는 그 Mac만';
const BLOCK = '정지했거나 연결을';
const RELEASE = '해제하면 대기는';
const REVOKE = '실행 중에 계정 권한이나';
const WAITING = '잠금을 기다리는 동안 해제된 기기의';
const LATE = '잠금을 기다리던 접수';
const AGAIN = '해제한 계정의 시도는';
const LOCK = 'perform private.lock_user();';
const MUTANTS: Mutant[] = [
  ['고치기 전: 로그아웃한 Mac의 실행까지 취소', REVOKE, 'cancel_revoked', 'and not exists (', 'and not private.run_allowed(r) and exists (select 1 union all'],
  ['고치기 전: 도메인 자리의 비밀값', PERMISSION, 'report_account', 'private.has_secret(p_login)', 'false'],
  ['접수의 계정 상태', BLOCK, 'accept_submit', 'v_block is not null', 'false'],
  ['선점의 계정 상태', BLOCK, 'accept_claim', 'v_block is not null', 'false'],
  ['호출의 계정 상태', BLOCK, 'accept_dispatch', 'v_block is not null', 'false'],
  ['조회의 계정 상태', BLOCK, 'resolve', 'and private.account_block(i.account_id) is null', ''],
  ['큐의 계정 상태', BLOCK, 'next_steps', 'and private.account_block(i.account_id) is null', ''],
  ['정지의 판정', BLOCK, 'account_block', 'a.paused_at is not null', 'false'],
  ['연결 확인의 판정', BLOCK, 'account_block', `a.status <> 'connected'`, `a.status = 'mismatch'`],
  ['로그인 필요의 코드', BLOCK, 'account_block', `a.status = 'signed_out'`, 'false'],
  ['해제한 계정의 권한', RELEASE, 'project_allows', 'and a.released_at is null', ''],
  ['해제한 계정의 권한(재전송)', AGAIN, 'project_allows', 'and a.released_at is null', ''],
  ['해제할 때 진행 중인 실행', RELEASE, 'release_account', `case when v_run.before_call then 'failed' else 'cancel_pending' end`, `'failed'`],
  ['해제할 때 대기 중인 시도', AGAIN, 'release_account', 'and r.ended_at is null', 'and r.dispatched_at is not null and r.ended_at is null'],
  ['해제한 계정의 보고', RELEASE, 'report_account', 'and a.released_at is null', ''],
  ['해제한 계정의 재개', RELEASE, 'pause_account', 'and a.released_at is null', ''],
  ['두 번째 해제', RELEASE, 'release_account', 'and a.released_at is null', ''],
  ['기록이 남은 계정의 보존', RELEASE, 'expire_records', 'and not exists (select 1 from public.step_inputs i where i.account_id = a.id)', ''],
  ['해제하지 않은 계정의 보존', RELEASE, 'expire_records', 'where a.user_id = v_user_id and a.released_at is not null', 'where a.user_id = v_user_id'],
  ['프로젝트가 없는 사용자의 정리', RELEASE, 'expire_records', 'union select a.user_id from public.accounts a where a.released_at is not null', ''],
  ['정지는 브라우저만', PERMISSION, 'pause_account', `current_device_id('browser')`, 'current_device_id()'],
  ['해제는 브라우저만', PERMISSION, 'release_account', `current_device_id('browser')`, 'current_device_id()'],
  ['보고는 Mac만', PERMISSION, 'report_account', `current_device_id('mac')`, 'current_device_id()'],
  ['정지할 계정의 소유자', PERMISSION, 'pause_account', 'and a.user_id = auth.uid()', ''],
  ['해제할 계정의 소유자', PERMISSION, 'release_account', 'and a.user_id = auth.uid()', ''],
  ['보고하는 Mac의 계정', PERMISSION, 'report_account', 'and a.device_id = v_device_id', ''],
  ['확인 전으로 되돌리는 보고', PERMISSION, 'report_account', `or p_status = 'unchecked'`, ''],
  ['처음 연결한 식별자', PERMISSION, 'report_account', 'coalesce(p_login, a.login_hint)', 'p_login'],
  ['상태가 바뀔 때만 감사 기록', PERMISSION, 'report_account', 'v_old.status <> p_status', 'true'],
  ['보고의 잠금', WAITING, 'report_account', LOCK, ''],
  ['정지의 잠금', WAITING, 'pause_account', LOCK, ''],
  ['해제의 잠금', WAITING, 'release_account', LOCK, ''],
  ['권한 변경의 잠금', WAITING, 'lock_change', LOCK, ''],
  ['권한 변경의 기기 재확인', WAITING, 'lock_change', `private.current_device_id('browser') is null`, 'false'],
  ['호출이 먼저 확정된 철회', LATE, 'cancel_revoked', 'and not exists (', 'and false and not exists ('],
  ['권한이 남은 실행', REVOKE, 'cancel_revoked', 'where pa.project_id = r.project_id', 'where false'],
  ['거둔 계정의 확인', REVOKE, 'cancel_revoked', 'and pa.account_id = i.account_id', ''],
  ['거둔 폴더의 기기', REVOKE, 'cancel_revoked', 'and f.device_id = i.device_id', ''],
  ['거둔 도구의 확인', REVOKE, 'cancel_revoked', `and case i.mode when 'write' then 'edit' else 'read' end = any (pa.tools)`, ''],
  ['호출하지 않은 시도', REVOKE, 'cancel_revoked', 'and r.dispatched_at is not null', ''],
];

describe.skipIf(!ready || process.env.MUTANT)('방어를 깨면 시험이 실패한다', () => {
  test.each(MUTANTS)('%s', (...mutant) => expectFunctionCaught('C01.db', ...mutant), 180_000);

  test.each([
    ['계정 권한을 거둘 때의 취소', REVOKE, 'project_accounts', 'cancel_revoked'],
    ['폴더를 거둘 때의 취소', REVOKE, 'project_folders', 'cancel_revoked'],
    ['계정 권한 변경의 순서', WAITING, 'project_accounts', 'lock_change'],
    ['폴더 제거의 순서', WAITING, 'project_folders', 'lock_change'],
    ['프로젝트 삭제의 순서', '프로젝트 삭제는 행을', 'projects', 'lock_change'],
  ])('%s', (name, title, table, trigger) => expectCaught('C01.db', name, title,
    () => sql(`alter table public.${table} disable trigger ${trigger}`), () => sql(`alter table public.${table} enable trigger ${trigger}`)), 180_000);

  test.each([
    ['계정 행 삭제', 'delete'], ['연결 상태의 직접 변경', 'update (status)'], ['정지의 직접 변경', 'update (paused_at)'], ['해제의 직접 변경', 'update (released_at)'],
  ])('%s', (name, privilege) => expectCaught('C01.db', name, PERMISSION,
    () => sql(`grant ${privilege} on public.accounts to authenticated`), () => sql(`revoke ${privilege} on public.accounts from authenticated`)), 180_000);
});
