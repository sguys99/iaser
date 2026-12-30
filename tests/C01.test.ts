import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { ACCOUNT_STATUSES, type Provider } from '@iaser/contract';
import { checkAccount, listAccounts, loginAccount, maskLogin, openAccount, releaseAccount, saveAccount } from '@iaser/runner';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { holdRunner, poke, subscribe } from '../apps/runner/src/daemon.ts';
import { plist } from '../apps/runner/src/launchd.ts';
import { keychain, STATUS_TEXT } from '../apps/runner/src/server.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';

// DB가 필요 없는 부분. 서버와 함께 도는 시험은 C01.db.test.ts에 있다.

const exec = promisify(execFile);
const yes = async () => true;
const LOGIN = { codex: codexLogin, claude: claudeLogin };

let fake: Awaited<ReturnType<typeof fakeClients>>;
beforeEach(async () => {
  fake = await fakeClients();
  return () => rm(fake.root, { recursive: true, force: true });
});

const addAccount = async (provider: Provider, alias = '계정') => {
  const id = randomUUID();
  await saveAccount(fake.root, { id, provider, alias });
  return id;
};
const login = (id: string, confirm: (email: string) => Promise<boolean> = yes) => loginAccount(fake.root, id, confirm, fake.env);
const check = async (id: string) => (await checkAccount(fake.root, id, fake.env)).status;
const open = (id: string) => openAccount(fake.root, id, fake.env);
/** 처음 로그인해 주체를 고정한 계정. */
const connected = async (provider: Provider, name: string) => {
  const id = await addAccount(provider, name);
  await fake.choose(id, LOGIN[provider](name));
  expect(await login(id)).toBe('connected');
  return id;
};

describe('계정 분리', () => {
  test('자식 프로세스는 정한 환경 변수와 자기 계정의 설정 폴더만 받는다', async () => {
    const polluted = {
      ...fake.env, LANG: 'ko_KR.UTF-8', CODEX_HOME: '/other', CODEX_API_KEY: 'x', CODEX_ACCESS_TOKEN: 'x', OPENAI_API_KEY: 'x', OPENAI_BASE_URL: 'x',
      CLAUDE_CONFIG_DIR: '/other', CLAUDE_CODE_OAUTH_TOKEN: 'x', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x',
      ANTHROPIC_BASE_URL: 'x', ANTHROPIC_PROFILE: 'x', ANTHROPIC_CONFIG_DIR: '/other', AWS_PROFILE: 'x', NODE_OPTIONS: '--no-warnings', IASER_ANY: 'x',
    };
    const shared = ['HOME', 'LANG', 'PATH', 'USER'];
    for (const [provider, own] of [['codex', ['CODEX_HOME']], ['claude', ['ANTHROPIC_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'DISABLE_UPDATES']]] as const) {
      const id = await connected(provider, provider);
      const run = await openAccount(fake.root, id, polluted);
      const names = [...own, ...shared].sort();
      expect(Object.keys(run.env).sort()).toEqual(names);
      expect(run.env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']).toBe(fake.home(id));
      // 실제로 띄운 프로세스가 받은 것. macOS가 스스로 넣는 값은 뺀다.
      const received = (await fake.calls(id)).at(-1)!.env;
      // 로그인, 확인, 로그아웃 모두 자동 업데이트를 끈다. Claude Code는 위의 DISABLE_UPDATES로 끈다.
      await releaseAccount(fake.root, id, fake.env);
      const calls = await fake.calls(id);
      expect(calls.map(({ args }) => args)).toEqual(expect.arrayContaining(provider === 'codex' ? ['login', 'app-server', 'logout'] : ['auth logout']));
      for (const { options } of calls) expect(options).toEqual(provider === 'codex' ? ['-c', 'check_for_update_on_startup=false'] : []);
      expect(Object.keys(received).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort()).toEqual(names);
      expect(Object.values(received)).not.toContain('/other');
      if (provider === 'claude') await expect(access(received.ANTHROPIC_CONFIG_DIR!)).rejects.toThrow();
    }
  });

  test('pnpm이 PATH 앞에 붙인 폴더의 가짜 클라이언트를 띄우지 않는다', async () => {
    const id = await connected('codex', 'dev');
    const added = [join(fake.root, 'node_modules/.bin'), join(fake.root, 'pnpm/dist/node-gyp-bin')];
    for (const dir of added) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'codex'), `#!/bin/sh\ntouch ${join(fake.root, 'hijacked')}\n`, { mode: 0o755 });
    }
    const env = { ...fake.env, PATH: [...added, fake.env.PATH].join(delimiter) };
    expect((await openAccount(fake.root, id, env)).env.PATH).toBe(fake.env.PATH);
    await fake.choose(id, codexLogin('dev'));
    expect(await loginAccount(fake.root, id, yes, env)).toBe('connected');
    await expect(access(join(fake.root, 'hijacked'))).rejects.toThrow();
  });

  test('폴더와 파일은 소유자만 읽고, 링크로 바꾼 폴더와 잘못된 ID는 쓰지 않는다', async () => {
    const id = await connected('codex', 'dev');
    const dir = join(fake.root, 'accounts', id);
    for (const path of [join(fake.root, 'accounts'), dir, join(dir, 'home')]) expect((await stat(path)).mode & 0o777, path).toBe(0o700);
    for (const name of ['account.json', 'subject.json']) expect((await stat(join(dir, name))).mode & 0o777, name).toBe(0o600);

    const other = await addAccount('codex');
    await rm(fake.home(other), { recursive: true });
    await symlink(fake.home(id), fake.home(other));
    await expect(open(other)).rejects.toThrow('FOLDER_NOT_PRIVATE');
    for (const bad of ['../../x', `${id}/../${other}`, `${id}/`, id.toUpperCase(), '', '.']) {
      await expect(saveAccount(fake.root, { id: bad, provider: 'codex', alias: 'x' }), bad).rejects.toThrow('ACCOUNT_NOT_FOUND');
      for (const use of [open, login, check, (value: string) => releaseAccount(fake.root, value, fake.env)]) await expect(use(bad), bad).rejects.toThrow('ACCOUNT_NOT_FOUND');
    }
  });

  test('계정 폴더 전체를 다른 계정으로 돌린 링크와 다른 사용자가 바꿀 수 있던 폴더는 쓰지 않는다', async () => {
    const [id, other] = [await connected('codex', 'dev'), await connected('codex', 'review')];
    const at = (name: string) => join(fake.root, 'accounts', name);
    await rename(at(other), at('moved'));
    await symlink(at(id), at(other));
    const refused = 'FOLDER_NOT_PRIVATE';
    for (const use of [open, login, check, (value: string) => releaseAccount(fake.root, value, fake.env)]) await expect(use(other)).rejects.toThrow(refused);
    await expect(saveAccount(fake.root, { id: other, provider: 'codex', alias: 'review' })).rejects.toThrow(refused);
    // 링크를 따라가 멀쩡한 계정을 해제하거나 그 계정의 이름으로 목록에 넣지 않는다.
    expect(await listAccounts(fake.root)).toEqual([{ id, provider: 'codex', alias: 'dev', released: false }]);
    expect((await open(id)).home).toBe(fake.home(id));

    await rm(at(other));
    await rename(at('moved'), at(other));
    expect((await open(other)).home).toBe(fake.home(other));
    for (const path of [fake.home(other), at(other), join(fake.root, 'accounts')]) {
      await chmod(path, 0o770);
      await expect(open(other), path).rejects.toThrow(refused);
      await chmod(path, 0o700);
    }
    // 읽기만 열려 있던 폴더는 좁혀서 쓴다.
    await chmod(fake.home(other), 0o755);
    await open(other);
    expect((await stat(fake.home(other))).mode & 0o777).toBe(0o700);

    await rename(join(fake.root, 'accounts'), join(fake.root, 'elsewhere'));
    await symlink(join(fake.root, 'elsewhere'), join(fake.root, 'accounts'));
    await expect(open(id)).rejects.toThrow(refused);
  });

  test('깨지거나 잘린 등록부로 열지 않고, 주체를 다시 고정하지 않으며, 다른 계정은 그대로 쓴다', async () => {
    const [id, other] = [await connected('claude', 'dev'), await connected('claude', 'review')];
    const file = (name: string) => join(fake.root, 'accounts', id, name);
    const [account, subject] = [await readFile(file('account.json'), 'utf8'), await readFile(file('subject.json'), 'utf8')];
    const broken = { ...JSON.parse(account) as object };
    for (const text of ['', account.slice(0, -5), 'null', '[]', JSON.stringify({ ...broken, id: other }), JSON.stringify({ ...broken, provider: 'other' })]) {
      await writeFile(file('account.json'), text);
      await expect(open(id), text).rejects.toThrow('ACCOUNT_NOT_FOUND');
      expect((await listAccounts(fake.root)).map((found) => found.id), text).toEqual([other]);
      expect(await check(other), text).toBe('connected');
    }
    await saveAccount(fake.root, { id, provider: 'claude', alias: 'dev' });
    expect(await check(id)).toBe('connected');

    for (const text of ['', subject.slice(0, -5), 'null', '{}', '[]', '{"email":null,"user":null,"workspace":null}', '{"email":"dev@example.com","user":null,"workspace":null}']) {
      await writeFile(file('subject.json'), text);
      await expect(open(id), text).rejects.toThrow('ACCOUNT_MISMATCH');
      await fake.choose(id, claudeLogin('dev'));
      expect(await login(id), text).toBe('unconfirmed');
      expect(await readFile(file('subject.json'), 'utf8')).toBe(text);
    }
    await fake.choose(other, claudeLogin('review'));
    expect(await login(other)).toBe('connected');
  });

  test('한 계정을 다시 로그인하거나 해제해도 나머지 계정의 설정 경로, 환경과 주체가 그대로다', async () => {
    const ids: string[] = [];
    for (const provider of ['codex', 'claude'] as const) for (const name of ['dev', 'review']) ids.push(await connected(provider, `${provider}-${name}`));
    const view = (id: string) => Promise.all([open(id), checkAccount(fake.root, id, fake.env), readFile(join(fake.root, 'accounts', id, 'subject.json'), 'utf8')]);
    const before = new Map(await Promise.all(ids.map(async (id) => [id, await view(id)] as const)));
    expect(new Set([...before.values()].map(([{ home }]) => home)).size).toBe(4);
    for (const [index, id] of ids.entries()) {
      const make = LOGIN[index < 2 ? 'codex' : 'claude'];
      const others = ids.slice(index + 1);
      const same = async () => { for (const other of others) expect(await view(other)).toEqual(before.get(other)); };
      await fake.choose(id, make('private'));
      expect(await login(id)).toBe('mismatch');
      await same();
      await rm(join(fake.home(id), 'login.json'));
      expect(await check(id)).toBe('signed_out');
      await same();
      expect(await releaseAccount(fake.root, id, fake.env)).toBe(true);
      await same();
    }
  });
});

describe.each(['codex', 'claude'] as const)('%s 로그인 주체', (provider) => {
  const make = LOGIN[provider];

  test('처음 로그인한 주체를 고정하고, 다른 계정으로 다시 로그인하면 그 계정만 막는다', async () => {
    const [id, other] = [await connected(provider, 'dev'), await connected(provider, 'review')];
    expect(await checkAccount(fake.root, id, fake.env)).toEqual({ status: 'connected', login: 'd•••@example.com' });

    await fake.choose(id, make('private'));
    expect(await login(id, async () => { throw new Error('이미 고정한 계정에 다시 묻지 않는다'); })).toBe('mismatch');
    await expect(open(id)).rejects.toThrow('ACCOUNT_MISMATCH');
    // 처음 고정한 식별자가 그대로 남는다.
    expect((await checkAccount(fake.root, id, fake.env)).login).toBe('d•••@example.com');
    expect((await open(other)).home).toBe(fake.home(other));

    await fake.choose(id, make('dev'));
    expect(await login(id)).toBe('connected');
    expect((await open(id)).home).toBe(fake.home(id));
  });

  test('로그인하지 않았거나 고정하지 않은 계정, 구독이 아닌 로그인, 확인할 수 없는 답은 열지 않는다', async () => {
    const id = await addAccount(provider);
    await fake.set(id, make('dev'));
    // 로그인돼 있어도 사용자가 고정하지 않았으면 쓰지 않는다.
    await expect(open(id)).rejects.toThrow('AUTH_EXPIRED');
    await fake.choose(id, make('dev'));
    expect(await login(id, async () => false)).toBe('cancelled');
    await expect(open(id)).rejects.toThrow('AUTH_EXPIRED');
    await fake.choose(id, make('dev'));
    expect(await login(id)).toBe('connected');

    const email = (value: unknown) => (provider === 'codex' ? { account: { type: 'chatgpt', email: value, planType: 'plus' } } : { email: value });
    const cases: [string, object, string, string][] = [
      ['같은 이메일의 다른 작업 공간', make('dev', provider === 'codex' ? { workspaceRouting: { chatgptAccountId: 'ws-other' } } : { orgId: 'org-other' }), 'mismatch', 'ACCOUNT_MISMATCH'],
      ['작업 공간을 알려 주지 않음', make('dev', provider === 'codex' ? { workspaceRouting: null } : { orgId: null }), 'unconfirmed', 'ACCOUNT_MISMATCH'],
      ['이메일을 알려 주지 않음', make('dev', email(null)), 'unconfirmed', 'ACCOUNT_MISMATCH'],
      ['API 키', provider === 'codex' ? { account: { type: 'apiKey' } } : make('dev', { authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }), 'not_subscription', 'ACCOUNT_MISMATCH'],
      ['다른 제공자', provider === 'codex' ? make('dev', { requiresOpenaiAuth: false }) : make('dev', { apiProvider: 'bedrock' }), 'not_subscription', 'ACCOUNT_MISMATCH'],
      ['다른 설정 폴더', make('dev', provider === 'codex' ? { codexHome: '/other' } : { configDirectory: '/other' }), 'unconfirmed', 'ACCOUNT_MISMATCH'],
      ...(provider === 'claude' ? [['설정 폴더를 알려 주지 않음', { raw: JSON.stringify(make('dev', { apiProvider: 'firstParty' })) }, 'unconfirmed', 'ACCOUNT_MISMATCH'] as [string, object, string, string]] : []),
      ['대소문자만 다른 이메일', make('dev', email('Dev@example.com')), 'mismatch', 'ACCOUNT_MISMATCH'],
      ['깨진 답', { raw: '{' }, 'unconfirmed', 'ACCOUNT_MISMATCH'],
      ['빈 답', { raw: '' }, 'unconfirmed', 'ACCOUNT_MISMATCH'],
    ];
    for (const [name, answer, status, code] of cases) {
      await fake.set(id, answer);
      expect(await check(id), name).toBe(status);
      await expect(open(id), name).rejects.toThrow(code);
    }
    await rm(join(fake.home(id), 'login.json'));
    await expect(open(id)).rejects.toThrow('AUTH_EXPIRED');
    // 공식 클라이언트가 없을 때.
    await expect(openAccount(fake.root, id, { ...fake.env, PATH: '/nonexistent' })).rejects.toThrow('ACCOUNT_MISMATCH');
    await fake.set(id, make('dev'));
    expect(await check(id)).toBe('connected');
  });

  test('작업 공간을 모르는 로그인은 고정하지 않는다', async () => {
    const id = await addAccount(provider);
    await fake.choose(id, make('dev', provider === 'codex' ? { workspaceRouting: null } : { orgId: null }));
    expect(await login(id)).toBe('unconfirmed');
    // 같은 이메일로 다른 조직에 들어가도 열리지 않는다.
    await fake.set(id, make('dev', provider === 'codex' ? { workspaceRouting: { chatgptAccountId: 'ws-other' } } : { orgId: 'org-other' }));
    await expect(open(id)).rejects.toThrow('AUTH_EXPIRED');
  });

  test.each([
    ['그 자식까지 끝내고', true], ['별도 세션으로 빠져나간 자식이 출력을 쥐고 있어도', 'escape'],
  ])('답하지 않는 클라이언트는 시간이 지나면 %s 열지 않는다', async (_, hang) => {
    const id = await connected(provider, 'dev');
    await fake.set(id, make('dev', { hang }));
    const real = setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => real(run, ms === 30_000 ? 1_500 : ms)) as typeof setTimeout);
    onTestFinished(() => spy.mockRestore());
    const result = open(id).then(() => 'opened', (error: Error) => error.message);
    const answer = await Promise.race([result, new Promise((resolve) => void real(resolve, 8_000, '끝나지 않음'))]);
    const pids = JSON.parse(await readFile(join(fake.home(id), 'pids.json'), 'utf8')) as number[];
    const alive = () => pids.filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
    try {
      expect(answer).toBe('ACCOUNT_MISMATCH');
      // 답하지 않으면 한 번만 다시 묻는다.
      expect(pids).toHaveLength(4);
      // 빠져나간 자식은 묶음 밖이라 끝낼 수 없다.
      await expect.poll(alive, { timeout: 3_000 }).toEqual(hang === 'escape' ? [pids[1], pids[3]] : []);
    } finally {
      for (const pid of alive()) process.kill(pid, 'SIGKILL');
    }
  });

  test('로그인하는 사이에 해제되면 방금 한 로그인까지 로그아웃한다', async () => {
    const id = await connected(provider, 'dev');
    await fake.choose(id, make('dev'));
    await writeFile(join(fake.home(id), 'hold'), '');
    const pending = login(id);
    await expect.poll(async () => (await fake.calls(id)).at(-1)!.args).toMatch(/login/);
    // 상주 실행기가 해제를 마쳤다. 조회가 멈추지 않게 표시만 만든다.
    for (const name of ['released', 'signed-out']) await writeFile(join(fake.root, 'accounts', id, name), '');
    await rm(join(fake.home(id), 'login.json'));
    await rm(join(fake.home(id), 'hold'));
    expect(await pending).toBe('released');
    expect(await readdir(fake.home(id))).not.toContain('login.json');
    expect(await readdir(join(fake.root, 'accounts', id))).toContain('signed-out');
  });

  test('이미 연결한 로그인은 다른 계정에 연결하지 않는다', async () => {
    await connected(provider, 'dev');
    const id = await addAccount(provider);
    await fake.choose(id, make('dev'));
    expect(await login(id)).toBe('duplicate');
    await expect(open(id)).rejects.toThrow('AUTH_EXPIRED');
  });

  test('해제하면 로그아웃하고, 다시 로그인하거나 열 수 없으며 기록은 남긴다', async () => {
    const id = await connected(provider, 'dev');
    await writeFile(join(fake.home(id), 'session.jsonl'), '대화 기록');
    await writeFile(join(fake.home(id), 'stuck'), '');
    // 로그아웃이 실패해도 해제 표시가 먼저 남아 쓸 수 없다.
    expect(await releaseAccount(fake.root, id, fake.env)).toBe(false);
    await expect(open(id)).rejects.toThrow('ACCESS_DENIED');
    await rm(join(fake.home(id), 'stuck'));
    expect(await releaseAccount(fake.root, id, fake.env)).toBe(true);
    expect(await readdir(fake.home(id))).toContain('session.jsonl');
    expect(await readdir(fake.home(id))).not.toContain('login.json');

    await fake.choose(id, make('dev'));
    const before = (await fake.calls(id)).length;
    expect(await login(id)).toBe('released');
    // 공식 로그인 화면을 띄우지 않는다.
    expect(await fake.calls(id)).toHaveLength(before);
    // 서버 목록이 늦게 와도 되살아나지 않는다.
    await saveAccount(fake.root, { id, provider, alias: 'dev' });
    await fake.set(id, make('dev'));
    await expect(open(id)).rejects.toThrow('ACCESS_DENIED');
    expect(await listAccounts(fake.root)).toEqual([{ id, provider, alias: 'dev', released: true }]);
    // 해제한 로그인은 새 계정에 다시 연결할 수 있고 폴더는 새로 만든다.
    expect(fake.home(await connected(provider, 'dev'))).not.toBe(fake.home(id));
  });
});

test('서버에 보내는 로그인 식별자는 첫 글자와 도메인만 남긴다', () => {
  expect(['dev@example.com', 'a@b.co', '김@example.com', '"a@b"@example.com'].map(maskLogin))
    .toEqual(['d•••@example.com', 'a•••@b.co', '김•••@example.com', '"•••@example.com']);
  expect(['@example.com', 'dev', 'dev@exa mple.com', '/x@example.com', ''].map(maskLogin)).toEqual(Array(5).fill(undefined));
  expect(Object.keys(STATUS_TEXT).sort()).toEqual([...ACCOUNT_STATUSES.filter((status) => status !== 'unchecked'), 'released'].sort());
});

test('Codex의 사용자 ID가 다르거나, 고정할 때 없던 ID가 생기면 열지 않는다', async () => {
  const id = await connected('codex', 'dev');
  for (const [userId, status] of [['user-other', 'mismatch'], [null, 'unconfirmed']] as const) {
    await fake.set(id, codexLogin('dev', { userId }));
    expect(await check(id)).toBe(status);
    await expect(open(id)).rejects.toThrow('ACCOUNT_MISMATCH');
  }
  const unnamed = await addAccount('codex');
  await fake.choose(unnamed, codexLogin('review', { userId: null }));
  expect(await login(unnamed)).toBe('connected');
  await fake.set(unnamed, codexLogin('review'));
  expect(await check(unnamed)).toBe('unconfirmed');
});

test('비정상 종료한 Claude Code의 답은 믿지 않는다', async () => {
  const id = await connected('claude', 'dev');
  await fake.set(id, claudeLogin('dev', { exit: 1 }));
  expect(await check(id)).toBe('unconfirmed');
  await expect(open(id)).rejects.toThrow('ACCOUNT_MISMATCH');
});

describe('실행기', () => {
  test('하나만 뜨고, 비정상 종료로 남은 소켓은 치우며, 접속하면 다시 확인한다', async () => {
    let pokes = 0;
    expect(await poke(fake.root)).toBe(false);
    const first = await holdRunner(fake.root, () => { pokes += 1; });
    await expect(holdRunner(fake.root)).rejects.toThrow('ALREADY_RUNNING');
    expect(await poke(fake.root)).toBe(true);
    await expect.poll(() => pokes).toBe(1);
    await new Promise((resolve) => first.close(resolve));

    // 소켓 파일만 남기고 죽은 프로세스.
    const path = join(fake.root, 'runner.sock');
    await exec(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`]).catch(() => undefined);
    expect((await stat(path)).isSocket()).toBe(true);
    const second = await holdRunner(fake.root);
    onTestFinished(() => void second.close());
    expect(await poke(fake.root)).toBe(true);
  });

  test('비공개 채널 구독이 실패하면 새 채널로 다시 구독한다', async () => {
    const answers = ['CHANNEL_ERROR', 'SUBSCRIBED'];
    const opened: { topic: string; options: unknown }[] = [];
    let removed = 0;
    let events = 0;
    const client = {
      realtime: { setAuth: async () => undefined },
      channel(topic: string, options: unknown) {
        opened.push({ topic, options });
        const channel = {
          on: () => channel,
          subscribe: (done: (status: string, error?: Error) => void) => void setImmediate(() => done(answers.shift()!, new Error('MissingPartition'))),
        };
        return channel;
      },
      removeChannel: async () => { removed += 1; },
      removeAllChannels: async () => [],
    };
    const stop = subscribe(client as unknown as SupabaseClient, 'mac', () => { events += 1; });
    await expect.poll(() => events, { timeout: 10_000 }).toBe(1);
    await stop();
    expect(opened).toEqual(Array(2).fill({ topic: 'device:mac', options: { config: { private: true } } }));
    expect(removed).toBe(1);
  });

  test('밖에서 들어오는 네트워크 포트를 열지 않는다', async () => {
    const server = await holdRunner(fake.root);
    onTestFinished(() => void server.close());
    expect(server.address()).toBe(join(fake.root, 'runner.sock'));
  });

  test('LaunchAgent는 실행기를 유지하고 토큰 없이 PATH만 넘긴다', async () => {
    const text = plist({ node: '/opt/a & b/node', main: '/app/main.ts', root: '/home/<x>/.iaser', path: '/usr/bin:/bin' });
    expect(text).toContain('<string>/opt/a &amp; b/node</string><string>/app/main.ts</string><string>run</string>');
    expect(text).toContain('<string>/home/&lt;x&gt;/.iaser/runner.log</string>');
    if (process.platform !== 'darwin') return;
    const file = join(fake.root, 'agent.plist');
    await writeFile(file, text);
    await exec('/usr/bin/plutil', ['-lint', file]);
    expect(JSON.parse((await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file])).stdout)).toMatchObject({
      Label: 'app.iaser.runner', RunAtLoad: true, KeepAlive: { SuccessfulExit: false }, Umask: 0o77, EnvironmentVariables: { PATH: '/usr/bin:/bin' },
    });
  });

  test.skipIf(process.platform !== 'darwin')('갱신 토큰은 키체인에 두고 읽고 지운다', async () => {
    // 사용자의 로그인 키체인을 건드리지 않게 임시 키체인을 쓴다.
    const file = join(fake.root, 'test.keychain-db');
    await exec('/usr/bin/security', ['create-keychain', '-p', 'test', file]);
    // 없는 파일을 지정하면 security가 사용자의 기본 키체인을 쓴다.
    expect((await stat(file)).isFile()).toBe(true);
    const store = keychain(file);
    expect(await store.read()).toBeUndefined();
    await store.write('first-token_1');
    await store.write('second.token');
    expect(await store.read()).toBe('second.token');
    await expect(store.write('a b\ndelete-keychain')).rejects.toThrow('KEYCHAIN_FAILED');
    await store.clear();
    await store.clear();
    expect(await store.read()).toBeUndefined();
    await exec('/usr/bin/security', ['delete-keychain', file]);
  });
});
