import { randomUUID } from 'node:crypto';
import { ERROR_CODES, isRejection, isResponse, parseRequest, type Operation, type RequestOf, type ResponseOf } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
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

  test('신뢰함으로 등록하지 않은 저장소는 접수부터 호출까지 거부하고, 브라우저만 바꾼다', async () => {
    const to = await setUp(target.deviceId);
    const trust = (trusted: boolean | null, client = browser, id = to.folderId) => client.rpc('trust_folder', { p_folder_id: id, p_trusted: trusted });
    const trusted = () => sql(`select trusted_at is not null from public.project_folders where id = '${to.folderId}'`);
    const input = instruction(to);
    const { runId: queued } = await call('submit', input);
    const claimed = await start(to);
    const epoch = await claim(claimed, to);
    const { runId: called } = await dispatched(to);

    // 신뢰하지 않은 폴더가 하나라도 더해지면 어느 폴더의 지시인지 서버가 알 수 없어 멈춘다.
    const spare = await add(browser, 'project_folders', { project_id: to.projectId, device_id: to.deviceId });
    expect((await refuse('submit', instruction(to))).code).toBe('ACCESS_DENIED');
    expect((await refuse('resolve', { stepId: input.stepId, deviceId: to.deviceId })).code).toBe('ACCESS_DENIED');
    expect(await call('dispatch', { runId: claimed, epoch, cost: 'included' })).toMatchObject({ state: 'failed', code: 'ACCESS_DENIED' });
    expect((await trust(true, browser, spare)).error).toBeNull();
    expect(await call('resolve', { stepId: input.stepId, deviceId: to.deviceId })).toHaveProperty('input');

    // 거두면 호출 전 시도는 끝내고 호출한 시도에는 취소를 요청한다. 다른 프로젝트는 그대로다.
    const elsewhere = await start();
    expect((await trust(false)).error).toBeNull();
    expect(await Promise.all([queued, called, elsewhere].map(state))).toEqual(['failed ACCESS_DENIED', 'cancel_pending ACCESS_DENIED', 'queued']);

    const other = await createUser();
    const stranger = as(other.session.access_token);
    await registerBrowser(stranger, '다른 사용자');
    expect((await trust(true, mac)).error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect((await trust(true, stranger)).error?.message).toBe('FOLDER_NOT_FOUND');
    for (const client of [mac, browser]) {
      expect((await client.from('project_folders').update({ trusted_at: new Date().toISOString() }).eq('id', to.folderId)).error?.code).toBe('42501');
    }
    const forged = { project_id: to.projectId, device_id: to.deviceId, trusted_at: new Date().toISOString() };
    expect((await browser.from('project_folders').insert(forged)).error?.code).toBe('42501');
    expect((await trust(null)).error).toBeNull();
    expect(await trusted()).toBe('f');
    expect((await refuse('retry', { runId: queued, inputVersion: 1 })).code).toBe('ACCESS_DENIED');

    expect((await trust(true)).error).toBeNull();
    expect(await call('retry', { runId: queued, inputVersion: 1 })).toMatchObject({ attempt: 2, state: 'queued' });
    expect(await sql(`select string_agg(action, ' ' order by id) from private.audit_log where target_id = '${to.folderId}'`)).toBe('distrust_folder distrust_folder trust_folder');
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
});
