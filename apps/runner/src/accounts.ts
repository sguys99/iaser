import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AccountStatus, Provider } from '@iaser/contract';
import manifest from '../package.json' with { type: 'json' };
import { openClient } from './clients.ts';
import { stopAccountRuns } from './runs.ts';

// 이 Mac의 계정 등록부. 계정마다 폴더 하나를 쓴다.
//
//   accounts/<계정 ID>/account.json  공급자와 별칭. 상주 실행기가 서버 목록으로 만든다
//                     subject.json  처음 로그인한 주체. 한 번만 만들고 바꾸지 않는다
//                     released      있으면 해제한 계정이다. 지우지 않는다
//                     signed-out    해제한 뒤 공식 클라이언트의 로그아웃까지 확인했다
//                     busy.lock     실행하는 동안 함께 쥐고 로그인하는 동안 혼자 쥔다. 내용은 없다
//                     home/         공식 클라이언트의 설정 폴더(CODEX_HOME, CLAUDE_CONFIG_DIR)
//
// 로그인과 자격 증명은 공식 클라이언트가 다룬다. iaser는 home 안의 파일과 클라이언트의 키체인 항목을 읽지 않는다.

export interface Account { id: string; provider: Provider; alias: string }

/** 로그인 주체. workspace는 Codex의 ChatGPT 작업 공간, Claude의 조직이다. 공식 클라이언트가 알려 주지 않은 값은 null이다. */
export interface Subject { email: string; user: string | null; workspace: string | null }

/** why는 확인하지 못한 까닭이다. 정한 낱말만 쓰고 답의 내용은 넣지 않는다. plan은 Codex의 요금제다. */
type Login = { subject: Subject; plan?: unknown } | { status: 'signed_out' | 'not_subscription' } | { status: 'unconfirmed'; why: string };
export type LocalStatus = Exclude<AccountStatus, 'unchecked'> | 'released';

const CLIENT_TIMEOUT_MS = 30_000;
const RETRY_AFTER_MS = 1_000;
/** 클라이언트가 온전히 답했으므로 다시 물어도 같은 것. */
const ANSWERED = ['WRONG_HOME', 'NO_WORKSPACE'];
/** 좌석이나 개인 구독으로 사용량이 포함되는 요금제. 나머지는 사용량 과금이거나 확인하지 못했다. self_serve_business_prolite는 5시간 한도가 없는 Business 좌석으로 추정한다(2026-12-30 사용자 승인). */
export const INCLUDED_PLANS: unknown[] = ['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'business', 'self_serve_business_prolite', 'edu'];
/** 스스로 새 버전으로 바뀌지 않게 한다. Claude Code는 clientEnv의 DISABLE_UPDATES로 끈다. */
export const CODEX_OPTIONS = ['-c', 'check_for_update_on_startup=false'];
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 다른 곳을 가리키는 링크, 다른 사용자의 폴더, 다른 사용자가 바꿀 수 있던 폴더면 던진다. */
export async function checkDir(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || info.mode & 0o022) throw new Error('FOLDER_NOT_PRIVATE');
}

/** 소유자만 읽는 폴더로 만든다. */
export async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await checkDir(path);
  await chmod(path, 0o700);
  return realpath(path);
}

const accountPath = (root: string, id: string) => {
  if (!UUID.test(id)) throw new Error('ACCOUNT_NOT_FOUND');
  return join(root, 'accounts', id);
};

/** 이미 있는 계정 폴더. 링크로 바뀌었으면 다른 계정의 폴더를 쓰게 되므로 던진다. */
async function accountDir(root: string, id: string): Promise<string> {
  const dir = accountPath(root, id);
  try {
    await checkDir(join(root, 'accounts'));
    await checkDir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('ACCOUNT_NOT_FOUND', { cause: error });
    throw error;
  }
  return dir;
}
export const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

/** 없으면 undefined, 깨졌으면 null이다. */
export async function readJson(path: string): Promise<Record<string, unknown> | null | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> | null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** 쓰다 끊겨도 반쪽 파일이 남지 않게 옆에 써서 디스크까지 내린 뒤 옮긴다. 같은 파일을 함께 적어도 서로의 초안을 건드리지 않는다. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  const draft = `${path}.${randomUUID()}`;
  try {
    await writeFile(draft, JSON.stringify(value), { mode: 0o600, flush: true });
    await rename(draft, path);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
}

/** 프로세스가 어떻게 끝나든 운영체제가 푸는 잠금. Node에 flock이 없어 SQLite의 파일 잠금을 쓴다. 저장하는 내용은 없다. 이미 쥔 쪽이 있으면 undefined다. */
export function lockFile(path: string, shared = false): DatabaseSync | undefined {
  const file = new DatabaseSync(path, { timeout: 0 });
  try {
    // 읽기 거래를 연 채로 두면 여럿이 함께 쥐고, 혼자 쥐려는 쪽만 막는다.
    file.exec(shared ? 'BEGIN; SELECT * FROM sqlite_master' : 'BEGIN EXCLUSIVE');
    return file;
  } catch (error) {
    file.close();
    // 5는 SQLITE_BUSY다.
    if ((error as { errcode?: number }).errcode === 5) return undefined;
    throw error;
  }
}

/** 실행은 함께, 로그인은 혼자 쥔다. 실행 중에 로그인을 바꾸거나 로그인하는 중에 실행하지 않게 ACCOUNT_BUSY로 던진다. */
export async function holdAccount(root: string, id: string, use: 'run' | 'login'): Promise<DatabaseSync> {
  const held = lockFile(join(await accountDir(root, id), 'busy.lock'), use === 'run');
  if (!held) throw new Error('ACCOUNT_BUSY');
  return held;
}

/** 이미 고정한 주체가 있으면 EEXIST로 실패한다. */
async function pinSubject(dir: string, subject: Subject): Promise<void> {
  const draft = join(dir, `subject.${process.pid}`);
  await writeFile(draft, JSON.stringify(subject), { mode: 0o600 });
  try {
    await link(draft, join(dir, 'subject.json'));
  } finally {
    await rm(draft);
  }
}

export async function saveAccount(root: string, { id, provider, alias }: Account): Promise<void> {
  const dir = accountPath(root, id);
  await privateDir(join(root, 'accounts'));
  await privateDir(dir);
  await privateDir(join(dir, 'home'));
  await writeJson(join(dir, 'account.json'), { id, provider, alias });
}

async function readAccount(dir: string, id: string): Promise<Account> {
  const { id: saved, provider, alias } = (await readJson(join(dir, 'account.json'))) ?? {};
  if (saved !== id || (provider !== 'codex' && provider !== 'claude') || typeof alias !== 'string') throw new Error('ACCOUNT_NOT_FOUND');
  return { id, provider, alias };
}

/** 이 Mac에 폴더가 있는 계정 ID. 해제했거나 등록부가 깨진 것도 들어 있다. */
export async function accountIds(root: string): Promise<string[]> {
  const names = await readdir(join(root, 'accounts')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return names.filter((name) => UUID.test(name));
}

/** 해제한 계정까지 모두. 등록부가 깨진 계정은 뺀다. 해제하지 않았으면 상주 실행기가 서버 목록으로 다시 만든다. */
export async function listAccounts(root: string): Promise<(Account & { released: boolean })[]> {
  const accounts = await Promise.all((await accountIds(root)).map(async (id) => {
    try {
      return { ...await readAccount(await accountDir(root, id), id), released: await isReleased(root, id) };
    } catch {
      return undefined;
    }
  }));
  return accounts.filter((account) => account !== undefined);
}

export const isReleased = async (root: string, id: string) => exists(join(await accountDir(root, id), 'released'));

/**
 * pnpm이 스크립트를 돌릴 때 앞에 붙인 폴더를 뺀다. 의존성이 넣은 같은 이름의 프로그램이 공식 클라이언트 대신 뜰 수 있다.
 * 상대 경로도 뺀다. 작업 사본에서 띄우면 사본에 든 프로그램을 찾는다.
 */
export const clientPath = (path = '') =>
  path.split(delimiter).filter((dir) => isAbsolute(dir) && !dir.split('/').some((name) => name === 'node_modules' || name === 'node-gyp-bin')).join(delimiter);

/**
 * 공식 클라이언트에 넘기는 환경 변수의 전부. 부모의 값은 아래 이름만 물려준다. ANTHROPIC_API_KEY, OPENAI_API_KEY, CODEX_HOME처럼
 * 다른 계정이나 종량제 API로 바꾸는 값이 섞이지 않는다.
 */
function clientEnv(provider: Provider, dir: string, home: string, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM']
    .flatMap((name) => (parent[name] === undefined ? [] : [[name, parent[name]]]));
  return {
    ...Object.fromEntries(kept),
    PATH: clientPath(parent.PATH),
    ...(provider === 'codex' ? { CODEX_HOME: home } : {
      CLAUDE_CONFIG_DIR: home,
      // 구독 로그인이 만료되면 Claude Code가 ~/.config/anthropic의 프로필(종량제)로 넘어간다. 없는 폴더를 가리켜 막는다.
      ANTHROPIC_CONFIG_DIR: join(dir, 'no-profile'),
      DISABLE_UPDATES: '1',
    }),
  };
}

export interface Client { root: string; account: Account; home: string; env: NodeJS.ProcessEnv }

async function client(root: string, id: string, parent: NodeJS.ProcessEnv): Promise<Client> {
  const dir = await accountDir(root, id);
  const account = await readAccount(dir, id);
  const home = await privateDir(join(dir, 'home'));
  return { root, account, home, env: clientEnv(account.provider, dir, home, parent) };
}

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);

/**
 * 전용 클라이언트를 뒤에서 띄워 입력을 넣고, 표준 출력의 줄마다 onLine을 부르며 끝나기를 기다린다. onLine이 참을 내면 바로 끝낸다.
 * 클라이언트가 띄운 프로세스까지 함께 끝나게 프로세스 묶음을 따로 만든다. npm으로 설치한 codex는 실제 프로그램을 자식으로 띄운다.
 * 스스로 정상 종료했으면 undefined, 아니면 그 까닭이다. 묶음에서 빠져나간 프로세스가 출력을 쥐고 있어도 제한 시간이 지나면 기다리지 않는다.
 */
async function ask({ root, account, home, env }: Client, args: string[], input = '', onLine: (line: string) => boolean = () => false) {
  const { file } = await openClient(root, account.provider);
  return new Promise<string | undefined>((resolve) => {
    const child = spawn(file, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        // 이미 끝났거나 뜨지 못했다.
      }
    };
    const finish = (failure?: string) => {
      clearTimeout(timer);
      resolve(failure);
    };
    const timer = setTimeout(() => {
      kill('SIGKILL');
      child.stdout.destroy();
      finish('TIMEOUT');
    }, CLIENT_TIMEOUT_MS);
    child.on('error', () => finish('NOT_STARTED'));
    child.on('close', (code, signal) => finish(code === 0 ? undefined : signal ?? `EXIT_${code}`));
    child.stdin.on('error', () => undefined);
    child.stdin.write(input);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (onLine(line)) child.stdin.end(() => kill('SIGTERM'));
    });
  });
}

/** App Server가 account/read로 답한 로그인. */
export function readCodexAccount(result: Record<string, unknown>): Login {
  const account = result.account as Record<string, unknown> | null | undefined;
  if (account === undefined) return { status: 'unconfirmed', why: 'BAD_ANSWER' };
  // 다른 모델 제공자로 설정돼 있으면 로그인이 없어도 실행되므로 구독이 아니다.
  if (result.requiresOpenaiAuth !== true) return { status: 'not_subscription' };
  if (account === null) return { status: 'signed_out' };
  if (account.type !== 'chatgpt') return { status: 'not_subscription' };
  const email = text(account.email);
  const routing = result.workspaceRouting as { chatgptAccountId?: unknown } | null | undefined;
  const workspace = text(routing?.chatgptAccountId);
  // 작업 공간을 고르지 않은 로그인은 null로 온다. 어느 조직으로 실행될지 알 수 없다.
  return email && workspace ? { subject: { email, user: text(result.userId), workspace }, plan: account.planType } : { status: 'unconfirmed', why: 'NO_WORKSPACE' };
}

/** App Server의 account/read. https://learn.chatgpt.com/docs/app-server */
async function codexLogin(run: Client): Promise<Login> {
  type Message = { id?: number; error?: unknown; result?: Record<string, unknown> };
  const messages = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'iaser', version: manifest.version } } },
    { method: 'initialized' },
    { id: 2, method: 'account/read', params: { refreshToken: false } },
  ];
  const read = (line: string): Login | undefined => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return { status: 'unconfirmed', why: 'BAD_ANSWER' };
    }
    if (message.id !== 1 && message.id !== 2) return undefined;
    const { result } = message;
    if (!result) return { status: 'unconfirmed', why: 'REFUSED' };
    if (message.id === 1) return result.codexHome === run.home ? undefined : { status: 'unconfirmed', why: 'WRONG_HOME' };
    return readCodexAccount(result);
  };
  let login: Login | undefined;
  const failure = await ask(run, [...CODEX_OPTIONS, 'app-server'], messages.map((message) => `${JSON.stringify(message)}\n`).join(''), (line) => {
    login ??= read(line);
    return login !== undefined;
  });
  return login ?? { status: 'unconfirmed', why: failure ?? 'NO_ANSWER' };
}

/** `claude auth status`. 로그인하지 않았으면 종료 코드가 1이지만 답은 같은 JSON이다. */
async function claudeLogin(run: Client): Promise<Login> {
  let output = '';
  const failure = await ask(run, ['auth', 'status', '--json'], '', (line) => {
    output += line;
    return false;
  });
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(output) as Record<string, unknown>;
  } catch {
    return { status: 'unconfirmed', why: failure ?? 'BAD_ANSWER' };
  }
  if (status.configDirectory !== run.home) return { status: 'unconfirmed', why: 'WRONG_HOME' };
  if (status.loggedIn === false) return { status: 'signed_out' };
  if (status.loggedIn !== true || failure) return { status: 'unconfirmed', why: failure ?? 'BAD_ANSWER' };
  if (status.authMethod !== 'claude.ai' || status.apiProvider !== 'firstParty' || status.apiKeySource) return { status: 'not_subscription' };
  const [email, workspace] = [text(status.email), text(status.orgId)];
  return email && workspace ? { subject: { email, user: null, workspace } } : { status: 'unconfirmed', why: 'NO_WORKSPACE' };
}

/** 클라이언트가 제대로 답하지 못했으면 한 번만 다시 묻는다. 로그아웃이나 다른 주체처럼 온전한 답은 그대로 믿는다. */
async function readLogin(run: Client): Promise<Login> {
  const read = run.account.provider === 'codex' ? codexLogin : claudeLogin;
  const login = await read(run);
  if (!('why' in login) || ANSWERED.includes(login.why)) return login;
  await sleep(RETRY_AFTER_MS);
  return read(run);
}

/** 글자 그대로 대조한다. 한쪽에만 있는 값이 있으면 같은 주체인지 알 수 없다. */
function compare(pinned: Subject, now: Subject): 'connected' | 'mismatch' | 'unconfirmed' {
  const different = (['email', 'user', 'workspace'] as const).filter((key) => now[key] !== pinned[key]);
  if (different.some((key) => now[key] !== null && pinned[key] !== null)) return 'mismatch';
  return different.length === 0 ? 'connected' : 'unconfirmed';
}

/** 첫 글자와 도메인만 남긴다. 서버와 화면에는 이 값만 보낸다. */
export function maskLogin(email: string): string | undefined {
  const at = email.lastIndexOf('@');
  const masked = `${[...email.slice(0, at)][0] ?? ''}•••${email.slice(at)}`;
  return /^[^@\s\p{Cc}/\\]•••@[0-9A-Za-z.-]{1,100}$/u.test(masked) ? masked : undefined;
}

/** 고정한 주체. 없으면 undefined, 깨졌으면 null이다. 깨진 것을 없는 것으로 보면 다른 주체를 새로 고정하게 된다. */
export async function pinnedSubject(root: string, id: string): Promise<Subject | null | undefined> {
  const saved = await readJson(join(await accountDir(root, id), 'subject.json'));
  if (!saved) return saved;
  const [email, user, workspace] = [text(saved.email), text(saved.user), text(saved.workspace)];
  return email && workspace ? { email, user, workspace } : null;
}

/** note는 기록에 남길 까닭이다. 확인하지 못했으면 이유, 연결됐지만 포함 여부를 모르는 요금제면 `PLAN_<이름>`이다. */
interface Checked { status: LocalStatus; note?: string }

async function checkClient(root: string, run: Client, read = () => readLogin(run)): Promise<Checked> {
  const { id } = run.account;
  const pinned = await pinnedSubject(root, id);
  const login: Login = pinned ? await read() : pinned === null ? { status: 'unconfirmed', why: 'SUBJECT_BROKEN' } : { status: 'signed_out' };
  // 확인하는 사이에 해제했을 수 있어 마지막에 본다.
  if (await isReleased(root, id)) return { status: 'released' };
  if (!('subject' in login)) return { status: login.status, ...('why' in login && { note: login.why }) };
  const status = compare(pinned!, login.subject);
  if (status === 'unconfirmed') return { status, note: 'SUBJECT_INCOMPLETE' };
  const unknownPlan = status === 'connected' && run.account.provider === 'codex' && !INCLUDED_PLANS.includes(login.plan);
  return { status, ...(unknownPlan && { note: `PLAN_${/^\w{1,60}$/.test(String(login.plan)) ? String(login.plan) : 'unknown'}` }) };
}

/** 연결 시험. 고정한 주체와 지금 로그인한 주체를 공식 클라이언트에 물어 대조한다. login은 고정한 식별자를 가린 것이다. */
export async function checkAccount(root: string, id: string, parent = process.env): Promise<Checked & { login?: string }> {
  const checked = await checkClient(root, await client(root, id, parent));
  const pinned = await pinnedSubject(root, id);
  return { ...checked, login: pinned ? maskLogin(pinned.email) : undefined };
}

/**
 * 실행 직전에 부른다. 로그인 주체가 고정한 것과 같고 확인한 버전일 때만 공식 클라이언트를 띄울 환경을 준다. 아니면 규격의 오류 코드로 던진다.
 * 돌려준 env만 써서 바로 실행한다. 저장해 두고 다시 쓰지 않는다.
 */
export async function openAccount(root: string, id: string, parent = process.env): Promise<Client> {
  const run = await client(root, id, parent);
  await confirmLogin(root, run);
  let answer = '';
  await ask(run, ['--version'], '', (line) => {
    answer += line;
    return false;
  });
  // 격리는 이 버전에서만 확인했다.
  if (!answer.split(' ').includes((await openClient(root, run.account.provider)).version)) throw new Error('NOT_SENT');
  return run;
}

/** 고정한 주체와 다르면 규격의 오류 코드로 던진다. read를 주면 이미 띄운 클라이언트의 답으로 대조한다. */
export async function confirmLogin(root: string, run: Client, read?: () => Promise<Login>): Promise<void> {
  const { status } = await checkClient(root, run, read);
  if (status !== 'connected') throw new Error(loginError(status));
}

/** 연결되지 않은 상태에 맞는 규격의 오류 코드. */
export const loginError = (status: LocalStatus) =>
  (status === 'released' ? 'ACCESS_DENIED' : status === 'signed_out' ? 'AUTH_EXPIRED' : 'ACCOUNT_MISMATCH');

/** 공식 클라이언트의 로그인을 이 터미널에 그대로 띄우고 끝나기를 기다린다. */
async function official({ root, account, home, env }: Client, args: string[]) {
  const { file } = await openClient(root, account.provider);
  return new Promise<boolean>((resolve) => {
    const child = spawn(file, args, { cwd: home, env, stdio: 'inherit' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

/**
 * 공식 로그인과 재인증. 처음이면 confirm으로 물어본 뒤 주체를 고정한다. 이미 고정했으면 대조만 하고 바꾸지 않는다.
 * 다른 계정으로 바꾸려면 해제하고 새로 등록한다. 그 계정으로 실행 중이면 ACCOUNT_BUSY로 던진다.
 */
export async function loginAccount(
  root: string, id: string, confirm: (email: string) => Promise<boolean>, parent = process.env,
): Promise<LocalStatus | 'duplicate' | 'cancelled'> {
  if (await isReleased(root, id)) return 'released';
  const run = await client(root, id, parent);
  const held = await holdAccount(root, id, 'login');
  const result = await signIn(root, run, confirm).finally(() => held.close());
  if (!(await isReleased(root, id))) return result;
  // 로그인하는 사이에 해제했다. 먼저 끝난 로그아웃 표시를 지우고 방금 한 로그인까지 로그아웃한다.
  await rm(join(await accountDir(root, id), 'signed-out'), { force: true });
  await releaseAccount(root, id, parent);
  return 'released';
}

async function signIn(root: string, run: Client, confirm: (email: string) => Promise<boolean>): Promise<LocalStatus | 'duplicate' | 'cancelled'> {
  const { id, provider } = run.account;
  const done = await (provider === 'codex' ? official(run, [...CODEX_OPTIONS, 'login']) : official(run, ['auth', 'login', '--claudeai']));
  if (!done) return 'cancelled';
  if ((await pinnedSubject(root, id)) === undefined) {
    const login = await readLogin(run);
    if (!('subject' in login)) return login.status;
    // 두 계정이 같은 로그인을 쓰면 계정을 나눈 뜻이 없다.
    for (const other of await listAccounts(root)) {
      if (other.id === id || other.released || other.provider !== provider) continue;
      const pinned = await pinnedSubject(root, other.id);
      if (pinned && compare(pinned, login.subject) === 'connected') return 'duplicate';
    }
    if (!(await confirm(login.subject.email))) return 'cancelled';
    await pinSubject(await accountDir(root, id), login.subject);
  }
  return (await checkClient(root, run)).status;
}

/**
 * 해제. 먼저 표시를 남겨 다시 쓰지 못하게 하고, 그 계정의 실행을 끝내고 실제 세션 ID를 지운 뒤 공식 클라이언트로 로그아웃한다. 하나라도
 * 확인하지 못하면 false이고 다시 부르면 이어서 한다. 대화 기록이 든 home은 지우지 않는다.
 */
export async function releaseAccount(root: string, id: string, parent = process.env): Promise<boolean> {
  const dir = await accountDir(root, id);
  if (await exists(join(dir, 'signed-out'))) return true;
  await writeFile(join(dir, 'released'), '', { mode: 0o600 });
  // 남은 실행이 있어도 로그아웃은 한다.
  const stopped = await stopAccountRuns(root, id);
  const run = await client(root, id, parent);
  await (run.account.provider === 'codex' ? ask(run, [...CODEX_OPTIONS, 'logout']) : ask(run, ['auth', 'logout']));
  const login = await readLogin(run);
  if (!('status' in login) || login.status !== 'signed_out' || !stopped) return false;
  await writeFile(join(dir, 'signed-out'), '', { mode: 0o600 });
  return true;
}
