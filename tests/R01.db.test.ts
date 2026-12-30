import { randomUUID } from 'node:crypto';
import { ERROR_CODES, isRejection, isResponse, parseRequest, type Operation, type RequestOf, type ResponseOf } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { expectFunctionCaught, type Mutant } from './mutants.ts';
import {
  add, addAccount, addFolder, approve, as, claim as claimMac, closeClients, createUser, ok, ready, registerBrowser, signInMfa, skipped, sql, startPairing, type User,
} from './supabase.ts';

describe.skipIf(!ready)(`단계 배정과 실행기의 보고 (${ready ? '임시 Supabase' : skipped})`, () => {
  let user: User;
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let target: Target;

  interface Target { accountId: string; projectId: string; deviceId: string; folderId: string }
  const addMac = async (owner = user, approver = browser) => {
    const pairing = await startPairing();
    const client = as((await signInMfa(owner)).access_token);
    ok(await approve(approver, pairing.code));
    return { client, id: ok(await claimMac(client, pairing)) as string };
  };
  /** 구독 포함으로 확인한 새 계정과, 신뢰한 폴더 하나를 가진 프로젝트. */
  const setUp = async (deviceId: string): Promise<Target> => {
    const accountId = await addAccount(browser, deviceId);
    expect((await browser.rpc('set_billing', { p_account_id: accountId, p_billing: 'included' })).error).toBeNull();
    const projectId = await add(browser, 'projects', { name: 'iaser' });
    const folderId = await addFolder(browser, projectId, deviceId);
    await add(browser, 'project_accounts', { project_id: projectId, account_id: accountId, tools: ['read', 'edit'] });
    return { accountId, projectId, deviceId, folderId };
  };

  type Body<Op extends Operation> = Omit<RequestOf<Op>, 'v' | 'op' | 'id'>;
  const post = async (op: Operation, body: object, client = ['submit', 'cancel', 'decide', 'confirmStopped', 'retry'].includes(op) ? browser : mac): Promise<unknown> =>
    ok(await client.rpc(op, { v: 1, op, id: randomUUID(), ...body }));
  const call = async <Op extends Operation>(op: Op, body: object, client?: SupabaseClient) => {
    const response = await post(op, body, client);
    if (!isResponse(op, response)) throw new Error(`${op} 응답이 아니다: ${JSON.stringify(response)}`);
    return response as ResponseOf<Op>;
  };
  const refuse = async (op: Operation, body: object, client?: SupabaseClient) => {
    const response = await post(op, body, client);
    expect(isRejection(response), JSON.stringify(response)).toBe(true);
    return response as { code: string; state?: string; seq?: number };
  };
  const instruction = (to = target, change: Partial<Body<'submit'>> = {}): Body<'submit'> => ({
    projectId: to.projectId, accountId: to.accountId, deviceId: to.deviceId, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1,
    provider: 'codex', mode: 'write', location: 'mac', scopeRef: 'scope1', baseVersion: 'b1', checkSetRef: 'checks1',
    deadline: new Date(Date.now() + 6 * 3_600_000).toISOString(), instruction: '고쳐 줘', ...change,
  });
  const start = async (to = target, change = {}) => (await call('submit', instruction(to, change))).runId;
  const claim = async (runId: string, to = target, client = mac) => (await call('claim', { runId, deviceId: to.deviceId }, client)).epoch;
  /** 호출을 허용받은 시도와, 그 시도로 보내는 보고의 공통 필드. */
  const dispatched = async (to = target, change = {}, client = mac) => {
    const runId = await start(to, change);
    const epoch = await claim(runId, to, client);
    expect((await call('dispatch', { runId, epoch, cost: 'included' }, client)).state).toBe('dispatching');
    return { runId, epoch };
  };
  const event = () => ({ eventId: randomUUID() });
  const written = { verified: true, changedFiles: 2, required: 2, passed: 2, failed: 0, merge: 'held' };
  const reviewed = { verified: true, unchanged: true, findings: 2, blocking: 1, merge: 'held' };
  const result = (summary: object = written, change = {}) => ({ inputVersion: 1, version: 'h1', checkedVersion: 'h1', checkSetRef: 'checks1', summary, ...change });
  const state = (runId: string) => sql(`select state || coalesce(' ' || code, '') from public.runs where id = '${runId}'`);
  const events = (runId: string) => sql(`select count(*) from public.run_events where run_id = '${runId}'`);
  const settle = (at: string) => sql(`select private.settle('${user.id}', ${at})`);
  const requeue = async (code: string, accountId = target.accountId) => ok(await mac.rpc('requeue_waiting', { p_account_id: accountId, p_code: code })) as unknown;

  beforeAll(async () => {
    const created = await createUser();
    user = created.user;
    browser = as(created.session.access_token);
    await registerBrowser(browser, '브라우저');
    const device = await addMac();
    mac = device.client;
    target = await setUp(device.id);
  }, 120_000);
  afterAll(closeClients);

  test('새 연산의 필드와 코드가 규격과 같고, 요약에는 정한 개수와 참·거짓만 받는다', async () => {
    const id = randomUUID();
    const report = { runId: id, epoch: 1, eventId: id, sessionRef: id };
    const samples: [Operation, Record<string, unknown>, string?][] = [
      ['progress', { ...report, phase: 'edit' }], ['error', { ...report, code: 'TIMEOUT' }, 'sessionRef'],
      ['error', { ...report, code: 'RESULT_UNKNOWN', lookupSeq: 1 }, 'sessionRef'],
      ['result', { ...report, ...result() }], ['result', { ...report, ...result(reviewed) }],
      ['confirmStopped', { runId: id, inputVersion: 1, lookupSeq: 1 }], ['retry', { runId: id, inputVersion: 1 }],
    ];
    /** 규격과 서버의 판정. 값이 undefined인 필드는 보내지 않은 것이다. */
    const judge = async (op: string, body: object) => {
      const sent = JSON.stringify(body);
      return [parseRequest(JSON.parse(sent)).ok, await sql(`select private.request_error('${op}', '${sent}')`)];
    };
    const refused = [false, 'INVALID_REQUEST'];
    for (const [op, fields, optional] of samples) {
      const body: Record<string, unknown> = { v: 1, op, id, ...fields };
      expect(await judge(op, body), op).toEqual([true, '']);
      expect(await judge(op, { ...body, more: 1 }), op).toEqual(refused);
      for (const field of Object.keys(body)) {
        expect(await judge(op, { ...body, [field]: undefined }), `${op}.${field}`).toEqual(field === optional ? [true, ''] : refused);
      }
    }
    for (const summary of [written, reviewed]) {
      const send = (change: object) => judge('result', { v: 1, op: 'result', id, ...report, ...result({ ...summary, ...change }) });
      for (const field of Object.keys(summary)) {
        for (const value of [undefined, null, '원문', -1, 1.5]) expect(await send({ [field]: value }), `${field} ${value}`).toEqual(refused);
      }
      for (const more of [{ note: '원문' }, { log: 1 }, { findings: 1, passed: 1 }]) expect(await send(more)).toEqual(refused);
    }
    expect(await judge('result', { v: 1, op: 'result', id, ...report, ...result({ ...reviewed, blocking: 3 }) })).toEqual(refused);
    for (const code of [...ERROR_CODES, 'OTHER']) {
      const body = { v: 1, op: 'error', id, ...report, code };
      const [allowed, error] = await judge('error', body);
      expect(error, code).toBe(allowed ? '' : 'INVALID_REQUEST');
    }
  });

  test('신뢰는 참조마다 따로다. 신뢰한 프로젝트라도 다른 참조의 지시는 접수부터 새 시도까지 거부한다', async () => {
    const [to, other] = [await setUp(target.deviceId), await setUp(target.deviceId)];
    const trust = async (folderId: string, scopeRef: string | null) => expect((await browser.rpc('trust_folder', { p_folder_id: folderId, p_scope_ref: scopeRef })).error).toBeNull();
    const second = { scopeRef: 'scope2' };
    const denied = async (change = {}, at = to) => expect((await refuse('submit', instruction(at, change))).code).toBe('ACCESS_DENIED');
    await denied(second);
    // 참조가 없는 폴더는 어느 참조도 신뢰하지 않으며, 신뢰한 참조를 막지도 않는다. 마이그레이션 전의 행이 모두 이 모습이다.
    const spare = await add(browser, 'project_folders', { project_id: to.projectId, device_id: to.deviceId });
    await denied(second);
    await start(to);
    await sql(`update public.project_folders set scope_ref = null where id = '${to.folderId}'`);
    await denied();
    await sql(`update public.project_folders set scope_ref = 'scope1' where id = '${to.folderId}'`);
    // 다른 프로젝트에서 신뢰했거나 거둔 참조.
    await trust(other.folderId, 'scope2');
    await start(other, second);
    await denied(second);
    await trust(other.folderId, null);
    for (const at of [to, other]) await denied(second, at);

    // 접수한 뒤에 신뢰가 사라졌으면 단계마다 다시 막는다. 거두는 함수의 정리를 거치지 않게 직접 지운다.
    await trust(spare, 'scope2');
    const input = instruction(to, second);
    const { runId: queued } = await call('submit', input);
    const [waiting, claimed, failed] = [await start(to, second), await start(to, second), await start(to, second)];
    await call('dispatch', { runId: waiting, epoch: await claim(waiting, to), cost: 'unknown' });
    const { pendingApproval } = await call('lookup', { runId: waiting, afterSeq: 0 }, browser);
    await call('error', { runId: failed, epoch: await claim(failed, to), ...event(), code: 'CHECK_MISSING' });
    const epoch = await claim(claimed, to);
    await sql(`update public.project_folders set scope_ref = null where id = '${spare}'`);
    expect((await refuse('resolve', { stepId: input.stepId, deviceId: to.deviceId })).code).toBe('ACCESS_DENIED');
    for (const [op, body] of [
      ['claim', { runId: queued, deviceId: to.deviceId }], ['dispatch', { runId: claimed, epoch, cost: 'included' }],
      ['decide', { runId: waiting, approvalId: pendingApproval!.approvalId, bindingRef: pendingApproval!.bindingRef, decision: 'approve' }],
    ] as const) expect(await post(op, body), op).toMatchObject({ state: 'failed', code: 'ACCESS_DENIED' });
    expect((await refuse('retry', { runId: failed, inputVersion: 1 })).code).toBe('ACCESS_DENIED');
  });

  test('신뢰를 거두거나 참조를 바꾸거나 폴더를 지우면 그 참조의 시도만 멈추고, 브라우저만 바꾼다', async () => {
    const to = await setUp(target.deviceId);
    const spare = await addFolder(browser, to.projectId, to.deviceId, 'scope2');
    const trust = (scopeRef: string | null, id = to.folderId, client = browser) => client.rpc('trust_folder', { p_folder_id: id, p_scope_ref: scopeRef });
    const scope = () => sql(`select coalesce(scope_ref, '-') from public.project_folders where id = '${to.folderId}'`);
    /** 호출 전과 호출한 뒤의 시도. */
    const pair = async (scopeRef: string) => [await start(to, { scopeRef }), (await dispatched(to, { scopeRef })).runId];
    const states = (runs: string[]) => Promise.all(runs.map(state));
    const [live, stopped] = [['queued', 'dispatching'], ['failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED']];
    const [first, second, elsewhere] = [await pair('scope1'), await pair('scope2'), await start()];

    // 같은 참조를 다시 등록하는 것은 바꾼 것이 아니다.
    expect((await trust('scope1')).error).toBeNull();
    expect(await states(first)).toEqual(live);
    expect((await trust(null)).error).toBeNull();
    expect([await states(first), await states(second), await state(elsewhere)]).toEqual([stopped, live, 'queued']);
    expect((await refuse('retry', { runId: first[0], inputVersion: 1 })).code).toBe('ACCESS_DENIED');
    expect((await trust('scope1')).error).toBeNull();
    expect(await call('retry', { runId: first[0], inputVersion: 1 })).toMatchObject({ attempt: 2, state: 'queued' });
    const again = await pair('scope1');
    expect((await trust('scope3')).error).toBeNull();
    expect([await states(again), await states(second)]).toEqual([stopped, live]);
    const third = await pair('scope3');
    // 폴더를 지우면 호출한 시도에는 취소를 요청하고, 호출 전 시도는 선점할 때 끝난다.
    ok(await browser.from('project_folders').delete().eq('id', spare).select());
    expect([await states(second), await states(third)]).toEqual([['queued', stopped[1]], live]);
    expect(await post('claim', { runId: second[0], deviceId: to.deviceId })).toMatchObject({ state: 'failed', code: 'ACCESS_DENIED' });

    const created = await createUser();
    const stranger = as(created.session.access_token);
    await registerBrowser(stranger, '다른 사용자');
    expect((await trust('scope1', to.folderId, mac)).error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect((await trust('scope1', to.folderId, stranger)).error?.message).toBe('FOLDER_NOT_FOUND');
    // 한 프로젝트와 Mac에서 같은 참조는 한 폴더에만 등록한다. 경로는 받지 않는다.
    const twin = await add(browser, 'project_folders', { project_id: to.projectId, device_id: to.deviceId });
    expect((await trust('scope3', twin)).error?.code).toBe('23505');
    for (const path of ['/tmp/iaser', '']) expect((await trust(path)).error?.code).toBe('23514');
    for (const client of [mac, browser]) {
      expect((await client.from('project_folders').update({ scope_ref: 'scope1' }).eq('id', to.folderId)).error?.code).toBe('42501');
    }
    const forged = { project_id: to.projectId, device_id: to.deviceId, scope_ref: 'scope1' };
    expect((await browser.from('project_folders').insert(forged)).error?.code).toBe('42501');
    expect(await scope()).toBe('scope3');
    expect(await sql(`select string_agg(action, ' ' order by id) from private.audit_log where target_id = '${to.folderId}'`)).toBe('trust_folder distrust_folder trust_folder trust_folder');
  });

  test('거부한 보고는 아무것도 남기지 않아 종료 확인과 새 시도를 열지 않는다', async () => {
    const [other, run] = [await dispatched(), await dispatched()];
    const taken = { sessionRef: randomUUID() };
    await call('progress', { ...other, ...event(), ...taken, phase: 'edit' });
    await call('error', { ...run, ...event(), code: 'TIMEOUT' });
    const kept = () => sql(`select to_jsonb(r) || jsonb_build_object('t', (select last_seq from public.tasks where id = r.task_id), 'e', (select count(*) from public.run_events where run_id = r.id),
      'p', (select count(*) from private.reports where run_id = r.id), 'q', (select count(*) from private.requests where run_id = r.id), 's', (select count(*) from public.result_summaries where run_id = r.id))
      from public.runs r where r.id = '${run.runId}'`);
    const before = await kept();
    for (const [op, body] of [
      ['error', { code: 'RESULT_UNKNOWN', lookupSeq: 4 }], ['error', { code: 'TIMEOUT' }], ['error', { code: 'PROVIDER_FAILED' }], ['progress', { phase: 'edit' }], ['result', result()],
    ] as const) {
      expect(await refuse(op, { ...run, ...event(), ...taken, ...body }), JSON.stringify(body)).toMatchObject({ code: 'ID_CONFLICT', state: 'reconciling' });
      expect(await kept(), JSON.stringify(body)).toBe(before);
    }
    expect((await call('lookup', { runId: run.runId, afterSeq: 0 }, browser)).lookupSeq).toBeUndefined();
    expect((await refuse('confirmStopped', { runId: run.runId, inputVersion: 1, lookupSeq: 4 })).code).toBe('RESULT_UNKNOWN');
    expect((await refuse('retry', { runId: run.runId, inputVersion: 1 })).code).toBe('RESULT_UNKNOWN');
    await call('error', { ...run, ...event(), code: 'RESULT_UNKNOWN', lookupSeq: 4 });
    expect((await call('lookup', { runId: run.runId, afterSeq: 0 }, browser)).lookupSeq).toBe(4);
  });

  test('호출한 뒤의 선점 번호는 지정된 Mac의 조회에만 싣는다', async () => {
    const spare = await addMac();
    const runId = await start();
    const seen = async (client: SupabaseClient) => (await call('lookup', { runId, afterSeq: 0 }, client)).epoch;
    expect(await seen(mac)).toBeUndefined();
    const run = { runId, epoch: await claim(runId) };
    expect(await seen(mac)).toBeUndefined();
    const steps: [string, () => Promise<unknown>][] = [
      ['dispatching', () => call('dispatch', { ...run, cost: 'included' })], ['running', () => call('progress', { ...run, ...event(), sessionRef: runId, phase: 'edit' })],
      ['reconciling', () => call('error', { ...run, ...event(), sessionRef: runId, code: 'TIMEOUT' })], ['cancel_pending', () => call('cancel', { runId, inputVersion: 1 })],
    ];
    for (const [name, step] of steps) {
      await step();
      expect([await seen(mac), await seen(browser)], name).toEqual([1, undefined]);
      expect(await refuse('lookup', { runId, afterSeq: 0 }, spare.client), name).toEqual({ id: expect.any(String), code: 'ACCESS_DENIED' });
    }
    await call('cancelResult', { ...run, ...event(), sessionRef: runId, outcome: 'stopped' });
    expect(await seen(mac)).toBeUndefined();
  });

  test('다시 온 선점 요청에는 그 요청이 받은 번호만 알린다', async () => {
    const runId = await start();
    const first = { id: randomUUID(), runId, deviceId: target.deviceId };
    const claimed = await post('claim', first);
    expect(claimed).toMatchObject({ epoch: 1 });
    expect(await post('claim', first)).toEqual(claimed);
    await settle(`(select lease_until from public.runs where id = '${runId}')`);
    expect(await claim(runId)).toBe(2);
    const late = await refuse('claim', first);
    expect(late).toMatchObject({ code: 'STALE_INPUT', state: 'claimed' });
    expect(late).not.toHaveProperty('epoch');
    // 지난 선점의 오류 보고도 새 선점을 대기나 실패로 바꾸지 않는다.
    expect((await refuse('error', { runId, epoch: 1, ...event(), code: 'AUTH_EXPIRED' })).code).toBe('STALE_INPUT');
    expect(await state(runId)).toBe('claimed');
    // 기한이 지났지만 아직 아무도 다시 선점하지 않은 때의 늦은 보고.
    await settle(`(select lease_until from public.runs where id = '${runId}')`);
    expect(await refuse('error', { runId, epoch: 2, ...event(), code: 'CHECK_MISSING' })).toMatchObject({ code: 'STALE_INPUT', state: 'queued' });
  });

  test('호출 전의 인증·계정·한도 문제는 대기로 두고, 그 사유를 다시 확인했을 때만 같은 시도를 잇는다', async () => {
    for (const code of ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED']) {
      const runId = await start();
      const epoch = await claim(runId);
      const report = { runId, epoch, ...event(), code };
      expect(await call('error', report), code).toMatchObject({ state: 'waiting', code });
      expect(await call('error', report), code).toMatchObject({ state: 'waiting', seq: 3 });
      expect((await refuse('claim', { runId, deviceId: target.deviceId })).code).toBe(code);
      for (const other of ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED'].filter((name) => name !== code)) expect(await requeue(other)).toBe(0);
      // 정지했거나 연결을 확인하지 못한 계정은 풀지 않는다.
      await sql(`update public.accounts set status = 'signed_out' where id = '${target.accountId}'`);
      expect(await requeue(code)).toBe(0);
      await sql(`update public.accounts set status = 'connected' where id = '${target.accountId}'`);
      expect(await requeue(code), code).toBe(1);
      expect(await claim(runId), code).toBe(2);
      // 다시 실패하면 호출 없이 대기로 돌아간다.
      expect(await call('error', { ...report, ...event(), epoch: 2 })).toMatchObject({ state: 'waiting', code });
      expect(await requeue(code)).toBe(1);
      expect((await call('dispatch', { runId, epoch: await claim(runId), cost: 'included' })).state).toBe('dispatching');
      expect(await requeue(code)).toBe(0);
    }
    // 승인 대기는 풀지 않는다.
    const asked = await start();
    await call('dispatch', { runId: asked, epoch: await claim(asked), cost: 'unknown' });
    expect((await mac.rpc('requeue_waiting', { p_account_id: target.accountId, p_code: 'COST_UNKNOWN' })).error?.message).toBe('CODE_INVALID');
    expect(await state(asked)).toBe('waiting COST_UNKNOWN');

    const lost = await start();
    await call('error', { runId: lost, epoch: await claim(lost), ...event(), code: 'QUOTA_EXHAUSTED' });
    expect((await browser.rpc('requeue_waiting', { p_account_id: target.accountId, p_code: 'QUOTA_EXHAUSTED' })).error?.message).toBe('DEVICE_NOT_ALLOWED');
    const spare = await addMac();
    expect((await spare.client.rpc('requeue_waiting', { p_account_id: target.accountId, p_code: 'QUOTA_EXHAUSTED' })).error?.message).toBe('ACCOUNT_NOT_FOUND');
    ok(await browser.rpc('emergency_stop'));
    expect(await requeue('QUOTA_EXHAUSTED')).toBe(0);
    expect((await browser.rpc('release_stop')).error).toBeNull();
    await sql(`update public.project_accounts set tools = '{read}' where project_id = '${target.projectId}'`);
    expect(await requeue('QUOTA_EXHAUSTED')).toBe(0);
    await sql(`update public.project_accounts set tools = '{read,edit}' where project_id = '${target.projectId}'`);
    expect(await state(lost)).toBe('failed ACCESS_DENIED');

    // 나머지 사유는 끝내고, 비용과 호출 뒤에만 있는 사유는 받지 않는다.
    for (const code of ['CHECK_MISSING', 'VERSION_CHANGED', 'ACCESS_DENIED', 'NOT_SENT', 'STALE_INPUT']) {
      const runId = await start();
      expect(await call('error', { runId, epoch: await claim(runId), ...event(), code }), code).toMatchObject({ state: 'failed', code });
    }
    const runId = await start();
    const epoch = await claim(runId);
    for (const code of ['EXTRA_COST', 'TIMEOUT', 'ALREADY_FINISHED']) expect((await refuse('error', { runId, epoch, ...event(), code })).code, code).toBe('INVALID_REQUEST');
    expect(await state(runId)).toBe('claimed');
  });

  test('진행과 결과를 한 번만 기록하고, 요약의 개수만 남기며, 늦은 보고는 끝난 판정을 바꾸지 않는다', async () => {
    const run = await dispatched();
    const session = { sessionRef: randomUUID() };
    const progress = { ...run, ...event(), ...session, phase: 'reproduce' };
    expect(await refuse('progress', { ...progress, phase: 'review' })).toMatchObject({ code: 'INVALID_REQUEST', state: 'dispatching' });
    const started = await call('progress', progress);
    expect(started).toMatchObject({ state: 'running', seq: 4 });
    // 같은 사건은 새 요청 ID에도 처음 순번을 답하고, 내용이 다르면 충돌이다. 세션보다 사건을 먼저 대조한다.
    expect(await call('progress', progress)).toMatchObject({ state: 'running', seq: 4 });
    expect((await refuse('progress', { ...progress, phase: 'edit' })).code).toBe('ID_CONFLICT');
    expect((await refuse('progress', { ...progress, sessionRef: randomUUID() })).code).toBe('ID_CONFLICT');
    expect((await refuse('progress', { ...progress, ...event(), sessionRef: randomUUID() })).code).toBe('STALE_INPUT');
    expect((await refuse('progress', { ...progress, ...event(), epoch: 2 })).code).toBe('STALE_INPUT');
    expect(await events(run.runId)).toBe('4');
    // 다른 시도의 세션은 연결하지 않는다.
    const other = await dispatched();
    expect((await refuse('progress', { ...other, ...event(), ...session, phase: 'edit' })).code).toBe('ID_CONFLICT');
    expect(await state(other.runId)).toBe('dispatching');

    expect((await call('progress', { ...run, ...event(), ...session, phase: 'check' })).seq).toBe(5);
    const report = { ...run, ...event(), ...session, ...result() };
    for (const change of [{ inputVersion: 2 }, { checkSetRef: 'checks2' }]) expect((await refuse('result', { ...report, ...change })).code).toBe('STALE_INPUT');
    expect((await refuse('result', { ...report, summary: reviewed })).code).toBe('INVALID_REQUEST');
    expect(await call('result', report)).toEqual({ id: expect.any(String), seq: 6, state: 'succeeded', merge: 'held' });
    // 먼저 답한 진행 보고를 다시 보내도 그때의 판정이 나온다. 새 보고는 받지 않는다.
    expect(await call('result', report)).toMatchObject({ seq: 6, state: 'succeeded', merge: 'held' });
    expect(await call('progress', progress)).toMatchObject({ state: 'running', seq: 4 });
    for (const [op, body] of [
      ['progress', { ...progress, ...event() }], ['result', { ...report, ...event(), summary: { ...written, passed: 1, failed: 1 } }],
      ['error', { ...run, ...event(), ...session, code: 'TIMEOUT' }], ['cancelResult', { ...run, ...event(), ...session, outcome: 'stopped' }],
    ] as const) expect(await refuse(op, body), op).toMatchObject({ code: 'ALREADY_FINISHED', state: 'succeeded', seq: 6 });
    expect(await sql(`select row_to_json(s)::jsonb - 'run_id' - 'created_at' from public.result_summaries s where run_id = '${run.runId}'`).then(JSON.parse)).toEqual({
      version: 'h1', checked_version: 'h1', verified: true, merge: 'held', changed_files: 2, required: 2, passed: 2, failed: 0, unchanged: null, findings: null, blocking: null,
    });
    expect((await refuse('retry', { runId: run.runId, inputVersion: 1 })).code).toBe('ALREADY_FINISHED');
  });

  test('통과 근거가 모자란 결과는 까닭과 함께 실패로 끝내고 요약은 남긴다', async () => {
    const readonly = { mode: 'readonly', baseVersion: 'h1' };
    const cases: [object, object, string][] = [
      [{}, result({ ...written, passed: 1, failed: 1, verified: false }), 'failed CHECK_FAILED'],
      [{}, result({ ...written, passed: 1, verified: false }), 'failed CHECK_MISSING'],
      [{}, result({ ...written, required: 0, passed: 0 }), 'failed CHECK_MISSING'],
      [{}, result(written, { version: 'h2' }), 'failed VERSION_CHANGED'],
      [{}, result({ ...written, verified: false }), 'failed PROVIDER_FAILED'],
      [readonly, result(reviewed), 'succeeded'],
      [readonly, result({ ...reviewed, unchanged: false }), 'failed WRITE_DETECTED'],
      [readonly, result(reviewed, { version: 'h2', checkedVersion: 'h2' }), 'failed VERSION_CHANGED'],
      [readonly, result({ ...reviewed, verified: false }), 'failed PROVIDER_FAILED'],
    ];
    for (const [change, body, expected] of cases) {
      const run = await dispatched(target, change);
      // 진행 보고 없이 결과가 먼저 와도 세션을 연결한다.
      const sessionRef = randomUUID();
      await call('result', { ...run, ...event(), sessionRef, ...body });
      expect(await state(run.runId), JSON.stringify(body)).toBe(expected);
      expect(await sql(`select session_ref || ' ' || (select count(*) from public.result_summaries where run_id = r.id) from public.runs r where r.id = '${run.runId}'`)).toBe(`${sessionRef} 1`);
    }
  });

  test('결과를 모르면 조회 대기에 머물고, 실행기가 조회한 그 구간만 사용자가 닫아 새 시도를 하나 만든다', async () => {
    const run = await dispatched();
    const session = { sessionRef: randomUUID() };
    const progress = () => call('progress', { ...run, ...event(), ...session, phase: 'edit' });
    const lost = () => call('error', { ...run, ...event(), ...session, code: 'TIMEOUT' });
    const unknown = (lookupSeq: number) => ({ ...run, ...event(), ...session, code: 'RESULT_UNKNOWN', lookupSeq });
    const seen = async (client: SupabaseClient) => (await call('lookup', { runId: run.runId, afterSeq: 0 }, client)).lookupSeq;
    const confirm = (lookupSeq: number) => ({ runId: run.runId, inputVersion: 1, lookupSeq });
    await progress();
    expect(await seen(mac)).toBeUndefined();
    expect(await lost()).toMatchObject({ state: 'reconciling', seq: 5, next: 'lookup' });
    expect((await lost()).seq).toBe(5);
    expect(await call('lookup', { runId: run.runId, afterSeq: 4 })).toMatchObject({ code: 'RESULT_UNKNOWN', lookupSeq: 5, events: [{ seq: 5, state: 'reconciling', code: 'TIMEOUT' }] });
    // 실행기가 조회하기 전에는 닫을 수 없고 새 시도와 새 버전도 막는다.
    expect(await seen(browser)).toBeUndefined();
    expect(await refuse('confirmStopped', confirm(5))).toMatchObject({ code: 'RESULT_UNKNOWN', state: 'reconciling' });
    expect((await refuse('retry', { runId: run.runId, inputVersion: 1 })).code).toBe('RESULT_UNKNOWN');
    expect((await refuse('error', unknown(4))).code).toBe('STALE_INPUT');
    const first = unknown(5);
    expect(await call('error', first)).toMatchObject({ state: 'reconciling', seq: 5 });
    expect(await seen(browser)).toBe(5);

    // 진행이 확인됐다가 다시 끊기면 이전 조회와 이전 확인은 효력이 없다.
    expect(await progress()).toMatchObject({ state: 'running', seq: 6 });
    expect((await refuse('confirmStopped', confirm(5))).code).toBe('RESULT_UNKNOWN');
    expect((await lost()).seq).toBe(7);
    await call('error', first);
    expect((await refuse('error', { ...first, lookupSeq: 7 })).code).toBe('ID_CONFLICT');
    expect(await seen(browser)).toBeUndefined();
    await call('error', unknown(7));
    expect(await refuse('confirmStopped', confirm(5))).toMatchObject({ code: 'STALE_INPUT', seq: 7 });
    expect((await refuse('confirmStopped', confirm(7), mac)).code).toBe('ACCESS_DENIED');
    const closing = { id: randomUUID(), ...confirm(7) };
    const closed = await call('confirmStopped', closing);
    expect(closed).toMatchObject({ state: 'closed_unknown', code: 'RESULT_UNKNOWN', seq: 8 });
    expect(await call('confirmStopped', closing)).toEqual(closed);

    const next = await Promise.all([1, 2, 3].map(() => call('retry', { runId: run.runId, inputVersion: 1 })));
    expect(new Set(next.map(({ runId, attempt }) => `${runId} ${attempt}`)).size).toBe(1);
    expect(next[0]).toMatchObject({ attempt: 2, seq: 9, state: 'queued' });
    // 이전 시도의 결과가 늦게 와도 새 시도에 닿지 않는다.
    expect((await refuse('result', { ...run, ...event(), ...session, ...result() })).code).toBe('ALREADY_FINISHED');
    expect(await sql(`select state || ' ' || epoch || ' ' || (session_ref is null) from public.runs where id = '${next[0]!.runId}'`)).toBe('queued 0 true');
    expect(await sql(`select string_agg(action || ' ' || result, ',' order by id) from private.audit_log where target_id = '${run.runId}' and action = 'confirm_stopped'`))
      .toBe('confirm_stopped RECONCILING,confirm_stopped RUNNING,confirm_stopped RECONCILING,confirm_stopped CLOSED_UNKNOWN');
  });

  test('취소를 요청한 시도는 진행이 확인돼도 취소 대기로 남고, 종료를 확인해도 다시 실행하지 않는다', async () => {
    const run = await dispatched();
    const session = { sessionRef: randomUUID() };
    await call('cancel', { runId: run.runId, inputVersion: 1 });
    expect(await call('progress', { ...run, ...event(), ...session, phase: 'edit' })).toMatchObject({ state: 'cancel_pending', seq: 5 });
    await call('cancelResult', { ...run, ...event(), ...session, outcome: 'too_late' });
    expect(await call('progress', { ...run, ...event(), ...session, phase: 'edit' })).toMatchObject({ state: 'cancel_pending', seq: 7 });
    expect((await call('error', { ...run, ...event(), ...session, code: 'CANCEL_UNCONFIRMED' })).seq).toBe(7);
    await call('error', { ...run, ...event(), ...session, code: 'RESULT_UNKNOWN', lookupSeq: 7 });
    expect(await call('confirmStopped', { runId: run.runId, inputVersion: 1, lookupSeq: 7 })).toMatchObject({ state: 'closed_unknown' });
    expect((await refuse('retry', { runId: run.runId, inputVersion: 1 })).code).toBe('ALREADY_FINISHED');

    // 취소보다 먼저 끝난 결과는 받는다.
    const early = await dispatched();
    await call('cancel', { runId: early.runId, inputVersion: 1 });
    expect((await call('result', { ...early, ...event(), sessionRef: randomUUID(), ...result() })).state).toBe('succeeded');
  });

  test('미전송은 실행한 흔적이 없을 때만 확정하고, 호출한 뒤의 인증·한도 문제는 대기로 돌리지 않는다', async () => {
    const [unsent, cancelled, ran] = [await dispatched(), await dispatched(), await dispatched()];
    expect(await call('error', { ...unsent, ...event(), code: 'NOT_SENT' })).toMatchObject({ state: 'failed', code: 'NOT_SENT' });
    expect(await call('retry', { runId: unsent.runId, inputVersion: 1 })).toMatchObject({ attempt: 2 });
    await call('cancel', { runId: cancelled.runId, inputVersion: 1 });
    expect((await call('error', { ...cancelled, ...event(), code: 'NOT_SENT' })).state).toBe('cancelled');
    const session = { sessionRef: randomUUID() };
    expect((await refuse('error', { ...ran, ...event(), ...session, code: 'NOT_SENT' })).code).toBe('RESULT_UNKNOWN');
    await call('progress', { ...ran, ...event(), ...session, phase: 'edit' });
    expect((await refuse('error', { ...ran, ...event(), ...session, code: 'NOT_SENT' })).code).toBe('RESULT_UNKNOWN');
    expect(await state(ran.runId)).toBe('running');
    for (const code of ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED', 'ACCESS_DENIED', 'EXTRA_COST', 'PROVIDER_FAILED', 'WRITE_DETECTED']) {
      const run = await dispatched();
      expect(await call('error', { ...run, ...event(), code }), code).toMatchObject({ state: 'failed', code });
    }
    // 실행한 뒤에 사본이 바뀐 것은 새 버전으로만 다시 요청한다.
    const changed = await dispatched();
    await call('error', { ...changed, ...event(), code: 'VERSION_CHANGED' });
    expect((await refuse('retry', { runId: changed.runId, inputVersion: 1 })).code).toBe('STALE_INPUT');
    expect((await refuse('retry', { runId: changed.runId, inputVersion: 2 })).code).toBe('STALE_INPUT');
  });

  test('해제한 Mac에서 실행 중이던 시도는 사용자가 그 구간의 종료를 확인해야 닫히고 다시 실행하지 않는다', async () => {
    const second = await addMac();
    const to = await setUp(second.id);
    const run = await dispatched(to, {}, second.client);
    await call('progress', { ...run, ...event(), sessionRef: randomUUID(), phase: 'edit' }, second.client);
    await call('cancel', { runId: run.runId, inputVersion: 1 });
    const confirm = (lookupSeq: number) => ({ runId: run.runId, inputVersion: 1, lookupSeq });
    const seen = async () => (await call('lookup', { runId: run.runId, afterSeq: 0 }, browser)).lookupSeq;
    expect(await seen()).toBeUndefined();
    expect((await refuse('confirmStopped', confirm(5))).code).toBe('RESULT_UNKNOWN');
    // 로그아웃만 한 Mac에는 예외를 적용하지 않는다.
    await sql(`delete from auth.sessions s using public.devices d where d.session_id = s.id and d.id = '${second.id}'`);
    expect(await seen()).toBeUndefined();
    expect((await refuse('confirmStopped', confirm(5))).code).toBe('RESULT_UNKNOWN');

    expect((await browser.rpc('revoke_device', { p_device_id: second.id })).error).toBeNull();
    expect([await state(run.runId), await seen()]).toEqual(['cancel_pending', 5]);
    for (const lookupSeq of [4, 6]) expect((await refuse('confirmStopped', confirm(lookupSeq))).code).toBe('STALE_INPUT');
    // 시간이 지나도 저절로 닫히지 않는다.
    await settle(`clock_timestamp() + interval '1 day'`);
    expect(await state(run.runId)).toBe('cancel_pending');
    expect(await call('confirmStopped', confirm(5))).toMatchObject({ state: 'closed_unknown', seq: 6 });
    expect((await refuse('retry', { runId: run.runId, inputVersion: 1 })).code).toBe('ALREADY_FINISHED');
  });

  /** 사용자 잠금을 쥔 채 요청을 차례로 줄 세운 뒤 놓는다. 잠금은 온 순서대로 풀리므로 어느 쪽이 먼저인지 정해진다. */
  const inOrder = async <T,>(...asks: (() => PromiseLike<T>)[]): Promise<T[]> => {
    const lock = `hashtextextended('${user.id}', 0)`;
    const locks = (granted: boolean) => `from pg_locks where locktype = 'advisory' and ${granted ? '' : 'not '}granted and ((classid::bigint << 32) | objid::bigint) = ${lock}`;
    const holder = sql(`begin; select pg_advisory_xact_lock(${lock}); select pg_sleep(60); commit;`).catch(() => undefined);
    await expect.poll(() => sql(`select count(*) ${locks(true)}`), { timeout: 20_000, interval: 50 }).toBe('1');
    const answers: Promise<T>[] = [];
    try {
      for (const ask of asks) {
        answers.push(Promise.resolve(ask()));
        await expect.poll(() => sql(`select count(*) ${locks(false)}`), { timeout: 20_000, interval: 50 }).toBe(String(answers.length));
      }
    } finally {
      await sql(`select pg_cancel_backend(pid) ${locks(true)}`);
      await holder;
    }
    return Promise.all(answers);
  };

  test('취소, 중지, 해제, 정지, 신뢰와 권한 철회, 수정이 호출 허용과 겹치면 먼저 확정한 쪽을 따른다', async () => {
    type Case = [name: string, block: (to: Target, runId: string, input: Body<'submit'>) => PromiseLike<unknown>, first: string, later: string, undo?: () => PromiseLike<unknown>];
    const cases: Case[] = [
      ['취소', (_, runId) => post('cancel', { runId, inputVersion: 1 }), 'cancelled', 'cancel_pending'],
      ['긴급 중지', () => browser.rpc('emergency_stop'), 'claimed', 'cancel_pending STOP_ACTIVE', () => browser.rpc('release_stop')],
      ['계정 해제', (to) => browser.rpc('release_account', { p_account_id: to.accountId }), 'failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED'],
      ['일시 정지', (to) => browser.rpc('pause_account', { p_account_id: to.accountId, p_paused: true }), 'claimed', 'dispatching'],
      ['신뢰 철회', (to) => browser.rpc('trust_folder', { p_folder_id: to.folderId, p_scope_ref: null }), 'failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED'],
      ['권한 철회', (to) => browser.from('project_accounts').delete().eq('project_id', to.projectId), 'failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED'],
      ['수정', (_, _runId, input) => post('submit', { ...input, inputVersion: 2 }), 'superseded', 'dispatching'],
    ];
    for (const [name, block, first, later, undo] of cases) {
      for (const blocked of [true, false]) {
        const to = await setUp(target.deviceId);
        const input = instruction(to);
        const { runId } = await call('submit', input);
        const epoch = await claim(runId, to);
        const ask = () => post('dispatch', { runId, epoch, cost: 'included' });
        const stop = () => block(to, runId, input);
        const answers = await inOrder<unknown>(...(blocked ? [stop, ask] : [ask, stop]));
        const answer = answers[blocked ? 1 : 0] as { state?: string; code?: string };
        const label = `${name} ${blocked ? '먼저' : '나중'}`;
        // 허용은 상태가 dispatching이고 코드가 없는 답뿐이다. 그 뒤의 조회에는 바뀐 상태가 보여 실행기가 보내지 않는다.
        expect(answer.state === 'dispatching' && !answer.code, label).toBe(!blocked);
        expect(await state(runId), label).toBe(blocked ? first : later);
        expect(await sql(`select count(*) from public.run_events where run_id = '${runId}' and state = 'dispatching'`), label).toBe(blocked ? '0' : '1');
        expect((await call('lookup', { runId, afterSeq: 0 })).cost, label).toBe(!blocked && later === 'dispatching' ? 'included' : undefined);
        await undo?.();
      }
    }
  }, 180_000);

  test('두 실행기가 함께 선점하고 호출해도 선점과 허용은 하나이고, 만료된 쪽의 요청과 보고는 새 선점을 바꾸지 않는다', async () => {
    for (let round = 0; round < 3; round += 1) {
      const runId = await start();
      const claims = await Promise.all(Array.from({ length: 6 }, () => post('claim', { runId, deviceId: target.deviceId }))) as { epoch?: number; code?: string }[];
      expect(claims.filter(({ epoch }) => epoch === 1)).toHaveLength(1);
      expect(claims.filter(({ code }) => code === 'STALE_INPUT')).toHaveLength(5);
      // 만료 바로 전에는 그대로고, 만료되면 되찾은 쪽만 유효하다.
      const lease = `(select lease_until from public.runs where id = '${runId}')`;
      await settle(`${lease} - interval '1 microsecond'`);
      expect(await state(runId)).toBe('claimed');
      await settle(lease);
      expect(await claim(runId)).toBe(2);
      expect(await refuse('dispatch', { runId, epoch: 1, cost: 'included' })).toMatchObject({ code: 'STALE_INPUT', state: 'claimed' });
      const asks = await Promise.all([1, 2, 1, 2, 2].map((epoch) => post('dispatch', { runId, epoch, cost: 'included' }))) as { state: string; code?: string }[];
      expect(asks.filter(({ state: now, code }) => now === 'dispatching' && !code)).toHaveLength(1);
      const late = { runId, epoch: 1, ...event(), sessionRef: randomUUID() };
      for (const [op, body] of [['progress', { phase: 'edit' }], ['result', result()], ['error', { code: 'PROVIDER_FAILED' }], ['cancelResult', { outcome: 'stopped' }]] as const) {
        expect(await refuse(op, { ...late, ...body }), op).toMatchObject({ code: 'STALE_INPUT', state: 'dispatching' });
      }
      expect(await sql(`select state || ' ' || epoch || ' ' || (session_ref is null) from public.runs where id = '${runId}'`)).toBe('dispatching 2 true');
    }
  });

  test('같은 사건이 한꺼번에 여러 번 와도 한 번만 적고, 서로 다른 결과가 겹치면 하나만 남긴다', async () => {
    const run = await dispatched();
    const session = { sessionRef: randomUUID() };
    // 결과가 진행보다 먼저 온다.
    const progress = { ...run, ...event(), ...session, phase: 'edit' };
    const passed = { ...run, ...event(), ...session, ...result() };
    const same = await Promise.all(Array.from({ length: 6 }, () => call('result', passed)));
    expect(new Set(same.map(({ seq, state: now }) => `${seq} ${now}`))).toEqual(new Set(['4 succeeded']));
    expect(await refuse('progress', progress)).toMatchObject({ code: 'ALREADY_FINISHED', state: 'succeeded', seq: 4 });
    expect([await events(run.runId), await sql(`select count(*) from public.result_summaries where run_id = '${run.runId}'`)]).toEqual(['4', '1']);

    const other = await dispatched();
    const mine = { ...other, sessionRef: randomUUID() };
    const answers = await Promise.all([written, { ...written, passed: 1, failed: 1, verified: false }].flatMap((summary) =>
      [1, 2].map(() => post('result', { ...mine, ...event(), ...result(summary) })))) as { merge?: string; state: string }[];
    expect(answers.filter(({ merge }) => merge === 'held')).toHaveLength(1);
    expect(new Set(answers.map(({ state: now }) => now)).size).toBe(1);
    expect(await sql(`select count(*) || ' ' || bool_and(verified = (r.state = 'succeeded')) from public.result_summaries s join public.runs r on r.id = s.run_id where r.id = '${other.runId}'`)).toBe('1 true');
  });

  test('다른 사용자, 다른 Mac, 로그아웃하거나 해제한 Mac은 보고하거나 보지 못하고, 브라우저의 일은 Mac이 하지 못한다', async () => {
    const run = await dispatched();
    const other = await createUser();
    const stranger = as(other.session.access_token);
    await registerBrowser(stranger, '다른 사용자');
    const [strangerMac, spare, left, gone] = [await addMac(other.user, stranger), await addMac(), await addMac(), await addMac()];
    await sql(`delete from auth.sessions s using public.devices d where d.session_id = s.id and d.id = '${left.id}'`);
    expect((await browser.rpc('revoke_device', { p_device_id: gone.id })).error).toBeNull();
    const unregistered = as((await signInMfa(user)).access_token);

    const session = { sessionRef: randomUUID() };
    const reports: [Operation, object][] = [
      ['progress', { ...run, ...event(), ...session, phase: 'edit' }], ['result', { ...run, ...event(), ...session, ...result() }],
      ['error', { ...run, ...event(), code: 'NOT_SENT' }], ['cancelResult', { ...run, ...event(), outcome: 'stopped' }],
    ];
    const decisions: [Operation, object][] = [['confirmStopped', { runId: run.runId, inputVersion: 1, lookupSeq: 3 }], ['retry', { runId: run.runId, inputVersion: 1 }]];
    const denied = { id: expect.any(String), code: 'ACCESS_DENIED' };
    const outsiders: [string, SupabaseClient][] = [
      ['다른 사용자의 브라우저', stranger], ['다른 사용자의 Mac', strangerMac.client], ['로그아웃한 Mac', left.client], ['해제한 Mac', gone.client], ['등록하지 않은 세션', unregistered],
    ];
    for (const [name, client] of outsiders) {
      for (const [op, body] of [...reports, ...decisions, ['lookup', { runId: run.runId, afterSeq: 0 }] as const]) expect(await refuse(op, body, client), `${name} ${op}`).toEqual(denied);
      expect((await client.rpc('requeue_waiting', { p_account_id: target.accountId, p_code: 'AUTH_EXPIRED' })).error?.message, name).toMatch(/^(DEVICE_NOT_ALLOWED|ACCOUNT_NOT_FOUND)$/);
      expect((await client.rpc('trust_folder', { p_folder_id: target.folderId, p_scope_ref: null })).error?.message, name).toMatch(/^(DEVICE_NOT_ALLOWED|FOLDER_NOT_FOUND)$/);
    }
    for (const [op, body] of reports) for (const client of [spare.client, browser]) expect(await refuse(op, body, client), op).toEqual(denied);
    for (const [op, body] of decisions) for (const client of [spare.client, mac]) expect(await refuse(op, body, client), op).toEqual(denied);
    for (const [op, body] of [...reports, ...decisions]) expect((await as(null).rpc(op, body)).error?.code, op).toBe('42501');
    for (const [rpc, body] of [['requeue_waiting', { p_account_id: target.accountId, p_code: 'AUTH_EXPIRED' }], ['trust_folder', { p_folder_id: target.folderId, p_scope_ref: null }]] as const) {
      expect((await as(null).rpc(rpc, body)).error?.code, rpc).toBe('42501');
    }
    expect([await state(run.runId), await events(run.runId)]).toEqual(['dispatching', '3']);
    for (const client of [mac, browser]) {
      expect((await client.from('runs').update({ looked_up_seq: 3 }).eq('id', run.runId)).error?.code).toBe('42501');
      expect((await client.from('result_summaries').insert({ run_id: run.runId })).error?.code).toBe('42501');
    }
    // 시도와 요약은 함수로만 본다. 표를 직접 읽을 권한은 아무에게도 없다.
    for (const client of [mac, browser, stranger]) for (const table of ['runs', 'result_summaries']) expect((await client.from(table).select('*')).error?.code, table).toBe('42501');
  });

  test('새 시도는 처음과 같은 조건을 다시 보고, 중지·정지·기한과 새 버전을 건너뛰지 못한다', async () => {
    const to = await setUp(target.deviceId);
    const input = instruction(to);
    const { runId } = await call('submit', input);
    await call('error', { runId, epoch: await claim(runId, to), ...event(), code: 'CHECK_MISSING' });
    const again = async () => (await refuse('retry', { runId, inputVersion: 1 })).code;
    ok(await browser.rpc('emergency_stop'));
    expect(await again()).toBe('STOP_ACTIVE');
    expect((await browser.rpc('release_stop')).error).toBeNull();
    for (const paused of [true, false]) {
      expect((await browser.rpc('pause_account', { p_account_id: to.accountId, p_paused: paused })).error).toBeNull();
      if (paused) expect(await again()).toBe('ACCOUNT_PAUSED');
    }
    await sql(`update public.step_inputs set deadline = clock_timestamp() where step_id = '${input.stepId}'`);
    expect(await again()).toBe('TIMEOUT');
    await sql(`update public.step_inputs set deadline = clock_timestamp() + interval '1 hour' where step_id = '${input.stepId}'`);
    await call('submit', { ...input, inputVersion: 2 });
    expect(await again()).toBe('STALE_INPUT');
    expect(await sql(`select count(*) from public.runs where step_id = '${input.stepId}'`)).toBe('2');
  });
});

/** 시험의 검출력. R01이 더한 서버의 방어를 하나씩 깨고 맡은 시험이 실패하는지 본다. */
const MUTANTS: Mutant[] = [
  ['공통 잠금', '호출 허용과 겹치면', 'handle', 'perform private.lock_user();', ''],
  ['중지 뒤의 호출', '호출 허용과 겹치면', 'accept_dispatch', 'private.stopped()', 'false'],
  ['비용 조건은 호출 중에만', '호출 허용과 겹치면', 'lookup', `v_run.state = 'dispatching' and`, ''],
  ['선점한 시도만 호출', '두 실행기가 함께', 'accept_dispatch', `p_run.state <> 'claimed' or`, ''],
  ['호출의 선점 번호', '두 실행기가 함께', 'accept_dispatch', 'or p.epoch <> p_run.epoch', ''],
  ['보고의 선점 번호', '두 실행기가 함께', 'accept_report', `(p_body ->> 'epoch')::integer <> p_run.epoch or`, ''],
  ['같은 사건의 재전송', '같은 사건이 한꺼번에', 'accept_report', 'if found and v_report.digest = v_digest then', 'if false then'],
  ['끝난 시도의 보고', '같은 사건이 한꺼번에', 'accept_report', `not v_called and not (p_op = 'error' and p_run.state = 'claimed')`, 'false'],
  ['보고와 결정의 등록 기기', '다른 사용자, 다른 Mac', 'handle', 'private.current_device_id(v_kind)', `coalesce(private.current_device_id(v_kind), private.current_device_id())`],
  ['시도의 소유자', '다른 사용자, 다른 Mac', 'handle', 'and r.user_id = auth.uid()', ''],
  ['지정된 Mac', '다른 사용자, 다른 Mac', 'handle', `and (v_kind = 'browser' or i.device_id = v_device_id)`, ''],
  ['대기 해제는 그 Mac만', '호출 전의 인증·계정·한도', 'requeue_waiting', 'and a.device_id = v_device_id', ''],
  ['대기 해제의 등록 기기', '호출 전의 인증·계정·한도', 'requeue_waiting', `current_device_id('mac')`, 'current_device_id()'],
  ['대기 해제의 사유', '호출 전의 인증·계정·한도', 'requeue_waiting', 'and r.code = p_code', ''],
  ['대기 해제와 중지', '호출 전의 인증·계정·한도', 'requeue_waiting', 'private.stopped() or', ''],
  ['대기 해제와 계정 상태', '호출 전의 인증·계정·한도', 'requeue_waiting', 'or private.account_block(p_account_id) is not null', ''],
  ['대기 해제의 권한', '호출 전의 인증·계정·한도', 'requeue_waiting', 'if private.run_allowed(v_run) then', 'if true then'],
  ['호출 전에 없는 사유', '호출 전의 인증·계정·한도', 'accept_report', `or not v_called and v_error in ('COST_UNKNOWN', 'EXTRA_COST', 'TIMEOUT', 'CANCEL_UNCONFIRMED', 'RESULT_UNKNOWN')`, ''],
  ['호출한 뒤에는 기다리지 않음', '미전송은 실행한 흔적이', 'accept_report', `not v_called and v_error in ('AUTH_EXPIRED'`, `v_error in ('AUTH_EXPIRED'`],
  ['흔적이 있는 미전송', '미전송은 실행한 흔적이', 'accept_report', `v_session is not null or exists (select 1 from public.run_events e where e.run_id = p_run.id and e.state = 'running')`, 'false'],
  ['바뀐 사본의 새 시도', '미전송은 실행한 흔적이', 'accept_retry', `p_run.code in ('VERSION_CHANGED', 'WRITE_DETECTED')`, 'false'],
  ['다시 온 선점 번호', '다시 온 선점 요청에는', 'handle', 'v_request.epoch is distinct from v_run.epoch', 'false'],
  ['신뢰한 참조', '신뢰는 참조마다', 'can_run', 'and f.scope_ref = p_scope_ref', 'and f.scope_ref is not null'],
  ['참조가 없는 폴더', '신뢰는 참조마다', 'can_run', 'and f.scope_ref = p_scope_ref', 'and coalesce(f.scope_ref, p_scope_ref) = p_scope_ref'],
  ['선점부터의 참조', '신뢰는 참조마다', 'run_allowed', 'i.scope_ref)', `(select f.scope_ref from public.project_folders f where f.project_id = (p_run).project_id and f.scope_ref is not null limit 1))`],
  ['입력 조회의 참조', '신뢰는 참조마다', 'resolve', 'i.mode, i.scope_ref)', `i.mode, (select f.scope_ref from public.project_folders f where f.project_id = v_run.project_id and f.scope_ref is not null limit 1))`],
  ['신뢰는 브라우저만', '신뢰를 거두거나', 'trust_folder', `current_device_id('browser')`, 'current_device_id()'],
  ['신뢰의 소유자', '신뢰를 거두거나', 'trust_folder', 'and f.user_id = auth.uid()', ''],
  ['신뢰를 거둔 뒤의 시도', '신뢰를 거두거나', 'trust_folder', 'if v_old.scope_ref is not distinct from p_scope_ref then', 'if true then'],
  ['다른 참조의 시도', '신뢰를 거두거나', 'trust_folder', 'and i.scope_ref = v_old.scope_ref', ''],
  ['지운 폴더의 참조', '신뢰를 거두거나', 'cancel_revoked', 'and f.scope_ref = i.scope_ref', ''],
  ['거부한 보고의 종료 근거', '거부한 보고는', 'accept_report', '-- 다른 시도의 세션이다.', 'update public.runs r set looked_up_seq = r.seq where r.id = p_run.id;'],
  ['선점 번호는 Mac에만', '호출한 뒤의 선점 번호는', 'lookup', `private.current_device_id('browser') is null
      then jsonb_build_object('epoch'`, `true
      then jsonb_build_object('epoch'`],
  ['호출한 뒤의 선점 번호', '호출한 뒤의 선점 번호는', 'lookup', `v_run.state in ('dispatching', 'running', 'reconciling', 'cancel_pending') and`, ''],
  ['세션 고정', '진행과 결과를 한 번만', 'accept_report', 'or p_run.session_ref is not null and v_session is distinct from p_run.session_ref', ''],
  ['다른 내용의 같은 사건', '진행과 결과를 한 번만', 'accept_report', 'if found and v_report.digest = v_digest then', 'if found then'],
  ['결과의 입력 대조', '진행과 결과를 한 번만', 'accept_report', `((p_body ->> 'inputVersion')::integer, p_body ->> 'checkSetRef') is distinct from (i.input_version, i.check_set_ref::text)`, 'false'],
  ['결과의 모드', '진행과 결과를 한 번만', 'accept_report', `(v_summary ? 'unchanged') <> (i.mode = 'readonly')`, 'false'],
  ['검사한 버전', '통과 근거가 모자란', 'accept_report', `p_body ->> 'version' <> p_body ->> 'checkedVersion' or`, ''],
  ['읽기 전용의 버전', '통과 근거가 모자란', 'accept_report', `or i.mode = 'readonly' and p_body ->> 'version' <> i.base_version`, ''],
  ['검사 없는 통과', '통과 근거가 모자란', 'accept_report', `(v_summary ->> 'passed')::integer = 0 or`, ''],
  ['빠진 검사', '통과 근거가 모자란', 'accept_report', `or v_summary -> 'passed' <> v_summary -> 'required'`, ''],
  ['검증하지 않은 통과', '통과 근거가 모자란', 'accept_report', `when not (v_summary ->> 'verified')::boolean then`, 'when false then'],
  ['조회 구간의 보고', '결과를 모르면 조회', 'accept_report', `or (p_body ->> 'lookupSeq')::integer <> p_run.seq`, ''],
  ['확인할 수 있는 구간', '결과를 모르면 조회', 'accept_confirm_stopped', 'not private.stop_confirmable(p_run)', 'false'],
  ['확인한 구간의 번호', '결과를 모르면 조회', 'accept_confirm_stopped', 'or p."lookupSeq" <> p_run.seq', ''],
  ['새 시도는 하나', '결과를 모르면 조회', 'accept_retry', 'elsif v_next.id is not null then', 'elsif false then'],
  ['모르는 시도의 재실행', '결과를 모르면 조회', 'accept_retry', `p_run.state not in ('failed', 'closed_unknown')`, 'false'],
  ['취소한 시도의 진행', '취소를 요청한 시도는', 'accept_report', `case when v_cancelled then 'cancel_pending' else 'running' end`, `'running'`],
  ['취소한 단계의 새 시도', '취소를 요청한 시도는', 'accept_retry', `e.state = 'cancel_pending'`, 'false'],
  ['로그아웃만 한 Mac', '해제한 Mac에서', 'stop_confirmable', 'and d.revoked_at is not null', 'and not exists (select 1 from auth.sessions s where s.id = d.session_id)'],
  ['새 시도와 중지', '새 시도는 처음과', 'accept_retry', 'private.stopped()', 'false'],
  ['새 시도와 계정 상태', '새 시도는 처음과', 'accept_retry', 'v_block is not null', 'false'],
  ['새 시도와 기한', '새 시도는 처음과', 'accept_retry', 'i.deadline <= clock_timestamp()', 'false'],
  ['새 시도와 새 버전', '새 시도는 처음과', 'accept_retry', 'or exists (select 1 from public.runs r where r.step_id = p_run.step_id and r.input_version > p_run.input_version)', ''],
  ['오류의 조회 번호', '새 연산의 필드와', 'request_error', `(v_body ? 'lookupSeq') <> (v_body ->> 'code' = 'RESULT_UNKNOWN')`, 'false'],
  ['요약의 필드', '새 연산의 필드와', 'request_error', 'not private.fields_match(v_summary, v_body)', 'false'],
];

describe.skipIf(!ready || process.env.MUTANT)('방어를 깨면 시험이 실패한다', () => {
  test.each(MUTANTS)('%s', (...mutant) => expectFunctionCaught('R01.db', ...mutant), 120_000);
});
