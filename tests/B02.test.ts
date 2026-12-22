import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));

const { B02_API_URL: api = '', B02_DB_URL: db = '', B02_KEY: key = '', B02_SECRET: secret = '' } = process.env;
const ready = Boolean(api && db && key && secret);
const skipped = 'B02_* 환경 변수가 없어 건너뜀. DB 시험은 GitHub Actions의 db 작업에서 돈다';
if (!ready) {
  if (process.env.CI) throw new Error('CI에서는 DB 권한 시험을 건너뛸 수 없다. B02_* 환경 변수를 확인한다.');
  console.warn(skipped);
}
// 사용자와 기기를 만들고 지우므로 실제 프로젝트에는 절대 연결하지 않는다.
for (const url of [api, db].filter(Boolean)) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('임시 Supabase에서만 돌린다.');
}

test('클라이언트 코드에 서버 관리자 키가 없다', async () => {
  const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'apps', 'packages'], { cwd: repo });
  const files = stdout.split('\0').filter((path) => /\.(ts|tsx|js|html|json|rs|toml)$/.test(path));
  expect(files.length).toBeGreaterThan(10);
  for (const path of files) {
    expect(await readFile(join(repo, path), 'utf8'), path).not.toMatch(/service_role|sb_secret_|SERVICE_ROLE/);
  }
});

/** 인증 앱이 만드는 6자리 코드(RFC 6238). */
function totp(base32: string, now = Date.now()): string {
  const bits = [...base32.replace(/=+$/, '')]
    .map((char) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const secretBytes = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const hash = createHmac('sha1', secretBytes).update(counter).digest();
  const value = hash.readUInt32BE(hash[19]! & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

test('인증 앱 코드 계산이 RFC 6238 시험값과 같다', () => {
  expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
});

describe.skipIf(!ready)(`DB 권한 (${ready ? '임시 Supabase' : skipped})`, () => {
  const TABLES = ['devices', 'projects', 'accounts', 'project_folders', 'project_accounts'] as const;
  const clients: SupabaseClient[] = [];

  /** 이미 발급된 토큰 하나로만 요청하는 클라이언트. 토큰을 갱신하지 않는다. */
  const as = (token: string | null) => {
    const client = createClient(api, key, { accessToken: async () => token });
    clients.push(client);
    return client;
  };
  const admin = ready ? createClient(api, secret, { auth: { persistSession: false, autoRefreshToken: false } }) : (null as never);

  /** 관리자 DB 연결. 준비, 시간 이동과 결과 확인에만 쓴다. */
  const sql = async (query: string) =>
    (await exec('psql', [db, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', query])).stdout.trim();

  interface User { id: string; email: string; password: string; totpSecret: string }
  interface Session { access_token: string; refresh_token: string }

  const signIn = async (user: User) => {
    const auth = createClient(api, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await auth.auth.signInWithPassword(user);
    if (error) throw error;
    return { auth: auth.auth, session: data.session as Session };
  };

  const verify = async (auth: SupabaseClient['auth'], factorId: string, totpSecret: string): Promise<Session> => {
    const { data, error } = await auth.mfa.challengeAndVerify({ factorId, code: totp(totpSecret) });
    if (error) throw error;
    return data;
  };

  /** 비밀번호와 인증 앱으로 새로 로그인한 aal2 세션. */
  const signInMfa = async (user: User): Promise<Session> => {
    const { auth } = await signIn(user);
    const { data, error } = await auth.mfa.listFactors();
    if (error) throw error;
    return verify(auth, data.totp[0]!.id, user.totpSecret);
  };

  const createUser = async (): Promise<{ user: User; session: Session }> => {
    const user = { id: '', email: `b02-${randomUUID()}@example.com`, password: randomUUID(), totpSecret: '' };
    const { data, error } = await admin.auth.admin.createUser({ email: user.email, password: user.password, email_confirm: true });
    if (error) throw error;
    user.id = data.user.id;
    const { auth } = await signIn(user);
    const enrolled = await auth.mfa.enroll({ factorType: 'totp' });
    if (enrolled.error) throw enrolled.error;
    user.totpSecret = enrolled.data.totp.secret;
    return { user, session: await verify(auth, enrolled.data.id, user.totpSecret) };
  };

  const ok = <T>({ data, error }: { data: T; error: unknown }) => {
    expect(error).toBeNull();
    return data as NonNullable<T>;
  };
  const registerBrowser = async (client: SupabaseClient, name: string): Promise<string> =>
    ok(await client.rpc('register_browser', { p_name: name }));

  interface Pairing { request_id: string; code: string; secret: string; expires_at: string }
  const startPairing = async (): Promise<Pairing> =>
    ok(await admin.rpc('start_pairing', { p_runner_version: '0.1.0' }).single()) as Pairing;
  /** 로그인하지 않은 Mac의 요청. cf-connecting-ip는 실제 서비스에서 Cloudflare가 넣는 값이라 여기서는 시험이 대신 넣는다. */
  const requestPairing = (ip: string, init: RequestInit = {}) =>
    fetch(`${api}/functions/v1/start-pairing`, {
      method: 'POST',
      body: JSON.stringify({ runner_version: '0.1.0' }),
      ...init,
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip, ...(init.headers as Record<string, string>) },
    });
  const approve = (client: SupabaseClient, code: string) =>
    client.rpc('approve_pairing', { p_code: code, p_name: '작업용 Mac' });
  const claim = (client: SupabaseClient, pairing: Pairing, value = pairing.secret) =>
    client.rpc('claim_mac', { p_request_id: pairing.request_id, p_secret: value });

  let owner: User;
  let stranger: User;
  let browser: SupabaseClient;
  let browserId: string;
  let strangerClient: SupabaseClient;
  let strangerDeviceId: string;
  let mac: SupabaseClient;
  let macId: string;
  let revokedSession: Session;
  let revokedId: string;
  let prelogin: Session;
  let unregistered: SupabaseClient;
  let aal1: SupabaseClient;
  const ids = { project: '', other: '', account: '', folder: '', otherFolder: '' };

  /** 클라이언트가 만드는 행은 user_id를 보내지 않는다. */
  const add = async (client: SupabaseClient, table: string, row: Record<string, unknown>): Promise<string> =>
    (ok(await client.from(table).insert(row).select('*').single()) as { id: string }).id;

  /** 정책이 막은 변경은 오류 없이 0행일 수도 있어, 응답 대신 테이블 전체를 비교한다. */
  const snapshot = () =>
    sql(TABLES.map((table) => `select '${table}', coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]') from public.${table} t`).join(' union all '));

  beforeAll(async () => {
    let session: Session;
    ({ user: owner, session } = await createUser());
    browser = as(session.access_token);
    browserId = await registerBrowser(browser, '작업용 브라우저');

    ({ user: stranger, session } = await createUser());
    strangerClient = as(session.access_token);
    strangerDeviceId = await registerBrowser(strangerClient, '다른 사용자');

    const pairing = await startPairing();
    mac = as((await signInMfa(owner)).access_token);
    expect(ok(await approve(browser, pairing.code))).toBe(true);
    macId = ok(await claim(mac, pairing));

    ids.project = await add(browser, 'projects', { name: 'iaser' });
    ids.other = await add(browser, 'projects', { name: '다른 프로젝트' });
    ids.account = await add(browser, 'accounts', { device_id: macId, provider: 'codex', alias: '코덱스-개발' });
    ids.folder = await add(browser, 'project_folders', { project_id: ids.project, device_id: macId });
    ids.otherFolder = await add(browser, 'project_folders', { project_id: ids.other, device_id: macId });
    await add(browser, 'project_accounts', { project_id: ids.project, account_id: ids.account, tools: ['read', 'edit'] });

    // 등록했다가 해제한 기기. 해제하기 전에 같은 사용자의 세션을 하나 더 만들어 둔다.
    revokedSession = await signInMfa(owner);
    prelogin = await signInMfa(owner);
    revokedId = await registerBrowser(as(revokedSession.access_token), '잃어버린 휴대폰');
    expect(ok(await as(revokedSession.access_token).from('projects').select('id'))).toHaveLength(2);
    ok(await browser.rpc('revoke_device', { p_device_id: revokedId }));

    unregistered = as((await signInMfa(owner)).access_token);
    // 다중 인증을 마칠 때마다 같은 사용자의 aal1 세션이 지워지므로 마지막에 만든다.
    aal1 = as((await signIn(owner)).session.access_token);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.removeAllChannels()));
  });

  describe('DB 구조', () => {
    const unprotected = `select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace
      and c.relkind in ('r', 'p') and not c.relrowsecurity`;

    test('RLS가 꺼진 public 테이블이 없다', async () => {
      expect(await sql(unprotected)).toBe('');
      // 검사 자체가 꺼진 테이블을 찾는지 확인한다.
      expect(await sql(`begin; create table public.b02_open (); ${unprotected}; rollback;`)).toContain('b02_open');
    });

    test('RLS를 우회하는 뷰가 없고 새 테이블과 함수는 API 권한 없이 만들어진다', async () => {
      expect(await sql(`select relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('v', 'm')`)).toBe('');
      const granted = await sql(`begin; create table public.b02_new (); create function public.b02_new() returns int language sql as 'select 1';
        select role from unnest(array['anon', 'authenticated', 'service_role']) role
          where has_table_privilege(role, 'public.b02_new', 'select,insert,update,delete')
            or has_function_privilege(role, 'public.b02_new()', 'execute'); rollback;`);
      expect(granted).toBe('');
    });

    test('API 역할이 쓸 수 있는 테이블 권한과 함수는 정한 것뿐이다', async () => {
      const executable = (role: string) =>
        sql(`select p.proname from pg_proc p where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
          and has_function_privilege('${role}', p.oid, 'execute') order by 1`);
      expect(await executable('anon')).toBe('');
      expect((await executable('authenticated')).split('\n')).toEqual([
        'approve_pairing', 'check_pairing', 'claim_mac', 'current_device_id', 'project_allows', 'register_browser', 'revoke_device',
      ]);
      expect(await executable('service_role')).toBe('limit_pairing\nstart_pairing');
      expect(await sql(`select c.relname from pg_class c where c.relnamespace in ('public'::regnamespace, 'private'::regnamespace)
        and c.relkind = 'r' and has_any_column_privilege('anon', c.oid, 'select,insert,update')`)).toBe('');
      expect(await sql(`select c.relname from pg_class c where c.relnamespace = 'private'::regnamespace
        and c.relkind = 'r' and has_any_column_privilege('authenticated', c.oid, 'select,insert,update')`)).toBe('');
    });

    test('security definer 함수는 모두 search_path를 비워 고정한다', async () => {
      expect(await sql(`select p.proname from pg_proc p where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
        and p.prosecdef and not coalesce(p.proconfig, '{}') @> array['search_path=""']`)).toBe('');
    });

    test('변경 내용을 실시간으로 내보내는 테이블이 없다', async () => {
      expect(await sql(`select tablename from pg_publication_tables where pubname = 'supabase_realtime'`)).toBe('');
    });
  });

  describe('정상 사용자', () => {
    test('등록된 브라우저는 자기 자료를 조회·추가·수정·삭제한다', async () => {
      expect(ok(await browser.from('devices').select('id, revoked_at')).map(({ id, revoked_at }) => [id, revoked_at !== null]).sort()).toEqual(
        [[browserId, false], [macId, false], [revokedId, true]].sort(),
      );
      const id = await add(browser, 'projects', { name: '임시' });
      expect(ok(await browser.from('projects').update({ name: '바꾼 이름' }).eq('id', id).select('name'))).toEqual([{ name: '바꾼 이름' }]);
      expect(ok(await browser.from('projects').delete().eq('id', id).select('id'))).toEqual([{ id }]);
    });

    test('Mac은 조회만 하고 권한을 바꾸거나 다른 기기를 해제하지 못한다', async () => {
      for (const table of TABLES) expect(ok(await mac.from(table).select('*')).length, table).toBeGreaterThan(0);
      const before = await snapshot();
      await mac.from('project_accounts').update({ tools: ['read', 'edit', 'test', 'handoff'] }).eq('project_id', ids.project);
      await mac.from('project_accounts').insert({ project_id: ids.other, account_id: ids.account, tools: ['edit'] });
      await mac.from('projects').delete().eq('id', ids.other);
      expect((await mac.rpc('revoke_device', { p_device_id: browserId })).error?.message).toBe('DEVICE_NOT_ALLOWED');
      const pairing = await startPairing();
      expect((await approve(mac, pairing.code)).error?.message).toBe('DEVICE_NOT_ALLOWED');
      expect(await snapshot()).toBe(before);
    });

    test('이름에 경로를 저장하지 못한다', async () => {
      for (const name of ['~/work/iaser', 'C:\\work', '', ' ', '줄\n바꿈', '가'.repeat(61)]) {
        expect((await browser.from('projects').insert({ name })).error?.code, name).toBe('23514');
      }
    });
  });

  describe('거부', () => {
    const actors: [string, () => SupabaseClient][] = [
      ['로그인하지 않은 사용자', () => as(null)],
      ['비밀번호만 확인한 세션(aal1)', () => aal1],
      ['등록하지 않은 세션', () => unregistered],
      ['별도 사용자', () => strangerClient],
      ['해제된 기기의 이미 발급된 토큰', () => as(revokedSession.access_token)],
    ];

    test.each(actors)('%s: 조회·추가·수정·삭제', async (_name, actor) => {
      const client = actor();
      const before = await snapshot();
      const own = new Set([strangerDeviceId]);
      for (const table of TABLES) {
        const { data } = await client.from(table).select('*');
        // 별도 사용자에게는 자기 기기 한 건만 보인다.
        expect((data ?? []).filter((row: { id?: string }) => !own.has(row.id ?? '')), table).toEqual([]);
      }
      const inserts: [string, Record<string, unknown>][] = [
        ['devices', { user_id: owner.id, session_id: randomUUID(), kind: 'browser', name: '침입' }],
        // 별도 사용자는 자기 프로젝트를 만들 수 있으므로 소유자를 속이는 경우만 본다.
        ['projects', client === strangerClient ? { user_id: owner.id, name: '침입' } : { name: '침입' }],
        ['accounts', { device_id: macId, provider: 'claude', alias: '침입' }],
        ['project_folders', { project_id: ids.project, device_id: macId }],
        ['project_accounts', { project_id: ids.other, account_id: ids.account, tools: ['edit'] }],
      ];
      for (const [table, row] of inserts) expect((await client.from(table).insert(row)).error, `${table} 추가`).not.toBeNull();

      await client.from('devices').update({ revoked_at: null }).eq('id', revokedId);
      await client.from('projects').update({ name: '침입' }).eq('id', ids.project);
      await client.from('accounts').update({ alias: '침입' }).eq('id', ids.account);
      await client.from('project_accounts').update({ tools: [] }).eq('project_id', ids.project);
      await client.from('project_accounts').delete().eq('project_id', ids.project);
      await client.from('project_folders').delete().eq('project_id', ids.project);
      await client.from('accounts').delete().eq('id', ids.account);
      await client.from('projects').delete().eq('id', ids.project);
      await client.from('devices').delete().eq('id', macId);
      expect((await client.rpc('revoke_device', { p_device_id: macId })).error).not.toBeNull();
      const allows = await client.rpc('project_allows', { p_project_id: ids.project, p_account_id: ids.account, p_folder_id: ids.folder, p_tool: 'read' });
      expect(allows.data ?? false).toBe(false);
      expect(await snapshot()).toBe(before);
    });

    test('로그인하지 않은 사용자와 aal1 세션은 기기를 등록하지 못한다', async () => {
      expect((await as(null).rpc('register_browser', { p_name: '침입' })).error).not.toBeNull();
      expect((await aal1.rpc('register_browser', { p_name: '침입' })).error?.message).toBe('SESSION_NOT_ALLOWED');
    });

    test('회원가입이 막혀 있다', async () => {
      const { error } = await createClient(api, key, { auth: { persistSession: false } }).auth.signUp({
        email: `b02-${randomUUID()}@example.com`,
        password: randomUUID(),
      });
      expect(error?.code).toBe('signup_disabled');
    });
  });

  describe('프로젝트별 권한', () => {
    const allows = async (client: SupabaseClient, project: string, folder: string, tool: string) =>
      ok(await client.rpc('project_allows', { p_project_id: project, p_account_id: ids.account, p_folder_id: folder, p_tool: tool }));

    test('허용한 프로젝트·폴더·도구의 조합만 통과한다', async () => {
      expect(await allows(browser, ids.project, ids.folder, 'edit')).toBe(true);
      expect(await allows(mac, ids.project, ids.folder, 'read')).toBe(true);
      expect(await allows(browser, ids.project, ids.folder, 'test')).toBe(false);
      expect(await allows(browser, ids.other, ids.otherFolder, 'read')).toBe(false);
      expect(await allows(browser, ids.project, ids.otherFolder, 'read')).toBe(false);
    });

    test('다른 사용자의 기기와 계정을 자기 프로젝트에 연결하지 못한다', async () => {
      const project = await add(strangerClient, 'projects', { name: '별도 프로젝트' });
      const attempts: [string, Record<string, unknown>][] = [
        ['accounts', { device_id: macId, provider: 'codex', alias: '도용' }],
        ['project_folders', { project_id: project, device_id: macId }],
        ['project_accounts', { project_id: project, account_id: ids.account, tools: ['read'] }],
      ];
      for (const [table, row] of attempts) {
        expect((await strangerClient.from(table).insert(row)).error?.code, table).toBe('23503');
      }
    });

    test('건별 승인 대상은 도구 권한으로 저장하지 못하고 소유자는 바꾸지 못한다', async () => {
      const row = { project_id: ids.other, account_id: ids.account, tools: ['merge'] };
      expect((await browser.from('project_accounts').insert(row)).error?.code).toBe('23514');
      expect((await browser.from('projects').update({ user_id: stranger.id }).eq('id', ids.other)).error?.code).toBe('42501');
    });
  });

  describe('Mac 등록 코드', () => {
    const clearFailures = () => sql('delete from private.pairing_failures');

    test('코드와 비밀값은 해시로만 저장하고 서버만 발급한다', async () => {
      const pairing = await startPairing();
      expect(pairing.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect(pairing.secret).toMatch(/^[0-9a-f]{64}$/);
      const row = await sql(`select to_jsonb(p) from private.pairings p where id = '${pairing.request_id}'`);
      expect(row).toContain('code_hash');
      expect(row).not.toContain(pairing.code.replace('-', ''));
      expect(row).not.toContain(pairing.secret);
      for (const client of [as(null), browser]) {
        expect((await client.rpc('start_pairing', { p_runner_version: '0.1.0' })).error?.code).toBe('42501');
        expect((await client.rpc('limit_pairing', { p_client_hash: '0'.repeat(64) })).error?.code).toBe('42501');
      }
    });

    test('코드, 비밀값, 승인, 같은 사용자의 다중 인증 가운데 하나라도 빠지면 등록되지 않는다', async () => {
      // 공개 함수가 발급한 코드로 승인과 등록까지 잇는다.
      const response = await requestPairing('192.0.2.1');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const pairing = (await response.json()) as Pairing;
      expect(Object.keys(pairing).sort()).toEqual(['code', 'expires_at', 'request_id', 'secret']);
      const session = as((await signInMfa(owner)).access_token);
      // 승인 전에는 비밀값이 맞아도 등록되지 않는다.
      expect((await claim(session, pairing)).error?.message).toBe('PAIRING_PENDING');
      // 소문자와 공백으로 입력해도 같은 코드다.
      const typed = ` ${pairing.code.toLowerCase().replace('-', ' ')}`;
      expect(ok(await browser.rpc('check_pairing', { p_code: typed }))).toMatchObject([{ runner_version: '0.1.0' }]);
      expect(ok(await approve(browser, typed))).toBe(true);
      // 코드만 아는 쪽은 비밀값이 없어 등록하지 못한다.
      expect((await claim(session, pairing, pairing.code)).error?.message).toBe('PAIRING_INVALID');
      expect((await claim(as(null), pairing)).error).not.toBeNull();
      expect((await claim(strangerClient, pairing)).error?.message).toBe('PAIRING_INVALID');
      expect((await claim(as((await signIn(owner)).session.access_token), pairing)).error?.message).toBe('SESSION_NOT_ALLOWED');
      expect((await claim(browser, pairing)).error?.message).toBe('SESSION_ALREADY_REGISTERED');

      const id = ok(await claim(session, pairing));
      expect(await sql(`select kind from public.devices where id = '${id}'`)).toBe('mac');
      // 코드와 비밀값은 한 번만 쓴다.
      expect((await claim(as((await signInMfa(owner)).access_token), pairing)).error?.message).toBe('PAIRING_INVALID');
      expect(ok(await approve(browser, pairing.code))).toBe(false);
      await clearFailures();
    });

    test('승인한 코드는 다시 승인할 수 없고 만료되면 승인도 등록도 되지 않는다', async () => {
      const expire = (pairing: Pairing) => sql(`update private.pairings set expires_at = now() where id = '${pairing.request_id}'`);
      const used = await startPairing();
      expect(ok(await approve(browser, used.code))).toBe(true);
      expect(ok(await approve(browser, used.code))).toBe(false);
      await expire(used);
      expect((await claim(unregistered, used)).error?.message).toBe('PAIRING_INVALID');

      const late = await startPairing();
      await expire(late);
      expect(ok(await browser.rpc('check_pairing', { p_code: late.code }))).toEqual([]);
      expect(ok(await approve(browser, late.code))).toBe(false);
      await clearFailures();
    });

    test('동시에 추측해도 5번 틀리면 맞는 코드까지 막힌다', async () => {
      const pairing = await startPairing();
      const guesses = await Promise.all(Array.from({ length: 12 }, () => browser.rpc('check_pairing', { p_code: 'AAAA-AAAA' })));
      expect(guesses.filter(({ error }) => error === null)).toHaveLength(5);
      expect((await approve(browser, pairing.code)).error?.message).toBe('TOO_MANY_ATTEMPTS');
      await sql(`update private.pairing_failures set failed_at = now() - interval '10 minutes'`);
      expect(ok(await approve(browser, pairing.code))).toBe(true);
    });
  });

  describe('등록 시작 함수', () => {
    const clearRequests = () => sql('delete from private.pairing_requests');
    const count = () => sql('select count(*) from private.pairing_requests');
    const statuses = async (requests: Promise<Response>[]) => (await Promise.all(requests)).map(({ status }) => status).sort();
    beforeEach(clearRequests);

    test('잘못된 방법·형식·크기·본문은 DB에 닿기 전에 거부한다', async () => {
      const body = (value: unknown): RequestInit => ({ body: JSON.stringify(value) });
      const cases: [string, RequestInit, number, string][] = [
        ['GET', { method: 'GET', body: null }, 405, 'METHOD_NOT_ALLOWED'],
        ['PUT', { method: 'PUT' }, 405, 'METHOD_NOT_ALLOWED'],
        ['JSON이 아닌 형식', { headers: { 'Content-Type': 'text/plain' } }, 415, 'UNSUPPORTED_MEDIA_TYPE'],
        ['큰 본문', { body: ' '.repeat(1025) }, 413, 'BODY_TOO_LARGE'],
        ['빈 본문', { body: '' }, 400, 'INVALID_REQUEST'],
        ['깨진 JSON', { body: '{' }, 400, 'INVALID_REQUEST'],
        ['null', body(null), 400, 'INVALID_REQUEST'],
        ['버전 없음', body({}), 400, 'INVALID_REQUEST'],
        ['숫자 버전', body({ runner_version: 1 }), 400, 'INVALID_REQUEST'],
        ['허용하지 않는 글자', body({ runner_version: '0.1.0 /Users' }), 400, 'INVALID_REQUEST'],
        ['긴 버전', body({ runner_version: '1'.repeat(33) }), 400, 'INVALID_REQUEST'],
        ['정하지 않은 필드', body({ runner_version: '0.1.0', path: 'x' }), 400, 'INVALID_REQUEST'],
      ];
      for (const [name, init, status, error] of cases) {
        const response = await requestPairing('192.0.2.2', init);
        expect([response.status, await response.json()], name).toEqual([status, { error }]);
      }
      expect(await count()).toBe('0');
    });

    test('동시에 보내거나 다른 헤더를 위조해도 한 곳에서 10번까지만 발급한다', async () => {
      const forged = Array.from({ length: 15 }, (_, i) => {
        const ip = `198.51.100.${i}`;
        return requestPairing('192.0.2.3', { headers: { 'X-Forwarded-For': ip, 'X-Real-IP': ip, Forwarded: `for=${ip}`, 'Sb-Forwarded-For': ip } });
      });
      expect(await statuses(forged)).toEqual([...Array(10).fill(200), ...Array(5).fill(429)]);
      const limited = await requestPairing('192.0.2.3');
      expect([limited.headers.get('retry-after'), await limited.json()]).toEqual(['600', { error: 'TOO_MANY_REQUESTS' }]);
      // 다른 곳은 막히지 않는다.
      expect((await requestPairing('192.0.2.4')).status).toBe(200);
      // IP는 HMAC으로만 남고 거부한 요청은 남지 않는다.
      expect((await sql('select distinct client_hash from private.pairing_requests')).split('\n')).toEqual([
        expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/),
      ]);
      expect(await count()).toBe('11');
    });

    test('같은 IPv6 /64와 주소가 아닌 값은 각각 한 곳으로 센다', async () => {
      const v6 = Array.from({ length: 11 }, (_, i) => requestPairing(i % 2 ? `2001:db8::${i}` : `2001:0db8:0:0:${i}::1`));
      expect(await statuses(v6)).toEqual([...Array(10).fill(200), 429]);
      expect((await requestPairing('2001:db8:0:1::1')).status).toBe(200);
      const unknown = Array.from({ length: 11 }, (_, i) => requestPairing(i ? `forged-${i}` : ''));
      expect(await statuses(unknown)).toEqual([...Array(10).fill(200), 429]);
    });

    test('IP를 바꿔도 전체 1,000번에서 막히고, 10분이 지난 기록은 지워진다', async () => {
      const fill = `insert into private.pairing_requests (client_hash) select encode(sha256(i::text::bytea), 'hex') from generate_series(1, 999) i`;
      await sql(fill);
      expect(await statuses([requestPairing('192.0.2.5'), requestPairing('192.0.2.6')])).toEqual([200, 429]);
      await sql(`update private.pairing_requests set requested_at = now() - interval '10 minutes'`);
      expect((await requestPairing('192.0.2.6')).status).toBe(200);
      expect(await count()).toBe('1');
      // 요청이 더 오지 않아도 예약 작업이 지운다.
      await sql(`update private.pairing_requests set requested_at = now() - interval '10 minutes'`);
      await sql(await sql(`select command from cron.job where jobname = 'pairing-requests-cleanup' and active`));
      expect(await count()).toBe('0');
    });
  });

  test('Storage는 비공개이고 사용자의 업로드와 조회를 모두 거부한다', async () => {
    expect(await sql(`select policyname from pg_policies where schemaname = 'storage'`)).toBe('');
    expect(await sql('select id from storage.buckets')).toBe('');
    const bucket = `b02-${randomUUID()}`;
    ok(await admin.storage.createBucket(bucket, { public: false }));
    ok(await admin.storage.from(bucket).upload('secret.txt', 'x'));
    for (const client of [browser, mac, strangerClient, unregistered, aal1, as(revokedSession.access_token), as(null)]) {
      expect((await client.storage.from(bucket).upload(`${randomUUID()}.txt`, 'x')).error).not.toBeNull();
      expect((await client.storage.from(bucket).download('secret.txt')).error).not.toBeNull();
      expect((await client.storage.createBucket(`b02-${randomUUID()}`)).error).not.toBeNull();
    }
    expect(await sql(`select count(*) from storage.objects`)).toBe('1');
    expect(await sql(`select count(*) from storage.buckets`)).toBe('1');
  });

  // 아래 시험은 기기를 해제하므로 마지막에 둔다.
  describe('해제와 구독', () => {
    /** 구독을 시도해 첫 결과를 돌려준다. 받은 이벤트 이름은 events에 쌓인다. */
    const subscribe = async (client: SupabaseClient, topic: string, isPrivate = true) => {
      await client.realtime.setAuth();
      const events: string[] = [];
      const status = await new Promise<string>((resolve) => {
        client
          .channel(topic, { config: { private: isPrivate } })
          .on('broadcast', { event: '*' }, ({ event }) => events.push(event))
          .subscribe((value) => resolve(value));
      });
      return { status, events };
    };
    const notify = (event: string) => sql(`select private.notify_devices('${owner.id}', '${event}')`);
    /** 첫 구독 직후에는 서버의 중계가 아직 시작되지 않았을 수 있어 받을 때까지 다시 보낸다. */
    const notifyUntil = async (event: string, received: () => boolean) => {
      for (let attempt = 0; attempt < 30 && !received(); attempt += 1) {
        await notify(event);
        await sleep(1_000);
      }
      expect(received(), `${event} 수신`).toBe(true);
    };

    test('등록 기기는 자기 채널만 구독하고, 해제하면 열린 구독에도 더 보내지 않는다', async () => {
      const session = await signInMfa(owner);
      const phone = as(session.access_token);
      const phoneId = await registerBrowser(phone, '휴대폰');
      const kept = await subscribe(browser, `device:${browserId}`);
      const opened = await subscribe(phone, `device:${phoneId}`);
      expect([kept.status, opened.status]).toEqual(['SUBSCRIBED', 'SUBSCRIBED']);

      // 다른 채널, 다른 세션, 다른 사용자의 구독은 거부된다.
      const target = `device:${browserId}`;
      const denied: [string, SupabaseClient, string][] = [
        ['같은 사용자의 다른 기기 채널', as(session.access_token), target],
        ['정하지 않은 채널', as(session.access_token), `project:${ids.project}`],
        ['별도 사용자', strangerClient, target],
        ['등록하지 않은 세션', as((await signInMfa(owner)).access_token), target],
        ['aal1', as((await signIn(owner)).session.access_token), target],
        ['해제된 기기의 자기 채널', as(revokedSession.access_token), `device:${revokedId}`],
        ['로그인하지 않은 사용자', as(null), target],
      ];
      for (const [name, client, topic] of denied) {
        expect((await subscribe(client, topic)).status, name).toBe('CHANNEL_ERROR');
      }
      // 같은 이름의 공개 채널에는 아무것도 오지 않는다.
      const open = await subscribe(as(null), target, false);

      await notifyUntil('before', () => kept.events.includes('before') && opened.events.includes('before'));

      // 클라이언트는 자기 채널에도 보낼 수 없다.
      for (const [token, isPrivate] of [[session.access_token, true], [session.access_token, false], [key, true]] as const) {
        await fetch(`${api}/realtime/v1/api/broadcast`, {
          method: 'POST',
          headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [target, `device:${phoneId}`].map((topic) => ({ topic, event: 'forged', payload: {}, private: isPrivate })) }),
        });
      }

      ok(await browser.rpc('revoke_device', { p_device_id: phoneId }));
      const count = opened.events.length;
      await notifyUntil('after', () => kept.events.includes('after'));
      await sleep(2_000);
      expect(opened.events.slice(count)).toEqual([]);
      expect(kept.events).toContain('devices_changed');
      expect([...kept.events, ...opened.events]).not.toContain('forged');
      expect(open.events.filter((event) => event !== 'forged')).toEqual([]);
      // 열려 있던 연결로 다시 구독해도 거부된다.
      await phone.removeAllChannels();
      expect((await subscribe(phone, `device:${phoneId}`)).status).toBe('CHANNEL_ERROR');
    }, 180_000);

    test('해제된 기기는 토큰을 갱신하거나 스스로 다시 등록하지 못한다', async () => {
      // 토큰은 아직 만료되지 않았다. 거부는 만료가 아니라 해제 때문이다.
      const claims = JSON.parse(Buffer.from(revokedSession.access_token.split('.')[1]!, 'base64url').toString());
      expect(claims.exp * 1000).toBeGreaterThan(Date.now());
      const revoked = as(revokedSession.access_token);
      expect((await revoked.rpc('register_browser', { p_name: '다시 등록' })).error?.message).toBe('SESSION_NOT_ALLOWED');
      // 해제 전에 만들어 둔 미등록 세션으로도 우회하지 못한다.
      expect((await as(prelogin.access_token).rpc('register_browser', { p_name: '우회' })).error?.message).toBe('SESSION_NOT_ALLOWED');
      const pairing = await startPairing();
      expect(ok(await approve(browser, pairing.code))).toBe(true);
      expect((await claim(revoked, pairing)).error?.message).toBe('SESSION_NOT_ALLOWED');
      const auth = createClient(api, key, { auth: { persistSession: false, autoRefreshToken: false } }).auth;
      for (const { refresh_token } of [revokedSession, prelogin]) {
        expect((await auth.refreshSession({ refresh_token })).error).not.toBeNull();
      }
      // 인증 서버도 이미 발급된 토큰을 거부한다.
      expect((await auth.getUser(revokedSession.access_token)).error).not.toBeNull();
      // 비밀번호와 인증 앱으로 새로 로그인하면 새 기기로 등록된다.
      expect(await registerBrowser(as((await signInMfa(owner)).access_token), '새로 로그인')).not.toBe(revokedId);
    });

    test('해제된 기기가 승인해 둔 코드는 쓸 수 없다', async () => {
      const approver = as((await signInMfa(owner)).access_token);
      const approverId = await registerBrowser(approver, '승인한 뒤 해제');
      const pairing = await startPairing();
      expect(ok(await approve(approver, pairing.code))).toBe(true);
      ok(await browser.rpc('revoke_device', { p_device_id: approverId }));
      expect((await claim(as((await signInMfa(owner)).access_token), pairing)).error?.message).toBe('PAIRING_INVALID');
    });

    test('Mac은 자기 자신을 해제할 수 있고, 해제하면 그 Mac의 프로젝트 권한도 사라진다', async () => {
      ok(await mac.rpc('revoke_device', { p_device_id: macId }));
      expect(ok(await mac.from('projects').select('id'))).toEqual([]);
      const allows = await browser.rpc('project_allows', { p_project_id: ids.project, p_account_id: ids.account, p_folder_id: ids.folder, p_tool: 'read' });
      expect(ok(allows)).toBe(false);
    });

    test('로그아웃한 세션의 토큰도 바로 거부된다', async () => {
      const { auth } = await signIn(owner);
      const { data } = await auth.mfa.listFactors();
      const session = await verify(auth, data!.totp[0]!.id, owner.totpSecret);
      const client = as(session.access_token);
      await registerBrowser(client, '로그아웃할 브라우저');
      expect(ok(await client.from('projects').select('id'))).toHaveLength(2);
      expect((await auth.signOut({ scope: 'local' })).error).toBeNull();
      expect(ok(await client.from('projects').select('id'))).toEqual([]);
    });
  });
});
