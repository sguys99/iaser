import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ACCOUNT_STATUSES, type Provider } from '@iaser/contract';
import { checkAccount, listAccounts, loginAccount, maskLogin, openAccount, releaseAccount, saveAccount } from '@iaser/runner';
import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, onTestFinished, test } from 'vitest';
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
    for (const [provider, own] of [['codex', ['CODEX_HOME']], ['claude', ['ANTHROPIC_CONFIG_DIR', 'CLAUDE_CONFIG_DIR']]] as const) {
      const id = await connected(provider, provider);
      const run = await openAccount(fake.root, id, polluted);
      const names = [...own, ...shared].sort();
      expect(Object.keys(run.env).sort()).toEqual(names);
      expect(run.env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']).toBe(fake.home(id));
      // 실제로 띄운 프로세스가 받은 것. macOS가 스스로 넣는 값은 뺀다.
      const received = (await fake.calls(id)).at(-1)!.env;
      expect(Object.keys(received).filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort()).toEqual(names);
      expect(Object.values(received)).not.toContain('/other');
      if (provider === 'claude') await expect(access(received.ANTHROPIC_CONFIG_DIR!)).rejects.toThrow();
    }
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
    await expect(saveAccount(fake.root, { id: '../../x', provider: 'codex', alias: 'x' })).rejects.toThrow('ACCOUNT_NOT_FOUND');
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
    // 대소문자만 다른 이메일은 같은 주체다.
    await fake.set(id, make('dev', email('Dev@Example.com')));
    expect(await check(id)).toBe('connected');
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
    expect(await login(id)).toBe('released');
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

describe('실행기', () => {
  test('하나만 뜨고, 비정상 종료로 남은 소켓은 치우며, 접속하면 다시 확인한다', async () => {
    let pokes = 0;
    expect(await poke(fake.root)).toBe(false);
    const first = await holdRunner(fake.root, () => { pokes += 1; });
    await expect(holdRunner(fake.root)).rejects.toThrow('ALREADY_RUNNING');
    expect(await poke(fake.root)).toBe(true);
    await expect.poll(() => pokes).toBe(2);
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
