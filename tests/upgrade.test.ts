import { randomUUID } from 'node:crypto';
import { afterAll, expect, test } from 'vitest';
import { add, approve, as, claim, closeClients, createUser, exec, ok, ready, registerBrowser, signInMfa, sql, startPairing } from './supabase.ts';

// 임시 검사. B04까지 적용한 DB에 기록을 만든 뒤 C01 마이그레이션을 적용한다. 증거를 남긴 다음 지운다.
afterAll(closeClients);

const TABLES = ['public.devices', 'public.projects', 'public.accounts', 'public.project_folders', 'public.project_accounts', 'public.windows', 'public.tasks',
  'public.steps', 'public.step_inputs', 'public.runs', 'public.run_events', 'public.approvals', 'private.requests', 'private.audit_log', 'pgmq.q_steps'];
const ADDED = `array['login_hint', 'status', 'checked_at', 'paused_at', 'released_at']`;
const snapshot = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) =>
  [table, await sql(`select count(*) || ' ' || md5(coalesce(string_agg(row::text, '|' order by row::text), '')) from (select to_jsonb(t) - ${table === 'public.accounts' ? ADDED : `'{}'::text[]`} as row from ${table} t) x`)])));

test.skipIf(!ready)('기록이 있는 DB에 C01 마이그레이션을 적용해도 행이 그대로이고 기존 계정은 확인 전이 된다', async () => {
  expect(await sql(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'accounts' and column_name = 'status'`)).toBe('0');
  const { user, session } = await createUser();
  const browser = as(session.access_token);
  await registerBrowser(browser, '브라우저');
  const pairing = await startPairing();
  const mac = as((await signInMfa(user)).access_token);
  ok(await approve(browser, pairing.code));
  const deviceId = ok(await claim(mac, pairing)) as string;
  const projectId = await add(browser, 'projects', { name: 'iaser' });
  await add(browser, 'project_folders', { project_id: projectId, device_id: deviceId });
  const accounts = await Promise.all(['가', '나'].map((alias) => add(browser, 'accounts', { device_id: deviceId, provider: 'codex', alias })));
  const accountId = accounts[0]!;
  await add(browser, 'project_accounts', { project_id: projectId, account_id: accountId, tools: ['read', 'edit'] });
  const call = async (client: typeof mac, op: string, body: object) => ok(await client.rpc(op, { v: 1, op, id: randomUUID(), ...body })) as { runId: string; state: string; code?: string; epoch: number };
  const submit = () => call(browser, 'submit', {
    projectId, accountId, deviceId, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode: 'write', location: 'mac',
    scopeRef: 'scope1', baseVersion: 'b1', checkSetRef: 'checks1', deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘',
  });
  const STATES = ['queued', 'claimed', 'waiting', 'running', 'succeeded', 'cancel_pending'];
  const runs = await Promise.all(STATES.map(submit));
  const at = (name: string) => runs[STATES.indexOf(name)]!.runId;
  await call(mac, 'claim', { runId: at('claimed'), deviceId });
  const { epoch } = await call(mac, 'claim', { runId: at('waiting'), deviceId });
  await call(mac, 'dispatch', { runId: at('waiting'), epoch, cost: 'unknown' });
  for (const name of ['running', 'succeeded', 'cancel_pending']) {
    await sql(`select private.record_event('${at(name)}', 'running')`);
    if (name !== 'running') await sql(`select private.record_event('${at(name)}', '${name}')`);
  }
  const states = () => Promise.all(runs.map(({ runId }) => sql(`select state from public.runs where id = '${runId}'`)));
  expect(await states()).toEqual(STATES);
  const before = await snapshot();
  console.info('적용 전', before);

  const { stdout, stderr } = await exec('npx', ['--yes', 'supabase@3.7.0', 'migration', 'up', '--local']);
  console.info(stdout, stderr);
  expect(await sql('select max(version) from supabase_migrations.schema_migrations')).toBe('20261228020000');
  await sql(`notify pgrst, 'reload schema'`);

  const after = await snapshot();
  console.info('적용 후', after);
  expect(after).toEqual(before);
  expect(await sql(`select string_agg(concat_ws(' ', alias, status, login_hint, checked_at, paused_at, released_at), ',' order by alias) from public.accounts`)).toBe('가 unchecked,나 unchecked');

  // 확인 전 계정은 막히고, Mac이 보고하면 같은 시도가 이어진다. 진행 중이던 실행은 그대로다.
  expect(await call(mac, 'claim', { runId: at('queued'), deviceId })).toMatchObject({ code: 'ACCOUNT_MISMATCH', state: 'queued' });
  await expect.poll(async () => (await mac.rpc('report_account', { p_account_id: accountId, p_status: 'connected' })).error, { timeout: 20_000 }).toBeNull();
  expect(await call(mac, 'claim', { runId: at('queued'), deviceId })).toMatchObject({ state: 'claimed' });
  expect(await states()).toEqual(['claimed', ...STATES.slice(1)]);
}, 180_000);
