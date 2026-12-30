import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isRejection, isResponse, parseRequest, removeSecrets, type Operation, type Provider, type Rejection, type RequestOf, type ResponseOf } from '@iaser/contract';
import { createClient, isAuthRetryableFetchError, type SupabaseClient } from '@supabase/supabase-js';
import manifest from '../package.json' with { type: 'json' };
import { accountIds, checkAccount, isReleased, privateDir, releaseAccount, saveAccount, writeJson, type LocalStatus } from './accounts.ts';

// iaser 서버와의 연결. 실행기가 먼저 접속하고, 밖에서 이 Mac으로 들어오는 연결은 받지 않는다.

/** config.json. 공개 키(publishable)만 두고 로그인 토큰은 키체인에 둔다. */
export interface Config { url: string; key: string; deviceId: string }

/** 갱신 토큰을 두는 곳. 접근 토큰은 메모리에만 있다. */
export interface TokenStore { read(): Promise<string | undefined>; write(token: string): Promise<void>; clear(): Promise<void> }

/**
 * macOS 키체인. 토큰이 다른 프로세스에 보이는 명령 인수에 남지 않게 표준 입력으로 넘긴다.
 * shortcut: /usr/bin/security로 만든 항목이라 같은 사용자의 다른 프로그램도 security로 읽을 수 있다. 서명한 앱(K02)이 생기면 접근을 좁힌다.
 */
export function keychain(file?: string): TokenStore {
  const item = ['-a', 'iaser', '-s', 'app.iaser.runner'];
  const run = (args: string[], input = '') => {
    const running = promisify(execFile)('/usr/bin/security', args);
    running.child.stdin!.end(input);
    return running.then(({ stdout }) => stdout.trim(), (error: { code?: number }) => {
      if (error.code === 44) return undefined;
      // 원래 오류에는 명령이 실린다.
      throw new Error('KEYCHAIN_FAILED');
    });
  };
  const at = file ? [file] : [];
  return {
    read: () => run(['find-generic-password', ...item, '-w', ...at]),
    async write(token) {
      if (!/^[\w.-]+$/.test(token)) throw new Error('KEYCHAIN_FAILED');
      await run(['-i'], `add-generic-password -U ${item.join(' ')} -w ${token}${file ? ` "${file}"` : ''}\n`);
    },
    clear: async () => void (await run(['delete-generic-password', ...item, ...at])),
  };
}

interface Saved { access_token: string; refresh_token: string; expires_in?: number; expires_at: number }

/** Auth가 이 로그인을 더 받지 않는다는 코드. https://supabase.com/docs/guides/auth/debugging/error-codes */
const LOGIN_ENDED = ['refresh_token_not_found', 'refresh_token_already_used', 'session_not_found', 'session_expired'];

/**
 * 서버가 판정한 답만 돌려준다. 장애, 요청·사용량 제한, 일시 중지한 프로젝트와 중간 서버의 차단 화면은 닿지 못한 것으로 던진다.
 * 그대로 넘기면 클라이언트가 갱신 토큰이 거부된 것으로 보고 저장한 로그인을 지운다. 그래서 토큰 갱신은 새 토큰이나 위 코드가 있을 때만 넘긴다.
 */
async function reach(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const response = await fetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
  if (String(input).includes('/auth/v1/token?grant_type=refresh_token')) {
    const body = await response.clone().json().catch(() => null) as { access_token?: unknown; code?: unknown; error_code?: unknown } | null;
    const ended = response.status >= 400 && response.status < 500 && LOGIN_ENDED.some((code) => code === body?.code || code === body?.error_code);
    if (ended || (response.ok && body?.access_token)) return response;
    throw new Error('OFFLINE');
  }
  const judged = response.status < 500 && ![402, 408, 429].includes(response.status) && response.headers.get('content-type')?.includes('json');
  if (response.ok || judged) return response;
  throw new Error('OFFLINE');
}

/** 저장한 갱신 토큰으로 여는 클라이언트. 토큰이 바뀔 때마다 store에 다시 적는다. */
export async function connect({ url, key }: Pick<Config, 'url' | 'key'>, store: TokenStore, autoRefreshToken = true): Promise<SupabaseClient> {
  const token = await store.read();
  // 만료된 세션으로 넣어 첫 요청에서 갱신하게 한다.
  let saved: Saved | undefined = token ? { access_token: '', refresh_token: token, expires_at: 1 } : undefined;
  // 저장에 성공한 토큰. 저장하지 못했으면 다음에 세션을 읽을 때 다시 쓴다.
  let stored = token;
  const persist = async () => {
    const next = saved?.refresh_token;
    if (!next || next === stored) return;
    await store.write(next);
    stored = next;
  };
  const name = 'iaser';
  return createClient(url, key, {
    auth: {
      storageKey: name,
      autoRefreshToken,
      detectSessionInUrl: false,
      storage: {
        async getItem(item) {
          if (item !== name) return null;
          await persist().catch(() => undefined);
          return saved ? JSON.stringify(saved) : null;
        },
        async setItem(item, value) {
          if (item !== name) return;
          const next = JSON.parse(value) as Saved;
          const changed = next.refresh_token !== saved?.refresh_token;
          // 서버의 만료 시각을 그대로 쓰면 이 Mac의 시계가 틀릴 때 만료된 토큰을 계속 쓴다.
          if (changed && next.expires_in) next.expires_at = Math.floor(Date.now() / 1000) + next.expires_in;
          saved = next;
          await persist();
        },
        async removeItem(item) {
          if (item !== name) return;
          saved = undefined;
          stored = undefined;
          await store.clear();
        },
      },
    },
    global: { fetch: reach },
  });
}

/** 서버의 오류를 코드만 남겨 던진다. 원문에는 보낸 값이 섞일 수 있다. */
function unwrap<T>({ data, error }: { data: T; error: { message: string } | null }): NonNullable<T> {
  if (error) throw new Error(/^[A-Z_]+$/.test(error.message) ? error.message : 'SERVER_FAILED');
  return data as NonNullable<T>;
}

/** 등록을 마친 뒤 서버의 상태를 바꾸는 호출은 모두 여기를 거친다. 글에서 비밀값 형식을 지우고 보낸다. */
async function send(client: SupabaseClient, name: string, args: Record<string, string | undefined>): Promise<void> {
  const clean = Object.entries(args).map(([field, value]) => [field, value && removeSecrets(value)]);
  unwrap(await client.rpc(name, Object.fromEntries(clean) as Record<string, string>));
}

type Bare<R> = R extends unknown ? Omit<R, 'v' | 'op' | 'id'> : never;
export type Body<Op extends Operation> = Bare<RequestOf<Op>>;

/**
 * 규격의 연산 하나를 보낸다. 규격에 없는 필드는 보내지 않는다. 답을 받지 못하면 같은 요청 ID로 tries번까지 보내고 그래도 없으면 던진다.
 * 거부와 상태 응답은 모양이 겹치므로 부르는 쪽이 상태와 코드를 함께 본다.
 */
export async function request<Op extends Operation>(client: SupabaseClient, op: Op, body: Body<Op>, tries = 1): Promise<ResponseOf<Op> | Rejection> {
  const message = { v: 1, op, id: randomUUID(), ...body };
  if (!parseRequest(message).ok) throw new Error('INVALID_REQUEST');
  for (let left = tries; ; left -= 1) {
    try {
      const answer: unknown = unwrap(await client.rpc(op, message));
      if (isResponse(op, answer) || isRejection(answer)) return answer;
      throw new Error('SERVER_FAILED');
    } catch (error) {
      if (left <= 1) throw error;
      await sleep(1_000);
    }
  }
}

/** 큐에서 이 Mac의 대기 단계를 받는다. 받은 단계는 30초 동안 다시 오지 않는다. */
export const nextSteps = async (client: SupabaseClient) => unwrap(await client.rpc('next_steps')) as string[];

/** 사유가 풀린 것을 확인한 뒤에만 부른다. 큐로 돌아간 시도의 수를 답한다. */
export const requeueWaiting = async (client: SupabaseClient, accountId: string, code: string) =>
  unwrap(await client.rpc('requeue_waiting', { p_account_id: accountId, p_code: code })) as number;

interface ServerAccount { id: string; provider: Provider; alias: string; status: string; released_at: string | null }

/** 서버가 이 기기를 등록된 것으로 보는지와 이 기기의 계정. 해제됐거나 로그인이 끝났으면 undefined다. 서버에 닿지 못하면 던진다. */
async function fetchAccounts(client: SupabaseClient, deviceId: string): Promise<ServerAccount[] | undefined> {
  const { data: { session }, error } = await client.auth.getSession();
  if (error && isAuthRetryableFetchError(error)) throw new Error('OFFLINE');
  if (!session) return undefined;
  // 기기와 계정을 한 번에 읽는다. 따로 읽으면 그사이 기기가 해제됐을 때 빈 계정 목록을 모두 해제된 것으로 오해한다.
  const found = await client.from('devices').select('id, accounts(id, provider, alias, status, released_at)').eq('id', deviceId).limit(1);
  return (unwrap(found) as { accounts: ServerAccount[] }[])[0]?.accounts;
}

export interface Prompt { ask(question: string): Promise<string>; askSecret(question: string): Promise<string>; say(line: string): void }

/** 코드를 띄우고, 브라우저에서 승인하는 동안 이 Mac에서 로그인해 등록을 마친다. 살아 있는 등록의 공개 키만 바꿨으면 기기 ID가 그대로다. */
export async function register(
  root: string, { url, key }: Pick<Config, 'url' | 'key'>, store: TokenStore, { ask, askSecret, say }: Prompt, previous?: Config,
): Promise<Config> {
  await privateDir(root);
  // 등록이 살아 있을 때 다시 등록하면 기존 계정이 모두 해제된다. 같은 서버인데 공개 키만 바뀌었으면 새 키로 묻고 키만 바꾼다.
  if (previous) {
    const known = new URL(previous.url).origin === new URL(url).origin ? { ...previous, key } : previous;
    const alive = await connect(known, store, false).then((client) => fetchAccounts(client, known.deviceId)).catch(({ message }: Error) => {
      throw new Error(message === 'KEYCHAIN_FAILED' ? message : 'REGISTRATION_UNCONFIRMED');
    });
    if (alive) {
      if (known.key === previous.key) throw new Error('ALREADY_REGISTERED');
      await writeJson(join(root, 'config.json'), known);
      return known;
    }
  }
  const released = await Promise.all((await accountIds(root)).map((id) => isReleased(root, id).catch(() => false)));
  const left = released.filter((done) => !done).length;
  if (left && !/^y(es)?$/i.test(await ask(`다시 등록하면 이 Mac의 기존 계정 ${left}개가 모두 해제되고 공식 클라이언트에서 로그아웃됩니다. 계속할까요? [y/N] `))) {
    throw new Error('CANCELLED');
  }

  const response = await fetch(new URL('/functions/v1/start-pairing', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runner_version: manifest.version }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(response.status === 429 ? 'TOO_MANY_ATTEMPTS' : 'SERVER_FAILED');
  const pairing = (await response.json()) as { request_id: string; code: string; secret: string; expires_at: string };
  say(`등록 코드  ${pairing.code}  (10분 동안 유효)`);
  say('1. 브라우저의 ‘Mac 등록’ 화면에 이 등록 코드를 넣고 승인하세요.');
  say('2. 승인한 뒤 여기에서 같은 iaser 계정으로 로그인하세요. Codex나 Claude 계정이 아닙니다.');

  await store.clear();
  const client = await connect({ url, key }, store, false);
  try {
    const signedIn = await client.auth.signInWithPassword({ email: await ask('iaser 이메일: '), password: await askSecret('iaser 비밀번호(입력해도 보이지 않음): ') });
    if (signedIn.error) throw new Error(isAuthRetryableFetchError(signedIn.error) ? 'OFFLINE' : 'LOGIN_FAILED');
    const { data: factors } = await client.auth.mfa.listFactors();
    const code = await askSecret('휴대폰 인증 앱의 6자리 숫자(등록 코드 아님, 보이지 않음): ');
    let verified = false;
    // 인증 앱이 여럿이면 어느 앱의 코드인지 모르므로 차례로 확인한다.
    for (const { id } of factors?.totp ?? []) {
      verified = !(await client.auth.mfa.challengeAndVerify({ factorId: id, code })).error;
      if (verified) break;
    }
    if (!verified) throw new Error('CODE_FAILED');
    say('브라우저의 승인을 기다립니다.');
    for (;;) {
      const claimed = await client.rpc('claim_mac', { p_request_id: pairing.request_id, p_secret: pairing.secret });
      if (claimed.error?.message !== 'PAIRING_PENDING') {
        const config = { url, key, deviceId: unwrap(claimed) as string };
        await writeJson(join(root, 'config.json'), config);
        return config;
      }
      await sleep(3_000);
    }
  } catch (error) {
    await client.auth.signOut({ scope: 'local' });
    throw error;
  }
}

const RECHECK_MS = 10 * 60_000;
export type Checks = Map<string, { status: LocalStatus; at: number; note?: string }>;

/**
 * 서버의 계정 목록을 이 Mac에 맞추고 연결 상태를 보고한다. 등록이 끝났으면 false다.
 * 서버에서 해제했거나 목록에 없는 계정은 이 Mac에서도 해제한다. 계정 하나의 실패가 다른 계정을 막지 않는다.
 */
export async function sync(
  client: SupabaseClient, root: string, deviceId: string, checks: Checks, log: (line: string) => void, parent = process.env,
): Promise<boolean> {
  const accounts = await fetchAccounts(client, deviceId);
  if (!accounts) return false;
  const live = accounts.filter((account) => !account.released_at);
  const failed = (alias: string, { message }: Error, note?: string) =>
    log(`${alias}: 처리하지 못했습니다(${/^[A-Z_]+$/.test(message) ? message : 'LOCAL_FAILED'}).${noteText(note)}`);
  const each = async (alias: string, work: () => Promise<void>) => work().catch((error: Error) => failed(alias, error));

  for (const id of await accountIds(root)) {
    if (live.some((account) => account.id === id)) continue;
    const known = accounts.find((account) => account.id === id);
    const name = known?.alias ?? id;
    await each(name, async () => {
      const first = !(await isReleased(root, id));
      // 등록부가 깨졌으면 공급자를 몰라 로그아웃할 수 없다. 서버에 남아 있는 동안 되살린다.
      if (known) await saveAccount(root, known).catch(() => undefined);
      if (!(await releaseAccount(root, id, parent))) log(`${name}: 해제했지만 로그아웃을 확인하지 못했습니다. 다시 시도합니다.`);
      else if (first) log(`${name}: 해제하고 로그아웃했습니다.`);
    });
  }
  for (const account of live) {
    await each(account.alias, async () => {
      const last = checks.get(account.id);
      const fresh = last && last.status !== 'unconfirmed' && last.status === account.status && Date.now() - last.at < RECHECK_MS;
      const result = await saveAccount(root, account).then(() => (fresh ? undefined : checkAccount(root, account.id, parent))).catch((error: Error) => {
        // 이 Mac에서 처리하지 못한 계정도 서버에 확인 실패로 알려 새 지시를 막는다.
        const cause = error.message === 'NOT_SENT' && error.cause instanceof Error ? error.cause.message : '';
        const note = /^[A-Z_\d]+$/.test(cause) ? cause : undefined;
        if (last?.status !== 'unconfirmed' || (note && note !== last.note)) failed(account.alias, error, note);
        return { status: 'unconfirmed' as const, login: undefined, note: note ?? last?.note, logged: true };
      });
      if (!result || result.status === 'released') return;
      const { status, login, note } = result;
      await send(client, 'report_account', { p_account_id: account.id, p_status: status, p_login: login });
      checks.set(account.id, { status, at: Date.now(), note });
      if (last?.status !== status || (note !== last.note && !('logged' in result))) log(`${account.alias}: ${STATUS_TEXT[status]}${'logged' in result ? '' : noteText(note)}`);
    });
  }
  return true;
}

export const STATUS_TEXT: Record<LocalStatus, string> = {
  connected: '연결됨',
  signed_out: '로그인 필요',
  mismatch: '처음 연결한 계정과 다른 계정으로 로그인됨. 실행하지 않음',
  not_subscription: '구독 로그인이 아님(API 키 등). 실행하지 않음',
  unconfirmed: '로그인한 계정을 확인하지 못함. 실행하지 않음',
  released: '해제함',
};

const NOTES: Record<string, string> = {
  TIMEOUT: '공식 클라이언트가 30초 안에 답하지 않음',
  NOT_STARTED: '공식 클라이언트를 띄우지 못함',
  NO_ANSWER: '공식 클라이언트가 답하지 않고 끝남',
  BAD_ANSWER: '답의 형식이 다름',
  REFUSED: '공식 클라이언트가 조회를 거부함',
  WRONG_HOME: '다른 설정 폴더로 답함',
  NO_WORKSPACE: '이메일이나 작업 공간을 알려 주지 않음',
  SUBJECT_BROKEN: '고정한 주체의 기록이 깨짐',
  SUBJECT_INCOMPLETE: '고정한 주체와 견줄 값이 빠짐',
  NO_SPACE: '디스크 여유 공간이 1GB보다 적음',
  HASH_MISMATCH: '받은 배포본의 해시가 다름',
  CONNECT_FAILED: '배포본을 받을 서버에 연결하지 못함',
  STALLED: '배포본을 받다가 멈춤',
  INSTALL_FAILED: '받은 배포본을 풀거나 옮기지 못함',
};
/** 기록에 덧붙일 까닭. 모르는 낱말(EXIT_1, SIGKILL, HTTP_404 등)은 그대로 적는다. */
export const noteText = (note?: string) => {
  if (!note) return '';
  if (note.startsWith('PLAN_')) return ` 요금제 ${note.slice(5)}은(는) 사용량이 포함되는지 확인하지 못해 실행할 때마다 비용 승인이 필요합니다.`;
  return ` 이유: ${NOTES[note] ?? note}.`;
};
