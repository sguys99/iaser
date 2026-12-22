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

/** 새 형식의 비밀 키, 키 이름, 예전 형식(role이 service_role인 JWT)을 찾는다. */
const hasAdminKey = (text: string) =>
  /service_role|sb_secret_|SERVICE_ROLE/.test(text) ||
  [...text.matchAll(/eyJ[\w-]+\.([\w-]+)\.[\w-]+/g)].some(([, payload]) => Buffer.from(payload!, 'base64url').toString().includes('service_role'));

test('클라이언트 코드에 서버 관리자 키가 없다', async () => {
  const jwt = (role: string) => [{ alg: 'HS256' }, { role }, {}].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  expect([jwt('service_role'), jwt('anon'), `sb_${'secret'}_x`].map(hasAdminKey)).toEqual([true, false, true]);
  const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'apps', 'packages'], { cwd: repo });
  const files = stdout.split('\0').filter((path) => /\.(ts|tsx|js|html|json|rs|toml|example)$/.test(path));
  expect(files.length).toBeGreaterThan(10);
  for (const path of files) {
    expect(hasAdminKey(await readFile(join(repo, path), 'utf8')), path).toBe(false);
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

/** README의 제목 아래에 있는 SQL 블록들. 적힌 절차를 그대로 실행해 확인한다. */
const readmeSql = async (heading: string): Promise<string[]> => {
  const section = (await readFile(join(repo, 'README.md'), 'utf8')).split(/^#{2,3} /m).find((part) => part.startsWith(`${heading}\n`));
  return [...(section ?? '').matchAll(/```sql\n([\s\S]*?)```/g)].map(([, block]) => block!);
};

test('README에 로그인을 되찾는 SQL이 있다', async () => {
  const headings = ['비밀번호만 잊었을 때', '인증 앱이 든 기기를 잃었을 때', '신뢰하는 인증 앱이 없을 때'];
  expect(await Promise.all(headings.map(async (heading) => (await readmeSql(heading)).length))).toEqual([1, 2, 1]);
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

  interface User { id: string; email: string; password: string; factorId: string; totpSecret: string }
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

  type Factor = Pick<User, 'factorId' | 'totpSecret'>;

  /** 비밀번호와 인증 앱으로 새로 로그인한다. 따로 주지 않으면 첫 인증 앱을 쓴다. */
  const login = async (user: User, { factorId, totpSecret }: Factor = user) => {
    const { auth } = await signIn(user);
    return { auth, session: await verify(auth, factorId, totpSecret) };
  };
  const signInMfa = async (user: User): Promise<Session> => (await login(user)).session;

  /** 인증 앱을 새로 등록하고 확인까지 마친다. */
  const enroll = async (auth: SupabaseClient['auth']): Promise<Factor & { session: Session }> => {
    const { data, error } = await auth.mfa.enroll({ factorType: 'totp', friendlyName: randomUUID() });
    if (error) throw error;
    return { factorId: data.id, totpSecret: data.totp.secret, session: await verify(auth, data.id, data.totp.secret) };
  };

  const createUser = async () => {
    const user: User = { id: '', email: `b02-${randomUUID()}@example.com`, password: randomUUID(), factorId: '', totpSecret: '' };
    const { data, error } = await admin.auth.admin.createUser({ email: user.email, password: user.password, email_confirm: true });
    if (error) throw error;
    user.id = data.user.id;
    const { auth } = await signIn(user);
    const { session, ...factor } = await enroll(auth);
    return { user: Object.assign(user, factor), auth, session };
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

  const expectOldPasswordRejected = async ({ email, password }: User) => {
    const { error } = await createClient(api, key, { auth: { persistSession: false } }).auth.signInWithPassword({ email, password });
    expect(error?.code).toBe('invalid_credentials');
  };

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
        'approve_pairing', 'check_pairing', 'claim_mac', 'current_device_id', 'is_live', 'live', 'project_allows', 'register_browser', 'revoke_device',
        'trust_factor', 'trusted_factors',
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
      expect(ok(await browser.rpc('live', { d: { id: browserId } }))).toBe(true);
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
      // 별도 사용자는 자기 인증 앱을 신뢰할 수 있지만 소유자의 것은 찾지 못한다.
      expect((await client.rpc('trust_factor', { p_factor_id: owner.factorId })).error).not.toBeNull();
      expect((await client.rpc('trusted_factors')).data ?? []).not.toContain(owner.factorId);
      const allows = await client.rpc('project_allows', { p_project_id: ids.project, p_account_id: ids.account, p_folder_id: ids.folder, p_tool: 'read' });
      expect(allows.data ?? false).toBe(false);
      // 계산 열을 함수로 직접 불러도 살아 있는 기기인지 알 수 없다.
      expect((await client.rpc('live', { d: { id: browserId } })).data ?? false).toBe(false);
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
      expect(ok(await browser.rpc('check_pairing', { p_code: typed }))).toEqual({
        found: true, runner_version: '0.1.0', expires_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      });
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
      expect(ok(await browser.rpc('check_pairing', { p_code: late.code }))).toEqual({ found: false });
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

  test('틀린 횟수는 요청 헤더로 되돌리지 못한다', async () => {
    const { user, session } = await createUser();
    await registerBrowser(as(session.access_token), '추측하는 브라우저');
    const guess = async (name: string, args: Record<string, string>, prefer: string) => {
      const response = await fetch(`${api}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: key, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json',
          Accept: 'application/vnd.pgrst.object+json', Prefer: prefer,
        },
        body: JSON.stringify({ p_code: 'AAAA-AAAA', ...args }),
      });
      return [response.status, await response.json()];
    };
    const failures = () => sql(`select count(*) from private.pairing_failures where user_id = '${user.id}'`);
    for (let count = 1; count <= 3; count += 1) {
      expect(await guess('check_pairing', {}, 'tx=rollback')).toEqual([200, { found: false }]);
      expect(await failures()).toBe(String(count));
    }
    expect(await guess('approve_pairing', { p_name: '추측' }, 'tx=rollback')).toEqual([200, false]);
    expect(await failures()).toBe('4');
    // 행 수 상한은 스칼라 함수에 쓸 수 없어 실행하기 전에 거부된다. 코드가 맞는지도 알려 주지 않는다.
    expect((await guess('check_pairing', {}, 'handling=strict, max-affected=0'))[0]).toBe(400);
    expect(ok(await as(session.access_token).rpc('check_pairing', { p_code: 'AAAA-AAAA' }))).toEqual({ found: false });
    expect((await guess('check_pairing', {}, 'tx=rollback'))[1]).toMatchObject({ message: 'TOO_MANY_ATTEMPTS' });
    await sql(`delete from private.pairing_failures where user_id = '${user.id}'`);
  });

  test('Auth 설정이 실제로 적용된다', async () => {
    const { user, auth, session } = await createUser();
    const claims = JSON.parse(Buffer.from(session.access_token.split('.')[1]!, 'base64url').toString());
    expect(claims.exp - claims.iat).toBe(600);

    // 갱신 토큰은 갱신할 때마다 바뀐다.
    const refreshed = await auth.refreshSession();
    expect(refreshed.error).toBeNull();
    expect(refreshed.data.session!.refresh_token).not.toBe(session.refresh_token);

    const password = randomUUID();
    expect((await auth.updateUser({ password })).error?.code).toBe('current_password_required');
    expect((await auth.updateUser({ password, current_password: randomUUID() })).error?.code).toBe('current_password_invalid');
    expect((await auth.updateUser({ password: 'a1b2c3d4e5f', current_password: user.password })).error?.code).toBe('weak_password');
    expect((await auth.updateUser({ password, current_password: user.password })).error).toBeNull();

    const code = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${api}/auth/v1/${path}`, {
        ...init, headers: { apikey: key, Authorization: `Bearer ${refreshed.data.session!.access_token}`, 'Content-Type': 'application/json' },
      });
      return ((await response.json()) as { error_code?: string }).error_code;
    };
    const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
    expect(await code('user/identities/authorize?provider=github&skip_http_redirect=true')).toBe('manual_linking_disabled');
    expect(await code('factors', post({ factor_type: 'webauthn', friendly_name: 'x' }))).toBe('mfa_webauthn_enroll_not_enabled');
    expect(await code('factors', post({ factor_type: 'phone', friendly_name: 'x', phone: '+821000000000' }))).toBe('mfa_phone_enroll_not_enabled');
  });

  describe('신뢰하는 인증 앱', () => {
    let user: User;
    let first: Awaited<ReturnType<typeof createUser>>;
    let main: SupabaseClient;
    let mainId: string;
    let spare: Factor;
    const trusted = async (client: SupabaseClient) => (ok(await client.rpc('trusted_factors')) as string[]).sort();
    const trust = async (client: SupabaseClient, { factorId }: Factor) => (await client.rpc('trust_factor', { p_factor_id: factorId })).error?.message;
    /** 이 인증 앱으로 새로 로그인해 등록을 시도한다. */
    const register = async (factor: Factor) => {
      const made = await login(user, factor);
      const client = as(made.session.access_token);
      const { data, error } = await client.rpc('register_browser', { p_name: '새 기기' });
      return { ...made, client, id: data as string, error };
    };

    beforeAll(async () => {
      first = await createUser();
      user = first.user;
      main = as(first.session.access_token);
      mainId = await registerBrowser(main, '첫 브라우저');
    });

    test('해제된 Mac이 미리 넣어 둔 인증 앱으로는 다시 등록하지 못한다', async () => {
      expect(await trusted(main)).toEqual([user.factorId]);
      const { auth, session } = await login(user);
      const pairing = await startPairing();
      expect(ok(await approve(main, pairing.code))).toBe(true);
      const id = ok(await claim(as(session.access_token), pairing));

      // Auth API는 Mac의 인증 앱 추가를 막지 않는다. 신뢰 목록에 들어가지 못할 뿐이다.
      const planted = await enroll(auth);
      expect(await trust(as(planted.session.access_token), planted)).toBe('DEVICE_NOT_ALLOWED');
      ok(await main.rpc('revoke_device', { p_device_id: id }));

      const again = await register(planted);
      expect(again.error).toMatchObject({ code: '42501', message: 'FACTOR_NOT_TRUSTED' });
      expect(await trust(again.client, planted)).toBe('DEVICE_NOT_ALLOWED');
      expect(ok(await again.client.rpc('trusted_factors'))).toEqual([]);
      const next = await startPairing();
      expect(ok(await approve(main, next.code))).toBe(true);
      expect((await claim(again.client, next)).error).toMatchObject({ code: '42501', message: 'FACTOR_NOT_TRUSTED' });
      expect(await trusted(main)).toEqual([user.factorId]);
    });

    test('브라우저가 승인한 예비 인증 앱은 그 브라우저를 해제하면 신뢰를 잃고, 첫 인증 앱은 남는다', async () => {
      // 확인을 마치지 않은 인증 앱, 없는 것, 다른 사용자의 것은 더하지 못한다.
      const unverified = await first.auth.mfa.enroll({ factorType: 'totp', friendlyName: '확인 전' });
      for (const factorId of [unverified.data!.id, randomUUID(), owner.factorId]) {
        expect(await trust(main, { factorId, totpSecret: '' })).toBe('FACTOR_NOT_FOUND');
      }
      spare = await enroll(first.auth);
      expect((await register(spare)).error?.message).toBe('FACTOR_NOT_TRUSTED');
      expect(await trust(main, spare)).toBeUndefined();
      const both = [user.factorId, spare.factorId].sort();
      expect(await trusted(main)).toEqual(both);

      // 이미 신뢰하는 것을 다른 기기가 다시 승인해도 승인한 기기는 바뀌지 않는다.
      const phone = await register(spare);
      expect(phone.error).toBeNull();
      expect([await trust(phone.client, spare), await trust(phone.client, user)]).toEqual([undefined, undefined]);
      ok(await main.rpc('revoke_device', { p_device_id: phone.id }));
      expect(await trusted(main)).toEqual(both);

      const laptop = await register(user);
      ok(await laptop.client.rpc('revoke_device', { p_device_id: mainId }));
      expect(await trusted(laptop.client)).toEqual([user.factorId]);
      expect((await register(spare)).error?.message).toBe('FACTOR_NOT_TRUSTED');
      // 첫 브라우저를 해제해도 소유자는 첫 인증 앱으로 등록할 수 있고, 예비 앱은 다시 승인하면 쓸 수 있다.
      expect((await register(user)).error).toBeNull();
      expect(await trust(laptop.client, spare)).toBeUndefined();
      expect((await register(spare)).error).toBeNull();
    });

    test('인증 앱을 모두 지우고 새로 넣어도 첫 인증 앱이 되지 않고, 남은 세션은 바로 막힌다', async () => {
      const intruder = await register(user);
      await add(intruder.client, 'projects', { name: '남은 자료' });
      const waiting = as((await signInMfa(user)).access_token);
      const { data } = await intruder.auth.mfa.listFactors();
      // 이 세션의 인증 앱을 지우면 aal1이 되어 나머지를 지울 수 없으므로 마지막에 지운다.
      const others = data!.totp.map(({ id }) => id).filter((id) => id !== user.factorId);
      for (const factorId of [...others, user.factorId]) expect((await intruder.auth.mfa.unenroll({ factorId })).error).toBeNull();

      // 토큰에는 아직 aal2라고 적혀 있지만 세션은 aal1로 내려갔다.
      expect(await sql(`select distinct aal from auth.sessions where user_id = '${user.id}'`)).toBe('aal1');
      expect(ok(await intruder.client.from('projects').select('id'))).toEqual([]);
      expect(await trusted(intruder.client)).toEqual([]);
      expect((await waiting.rpc('register_browser', { p_name: '우회' })).error?.message).toBe('SESSION_NOT_ALLOWED');

      const { auth } = await signIn(user);
      const planted = await enroll(auth);
      const { error } = await as(planted.session.access_token).rpc('register_browser', { p_name: '침입' });
      expect(error).toMatchObject({ code: '42501', message: 'FACTOR_NOT_TRUSTED' });
    });

    test('README의 전체 복구를 거치면 소유자가 새 비밀번호와 새 인증 앱으로 다시 시작한다', async () => {
      const [recover] = await readmeSql('신뢰하는 인증 앱이 없을 때');
      const password = await sql(recover!.replaceAll('사용자 ID', user.id));
      expect(password).toMatch(/^[0-9a-f]{32}$/);
      await expectOldPasswordRejected(user);
      user.password = password;
      const { auth } = await signIn(user);
      const { session, ...factor } = await enroll(auth);
      const client = as(session.access_token);
      await registerBrowser(client, '복구한 브라우저');
      expect(await trusted(client)).toEqual([factor.factorId]);
      expect(ok(await client.from('devices').select('id').is('revoked_at', null))).toHaveLength(1);
    });

    test('README대로 잃어버린 인증 앱만 지우면 남은 기기와 인증 앱을 계속 쓰고 새 인증 앱을 더한다', async () => {
      const made = await createUser();
      user = made.user;
      const client = as(made.session.access_token);
      await registerBrowser(client, '남은 브라우저');
      const kept = await enroll(made.auth);
      expect(await trust(client, kept)).toBeUndefined();
      const laptop = await register(user);
      const phone = await register(user);
      ok(await client.rpc('revoke_device', { p_device_id: phone.id }));
      const lost = as((await signInMfa(user)).access_token);

      const [list, remove] = await readmeSql('인증 앱이 든 기기를 잃었을 때');
      const rows = (await sql(list!.replaceAll('사용자 ID', user.id))).split('\n').map((row) => row.split('|'));
      expect(rows.map((row) => [row[0], row.at(-1)])).toEqual([[user.factorId, 't'], [kept.factorId, 't']]);
      await sql(remove!.replaceAll('사용자 ID', user.id).replaceAll('인증 앱 ID', user.factorId));
      const [reset] = await readmeSql('비밀번호만 잊었을 때');
      user.password = await sql(reset!.replaceAll('사용자 ID', user.id));

      // 지운 인증 앱으로 로그인만 해 둔 세션은 나중에도 등록되지 않는다.
      expect((await lost.rpc('register_browser', { p_name: '잃어버린 휴대폰' })).error?.message).toBe('FACTOR_NOT_TRUSTED');
      // 지운 인증 앱으로 로그인해 둔 기기는 토큰을 갱신해도 남는다.
      const refreshed = await laptop.auth.refreshSession();
      expect(await trusted(as(refreshed.data.session!.access_token))).toEqual([kept.factorId]);
      const again = await register(kept);
      expect(again.error).toBeNull();
      const added = await enroll(again.auth);
      expect(await trust(again.client, added)).toBeUndefined();
      expect(await trusted(again.client)).toEqual([kept.factorId, added.factorId].sort());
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
      const channel = client.channel(topic, { config: { private: isPrivate } });
      const status = await new Promise<string>((resolve) => {
        channel.on('broadcast', { event: '*' }, ({ event }) => events.push(event)).subscribe((value) => resolve(value));
      });
      return { status, events, channel };
    };
    /** Realtime의 HTTP 전송. */
    const broadcast = (apikey: string, token: string, topics: string[], event: string, isPrivate: boolean) =>
      fetch(`${api}/realtime/v1/api/broadcast`, {
        method: 'POST',
        headers: { apikey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: topics.map((topic) => ({ topic, event, payload: {}, private: isPrivate })) }),
      });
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

      // 클라이언트는 자기 채널에도 보낼 수 없다. HTTP 전송과, 자기 채널을 구독한 연결의 전송을 모두 본다.
      const topics = [target, `device:${phoneId}`];
      for (const [token, isPrivate] of [[session.access_token, true], [session.access_token, false], [key, true]] as const) {
        await broadcast(key, token, topics, 'forged', isPrivate);
      }
      const sender = as(session.access_token);
      const own = await subscribe(sender, `device:${phoneId}`);
      expect(own.status).toBe('SUBSCRIBED');
      await own.channel.send({ type: 'broadcast', event: 'forged', payload: {} });
      // 대조군. 같은 두 경로로 보낸 허용된 전송은 도착하므로 위의 거부는 보내지 못한 탓이 아니다.
      const publicSender = await subscribe(as(session.access_token), target, false);
      await publicSender.channel.send({ type: 'broadcast', event: 'socket', payload: {} });
      expect((await broadcast(secret, secret, topics, 'server', true)).status).toBe(202);
      await expect.poll(() => [kept.events, opened.events, open.events].map((events) => events.filter((event) => ['server', 'socket', 'forged'].includes(event)).sort()), { timeout: 15_000 })
        .toEqual([['server'], ['server'], ['forged', 'socket']]);

      ok(await browser.rpc('revoke_device', { p_device_id: phoneId }));
      const count = opened.events.length;
      await notifyUntil('after', () => kept.events.includes('after'));
      await sleep(2_000);
      expect(opened.events.slice(count)).toEqual([]);
      expect(kept.events).toContain('devices_changed');
      expect([...kept.events, ...opened.events]).not.toContain('forged');
      expect(open.events.filter((event) => !['forged', 'socket'].includes(event))).toEqual([]);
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
      const { auth, session } = await login(owner);
      const client = as(session.access_token);
      await registerBrowser(client, '로그아웃할 브라우저');
      expect(ok(await client.from('projects').select('id'))).toHaveLength(2);
      expect((await auth.signOut({ scope: 'local' })).error).toBeNull();
      expect(ok(await client.from('projects').select('id'))).toEqual([]);
    });
  });

  // Realtime은 첫 구독 때 알림을 저장할 자리를 만들므로 구독 시험 뒤에 둔다.
  describe('로그인이 끝난 기기', () => {
    let user: User;
    let main: SupabaseClient;
    let mainAuth: SupabaseClient['auth'];
    const addMac = async () => {
      const made = await login(user);
      const client = as(made.session.access_token);
      const pairing = await startPairing();
      expect(ok(await approve(main, pairing.code))).toBe(true);
      return { ...made, client, id: ok(await claim(client, pairing)) as string };
    };

    beforeAll(async () => {
      const made = await createUser();
      user = made.user;
      mainAuth = made.auth;
      main = as(made.session.access_token);
      await registerBrowser(main, '브라우저');
    });

    test('로그아웃, 비밀번호 변경, 세션이 남은 해제 뒤에는 조회·프로젝트 권한·알림이 모두 막힌다', async () => {
      const project = await add(main, 'projects', { name: '프로젝트' });
      const ends: [string, (made: Awaited<ReturnType<typeof addMac>>) => Promise<unknown>][] = [
        ['로그아웃', async ({ auth }) => expect((await auth.signOut({ scope: 'local' })).error).toBeNull()],
        ['비밀번호 변경', async () => {
          const password = randomUUID();
          expect((await mainAuth.updateUser({ password, current_password: user.password })).error).toBeNull();
          user.password = password;
        }],
        // 해제 함수는 세션까지 지운다. 세션 삭제가 빠져도 해제 표시만으로 막히는지 본다.
        ['세션이 남은 해제', ({ id }) => sql(`update public.devices set revoked_at = now() where id = '${id}'`)],
      ];
      for (const [name, end] of ends) {
        const made = await addMac();
        const account = await add(main, 'accounts', { device_id: made.id, provider: 'codex', alias: name });
        const folder = await add(main, 'project_folders', { project_id: project, device_id: made.id });
        await add(main, 'project_accounts', { project_id: project, account_id: account, tools: ['read'] });
        const allows = async () => ok(await main.rpc('project_allows', { p_project_id: project, p_account_id: account, p_folder_id: folder, p_tool: 'read' }));
        const notified = async () => {
          const count = `select count(*) from realtime.messages where topic = 'device:${made.id}'`;
          const before = Number(await sql(count));
          await sql(`select private.notify_devices('${user.id}', 'probe')`);
          return Number(await sql(count)) - before;
        };
        const live = async () => ok(await main.from('devices').select('live').eq('id', made.id).single()) as unknown;
        expect(await live(), name).toEqual({ live: true });
        expect([await allows(), await notified()], name).toEqual([true, 1]);
        expect(ok(await made.client.from('projects').select('id')), name).toHaveLength(1);
        await end(made);
        expect(await live(), name).toEqual({ live: false });
        expect([await allows(), await notified()], name).toEqual([false, 0]);
        expect(ok(await made.client.from('projects').select('id')), name).toEqual([]);
        expect((await made.client.rpc('register_browser', { p_name: '다시' })).error?.code, name).toBe('42501');
      }
      // 비밀번호를 바꾼 브라우저 자신은 남는다.
      expect(ok(await main.from('projects').select('id'))).toHaveLength(1);
    });

    test('README대로 비밀번호만 바꾸면 예전 비밀번호는 막히고 인증 앱과 기기는 남는다', async () => {
      const [reset] = await readmeSql('비밀번호만 잊었을 때');
      const password = await sql(reset!.replaceAll('사용자 ID', user.id));
      expect(password).toMatch(/^[0-9a-f]{32}$/);
      await expectOldPasswordRejected(user);
      user.password = password;
      expect(ok(await main.from('projects').select('id'))).toHaveLength(1);
      await registerBrowser(as((await signInMfa(user)).access_token), '새 비밀번호로 로그인');
    });

    test('다중 인증을 마치기 전에 받은 토큰은 세션이 aal2가 된 뒤에도 거부된다', async () => {
      const { auth, session } = await signIn(user);
      const before = as(session.access_token);
      const after = as((await verify(auth, user.factorId, user.totpSecret)).access_token);
      expect((await before.rpc('register_browser', { p_name: '이전 토큰' })).error?.message).toBe('SESSION_NOT_ALLOWED');
      await registerBrowser(after, '새 토큰');
      expect(ok(await after.from('projects').select('id'))).toHaveLength(1);
      expect(ok(await before.from('projects').select('id'))).toEqual([]);
    });

    test('해제가 진행되는 동안 온 등록·승인 요청은 해제가 끝난 뒤 다시 확인해 거부한다', async () => {
      const made = await login(user);
      const browser = as(made.session.access_token);
      const id = await registerBrowser(browser, '해제될 브라우저');
      const [approved, waiting] = [await startPairing(), await startPairing()];
      expect(ok(await approve(browser, approved.code))).toBe(true);
      const claimer = as((await signInMfa(user)).access_token);
      const late = await signInMfa(user);
      const lateId = JSON.parse(Buffer.from(late.access_token.split('.')[1]!, 'base64url').toString()).session_id as string;

      // revoke_device처럼 사용자 잠금을 먼저 얻고 해제한 뒤 잠시 커밋하지 않는다. 잠금 없이 권한을 보는 함수는 해제 전
      // 상태로 통과하므로, 아래 요청 가운데 하나라도 lock_user를 빠뜨리면 실패한다.
      const lock = `hashtextextended('${user.id}', 0)`;
      const revoking = sql(`begin; select pg_advisory_xact_lock(${lock});
        update public.devices set revoked_at = now() where id = '${id}';
        delete from auth.sessions where id = '${lateId}'; select pg_sleep(2); commit;`);
      const held = `select count(*) from pg_locks where locktype = 'advisory' and granted
        and ((classid::bigint << 32) | objid::bigint) = ${lock}`;
      await expect.poll(() => sql(held), { timeout: 1_500, interval: 50 }).toBe('1');
      const results = await Promise.all([
        browser.rpc('trust_factor', { p_factor_id: user.factorId }),
        browser.rpc('check_pairing', { p_code: waiting.code }),
        approve(browser, waiting.code),
        browser.rpc('revoke_device', { p_device_id: id }),
        claim(claimer, approved),
        as(late.access_token).rpc('register_browser', { p_name: '늦은 등록' }),
      ]);
      await revoking;
      expect(results.map(({ error }) => error?.message)).toEqual([
        'DEVICE_NOT_ALLOWED', 'DEVICE_NOT_ALLOWED', 'DEVICE_NOT_ALLOWED', 'DEVICE_NOT_ALLOWED', 'PAIRING_INVALID', 'SESSION_NOT_ALLOWED',
      ]);
    });
  });
});
