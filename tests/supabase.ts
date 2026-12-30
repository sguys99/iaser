import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { expect } from 'vitest';

// DB 시험이 함께 쓰는 연결과 사용자·기기 준비.

export const exec = promisify(execFile);

export const { B02_API_URL: api = '', B02_DB_URL: db = '', B02_KEY: key = '', B02_SECRET: secret = '' } = process.env;
export const ready = Boolean(api && db && key && secret);
export const skipped = 'B02_* 환경 변수가 없어 건너뜀. DB 시험은 GitHub Actions의 db 작업에서 돈다';
if (!ready) {
  if (process.env.CI) throw new Error('CI에서는 DB 권한 시험을 건너뛸 수 없다. B02_* 환경 변수를 확인한다.');
  console.warn(skipped);
}
// 사용자와 기기를 만들고 지우므로 실제 프로젝트에는 절대 연결하지 않는다.
for (const url of [api, db].filter(Boolean)) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('임시 Supabase에서만 돌린다.');
}

/** 인증 앱이 만드는 6자리 코드(RFC 6238). */
export function totp(base32: string, now = Date.now()): string {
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

const clients: SupabaseClient[] = [];

/** 이미 발급된 토큰 하나로만 요청하는 클라이언트. 토큰을 갱신하지 않는다. */
export const as = (token: string | null) => {
  const client = createClient(api, key, { accessToken: async () => token });
  clients.push(client);
  return client;
};
export const admin = ready ? createClient(api, secret, { auth: { persistSession: false, autoRefreshToken: false } }) : (null as never);

/** 관리자 DB 연결. 준비, 시간 이동과 결과 확인에만 쓴다. */
export const sql = async (query: string) =>
  (await exec('psql', [db, '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', query])).stdout.trim();

/** 관리자만 읽을 수 있는 테이블까지 본다. */
export const root = async (query: string) =>
  (await exec('psql', [db.replace('//postgres:', '//supabase_admin:'), '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', query])).stdout.trim();

/** 사용자 잠금을 쥔 채 query를 실행하고 잠시 뒤 커밋한다. 그동안 보낸 요청은 잠금에서 기다린다. */
export const holdLock = async (userId: string, query: string) => {
  const lock = `hashtextextended('${userId}', 0)`;
  const done = sql(`begin; select pg_advisory_xact_lock(${lock}); ${query}; select pg_sleep(1.5); commit;`);
  await expect.poll(() => sql(`select count(*) from pg_locks where locktype = 'advisory' and granted
    and ((classid::bigint << 32) | objid::bigint) = ${lock}`), { timeout: 1_200, interval: 50 }).toBe('1');
  return { done };
};

/**
 * 이 글이 든 열의 목록을 찾는 SQL. 열은 형식과 상관없이 카탈로그에서 찾으므로 새 테이블도 저절로 본다. bytea는 16진수로 찾는다.
 * 시스템 카탈로그는 클라이언트의 글을 담지 않아 뺀다. 실행한 SQL을 모으는 pg_stat_statements는 뷰지만 본다.
 */
export const find = (text: string) => `select coalesce(string_agg(place, ' ' order by place), '') from (
  select c.relnamespace::regnamespace || '.' || c.relname || '.' || a.attname as place, (xpath('/row/n/text()', query_to_xml(format(
      'select count(*) as n from %s where %I::text ~ %L', c.oid::regclass, a.attname, '${text}|${Buffer.from(text).toString('hex')}'
    ), false, true, '')))[1]::text::int as n
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where (c.relkind in ('r', 'm') or c.relname = 'pg_stat_statements')
      and c.relnamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
) found where n > 0`;

export interface User { id: string; email: string; password: string; factorId: string; totpSecret: string }
export interface Session { access_token: string; refresh_token: string }

export const signIn = async (user: User) => {
  const auth = createClient(api, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await auth.auth.signInWithPassword(user);
  if (error) throw error;
  return { auth: auth.auth, session: data.session as Session };
};

export const verify = async (auth: SupabaseClient['auth'], factorId: string, totpSecret: string): Promise<Session> => {
  const { data, error } = await auth.mfa.challengeAndVerify({ factorId, code: totp(totpSecret) });
  if (error) throw error;
  return data;
};

export type Factor = Pick<User, 'factorId' | 'totpSecret'>;

/** 비밀번호와 인증 앱으로 새로 로그인한다. 따로 주지 않으면 첫 인증 앱을 쓴다. */
export const login = async (user: User, { factorId, totpSecret }: Factor = user) => {
  const { auth } = await signIn(user);
  return { auth, session: await verify(auth, factorId, totpSecret) };
};
export const signInMfa = async (user: User): Promise<Session> => (await login(user)).session;

/** 인증 앱을 새로 등록하고 확인까지 마친다. */
export const enroll = async (auth: SupabaseClient['auth']): Promise<Factor & { session: Session }> => {
  const { data, error } = await auth.mfa.enroll({ factorType: 'totp', friendlyName: randomUUID() });
  if (error) throw error;
  return { factorId: data.id, totpSecret: data.totp.secret, session: await verify(auth, data.id, data.totp.secret) };
};

export const createUser = async () => {
  const user: User = { id: '', email: `b02-${randomUUID()}@example.com`, password: randomUUID(), factorId: '', totpSecret: '' };
  const { data, error } = await admin.auth.admin.createUser({ email: user.email, password: user.password, email_confirm: true });
  if (error) throw error;
  user.id = data.user.id;
  const { auth } = await signIn(user);
  const { session, ...factor } = await enroll(auth);
  return { user: Object.assign(user, factor), auth, session };
};

export const ok = <T>({ data, error }: { data: T; error: unknown }) => {
  expect(error).toBeNull();
  return data as NonNullable<T>;
};
export const registerBrowser = async (client: SupabaseClient, name: string): Promise<string> =>
  ok(await client.rpc('register_browser', { p_name: name }));

export interface Pairing { request_id: string; code: string; secret: string; expires_at: string }
export const startPairing = async (): Promise<Pairing> =>
  ok(await admin.rpc('start_pairing', { p_runner_version: '0.1.0' }).single()) as Pairing;

export const approve = (client: SupabaseClient, code: string) =>
  client.rpc('approve_pairing', { p_code: code, p_name: '작업용 Mac' });
export const claim = (client: SupabaseClient, pairing: Pairing, value = pairing.secret) =>
  client.rpc('claim_mac', { p_request_id: pairing.request_id, p_secret: value });

/** 클라이언트가 만드는 행은 user_id를 보내지 않는다. */
export const add = async (client: SupabaseClient, table: string, row: Record<string, unknown>): Promise<string> =>
  (ok(await client.from(table).insert(row).select('*').single()) as { id: string }).id;

/** 연결 확인까지 마친 계정. 실제로는 그 Mac의 실행기가 report_account로 보고한다. */
export const addAccount = async (client: SupabaseClient, deviceId: string, alias = '코덱스-개발') => {
  const id = await add(client, 'accounts', { device_id: deviceId, provider: 'codex', alias });
  await sql(`update public.accounts set status = 'connected', checked_at = now() where id = '${id}'`);
  return id;
};

/** 사용자가 브라우저에서 이 참조를 신뢰함으로 등록한 폴더. 신뢰를 바꾸는 함수는 R01 시험이 본다. */
export const addFolder = async (client: SupabaseClient, projectId: string, deviceId: string, scopeRef = 'scope1') => {
  const id = await add(client, 'project_folders', { project_id: projectId, device_id: deviceId });
  await sql(`update public.project_folders set scope_ref = '${scopeRef}' where id = '${id}'`);
  return id;
};

export const closeClients = async () => {
  await Promise.all(clients.map((client) => client.removeAllChannels()));
};
