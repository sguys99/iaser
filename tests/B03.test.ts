import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isRejection, isResponse, parseRequest, removeSecrets, STATES, type RequestOf, type ResponseOf } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import {
  add, admin, api, approve, as, claim, closeClients, createUser, db, exec, key, login, ok, ready, registerBrowser, secret, signIn, signInMfa, skipped,
  sql, startPairing, type User,
} from './supabase.ts';

// 가짜 비밀값. 저장소의 비밀값 검사에 걸리지 않게 앞머리를 나눠 적는다. 몸통은 실행마다 달라 로그와 DB에서 이번 것만 찾을 수 있다.
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const BODY = Array.from({ length: 30 }, () => `${LETTERS[randomInt(52)]}${randomInt(10)}`).join('');
const fill = (length: number) => BODY.slice(0, length);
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
  `${'sk'}_live_${fill(24)}`,
  `${'wh'}sec_${fill(32)}`,
  `${'gl'}pat-${fill(20)}`,
  `${'AI'}za${fill(35)}`,
  `${'ya'}29.${fill(40)}`,
  `${'xa'}pp-1-${fill(30)}`,
  `${'np'}m_${fill(36)}`,
  `${'h'}f_${fill(34)}`,
  `redis://:${fill(12)}@cache.example.com:6379`,
  // 비밀번호에 @가 있어도 뒷부분이 남으면 안 된다.
  `postgres://admin:x1@${fill(12)}@db.example.com/app`,
  `authorization: basic ${fill(32)}==`,
  `"api_key": "${fill(32)}"`,
  `passphrase: ${fill(10)}`,
  `토큰 = '${fill(20)}'`,
];
/** 몸통이 다른 형식이라 fill로 찾을 수 없는 것. 서버와 판정이 같은지만 본다. */
const EDGES = [
  `${'sb'}p_${randomBytes(20).toString('hex')}`,
  `${'wh'}sec_${'Ab1_'.repeat(8)}`,
  `password=\u00a0${fill(10)}`,
  `password:\u3000${fill(10)}`,
  'password=hunter',
  `token=${fill(10)}`,
  `x${'sk'}-${fill(30)}`,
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
  'secret = loadSecretFromVault2026(name) 호출은 그대로 둬.',
  // 웹에서 복사한 글에는 줄바꿈하지 않는 공백이 섞인다.
  'http://localhost:5173\u00a0메모는 kim@example.com 에게 보내 줘.',
];

test('비밀값은 지우고 나머지 글과 정상 지시문은 그대로 둔다', () => {
  for (const secret of SECRETS) {
    const cleaned = removeSecrets(`앞 문장 ${secret} 뒤 문장`);
    expect(cleaned, secret.slice(0, 12)).toContain('[비밀값 제거]');
    expect(cleaned).not.toContain(fill(10));
    expect(cleaned).toMatch(/^앞 문장 .* 뒤 문장$/s);
    expect(removeSecrets(cleaned)).toBe(cleaned);
  }
  expect(removeSecrets(EDGES[0]!)).toBe('[비밀값 제거]');
  for (const text of PLAIN) expect(removeSecrets(text)).toBe(text);
});

/** PostgREST 역할의 설정을 바꾼다. 새 연결부터 적용되므로 연결을 모두 끊고 다시 붙을 때까지 기다린다. */
const setApiRole = async (change: string) => {
  await sql(`alter role authenticator ${change}`);
  await exec('docker', ['restart', 'supabase_rest_iaser']);
  await expect.poll(async () => (await fetch(`${api}/rest/v1/devices?select=id`, { headers: { apikey: key } })).status, { timeout: 30_000 }).toBe(401);
};

describe.skipIf(!ready)(`작업 기록 (${ready ? '임시 Supabase' : skipped})`, () => {
  type Owner = Awaited<ReturnType<typeof setUp>>;
  let owner: Owner;
  let other: Owner;
  let browser: SupabaseClient;
  let mac: SupabaseClient;
  let stranger: SupabaseClient;
  let macId: string;
  let userId: string;
  let project: string;
  let account: string;
  let otherProject: string;

  /** 이미 등록된 브라우저의 승인으로 Mac을 하나 더 등록한다. */
  const addMac = async (user: User, approver: SupabaseClient) => {
    const pairing = await startPairing();
    const token = (await signInMfa(user)).access_token;
    const client = as(token);
    ok(await approve(approver, pairing.code));
    return { client, id: ok(await claim(client, pairing)) as string, credentials: [token, pairing.secret] };
  };
  const addAccount = (client: SupabaseClient, deviceId: string) =>
    add(client, 'accounts', { device_id: deviceId, provider: 'codex', alias: '코덱스-개발' });
  /** 계정과 그 Mac의 폴더를 쓸 수 있는 프로젝트. */
  const addProject = async (client: SupabaseClient, deviceId: string, accountId: string, tools = ['read', 'edit']) => {
    const id = await add(client, 'projects', { name: 'iaser' });
    await add(client, 'project_folders', { project_id: id, device_id: deviceId });
    await add(client, 'project_accounts', { project_id: id, account_id: accountId, tools });
    return id;
  };
  /** 브라우저, Mac, 계정, 프로젝트를 하나씩 가진 사용자. */
  const setUp = async () => {
    const { user, auth, session } = await createUser();
    const client = as(session.access_token);
    const browserId = await registerBrowser(client, '브라우저');
    const device = await addMac(user, client);
    const accountId = await addAccount(client, device.id);
    return {
      user, auth, session, browser: client, browserId, mac: device, accountId, projectId: await addProject(client, device.id, accountId),
      credentials: [session.access_token, session.refresh_token, user.password, user.totpSecret, ...device.credentials],
    };
  };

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
  const lookupRequest = (runId: string, afterSeq = 0): RequestOf<'lookup'> => ({ v: 1, op: 'lookup', id: randomUUID(), runId, afterSeq });
  const lookup = async (runId: string, client = browser, afterSeq = 0): Promise<ResponseOf<'lookup'>> => {
    const response: unknown = ok(await client.rpc('lookup', lookupRequest(runId, afterSeq)));
    if (!isResponse('lookup', response)) throw new Error(`조회 응답이 아니다: ${JSON.stringify(response)}`);
    return response;
  };
  const resolve = (stepId: string, deviceId = macId): RequestOf<'resolve'> => ({ v: 1, op: 'resolve', id: randomUUID(), stepId, deviceId });
  const move = (runId: string, state: string) => sql(`select private.record_event('${runId}', '${state}')`);
  /** 한 작업에 딸린 모든 기록의 수. */
  const left = ({ taskId, stepId }: Submit) => sql(`select
    (select count(*) from public.tasks where id = '${taskId}') + (select count(*) from public.step_inputs where step_id = '${stepId}')
    + (select count(*) from public.runs where step_id = '${stepId}') + (select count(*) from public.run_events where task_id = '${taskId}')
    + (select count(*) from private.audit_log where target_id = '${stepId}')
    + (select count(*) from pgmq.q_steps where message ->> 'stepId' = '${stepId}')`);

  const denied = { id: expect.any(String), code: 'ACCESS_DENIED' };
  const finished = { id: expect.any(String), code: 'ALREADY_FINISHED' };
  /** 프로젝트를 고른 접수. 다른 사용자나 다른 프로젝트의 기록을 만들 때 쓴다. */
  const requestOf = ({ projectId, accountId, mac: { id } }: Owner, change: Partial<Submit> = {}) => request({ projectId, accountId, deviceId: id, ...change });
  /** 사용자의 기록에서 순번의 빈틈, 단계마다 둘 이상인 활성 시도, 마지막 기록과 다른 상태, 상태와 다른 큐를 찾는다. 없으면 빈 글이다. */
  const broken = () => sql(`
    select '순번 ' || t.id from public.tasks t left join public.run_events e on e.task_id = t.id where t.user_id = '${userId}'
      group by t.id having (t.last_seq, t.last_seq) is distinct from (count(e.seq)::int, max(e.seq))
    union all select '활성 ' || r.step_id from public.runs r where r.user_id = '${userId}' and r.ended_at is null group by r.step_id having count(*) > 1
    union all select '상태 ' || r.id from public.runs r join public.run_events e on (e.task_id, e.seq) = (r.task_id, r.seq)
      where r.user_id = '${userId}' and (e.run_id, e.state) is distinct from (r.id, r.state)
    union all select '큐 ' || s.id from public.steps s where s.user_id = '${userId}'
      and (select count(*) from pgmq.q_steps q where q.message ->> 'stepId' = s.id::text)
        <> (select count(*) from public.runs r where r.step_id = s.id and r.state = 'queued')
    union all select '남은 큐 ' || q.msg_id from pgmq.q_steps q where not exists (select 1 from public.steps s where s.id::text = q.message ->> 'stepId')`);
  /** 사용자 잠금을 쥔 채 query를 실행하고 잠시 뒤 커밋한다. 그동안 보낸 요청은 잠금에서 기다린다. */
  const holdLock = async (query: string) => {
    const lock = `hashtextextended('${userId}', 0)`;
    const done = sql(`begin; select pg_advisory_xact_lock(${lock}); ${query}; select pg_sleep(1.5); commit;`);
    await expect.poll(() => sql(`select count(*) from pg_locks where locktype = 'advisory' and granted
      and ((classid::bigint << 32) | objid::bigint) = ${lock}`), { timeout: 1_200, interval: 50 }).toBe('1');
    return { done };
  };

  /** 관리자만 읽을 수 있는 테이블까지 본다. */
  const root = async (query: string) =>
    (await exec('psql', [db.replace('//postgres:', '//supabase_admin:'), '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', query])).stdout.trim();
  /**
   * 이 글이 든 열의 목록을 찾는 SQL. 열은 형식과 상관없이 카탈로그에서 찾으므로 새 테이블도 저절로 본다. bytea는 16진수로 찾는다.
   * 시스템 카탈로그는 클라이언트의 글을 담지 않아 뺀다. 실행한 SQL을 모으는 pg_stat_statements는 뷰지만 본다.
   */
  const find = (text: string) => `select coalesce(string_agg(place, ' ' order by place), '') from (
    select c.relnamespace::regnamespace || '.' || c.relname || '.' || a.attname as place, (xpath('/row/n/text()', query_to_xml(format(
        'select count(*) as n from %s where %I::text ~ %L', c.oid::regclass, a.attname, '${text}|${Buffer.from(text).toString('hex')}'
      ), false, true, '')))[1]::text::int as n
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      where (c.relkind in ('r', 'm') or c.relname = 'pg_stat_statements')
        and c.relnamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
  ) found where n > 0`;
  /** 켜져 있는 모든 서비스 컨테이너의 로그. */
  const containerLogs = async () => {
    const { stdout } = await exec('docker', ['ps', '--format', '{{.Names}}']);
    const names = stdout.split('\n').filter((name) => name.endsWith('_iaser'));
    expect(names.map((name) => name.split('_').slice(1, -1).join('_'))).toEqual(expect.arrayContaining(['db', 'rest', 'auth', 'realtime', 'storage', 'edge_runtime', 'kong']));
    return Promise.all(names.map(async (name) => {
      const log = await exec('docker', ['logs', name], { maxBuffer: 256 * 1024 * 1024 });
      return { name, text: log.stdout + log.stderr };
    }));
  };
  /** 지금까지 한 요청이 DB 로그에 다 적힌 뒤, 글이 들어 있는 컨테이너의 이름을 답한다. */
  const logsWith = async (texts: string[]) => {
    const marker = `control${randomUUID()}`;
    await expect(root(`select 1 / 0 as "${marker}"`)).rejects.toThrow();
    await expect.poll(async () => (await containerLogs()).filter(({ text }) => text.includes(marker)).map(({ name }) => name)).toEqual(['supabase_db_iaser']);
    return (await containerLogs()).filter(({ text }) => texts.some((value) => text.includes(value))).map(({ name }) => name);
  };

  beforeAll(async () => {
    [owner, other] = [await setUp(), await setUp()];
    ({ browser, mac: { client: mac, id: macId }, projectId: project, accountId: account } = owner);
    userId = owner.user.id;
    otherProject = await addProject(browser, macId, account, ['edit']);
    stranger = other.browser;
  }, 120_000);

  afterAll(closeClients);

  test('자유롭게 쓸 수 있는 글 열은 지시문뿐이고 큐는 API에서 닿지 않는다', async () => {
    const columns = await sql(`select c.relname || '.' || a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
        and c.relname in ('windows', 'tasks', 'steps', 'step_inputs', 'runs', 'run_events', 'approvals', 'result_summaries', 'requests', 'audit_log', 'deleted_steps')
        and c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
        and a.atttypid in ('text'::regtype, 'varchar'::regtype, 'json'::regtype, 'jsonb'::regtype, 'public.instruction'::regtype) order by 1`);
    // instruction 말고는 모두 정한 낱말만 받는 열이다. 새 글 열을 더하면 여기서 걸린다.
    expect(columns.split('\n')).toEqual([
      'approvals.action', 'approvals.cost', 'audit_log.action', 'audit_log.result', 'requests.op', 'result_summaries.merge', 'run_events.code',
      'runs.code', 'step_inputs.instruction', 'step_inputs.location', 'step_inputs.mode', 'step_inputs.provider',
    ]);
    // 앞으로 만드는 테이블까지, 글이나 JSON이 드는 열은 모두 check나 check가 있는 도메인으로 받을 글을 정해 둔다.
    const unchecked = `select c.relname || '.' || a.attname from pg_attribute a
      join pg_class c on c.oid = a.attrelid join pg_type t on t.oid = a.atttypid left join pg_type e on e.oid = t.typelem and t.typcategory = 'A'
      where c.relkind = 'r' and c.relnamespace in ('public'::regnamespace, 'private'::regnamespace) and a.attnum > 0 and not a.attisdropped
        and (t.typcategory = 'S' or e.typcategory = 'S' or coalesce(nullif(t.typbasetype, 0), t.oid) in ('json'::regtype, 'jsonb'::regtype, 'xml'::regtype))
        and not exists (select 1 from pg_constraint k where k.contype = 'c' and (k.contypid = t.oid or k.conrelid = c.oid and a.attnum = any (k.conkey)))
      order by 1`;
    expect(await sql(unchecked)).toBe('');
    expect(await sql(`begin; create domain private.b03_open as text; create table private.b03_new (a text, b text check (b = 'x'), c jsonb, d text[], e private.b03_open, f uuid);
      ${unchecked}; rollback;`)).toBe('b03_new.a\nb03_new.c\nb03_new.d\nb03_new.e');
    // 지울 때 훑는 외래 키에는 색인이 있다. 사용자와 기기는 관리자가 사용자를 지울 때만 지워지므로 뺀다.
    expect(await sql(`select k.conrelid::regclass || ' ' || pg_get_constraintdef(k.oid) from pg_constraint k
      where k.contype = 'f' and k.conrelid in ('public.windows'::regclass, 'public.tasks'::regclass, 'public.steps'::regclass, 'public.step_inputs'::regclass,
          'public.runs'::regclass, 'public.run_events'::regclass, 'public.approvals'::regclass, 'public.result_summaries'::regclass,
          'private.requests'::regclass, 'private.audit_log'::regclass, 'private.deleted_steps'::regclass)
        and k.confrelid not in ('auth.users'::regclass, 'public.devices'::regclass)
        and not exists (select 1 from pg_index i where i.indrelid = k.conrelid and i.indpred is null and i.indkey[0] = any (k.conkey))`)).toBe('');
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
    expect((await refuse('lookup', lookupRequest(runId), stranger)).code).toBe('ACCESS_DENIED');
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
    expect((await refuse('lookup', lookupRequest(runId))).code).toBe('ACCESS_DENIED');
    expect(await left(open)).not.toBe('0');
    expect(await sql(`select schedule from cron.job where jobname = 'records-expiry' and active`)).toBe('15 * * * *');
  });

  test('비밀값 판정이 서버와 같고, 지운 글에는 남지 않는다', async () => {
    const samples = [...SECRETS, ...EDGES].map((value) => `키는 ${value} 이야`).concat(PLAIN);
    const cleaned = samples.map(removeSecrets);
    const judge = async (texts: string[]) => JSON.parse(await sql(`select jsonb_agg(private.has_secret(t) order by n)
      from jsonb_array_elements_text($json$${JSON.stringify(texts)}$json$) with ordinality as x(t, n)`)) as boolean[];
    const server = await judge(samples);
    // 비밀값이 출력되지 않게 어긋난 순서만 비교한다.
    expect(samples.flatMap((text, index) => (server[index] === (cleaned[index] !== text) ? [] : [index]))).toEqual([]);
    expect((await judge(cleaned)).flatMap((found, index) => (found ? [index] : []))).toEqual([]);
    expect(server.slice(0, SECRETS.length)).not.toContain(false);
    expect(server.slice(-PLAIN.length)).not.toContain(true);
  });

  test('요청 필드와 상태가 서버의 타입과 같고, 읽기 전용과 afterSeq를 지킨다', async () => {
    const samples = { submit: request(), resolve: resolve(randomUUID()), lookup: lookupRequest(randomUUID()) };
    for (const [op, sample] of Object.entries(samples)) {
      expect(parseRequest(sample).ok, op).toBe(true);
      // 하나라도 빼거나 더하면 거부되므로 표본의 필드가 규격의 전부다.
      for (const field of Object.keys(sample)) expect(parseRequest({ ...sample, [field]: undefined }).ok, `${op}.${field}`).toBe(false);
      expect(parseRequest({ ...sample, more: 1 }).ok).toBe(false);
      const columns = await sql(`select a.attname || ' ' || (a.atttypid = 'integer'::regtype) from pg_attribute a
        where a.attrelid = 'private.${op}_request'::regclass and a.attnum > 0 and not a.attisdropped`);
      expect(columns.split('\n').sort(), op).toEqual(Object.entries(sample).map(([field, value]) => `${field} ${typeof value === 'number'}`).sort());
    }
    const states = await sql(`select pg_get_constraintdef(oid) from pg_constraint where contypid = 'public.run_state'::regtype`);
    expect([...states.matchAll(/'([a-z_]+)'/g)].map(([, state]) => state).sort()).toEqual([...STATES].sort());

    // 공급자가 계정과 다르면 원시 DB 오류가 아니라 코드로 거부한다.
    expect(await refuse('submit', request({ provider: 'claude' }))).toEqual(denied);

    const readonlyProject = await addProject(browser, macId, account, ['read']);
    const body = request({ projectId: readonlyProject, mode: 'readonly' });
    const { runId } = await submit(body);
    expect(ok(await mac.rpc('resolve', resolve(body.stepId)))).toMatchObject({ input: { mode: 'readonly' } });
    expect(await refuse('submit', request({ projectId: readonlyProject }))).toEqual(denied);

    await move(runId, 'claimed');
    await move(runId, 'queued');
    expect((await lookup(runId, browser, 1)).events).toEqual([{ seq: 2, state: 'claimed' }, { seq: 3, state: 'queued' }]);
    expect((await lookup(runId, mac, 3)).events).toEqual([]);
    expect((await refuse('lookup', lookupRequest(runId, -1))).code).toBe('INVALID_REQUEST');
  });

  test('등록이 끝났거나 지정되지 않은 기기는 새 함수와 테이블에 닿지 못한다', async () => {
    const lost = await addMac(owner.user, browser);
    const lostAccount = await addAccount(browser, lost.id);
    const lostProject = await addProject(browser, lost.id, lostAccount);
    const lostBody = request({ projectId: lostProject, accountId: lostAccount, deviceId: lost.id });
    const lostRun = await submit(lostBody);
    expect((await lookup(lostRun.runId, lost.client)).state).toBe('queued');
    const phone = as((await signInMfa(owner.user)).access_token);
    const phoneId = await registerBrowser(phone, '해제할 휴대폰');
    const signedOut = await login(owner.user);
    const signedOutClient = as(signedOut.session.access_token);
    await registerBrowser(signedOutClient, '로그아웃할 브라우저');
    const body = request();
    const { runId } = await submit(body);
    expect((await lookup(runId, signedOutClient)).state).toBe('queued');

    expect((await signedOut.auth.signOut({ scope: 'local' })).error).toBeNull();
    for (const id of [phoneId, lost.id]) expect((await browser.rpc('revoke_device', { p_device_id: id })).error).toBeNull();
    // 해제하면 등록하지 않은 세션이 모두 지워지므로 그 뒤에 만든다.
    const spare = await addMac(owner.user, browser);
    const unregistered = as((await signInMfa(owner.user)).access_token);
    const aal1 = as((await signIn(owner.user)).session.access_token);

    const outsiders: [string, SupabaseClient, string][] = [
      ['해제된 브라우저', phone, 'DEVICE_NOT_ALLOWED'], ['해제된 Mac', lost.client, 'DEVICE_NOT_ALLOWED'],
      ['로그아웃한 브라우저', signedOutClient, 'DEVICE_NOT_ALLOWED'], ['등록하지 않은 세션', unregistered, 'DEVICE_NOT_ALLOWED'],
      ['aal1', aal1, 'DEVICE_NOT_ALLOWED'], ['지정되지 않은 Mac', spare.client, 'DEVICE_NOT_ALLOWED'],
      ['다른 사용자의 브라우저', stranger, 'PROJECT_NOT_FOUND'], ['다른 사용자의 Mac', other.mac.client, 'DEVICE_NOT_ALLOWED'],
    ];
    for (const [name, client, removal] of outsiders) {
      // 같은 요청의 재전송, 새 접수, 자기 ID나 지정된 Mac의 ID를 적은 입력 조회까지 상태를 알리지 않고 거부한다.
      for (const [rpc, value] of [
        ['submit', body], ['submit', request()], ['resolve', resolve(body.stepId)], ['resolve', resolve(body.stepId, spare.id)],
        ['resolve', resolve(lostBody.stepId, lost.id)], ['lookup', lookupRequest(runId)],
      ] as const) expect(await refuse(rpc, value, client), `${name} ${rpc}`).toEqual(denied);
      expect(ok(await client.rpc('next_steps')), name).toEqual([]);
      expect((await client.rpc('delete_project_records', { p_project_id: project })).error?.message, name).toBe(removal);
    }
    // 해제된 Mac에는 새로 맡길 수 없다.
    expect(await refuse('submit', { ...lostBody, id: randomUUID(), inputVersion: 2 })).toEqual(denied);
    for (const [rpc, value] of [
      ['submit', body], ['resolve', resolve(body.stepId)], ['lookup', lookupRequest(runId)], ['next_steps', undefined], ['delete_project_records', { p_project_id: project }],
    ] as const) expect((await as(null).rpc(rpc, value)).error?.code, rpc).toBe('42501');

    // 새 테이블은 등록된 기기도 직접 읽거나 쓰지 못한다.
    expect(await sql(`select role || ' ' || c.oid::regclass from pg_class c, unnest(array['anon', 'authenticated', 'service_role']) role
      where (c.relnamespace in ('private'::regnamespace, 'pgmq'::regnamespace) or c.oid in ('public.windows'::regclass, 'public.tasks'::regclass,
          'public.steps'::regclass, 'public.step_inputs'::regclass, 'public.runs'::regclass, 'public.run_events'::regclass,
          'public.approvals'::regclass, 'public.result_summaries'::regclass))
        and c.relkind = 'r' and (has_any_column_privilege(role, c.oid, 'select,insert,update') or has_table_privilege(role, c.oid, 'delete,truncate'))`)).toBe('');
    for (const client of [browser, mac, phone, stranger]) {
      for (const table of ['windows', 'tasks', 'steps', 'step_inputs', 'runs', 'run_events', 'approvals', 'result_summaries']) {
        expect((await client.from(table).select('*')).error?.code, table).toBe('42501');
        expect((await client.from(table).delete().neq('created_at', '2000-01-01')).error?.code, table).toBe('42501');
      }
      for (const [schema, table] of [['private', 'requests'], ['private', 'audit_log'], ['pgmq', 'q_steps'], ['pgmq', 'a_steps']] as const) {
        expect((await client.schema(schema).from(table).select('*')).error?.code, table).toBe('PGRST106');
      }
    }
    // 거부된 요청은 아무것도 바꾸지 않았고, 지정된 Mac은 여전히 받는다.
    expect(await lookup(runId)).toMatchObject({ state: 'queued', seq: 1 });
    expect(ok(await mac.rpc('next_steps'))).toContain(body.stepId);
  });

  test('계정 권한이나 폴더를 빼면 재전송과 입력 조회도 거부한다', async () => {
    const id = await addProject(browser, macId, account);
    const body = request({ projectId: id });
    const { runId } = await submit(body);
    const check = async (allowed: boolean) => {
      if (!allowed) {
        expect(await refuse('submit', body)).toEqual(denied);
        expect(await refuse('resolve', resolve(body.stepId), mac)).toEqual(denied);
        return;
      }
      expect((await submit(body)).runId).toBe(runId);
      expect(ok(await mac.rpc('resolve', resolve(body.stepId)))).toHaveProperty('input');
    };
    await check(true);
    ok(await browser.from('project_accounts').update({ tools: ['read'] }).eq('project_id', id).select());
    await check(false);
    ok(await browser.from('project_accounts').delete().eq('project_id', id).select());
    await check(false);
    await add(browser, 'project_folders', { project_id: id, device_id: macId });
    ok(await browser.from('project_accounts').insert({ project_id: id, account_id: account, tools: ['edit'] }).select());
    await check(true);
    ok(await browser.from('project_folders').delete().eq('project_id', id).select());
    await check(false);
  });

  test('글을 찾는 검사는 새 테이블과 큐, 다른 스키마의 글도 찾아낸다', async () => {
    const text = `control${randomUUID().replaceAll('-', '')}`;
    expect(await root(find(text))).toBe('');
    expect(await root(`begin; create table private.b03_new (a jsonb, b bytea, c text[]);
      insert into private.b03_new values (jsonb_build_object('x', '${text}'), '${text}', array['${text}']);
      insert into pgmq.q_steps (vt, message) values (now(), jsonb_build_object('x', '${text}'));
      insert into pgmq.a_steps (msg_id, read_ct, enqueued_at, vt, message) values (0, 0, now(), now(), jsonb_build_object('x', '${text}'));
      ${find(text)}; rollback;`)).toBe('pgmq.a_steps.message pgmq.q_steps.message private.b03_new.a private.b03_new.b private.b03_new.c');

    // 작업 기록 밖에서 로그인한 사용자가 스스로 글을 적을 수 있는 곳. 앱은 여기에 업무 내용을 넣지 않는다.
    expect((await owner.auth.updateUser({ data: { note: text } })).error).toBeNull();
    expect((await owner.auth.mfa.enroll({ factorType: 'totp', friendlyName: text })).error).toBeNull();
    await add(browser, 'projects', { name: text });
    expect(await root(find(text))).toBe('auth.mfa_factors.friendly_name auth.users.raw_user_meta_data public.projects.name');
  });

  test('대화·변경분·첨부·로그 원문은 어떤 요청으로 보내도 서버 어디에도 남지 않는다', async () => {
    const marks = ['chat', 'diff', 'file', 'log'].map((name) => `${name}${randomUUID().replaceAll('-', '')}`);
    const [chat, diff, file, log] = marks;
    const originals = [
      `사용자: 고쳐 줘 ${chat}\n도우미: 고쳤습니다.`,
      `diff --git a/src/window.ts b/src/window.ts\n+const ${diff} = 1;`,
      `data:text/plain;base64,${Buffer.from('첨부').toString('base64')} ${file}`,
      `Error: ${log}\n    at open (${'/Users'}/someone/iaser/src/window.ts:12:3)`,
    ];

    // 브라우저와 Mac이 실제로 받는 알림을 모은다. 첫 구독은 실패하거나 중계가 늦을 수 있어 받을 때까지 다시 한다.
    const events: { device: string; event: string; payload: Record<string, unknown> }[] = [];
    const received = (event: string) =>
      Math.min(...[owner.browserId, macId].map((device) => events.filter((item) => item.event === event && item.device === device).length));
    const subscribe = async (client: SupabaseClient, device: string) => {
      await client.realtime.setAuth();
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const channel = client.channel(`device:${device}`, { config: { private: true } });
        const status = await new Promise<string>((done) => {
          channel.on('broadcast', { event: '*' }, ({ event, payload }) => events.push({ device, event, payload })).subscribe((value) => done(value));
        });
        if (status === 'SUBSCRIBED') return channel;
        await client.removeChannel(channel);
        await sleep(1_000);
      }
      throw new Error('구독하지 못했다');
    };
    const [channel] = await Promise.all([subscribe(browser, owner.browserId), subscribe(mac, macId)]);
    await expect.poll(async () => {
      await sql(`select private.notify_devices('${userId}', 'ready')`);
      return received('ready');
    }, { timeout: 30_000, interval: 1_000 }).toBeGreaterThan(0);

    const bucket = `b03-${randomUUID()}`;
    ok(await admin.storage.createBucket(bucket, { public: false }));
    // B02는 버킷이 하나도 없는 상태에서 시작한다.
    onTestFinished(async () => {
      await admin.storage.from(bucket).remove(['control.txt']);
      ok(await admin.storage.deleteBucket(bucket));
    });
    const stored = `control${randomUUID()}`;
    ok(await admin.storage.from(bucket).upload('control.txt', stored));

    const post = async (path: string, body: string, type = 'application/json', token = owner.session.access_token) => {
      const response = await fetch(`${api}${path}`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': type }, body });
      return { status: response.status, text: await response.text() };
    };
    const call = (op: string, body: string, client: string) =>
      post(`/rest/v1/rpc/${op}`, body, undefined, client);
    const macToken = owner.mac.credentials[0]!;
    const { runId } = await submit(request());
    for (const [index, original] of originals.entries()) {
      const samples: [Record<string, unknown>, string][] = [
        [request(), owner.session.access_token], [resolve(randomUUID()), macToken], [lookupRequest(runId), owner.session.access_token],
      ];
      for (const [sample, token] of samples) {
        const { op } = sample as { op: string };
        const bodies = [
          // 지시문은 사용자가 적는 글이라 뺀다. 나머지 필드에는 어디에 넣어도 거부한다.
          ...Object.keys(sample).filter((field) => field !== 'instruction').map((field) => ({ ...sample, [field]: original })),
          { ...sample, diff: original }, { ...sample, [original]: 1 }, { ...sample, op: { text: original } }, [{ ...sample, note: original }],
        ].map((body) => JSON.stringify(body));
        if (op === 'submit') {
          bodies.push(...[{ text: original }, [original], `${original}\u0000`].map((instruction) => JSON.stringify({ ...sample, instruction })));
        }
        for (const [n, body] of bodies.entries()) {
          const { status, text } = await call(op, body, token);
          const response = JSON.parse(text) as { code: string };
          expect([status, response.code], `${op} ${n}`).toEqual([200, 'INVALID_REQUEST']);
          expect(isRejection(response), `${op} ${n} 형식`).toBe(true);
          expect(text.includes(marks[index]!), `${op} ${n} 응답`).toBe(false);
        }
      }

      const body = JSON.stringify({ ...request(), instruction: original });
      const refused = await Promise.all([
        ...[[original], original].map((value) => post('/rest/v1/rpc/submit', JSON.stringify(value))),
        post('/rest/v1/rpc/submit', body.replace('"instruction":"', '"instruction":"\\ud800')),
        // JSON이 아닌 본문. columns를 붙이면 PostgREST가 본문을 확인하지 않고 DB에 넘긴다.
        post('/rest/v1/rpc/submit', body.slice(0, -2)), post('/rest/v1/rpc/submit?columns=id', body.slice(0, -2)),
        post('/rest/v1/rpc/submit?columns=id', body.replaceAll('\\n', '\n').replace('"instruction":"', '"instruction":"\n')),
        ...['text/plain', 'text/csv', 'application/xml', 'application/octet-stream'].map((type) => post('/rest/v1/rpc/submit', body, type)),
        post('/rest/v1/rpc/submit', new URLSearchParams({ instruction: original }).toString(), 'application/x-www-form-urlencoded'),
        // 다른 테이블과 함수의 형식이 정해진 자리.
        ...['windows', 'tasks', 'steps', 'step_inputs', 'runs', 'run_events', 'approvals', 'result_summaries'].map((table) =>
          post(`/rest/v1/${table}`, JSON.stringify({ [table === 'step_inputs' ? 'instruction' : 'id']: original }))),
        post('/rest/v1/projects', JSON.stringify({ name: original })),
        post('/rest/v1/accounts', JSON.stringify({ device_id: macId, provider: original, alias: '별칭' })),
        post('/rest/v1/project_folders', JSON.stringify({ project_id: original, device_id: macId })),
        post('/rest/v1/project_accounts', JSON.stringify({ project_id: project, account_id: account, tools: [original] })),
        post('/rest/v1/rpc/revoke_device', JSON.stringify({ p_device_id: original })),
        post('/rest/v1/rpc/delete_project_records', JSON.stringify({ p_project_id: original })),
        post('/functions/v1/start-pairing', JSON.stringify({ runner_version: original })),
        post(`/storage/v1/object/${bucket}/attachment.txt`, original, 'text/plain'),
      ]);
      expect(refused.flatMap(({ status, text }, n) => (status >= 400 || text.includes('INVALID_REQUEST') ? [] : [n]))).toEqual([]);
      await post('/realtime/v1/api/broadcast', JSON.stringify({ messages: [{ topic: `device:${macId}`, event: 'forged', payload: { original }, private: true }] }));
      await channel.send({ type: 'broadcast', event: 'forged', payload: { original } });
    }

    // 정상 지시문은 정해진 열에만 있고 응답은 지정된 Mac의 입력 조회에만 실린다.
    const before = received('tasks_changed');
    const normal = `normal${randomUUID().replaceAll('-', '')}`;
    const accepted = request({ instruction: `${normal} 문제를 고쳐 줘` });
    const run = await submit(accepted);
    expect(JSON.stringify([run, await lookup(run.runId), await lookup(run.runId, mac)])).not.toContain(normal);
    expect(JSON.stringify(ok(await mac.rpc('resolve', resolve(accepted.stepId))))).toContain(normal);
    expect(await root(find(normal))).toBe('public.step_inputs.instruction');
    await expect.poll(() => received('tasks_changed'), { timeout: 15_000 }).toBeGreaterThan(before);
    await sleep(1_000);
    // Realtime이 붙이는 메시지 ID 말고는 아무 내용도 싣지 않는다.
    expect([...new Set(events.flatMap(({ event, payload }) => [event, ...Object.keys(payload)]))].filter((name) => !['ready', 'tasks_changed', 'id'].includes(name))).toEqual([]);
    expect([...marks, normal].filter((mark) => JSON.stringify(events).includes(mark))).toEqual([]);

    for (const mark of marks) expect(await root(find(mark))).toBe('');
    const files = await exec('docker', ['exec', 'supabase_storage_iaser', 'sh', '-c', `grep -rlE '${[stored, ...marks].join('|')}' /mnt | wc -l`]);
    expect(files.stdout.trim(), '대조 파일만 찾는다').toBe('1');
    expect(await logsWith([...marks, normal])).toEqual([]);
  }, 180_000);

  test('느린 문장의 실행 계획이 로그에 남아도 요청 본문은 실리지 않는다', async () => {
    onTestFinished(() => setApiRole('reset auto_explain.log_min_duration'));
    await setApiRole('set auto_explain.log_min_duration = 0');
    const text = `normal${randomUUID().replaceAll('-', '')}`;
    await submit(request({ instruction: text }));
    expect(await logsWith([text])).toEqual([]);
    // 이 접수의 계획이 실제로 남았는지 본다.
    const logs = (await containerLogs()).find(({ name }) => name === 'supabase_db_iaser')!.text;
    expect(/Query Text:[^]*"submit"/.test(logs)).toBe(true);
  }, 90_000);

  test('비밀값은 응답, DB, 서비스 로그 어디에도 남지 않는다', async () => {
    for (const [index, value] of [...SECRETS, EDGES[0]!].entries()) {
      const response = ok(await browser.rpc('submit', request({ instruction: `이 값을 써 줘 ${value}` })));
      expect(response, String(index)).toEqual({ id: expect.any(String), code: 'INVALID_REQUEST' });
      await submit(request({ instruction: removeSecrets(`이 값을 써 줘 ${value}`) }));
    }
    // 비밀값을 참조나 ID 자리에 넣어도 같다.
    for (const field of ['id', 'taskId', 'scopeRef', 'baseVersion', 'checkSetRef', 'provider', 'deadline']) {
      const response = ok(await browser.rpc('submit', { ...request(), [field]: SECRETS[0] }));
      expect(response, field).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(JSON.stringify(response).includes(fill(10)), field).toBe(false);
    }
    expect(await root(find(fill(10)))).toBe('');
    // 가짜 값뿐 아니라 시험 사용자의 실제 토큰·비밀번호·인증 앱 비밀값과 서버 관리자 키도 로그에 없어야 한다.
    expect(await logsWith([fill(10), secret, ...owner.credentials])).toEqual([]);
  });

  test('같은 접수, 수정과 수정, 접수와 삭제가 겹쳐도 활성 시도는 하나이고 순번에 빈틈이 없다', async () => {
    const body = request();
    // 절반은 같은 요청의 재전송, 절반은 요청 ID만 다른 같은 지시다.
    const same = await Promise.all(Array.from({ length: 8 }, (_, n) => submit(n % 2 ? body : { ...body, id: randomUUID() })));
    expect(new Set(same.map(({ runId, attempt, seq, state }) => `${runId} ${attempt} ${seq} ${state}`)).size).toBe(1);

    const edits = await Promise.all(Array.from({ length: 6 }, (_, n) =>
      browser.rpc('submit', { ...body, id: randomUUID(), inputVersion: 2, instruction: `수정 ${n}` })));
    expect(edits.map((edit) => (ok(edit) as { code?: string }).code ?? 'OK').sort()).toEqual(['ID_CONFLICT', 'ID_CONFLICT', 'ID_CONFLICT', 'ID_CONFLICT', 'ID_CONFLICT', 'OK']);
    expect(await sql(`select string_agg(input_version || ' ' || state, ',' order by input_version) from public.runs where step_id = '${body.stepId}'`)).toBe('1 superseded,2 queued');
    const claims = await Promise.all(Array.from({ length: 4 }, () => mac.rpc('next_steps')));
    expect(claims.flatMap((result) => ok(result) as string[]).filter((id) => id === body.stepId)).toHaveLength(1);

    const id = await addProject(browser, macId, account);
    for (let round = 0; round < 6; round += 1) {
      const next = request({ projectId: id });
      const [, removed] = await Promise.all([submit(next), browser.rpc('delete_project_records', { p_project_id: id })]);
      expect(removed.error).toBeNull();
      // 통째로 남거나 통째로 지워진다. 남으면 작업, 입력, 시도, 기록, 감사, 큐가 하나씩이다.
      expect(['0', '6']).toContain(await left(next));
      // 이미 접수된 요청의 재전송이 삭제와 겹치면 어느 쪽이 먼저든 되살아나지 않는다.
      const again = request({ projectId: id });
      await submit(again);
      const [, erased] = await Promise.all([browser.rpc('submit', again), browser.rpc('delete_project_records', { p_project_id: id })]);
      expect(erased.error).toBeNull();
      // 삭제가 먼저면 거부한 감사 기록은 남는다.
      expect(await sql(`select count(*) from public.windows where id = '${again.windowId}'`)).toBe('0');
    }
    expect(await broken()).toBe('');
  });

  test('큐 받기와 기록 삭제가 겹쳐도 교착하지 않는다', async () => {
    const id = await addProject(browser, macId, account);
    const fillQueue = async () => {
      const bodies = Array.from({ length: 20 }, () => request({ projectId: id }));
      for (const body of bodies) await submit(body);
      return bodies;
    };
    const race = async () => {
      const results = await Promise.all([
        browser.rpc('delete_project_records', { p_project_id: id }), ...Array.from({ length: 3 }, () => mac.rpc('next_steps')),
      ]);
      expect(results.map(({ error }) => error?.code ?? 'OK')).toEqual(['OK', 'OK', 'OK', 'OK']);
    };
    // 삭제는 접수한 순서로 잠근다. 행의 물리적 순서를 뒤집고 가운데 행을 잠시 붙잡아, 두 함수가 양쪽에서 잠그며 만나게 한다.
    const bodies = await fillQueue();
    const list = bodies.map(({ stepId }) => `'${stepId}'`).join();
    await sql(`do $$ declare v record; begin
      for v in select q.msg_id, q.message ->> 'stepId' as step_id from pgmq.q_steps q where q.message ->> 'stepId' in (${list}) order by q.msg_id desc loop
        update pgmq.q_steps set vt = vt where msg_id = v.msg_id;
        update public.runs set seq = seq where step_id = v.step_id::uuid;
        update public.step_inputs set mode = mode where step_id = v.step_id::uuid;
      end loop; end $$`);
    const middle = bodies[10]!.stepId;
    const holding = sql(`begin; select 1 from pgmq.q_steps where message ->> 'stepId' = '${middle}' for update; select pg_sleep(1.5), '${middle}'; commit;`);
    await expect.poll(() => sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${middle}%'`), { timeout: 1_200, interval: 50 }).toBe('1');
    await race();
    await holding;
    for (let round = 0; round < 8; round += 1) {
      await fillQueue();
      await race();
    }
    expect(await sql(`select count(*) from public.windows where project_id = '${id}'`)).toBe('0');
    expect(await broken()).toBe('');
  });

  test('잠금을 기다리는 동안 해제되거나 만료된 것을 다시 확인한다', async () => {
    const phone = as((await signInMfa(owner.user)).access_token);
    const phoneId = await registerBrowser(phone, '기다리다 해제될 브라우저');
    const id = await addProject(browser, macId, account);
    const kept = request({ projectId: id });
    await submit(kept);
    const revoking = await holdLock(`update public.devices set revoked_at = now() where id = '${phoneId}'`);
    const [late, removal] = await Promise.all([refuse('submit', request(), phone), phone.rpc('delete_project_records', { p_project_id: id })]);
    await revoking.done;
    expect(late).toEqual(denied);
    expect(removal.error?.message).toBe('DEVICE_NOT_ALLOWED');
    expect(await left(kept)).toBe('6');

    // 만료와 새 버전 접수가 겹치면 접수된 작업은 남고, 먼저 만료됐으면 새 버전을 받지 않는다.
    const failed = Array.from({ length: 4 }, () => request({ projectId: id }));
    for (const body of failed) await move((await submit(body)).runId, 'failed');
    await sql(`update public.runs set ended_at = now() - interval '91 days' where project_id = '${id}' and state = 'failed'`);
    const busy = await holdLock('select 1');
    const results = await Promise.all([
      ...failed.slice(0, 2).map((body) => browser.rpc('submit', { ...body, id: randomUUID(), inputVersion: 2 })),
      sql('select private.expire_records()'),
      ...failed.slice(2).map((body) => sleep(300).then(() => browser.rpc('submit', { ...body, id: randomUUID(), inputVersion: 2 }))),
    ]);
    await busy.done;
    for (const [index, result] of results.filter((value) => typeof value !== 'string').entries()) {
      const { code } = ok(result) as { code?: string };
      expect([undefined, 'ALREADY_FINISHED']).toContain(code);
      expect(await sql(`select count(*) from public.tasks where id = '${failed[index]!.taskId}'`)).toBe(code ? '0' : '1');
    }
    expect(await broken()).toBe('');
  });

  test('접수와 겹친 계정·프로젝트 삭제, 기다리다 지난 기한도 규격 코드로 거부한다', async () => {
    for (const table of ['accounts', 'projects']) {
      const accountId = await addAccount(browser, macId);
      const body = request({ accountId, projectId: await addProject(browser, macId, accountId) });
      const target = table === 'accounts' ? body.accountId : body.projectId;
      // 삭제하고 아직 커밋하지 않은 동안 접수를 보낸다.
      const removing = sql(`begin; delete from public.${table} where id = '${target}'; select pg_sleep(1.5), '${target}'; commit;`);
      await expect.poll(() => sql(`select count(*) from pg_stat_activity where wait_event = 'PgSleep' and query like '%${target}%'`), { timeout: 1_200, interval: 50 }).toBe('1');
      expect(await refuse('submit', body), table).toEqual(denied);
      await removing;
      // 거부한 감사 기록 말고는 만들지 않는다.
      expect(await sql(`select count(*) from public.windows where id = '${body.windowId}'`)).toBe('0');
    }
    const busy = await holdLock('select 1');
    const expiring = request({ deadline: new Date(Date.now() + 700).toISOString() });
    expect((await refuse('submit', expiring)).code).toBe('INVALID_REQUEST');
    await busy.done;
  });

  test('보관 기간은 마지막 시도가 끝난 시각부터 세고, 도달한 순간 그 프로젝트의 기록만 지운다', async () => {
    // 실제 시각에 도는 예약 작업과 겹치지 않게 먼 미래에 끝난 것으로 둔다.
    const end = `timestamptz '2099-01-01T00:00:00Z'`;
    const expire = (days: number, before = '0') => sql(`select private.expire_records(${end} + interval '${days} days' - interval '${before} microseconds')`);
    const finish = async (body: Submit, client = browser) => {
      const first = await submit(body, client);
      const second = await submit({ ...body, id: randomUUID(), inputVersion: 2 }, client);
      await move(second.runId, 'succeeded');
      await sql(`update public.runs set ended_at = ${end} - interval '10 days' where id = '${first.runId}';
        update public.runs set ended_at = ${end} where id = '${second.runId}'`);
    };
    const kept = async (body: Submit) => (await left(body)) !== '0';

    const records = new Map<number, Submit>();
    for (const days of [30, 90, 365]) {
      const id = await addProject(browser, macId, account);
      if (days === 90) expect(ok(await browser.from('projects').select('retention_days').eq('id', id))).toEqual([{ retention_days: 90 }]);
      else ok(await browser.from('projects').update({ retention_days: days }).eq('id', id).select());
      const body = request({ projectId: id });
      await finish(body);
      records.set(days, body);
    }
    const [short, normal, long] = [records.get(30)!, records.get(90)!, records.get(365)!];
    // 이전 버전은 끝났지만 새 버전이 기다리는 작업. 거부된 요청의 감사 기록은 작업 없이 그 시각부터 센다.
    const waiting = request({ projectId: short.projectId });
    await submit(waiting);
    await submit({ ...waiting, id: randomUUID(), inputVersion: 2 });
    const rejected = request({ projectId: short.projectId, mode: 'write', provider: 'codex', inputVersion: 5 });
    expect((await refuse('submit', rejected)).code).toBe('STALE_INPUT');
    await sql(`update private.audit_log set created_at = ${end} where target_id = '${rejected.stepId}'`);
    const strangers = requestOf(other);
    await finish(strangers, stranger);

    await expire(30, '1');
    expect(await Promise.all([short, rejected, normal, long].map(kept))).toEqual([true, true, true, true]);
    await expire(30);
    expect(await Promise.all([short, rejected, normal, long, waiting, strangers].map(kept))).toEqual([false, false, true, true, true, true]);
    await expire(90, '1');
    expect(await kept(normal)).toBe(true);
    await expire(90);
    expect(await Promise.all([normal, long, waiting, strangers].map(kept))).toEqual([false, true, true, false]);
    await expire(365, '1');
    expect(await kept(long)).toBe(true);
    await expire(365);
    expect(await Promise.all([long, waiting].map(kept))).toEqual([false, true]);

    // 예약 작업에 적힌 명령을 그대로 실행한다.
    const [before, after] = [request(), request()];
    for (const [body, days] of [[before, 89], [after, 91]] as const) {
      const { runId } = await submit({ ...body, projectId: normal.projectId });
      await move(runId, 'failed');
      await sql(`update public.runs set ended_at = now() - interval '${days} days' where id = '${runId}'`);
    }
    await sql(await sql(`select command from cron.job where jobname = 'records-expiry'`));
    expect(await Promise.all([before, after].map(kept))).toEqual([true, false]);
    expect(await refuse('submit', { ...after, projectId: normal.projectId })).toEqual(finished);
    expect(await broken()).toBe('');
  });

  test('삭제한 기록은 어떤 요청으로도 다시 볼 수 없고 다른 프로젝트와 사용자의 기록은 남는다', async () => {
    const [target, neighbor] = [await addProject(browser, macId, account), await addProject(browser, macId, account)];
    const soon = new Date(Date.now() + 5_000);
    const [body, lasting] = [request({ projectId: target, deadline: soon.toISOString() }), request({ projectId: target })];
    const [edited, past] = [request({ projectId: target }), request({ projectId: target })];
    const [beside, strangers] = [request({ projectId: neighbor }), requestOf(other)];
    const { runId } = await submit(body);
    await submit(lasting);
    // 새 버전의 기한이 더 이르면 이전 버전의 기한까지 남긴다.
    await submit(edited);
    await submit({ ...edited, id: randomUUID(), inputVersion: 2, deadline: soon.toISOString() });
    await submit(past);
    await sql(`update public.step_inputs set deadline = now() - interval '1 second' where step_id = '${past.stepId}'`);
    await submit(beside);
    await submit(strangers, stranger);
    const remove = () => browser.rpc('delete_project_records', { p_project_id: target });
    for (const state of ['dispatching', 'running', 'reconciling', 'cancel_pending']) {
      await move(runId, state);
      expect((await remove()).error?.message, state).toBe('TASK_RUNNING');
    }
    expect(await left(lasting)).toBe('6');
    await move(runId, 'waiting');
    expect((await remove()).error).toBeNull();

    expect([await left(body), await left(lasting)]).toEqual(['0', '0']);
    expect(await sql(`select count(*) from private.requests where id in ('${body.id}', '${lasting.id}')`)).toBe('0');
    for (const client of [browser, mac]) expect(await refuse('lookup', lookupRequest(runId), client)).toEqual(denied);
    for (const { stepId } of [body, lasting]) expect(await refuse('resolve', resolve(stepId), mac)).toEqual(denied);
    // 큐에서 다시 나오지 않는다. 다른 프로젝트의 단계는 그대로 나온다.
    const steps = ok(await mac.rpc('next_steps')) as string[];
    expect(steps).toContain(beside.stepId);
    expect(steps).not.toContain(lasting.stepId);
    expect([await left(beside), await left(strangers)]).toEqual(['6', '6']);

    // 기한이 남은 단계의 ID와 가장 늦은 기한만 남는다.
    const remembered = () => sql(`select string_agg(step_id::text, ' ' order by step_id) from private.deleted_steps
      where step_id in ('${[body, lasting, edited, past, beside].map(({ stepId }) => stepId).join("', '")}')`);
    const ids = (...bodies: Submit[]) => bodies.map(({ stepId }) => stepId).sort().join(' ');
    expect(await sql(`select string_agg(attname, ' ' order by attnum) from pg_attribute
      where attrelid = 'private.deleted_steps'::regclass and attnum > 0 and not attisdropped`)).toBe('user_id step_id deadline');
    expect(await remembered()).toBe(ids(body, lasting, edited));
    expect(await sql(`select deadline = '${edited.deadline}' from private.deleted_steps where step_id = '${edited.stepId}'`)).toBe('t');

    // 같은 요청이든, 요청 ID·기한·버전·프로젝트를 바꾸든 지운 작업을 되살리지 못한다.
    const later = new Date(Date.now() + 7_200_000).toISOString();
    for (const change of [{}, { id: randomUUID() }, { id: randomUUID(), deadline: later }, { inputVersion: 2 }, { projectId: neighbor }, { taskId: randomUUID(), windowId: randomUUID() }]) {
      expect(await refuse('submit', { ...lasting, ...change }), Object.keys(change).join()).toEqual(finished);
    }
    expect(await left({ ...lasting, stepId: randomUUID() })).toBe('0');
    // 새 단계는 지운 작업과 같은 창·작업 ID로도 받는다.
    expect((await submit({ ...lasting, id: randomUUID(), stepId: randomUUID() })).seq).toBe(1);
    // 다른 사용자에게는 지운 단계의 ID가 처음 쓰는 ID와 같다.
    expect(await submit(requestOf(other, { stepId: lasting.stepId }), stranger)).toMatchObject({ attempt: 1, seq: 1, state: 'queued' });
    expect(await refuse('submit', lasting)).toEqual(finished);

    // 기한이 지나면 예약 작업이 지우고, 원래 요청은 기한 검사가 막는다.
    await sleep(Math.max(0, soon.getTime() - Date.now()) + 200);
    expect((await refuse('submit', body)).code).toBe('ALREADY_FINISHED');
    await sql('select private.expire_records()');
    expect(await remembered()).toBe(ids(lasting, edited));
    expect((await refuse('submit', body)).code).toBe('INVALID_REQUEST');
    expect(await sql(`select count(*) from public.tasks where id = '${body.taskId}'`)).toBe('0');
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
    expect(await sql(`select count(*) > 0 from private.deleted_steps where user_id = '${userId}'`)).toBe('t');
    // 기록이 남아 있어도 사용자 삭제는 막히지 않고 큐까지 비운다.
    expect((await admin.auth.admin.deleteUser(userId)).error).toBeNull();
    expect(await sql(`select (select count(*) from public.windows where user_id = '${userId}') + (select count(*) from private.deleted_steps where user_id = '${userId}')
      + (select count(*) from pgmq.q_steps q where not exists (select 1 from public.steps s where s.id::text = q.message ->> 'stepId'))`)).toBe('0');
  });
});

/**
 * 시험의 검출력. 임시 DB의 핵심 방어를 하나씩 깬 뒤 이 파일의 시험을 따로 돌려, 그 방어를 맡은 시험이 실패하는지 본다.
 * 정의는 매번 되돌린다. [깬 방어, 실패해야 하는 시험, 함수, 지울 글, 대신 넣을 글]
 */
const MUTANTS: [string, string, string, string, string][] = [
  ['지시는 브라우저만', '권한이 없는 요청과', 'submit', `current_device_id('browser')`, 'current_device_id()'],
  ['접수의 잠금', '같은 접수, 수정과 수정', 'submit', 'perform private.lock_user();', ''],
  ['잠금 뒤의 권한 확인', '잠금을 기다리는 동안', 'submit', 'perform private.lock_user();', ''],
  ['삭제의 잠금', '잠금을 기다리는 동안', 'delete_project_records', 'perform private.lock_user();', ''],
  ['살아 있는 기기 확인', '등록이 끝났거나', 'current_device_id', 'and private.is_live(d.id)', ''],
  ['지정된 Mac의 입력 조회', '등록이 끝났거나', 'resolve', 'or i.device_id is distinct from v_device_id', ''],
  ['지정된 Mac의 상태 조회', '등록이 끝났거나', 'lookup', `and (i.device_id = v_device_id or private.current_device_id('browser') is not null)`, ''],
  ['사용자별 상태 조회', '등록이 끝났거나', 'lookup', 'and r.user_id = auth.uid()', ''],
  ['지정된 Mac의 큐', '등록이 끝났거나', 'next_steps', `i.device_id = (select private.current_device_id('mac')) and`, ''],
  ['삭제할 프로젝트의 소유자', '등록이 끝났거나', 'delete_project_records', 'and p.user_id = auth.uid()', ''],
  ['접수의 계정·폴더 권한', '계정 권한이나 폴더를', 'accept_submit', `not private.can_run(p."projectId", p."accountId", p."deviceId", p.mode)`, 'false'],
  ['입력 조회의 계정·폴더 권한', '계정 권한이나 폴더를', 'resolve', 'or not private.can_run(v_run.project_id, i.account_id, i.device_id, i.mode)', ''],
  ['내용이 다른 재전송', '접수한 지시를', 'accept_submit', 'and i.instruction = p.instruction', ''],
  ['허용하지 않은 필드', '대화·변경분·첨부·로그', 'request_error', '<> (select count(*)', '< (select count(*)'],
  ['변환 오류 붙잡기', '대화·변경분·첨부·로그', 'request_error', 'when data_exception or check_violation', 'when division_by_zero'],
  ['서버의 비밀값 거부', '비밀값은 응답, DB', 'has_secret', 'AS $function$', 'AS $function$ select false union all '],
  ['큐에는 단계 ID만', '대화·변경분·첨부·로그', 'record_event', `jsonb_build_object('stepId', v_run.step_id)`,
    `jsonb_build_object('stepId', v_run.step_id, 'text', (select i.instruction from public.step_inputs i where i.step_id = v_run.step_id limit 1))`],
  ['알림에는 내용 없음', '대화·변경분·첨부·로그', 'notify_devices', `'{}'::jsonb`, `'{"text": "원문"}'::jsonb`],
  ['로그에 본문 남기지 않기', '대화·변경분·첨부·로그', 'submit', 'v_device_id := private', `raise log '%', $1; v_device_id := private`],
  ['만료 경계', '보관 기간은 마지막', 'expire_records', '<= p_now', '< p_now'],
  ['마지막 시도부터 세기', '보관 기간은 마지막', 'expire_records', 'max(r.ended_at)', 'min(r.ended_at)'],
  ['프로젝트별 기간', '보관 기간은 마지막', 'expire_records', 'p.retention_days', '30'],
  ['실행 중 삭제 거부', '삭제한 기록은', 'delete_project_records', `r.state in (`, `r.state in ('none') and r.state in (`],
  ['삭제 범위', '삭제한 기록은', 'delete_project_records', 'where w.project_id = p_project_id', 'where w.user_id = auth.uid()'],
  ['지운 단계의 큐 비우기', '삭제한 기록은', 'forget_step', `q.message ->> 'stepId' = old.id::text`, 'false'],
  ['지운 단계 적기', '삭제한 기록은', 'forget_step', '> clock_timestamp()', 'is null'],
  ['지운 단계의 가장 늦은 기한', '삭제한 기록은', 'forget_step', 'select old.user_id, old.id, max(i.deadline)', 'select old.user_id, old.id, min(i.deadline)'],
  ['지운 단계의 접수 거부', '삭제한 기록은', 'accept_submit', 'd.user_id = auth.uid() and d.step_id', 'false and d.step_id'],
  ['다른 사용자의 지운 단계 숨기기', '삭제한 기록은', 'accept_submit', 'd.user_id = auth.uid() and d.step_id', 'd.step_id'],
  ['지난 기한의 정리', '삭제한 기록은', 'expire_records', 'd.deadline <= p_now', 'false'],
  ['삭제 중인 계정·프로젝트 기다리기', '접수와 겹친', 'accept_submit', 'for key share', ''],
  ['잠금 뒤의 기한 확인', '접수와 겹친', 'accept_submit', '<= clock_timestamp()', '<= now()'],
  // 고치기 전의 문장을 먼저 실행한다.
  ['큐 받기의 잠금 순서', '큐 받기와 기록 삭제', 'next_steps', 'AS $function$', `AS $function$
    update pgmq.q_steps q set vt = q.vt
      from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where r.step_id = (q.message ->> 'stepId')::uuid and r.state = 'queued' and i.device_id = (select private.current_device_id('mac'))
        and q.vt <= clock_timestamp();`],
  ['afterSeq', '요청 필드와 상태가', 'lookup', `and e.seq > p."afterSeq"`, ''],
];

describe.skipIf(!ready || process.env.B03_MUTANT)('방어를 깨면 시험이 실패한다', () => {
  /** 깨진 DB에서 시험을 따로 돌리고, 맡은 시험만 실패했는지 본 뒤 되돌린다. */
  const expectCaught = async (name: string, title: string, damage: () => Promise<unknown>, restore: () => Promise<unknown>) => {
    const report = join(tmpdir(), `b03-${randomUUID()}.json`);
    try {
      await damage();
      await exec('pnpm', ['exec', 'vitest', 'run', 'tests/B03.test.ts', '-t', title, '--reporter=json', `--outputFile=${report}`], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, B03_MUTANT: '1' },
      }).catch(() => undefined);
      const { testResults } = JSON.parse(await readFile(report, 'utf8')) as {
        testResults: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
      };
      const failed = testResults.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => status === 'failed');
      expect(failed.map((result) => result.title), name).toEqual([expect.stringContaining(title)]);
      // 맡은 확인에서 실패했는지 CI 기록에서 볼 수 있게 첫 줄과 위치를 남긴다.
      const lines = failed[0]!.failureMessages[0]!.split('\n');
      console.info(`${name}: ${lines[0]!.slice(0, 200)} ${lines.findLast((line) => line.includes('B03.test.ts'))?.match(/:\d+:\d+/)?.[0]}`);
    } finally {
      await restore();
      await rm(report, { force: true });
    }
  };

  test.each(MUTANTS)('%s', async (name, title, target, from, to) => {
    const original = await sql(`select pg_get_functiondef(p.oid) from pg_proc p
      where p.proname = '${target}' and p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)`);
    expect(original.includes(from), `${target}에 깰 곳이 있다`).toBe(true);
    await expectCaught(name, title, () => sql(original.replaceAll(from, () => to)), () => sql(original));
  }, 120_000);

  test.each([
    ['API 오류를 DB 로그에 적지 않기', '대화·변경분·첨부·로그', 'log_min_messages', `'log'`],
    ['실행 계획에 매개변수 싣지 않기', '느린 문장의 실행 계획', 'auto_explain.log_parameter_max_length', '0'],
  ])('%s', async (name, title, setting, value) => {
    await expectCaught(name, title, () => setApiRole(`reset ${setting}`), () => setApiRole(`set ${setting} = ${value}`));
  }, 180_000);

  test('요청 연산의 제약', async () => {
    const definition = await sql(`select pg_get_constraintdef(oid) from pg_constraint where conname = 'requests_op_check'`);
    await expectCaught('요청 연산의 제약', '자유롭게 쓸 수 있는', () => sql('alter table private.requests drop constraint requests_op_check'),
      () => sql(`alter table private.requests add constraint requests_op_check ${definition}`));
  }, 120_000);
});
