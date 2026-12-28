import { randomUUID } from 'node:crypto';
import { isRejection, isResponse, parseRequest, removeSecrets, type RequestOf, type ResponseOf } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  add, admin, approve, as, claim, closeClients, createUser, exec, ok, ready, registerBrowser, signInMfa, skipped, sql, startPairing,
} from './supabase.ts';

// 가짜 비밀값. 저장소의 비밀값 검사에 걸리지 않게 앞머리를 나눠 적는다.
const fill = (length: number) => 'a1B2c3D4e5'.repeat(10).slice(0, length);
const SECRETS = [
  `${'sk'}-ant-api03-${fill(40)}`,
  `${'gh'}p_${fill(36)}`,
  `${'github'}_pat_${fill(40)}`,
  `${'AK'}IA${'ABCDEFGH12345678'}`,
  `${'sb'}_secret_${fill(30)}`,
  `${'xo'}xb-1234567890-${fill(20)}`,
  `${'ey'}J${fill(20)}.${'ey'}J${fill(30)}.${fill(30)}`,
  `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----\n${fill(60)}\n-----END OPENSSH PRIVATE KEY-----`,
  `postgres://admin:${fill(12)}@db.example.com:5432/app`,
  `Authorization: Bearer ${fill(32)}`,
  `DB_PASSWORD="${fill(12)}!"`,
  `비밀번호: ${fill(10)}`,
  `client_secret=${fill(32)}`,
];
/** 비밀값을 다루는 지시지만 비밀값은 없는 글. 한 글자도 바뀌면 안 된다. */
const PLAIN = [
  '작업창을 다시 열면 마지막 메시지가 두 번 보이는 문제를 고쳐 줘. 병합은 보류해.',
  '비밀번호: 8자 이상으로 검사하고, password: string 타입은 그대로 둬.',
  'token: process.env.API_TOKEN 대신 token = readToken2(input)을 써 줘.',
  'http://localhost:3000/@fs 와 https://github.com/kmyu/iaser/pull/12 를 확인해 줘.',
  'task-0123456789-abcdefghij 브랜치와 a41c9e2f0b7d4c1e8a6f5d3b2c1a09f8e7d6c5b4 커밋을 비교해.',
  'Bearer 토큰 검증을 추가하고 sk-로 시작하는 키는 로그에서 가려 줘.',
  'hf_load_model_from_pretrained_checkpoint 함수 이름을 바꿔 줘. secret: ${{ secrets.DEPLOY_TOKEN_2026 }}은 그대로.',
];

test('비밀값은 지우고 나머지 글과 정상 지시문은 그대로 둔다', () => {
  for (const secret of SECRETS) {
    const cleaned = removeSecrets(`앞 문장 ${secret} 뒤 문장`);
    expect(cleaned, secret.slice(0, 12)).toContain('[비밀값 제거]');
    expect(cleaned).not.toContain(fill(10));
    expect(cleaned).toMatch(/^앞 문장 .* 뒤 문장$/s);
    expect(removeSecrets(cleaned)).toBe(cleaned);
  }
  for (const text of PLAIN) expect(removeSecrets(text)).toBe(text);
});

describe.skipIf(!ready)(`작업 기록 (${ready ? '임시 Supabase' : skipped})`, () => {
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let stranger: SupabaseClient;
  let macId: string;
  let userId: string;
  let project: string;
  let account: string;
  let otherProject: string;

  type Submit = RequestOf<'submit'>;
  const request = (change: Partial<Submit> = {}): Submit => ({
    v: 1, op: 'submit', id: randomUUID(), projectId: project, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1,
    provider: 'codex', mode: 'write', accountId: account, location: 'mac', deviceId: macId,
    scopeRef: 'scope1', baseVersion: `h:${'0a'.repeat(32)}`, checkSetRef: 'checks1',
    deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: PLAIN[0]!, ...change,
  });
  const submit = async (body: Submit, client = browser) => {
    const response: unknown = ok(await client.rpc('submit', body));
    if (!isResponse('submit', response)) throw new Error(`접수 응답이 아니다: ${JSON.stringify(response)}`);
    return response;
  };
  const refuse = async (name: string, body: unknown, client = browser) => {
    const response: unknown = ok(await client.rpc(name, body as object));
    expect(isRejection(response), JSON.stringify(response)).toBe(true);
    return response as { id: string; code: string; state?: string; seq?: number };
  };
  const lookup = async (runId: string, client = browser): Promise<ResponseOf<'lookup'>> => {
    const response: unknown = ok(await client.rpc('lookup', { v: 1, op: 'lookup', id: randomUUID(), runId, afterSeq: 0 }));
    if (!isResponse('lookup', response)) throw new Error(`조회 응답이 아니다: ${JSON.stringify(response)}`);
    return response;
  };
  const resolve = (stepId: string) => ({ v: 1, op: 'resolve', id: randomUUID(), stepId, deviceId: macId });
  const move = (runId: string, state: string) => sql(`select private.record_event('${runId}', '${state}')`);
  /** 한 작업에 딸린 모든 기록의 수. */
  const left = ({ taskId, stepId }: Submit) => sql(`select
    (select count(*) from public.tasks where id = '${taskId}') + (select count(*) from public.step_inputs where step_id = '${stepId}')
    + (select count(*) from public.runs where step_id = '${stepId}') + (select count(*) from public.run_events where task_id = '${taskId}')
    + (select count(*) from private.audit_log where target_id = '${stepId}')
    + (select count(*) from pgmq.q_steps where message ->> 'stepId' = '${stepId}')`);

  beforeAll(async () => {
    const made = await createUser();
    userId = made.user.id;
    browser = as(made.session.access_token);
    await registerBrowser(browser, '브라우저');
    const pairing = await startPairing();
    mac = as((await signInMfa(made.user)).access_token);
    ok(await approve(browser, pairing.code));
    macId = ok(await claim(mac, pairing));
    project = await add(browser, 'projects', { name: 'iaser' });
    account = await add(browser, 'accounts', { device_id: macId, provider: 'codex', alias: '코덱스-개발' });
    await add(browser, 'project_folders', { project_id: project, device_id: macId });
    await add(browser, 'project_accounts', { project_id: project, account_id: account, tools: ['read', 'edit'] });
    otherProject = await add(browser, 'projects', { name: '다른 프로젝트' });
    await add(browser, 'project_folders', { project_id: otherProject, device_id: macId });
    await add(browser, 'project_accounts', { project_id: otherProject, account_id: account, tools: ['edit'] });
    const other = await createUser();
    stranger = as(other.session.access_token);
    await registerBrowser(stranger, '다른 사용자');
  }, 120_000);

  afterAll(closeClients);

  test('자유롭게 쓸 수 있는 글 열은 지시문뿐이고 큐는 API에서 닿지 않는다', async () => {
    const columns = await sql(`select c.relname || '.' || a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
        and c.relname in ('windows', 'tasks', 'steps', 'step_inputs', 'runs', 'run_events', 'approvals', 'result_summaries', 'requests', 'audit_log')
        and c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
        and a.atttypid in ('text'::regtype, 'varchar'::regtype, 'json'::regtype, 'jsonb'::regtype, 'public.instruction'::regtype) order by 1`);
    // instruction 말고는 모두 정한 낱말만 받는 열이다. 새 글 열을 더하면 여기서 걸린다.
    expect(columns.split('\n')).toEqual([
      'approvals.action', 'approvals.cost', 'audit_log.action', 'audit_log.result', 'requests.op', 'result_summaries.merge', 'run_events.code',
      'run_events.state', 'runs.code', 'runs.state', 'step_inputs.instruction', 'step_inputs.location', 'step_inputs.mode', 'step_inputs.provider',
    ]);
    expect(await sql(`select role from unnest(array['anon', 'authenticated']) role
      where has_schema_privilege(role, 'pgmq', 'usage') or has_table_privilege(role, 'pgmq.q_steps', 'select,insert,update,delete')`)).toBe('');
  });

  test('접수한 지시를 지정된 Mac이 단계 ID로 받아 가고, 재전송은 같은 시도를 돌려준다', async () => {
    const body = request();
    expect(parseRequest(body).ok).toBe(true);
    const first = await submit(body);
    expect(first).toEqual({ id: body.id, runId: expect.any(String), attempt: 1, seq: 1, state: 'queued' });
    expect(await submit(body)).toEqual(first);
    // 요청 ID만 바꿔도 실행 키가 같으면 같은 시도다. 내용이 다르면 충돌이다.
    expect((await submit({ ...body, id: randomUUID() })).runId).toBe(first.runId);
    expect((await refuse('submit', { ...body, instruction: '다른 지시' })).code).toBe('ID_CONFLICT');
    expect((await refuse('submit', { ...request(), id: body.id })).code).toBe('ID_CONFLICT');

    expect(await sql(`select message from pgmq.q_steps where message ->> 'stepId' = '${body.stepId}'`)).toBe(JSON.stringify({ stepId: body.stepId }).replace(':', ': '));
    expect(ok(await browser.rpc('next_steps'))).toEqual([]);
    expect(ok(await mac.rpc('next_steps'))).toEqual([body.stepId]);
    expect(ok(await mac.rpc('next_steps'))).toEqual([]);

    const resolved: unknown = ok(await mac.rpc('resolve', resolve(body.stepId)));
    if (!isResponse('resolve', resolved)) throw new Error('입력 조회 응답이 아니다');
    expect(resolved).toMatchObject({ runId: first.runId, state: 'queued' });
    expect({ v: 1, op: 'submit', id: body.id, ...resolved.input }).toEqual(body);
    expect((await lookup(first.runId, mac)).events).toEqual([{ seq: 1, state: 'queued' }]);
  });

  test('대기 중 수정은 이전 시도를 무효화하고, 호출한 뒤에는 새 버전을 받지 않는다', async () => {
    const body = request();
    const first = await submit(body);
    const next = { ...body, id: randomUUID(), inputVersion: 2, instruction: '고친 지시' };
    const second = await submit(next);
    expect([second.attempt, second.seq, second.state]).toEqual([1, 3, 'queued']);
    expect(await lookup(first.runId)).toMatchObject({ state: 'superseded', seq: 2 });
    expect(await refuse('submit', { ...next, id: randomUUID(), inputVersion: 4 })).toMatchObject({ code: 'STALE_INPUT', state: 'queued', seq: 3 });
    await move(second.runId, 'dispatching');
    expect(await refuse('submit', { ...next, id: randomUUID(), inputVersion: 3 })).toMatchObject({ code: 'RESULT_UNKNOWN', state: 'dispatching' });
    expect((await sql(`select action || ' ' || result from private.audit_log where target_id = '${body.stepId}' order by id`)).split('\n')).toEqual(
      ['submit OK', 'submit OK', 'submit STALE_INPUT', 'submit RESULT_UNKNOWN'],
    );
    // 큐에서도 빠지고 입력도 더 주지 않는다.
    expect(ok(await mac.rpc('next_steps'))).toEqual([]);
    expect(ok(await mac.rpc('resolve', resolve(body.stepId)))).not.toHaveProperty('input');
    await move(second.runId, 'failed');
  });

  test('권한이 없는 요청과 허용하지 않은 필드·비밀값을 거부하고 로그에 지시문을 남기지 않는다', async () => {
    const body = request();
    const { runId } = await submit(body);
    for (const client of [stranger, mac]) expect(await refuse('submit', request(), client)).toEqual({ id: expect.any(String), code: 'ACCESS_DENIED' });
    expect((await refuse('resolve', resolve(body.stepId), browser)).code).toBe('ACCESS_DENIED');
    expect((await refuse('lookup', { v: 1, op: 'lookup', id: randomUUID(), runId, afterSeq: 0 }, stranger)).code).toBe('ACCESS_DENIED');
    expect((await as(null).rpc('submit', body)).error?.code).toBe('42501');

    // 다른 프로젝트의 창에는 붙일 수 없다.
    expect((await refuse('submit', request({ projectId: otherProject, windowId: body.windowId }))).code).toBe('ACCESS_DENIED');

    const planted = `심은문자열-${randomUUID()}`;
    const bad: [string, unknown][] = [
      ['정하지 않은 필드', { ...request(), diff: planted }],
      ['빠진 필드', { ...request(), instruction: undefined }],
      ['경로인 참조', request({ scopeRef: `/Users/${planted}` })],
      ['ID 자리의 글', request({ taskId: planted })],
      ['변환할 수 없는 글자', request({ instruction: `${planted}\u0000` })],
      ['없는 날짜', request({ deadline: '2099-02-30T00:00:00Z' })],
      ['지난 기한', request({ deadline: '2020-01-01T00:00:00Z' })],
      ...SECRETS.map((secret): [string, unknown] => ['비밀값', request({ instruction: `${planted} ${secret}` })]),
    ];
    for (const [name, value] of bad) expect((await refuse('submit', value)).code, name).toBe('INVALID_REQUEST');
    expect((await refuse('submit', { ...request(), v: 2 })).code).toBe('UNSUPPORTED_VERSION');
    // 지운 뒤에는 서버도 받는다.
    for (const text of [...SECRETS.map(removeSecrets), ...PLAIN]) await submit(request({ instruction: text }));

    const { stdout, stderr } = await exec('docker', ['logs', 'supabase_db_iaser'], { maxBuffer: 64 * 1024 * 1024 });
    expect((stdout + stderr).length).toBeGreaterThan(0);
    expect((stdout + stderr).includes(planted)).toBe(false);
  });

  test('끝난 작업만 프로젝트의 보관 기간이 지나면 관련 기록까지 지운다', async () => {
    const [done, open] = [request(), request()];
    const { runId } = await submit(done);
    await submit(open);
    await move(runId, 'succeeded');
    await sql(`insert into public.approvals (run_id, action, cost, expires_at) values ('${runId}', 'extra_cost', 'unknown', now())`);
    const expire = (days: number) => sql(`select private.expire_records(now() + interval '${days} days')`);

    expect(ok(await browser.from('projects').update({ retention_days: 30 }).eq('id', project).select('retention_days'))).toEqual([{ retention_days: 30 }]);
    expect((await browser.from('projects').update({ retention_days: 31 }).eq('id', project)).error?.code).toBe('23514');
    expect(ok(await mac.from('projects').update({ retention_days: 90 }).eq('id', project).select('id'))).toEqual([]);
    await expire(29);
    expect(await left(done)).not.toBe('0');
    await expire(31);
    expect(await left(done)).toBe('0');
    expect(await sql(`select count(*) from public.approvals where run_id = '${runId}'`)).toBe('0');
    expect(await sql(`select count(*) from private.requests where id = '${done.id}'`)).toBe('0');
    expect((await refuse('lookup', { v: 1, op: 'lookup', id: randomUUID(), runId, afterSeq: 0 })).code).toBe('ACCESS_DENIED');
    expect(await left(open)).not.toBe('0');
    expect(await sql(`select schedule from cron.job where jobname = 'records-expiry' and active`)).toBe('15 * * * *');
  });

  test('프로젝트 기록 삭제는 브라우저만 하고, 실행 중이면 거부하며, 행 삭제로 우회할 수 없다', async () => {
    const body = request();
    const { runId } = await submit(body);
    const remove = (client: SupabaseClient) => client.rpc('delete_project_records', { p_project_id: project });
    expect((await remove(mac)).error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect((await remove(stranger)).error?.message).toBe('PROJECT_NOT_FOUND');
    await move(runId, 'running');
    expect((await remove(browser)).error?.message).toBe('TASK_RUNNING');
    expect((await browser.from('projects').delete().eq('id', project)).error?.code).toBe('23503');
    expect((await browser.from('accounts').delete().eq('id', account)).error?.code).toBe('23503');
    await move(runId, 'failed');
    expect((await remove(browser)).error).toBeNull();
    expect(await left(body)).toBe('0');
    expect(await sql(`select (select count(*) from public.windows where project_id = '${project}') + (select count(*) from private.audit_log where project_id = '${project}')`)).toBe('0');
    expect(ok(await browser.from('projects').delete().eq('id', project).select('id'))).toEqual([{ id: project }]);

    await submit(request({ projectId: otherProject }));
    // 기록이 남아 있어도 사용자 삭제는 막히지 않고 큐까지 비운다.
    expect((await admin.auth.admin.deleteUser(userId)).error).toBeNull();
    expect(await sql(`select (select count(*) from public.windows where user_id = '${userId}')
      + (select count(*) from pgmq.q_steps q where not exists (select 1 from public.steps s where s.id::text = q.message ->> 'stepId'))`)).toBe('0');
  });
});
