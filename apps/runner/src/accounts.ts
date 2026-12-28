import { spawn } from 'node:child_process';
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AccountStatus, Provider } from '@iaser/contract';
import manifest from '../package.json' with { type: 'json' };

// 이 Mac의 계정 등록부. 계정마다 폴더 하나를 쓴다.
//
//   accounts/<계정 ID>/account.json  공급자와 별칭. 상주 실행기가 서버 목록으로 만든다
//                     subject.json  처음 로그인한 주체. 한 번만 만들고 바꾸지 않는다
//                     released      있으면 해제한 계정이다. 지우지 않는다
//                     signed-out    해제한 뒤 공식 클라이언트의 로그아웃까지 확인했다
//                     home/         공식 클라이언트의 설정 폴더(CODEX_HOME, CLAUDE_CONFIG_DIR)
//
// 로그인과 자격 증명은 공식 클라이언트가 다룬다. iaser는 home 안의 파일과 클라이언트의 키체인 항목을 읽지 않는다.

export interface Account { id: string; provider: Provider; alias: string }

/** 로그인 주체. workspace는 Codex의 ChatGPT 작업 공간, Claude의 조직이다. 공식 클라이언트가 알려 주지 않은 값은 null이다. */
export interface Subject { email: string; user: string | null; workspace: string | null }

type Login = { subject: Subject } | { status: 'signed_out' | 'not_subscription' | 'unconfirmed' };
export type LocalStatus = Exclude<AccountStatus, 'unchecked'> | 'released';

const CLIENT_TIMEOUT_MS = 30_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 소유자만 읽는 폴더로 만든다. 다른 곳을 가리키는 링크나 다른 사용자의 폴더면 던진다. */
export async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid!()) throw new Error('FOLDER_NOT_PRIVATE');
  await chmod(path, 0o700);
  return realpath(path);
}

const accountDir = (root: string, id: string) => {
  if (!UUID.test(id)) throw new Error('ACCOUNT_NOT_FOUND');
  return join(root, 'accounts', id);
};
const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 쓰다 끊겨도 반쪽 파일이 남지 않게 옆에 쓴 뒤 옮긴다. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  const draft = `${path}.${process.pid}`;
  await writeFile(draft, JSON.stringify(value), { mode: 0o600 });
  await rename(draft, path);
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
  const dir = accountDir(root, id);
  await privateDir(join(root, 'accounts'));
  await privateDir(dir);
  await privateDir(join(dir, 'home'));
  await writeJson(join(dir, 'account.json'), { id, provider, alias });
}

/** 해제한 계정까지 모두. */
export async function listAccounts(root: string): Promise<(Account & { released: boolean })[]> {
  const ids = await readdir(join(root, 'accounts')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const accounts = await Promise.all(ids.filter((id) => UUID.test(id)).map(async (id) => {
    const account = await readJson<Account>(join(accountDir(root, id), 'account.json'));
    return account && { ...account, released: await isReleased(root, id) };
  }));
  return accounts.filter((account) => account !== undefined);
}

export const isReleased = (root: string, id: string) => exists(join(accountDir(root, id), 'released'));

/**
 * 공식 클라이언트에 넘기는 환경 변수의 전부. 부모의 값은 아래 이름만 물려준다. ANTHROPIC_API_KEY, OPENAI_API_KEY, CODEX_HOME처럼
 * 다른 계정이나 종량제 API로 바꾸는 값이 섞이지 않는다.
 */
function clientEnv(provider: Provider, dir: string, home: string, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM']
    .flatMap((name) => (parent[name] === undefined ? [] : [[name, parent[name]]]));
  return {
    ...Object.fromEntries(kept),
    ...(provider === 'codex' ? { CODEX_HOME: home } : {
      CLAUDE_CONFIG_DIR: home,
      // 구독 로그인이 만료되면 Claude Code가 ~/.config/anthropic의 프로필(종량제)로 넘어간다. 없는 폴더를 가리켜 막는다.
      ANTHROPIC_CONFIG_DIR: join(dir, 'no-profile'),
    }),
  };
}

export interface Client { account: Account; home: string; env: NodeJS.ProcessEnv }

async function client(root: string, id: string, parent: NodeJS.ProcessEnv): Promise<Client> {
  const dir = accountDir(root, id);
  const account = await readJson<Account>(join(dir, 'account.json'));
  if (!account) throw new Error('ACCOUNT_NOT_FOUND');
  const home = await privateDir(join(dir, 'home'));
  return { account, home, env: clientEnv(account.provider, dir, home, parent) };
}

const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const lower = (email: string) => email.toLowerCase();

/** 공식 클라이언트를 띄워 표준 출력의 줄을 done이 값을 낼 때까지 읽는다. 끝까지 값이 없거나 시간이 지나면 undefined다. */
function ask<T>({ home, env }: Client, file: string, args: string[], input: string, done: (line: string) => T | undefined) {
  return new Promise<T | undefined>((resolve) => {
    let answer: T | undefined;
    const child = spawn(file, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'ignore'], timeout: CLIENT_TIMEOUT_MS, killSignal: 'SIGKILL' });
    child.on('error', () => resolve(undefined));
    child.on('close', () => resolve(answer));
    child.stdin.on('error', () => undefined);
    child.stdin.write(input);
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (answer !== undefined) return;
      answer = done(line);
      if (answer !== undefined) child.stdin.end(() => child.kill());
    });
  });
}

/** App Server의 account/read. https://learn.chatgpt.com/docs/app-server */
async function codexLogin(run: Client): Promise<Login> {
  type Message = { id?: number; error?: unknown; result?: Record<string, unknown> };
  const messages = [
    { id: 1, method: 'initialize', params: { clientInfo: { name: 'iaser', version: manifest.version } } },
    { method: 'initialized' },
    { id: 2, method: 'account/read', params: { refreshToken: false } },
  ];
  const login = await ask<Login>(run, 'codex', ['app-server'], messages.map((message) => `${JSON.stringify(message)}\n`).join(''), (line) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return { status: 'unconfirmed' };
    }
    if (message.id !== 1 && message.id !== 2) return undefined;
    const { result } = message;
    if (!result) return { status: 'unconfirmed' };
    if (message.id === 1) return result.codexHome === run.home ? undefined : { status: 'unconfirmed' };
    const account = result.account as Record<string, unknown> | null | undefined;
    if (account === undefined) return { status: 'unconfirmed' };
    // 다른 모델 제공자로 설정돼 있으면 로그인이 없어도 실행되므로 구독이 아니다.
    if (result.requiresOpenaiAuth !== true) return { status: 'not_subscription' };
    if (account === null) return { status: 'signed_out' };
    if (account.type !== 'chatgpt') return { status: 'not_subscription' };
    const email = text(account.email);
    const routing = result.workspaceRouting as { chatgptAccountId?: unknown } | null | undefined;
    return email ? { subject: { email: lower(email), user: text(result.userId), workspace: text(routing?.chatgptAccountId) } } : { status: 'unconfirmed' };
  });
  return login ?? { status: 'unconfirmed' };
}

/** `claude auth status`. 로그인하지 않았으면 종료 코드가 1이지만 답은 같은 JSON이다. */
async function claudeLogin(run: Client): Promise<Login> {
  let output = '';
  await ask(run, 'claude', ['auth', 'status', '--json'], '', (line) => {
    output += line;
    return undefined;
  });
  let status: Record<string, unknown>;
  try {
    status = JSON.parse(output) as Record<string, unknown>;
  } catch {
    return { status: 'unconfirmed' };
  }
  if ((status.configDirectory ?? run.home) !== run.home) return { status: 'unconfirmed' };
  if (status.loggedIn === false) return { status: 'signed_out' };
  if (status.loggedIn !== true) return { status: 'unconfirmed' };
  if (status.authMethod !== 'claude.ai' || status.apiProvider !== 'firstParty' || status.apiKeySource) return { status: 'not_subscription' };
  const [email, workspace] = [text(status.email), text(status.orgId)];
  return email && workspace ? { subject: { email: lower(email), user: null, workspace } } : { status: 'unconfirmed' };
}

const readLogin = (run: Client) => (run.account.provider === 'codex' ? codexLogin(run) : claudeLogin(run));

/** 고정한 값만 대조한다. 고정한 값을 이번에 알려 주지 않으면 같은 주체인지 알 수 없다. */
function compare(pinned: Subject, now: Subject): 'connected' | 'mismatch' | 'unconfirmed' {
  const known = (['email', 'user', 'workspace'] as const).filter((key) => pinned[key] !== null);
  if (known.some((key) => now[key] !== null && now[key] !== pinned[key])) return 'mismatch';
  return known.every((key) => now[key] !== null) ? 'connected' : 'unconfirmed';
}

/** 첫 글자와 도메인만 남긴다. 서버와 화면에는 이 값만 보낸다. */
export function maskLogin(email: string): string | undefined {
  const at = email.lastIndexOf('@');
  const masked = `${[...email.slice(0, at)][0] ?? ''}•••${email.slice(at)}`;
  return /^[^@\s\p{Cc}/\\]•••@[0-9A-Za-z.-]{1,100}$/u.test(masked) ? masked : undefined;
}

const pinnedSubject = (root: string, id: string) => readJson<Subject>(join(accountDir(root, id), 'subject.json'));

async function checkClient(root: string, run: Client): Promise<LocalStatus> {
  const { id } = run.account;
  const pinned = await pinnedSubject(root, id);
  const login = pinned ? await readLogin(run) : { status: 'signed_out' as const };
  // 확인하는 사이에 해제했을 수 있어 마지막에 본다.
  if (await isReleased(root, id)) return 'released';
  return 'subject' in login ? compare(pinned!, login.subject) : login.status;
}

/** 연결 시험. 고정한 주체와 지금 로그인한 주체를 공식 클라이언트에 물어 대조한다. login은 고정한 식별자를 가린 것이다. */
export async function checkAccount(root: string, id: string, parent = process.env): Promise<{ status: LocalStatus; login?: string }> {
  const status = await checkClient(root, await client(root, id, parent));
  const pinned = await pinnedSubject(root, id);
  return { status, login: pinned && maskLogin(pinned.email) };
}

/**
 * 실행 직전에 부른다. 로그인 주체가 고정한 것과 같을 때만 공식 클라이언트를 띄울 환경을 준다. 아니면 규격의 오류 코드로 던진다.
 * 돌려준 env만 써서 바로 실행한다. 저장해 두고 다시 쓰지 않는다.
 */
export async function openAccount(root: string, id: string, parent = process.env): Promise<Client> {
  const run = await client(root, id, parent);
  const status = await checkClient(root, run);
  if (status === 'connected') return run;
  throw new Error(status === 'released' ? 'ACCESS_DENIED' : status === 'signed_out' ? 'AUTH_EXPIRED' : 'ACCOUNT_MISMATCH');
}

/** 공식 클라이언트의 명령을 이 터미널에 그대로 띄우고 끝나기를 기다린다. */
const official = ({ home, env }: Client, file: string, args: string[], stdio: 'inherit' | 'ignore') =>
  new Promise<boolean>((resolve) => {
    const timeout = stdio === 'ignore' ? CLIENT_TIMEOUT_MS : undefined;
    const child = spawn(file, args, { cwd: home, env, stdio, timeout });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });

/**
 * 공식 로그인과 재인증. 처음이면 confirm으로 물어본 뒤 주체를 고정한다. 이미 고정했으면 대조만 하고 바꾸지 않는다.
 * 다른 계정으로 바꾸려면 해제하고 새로 등록한다.
 */
export async function loginAccount(
  root: string, id: string, confirm: (email: string) => Promise<boolean>, parent = process.env,
): Promise<LocalStatus | 'duplicate' | 'cancelled'> {
  if (await isReleased(root, id)) return 'released';
  const run = await client(root, id, parent);
  const { provider } = run.account;
  const done = await (provider === 'codex' ? official(run, 'codex', ['login'], 'inherit') : official(run, 'claude', ['auth', 'login', '--claudeai'], 'inherit'));
  if (!done) return 'cancelled';
  if (!(await pinnedSubject(root, id))) {
    const login = await readLogin(run);
    if (!('subject' in login)) return login.status;
    // 두 계정이 같은 로그인을 쓰면 계정을 나눈 뜻이 없다.
    for (const other of await listAccounts(root)) {
      if (other.id === id || other.released || other.provider !== provider) continue;
      const pinned = await pinnedSubject(root, other.id);
      if (pinned && compare(pinned, login.subject) === 'connected') return 'duplicate';
    }
    if (!(await confirm(login.subject.email))) return 'cancelled';
    await pinSubject(accountDir(root, id), login.subject);
  }
  const status = await checkClient(root, run);
  if (status === 'released') await releaseAccount(root, id, parent);
  return status;
}

/**
 * 해제. 먼저 표시를 남겨 다시 쓰지 못하게 하고 공식 클라이언트로 로그아웃한다. 로그아웃을 확인하지 못하면 false이고 다시 부르면 이어서
 * 한다. 대화 기록이 든 home은 지우지 않는다.
 */
export async function releaseAccount(root: string, id: string, parent = process.env): Promise<boolean> {
  const dir = accountDir(root, id);
  if (await exists(join(dir, 'signed-out'))) return true;
  await writeFile(join(dir, 'released'), '', { mode: 0o600 });
  const run = await client(root, id, parent);
  await (run.account.provider === 'codex' ? official(run, 'codex', ['logout'], 'ignore') : official(run, 'claude', ['auth', 'logout'], 'ignore'));
  const login = await readLogin(run);
  if (!('status' in login) || login.status !== 'signed_out') return false;
  await writeFile(join(dir, 'signed-out'), '', { mode: 0o600 });
  return true;
}
