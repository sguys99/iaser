import { spawn, type execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isReleased, loginAccount, releaseAccount, saveAccount } from '@iaser/runner';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { holdRunner, poke, runDaemon } from '../apps/runner/src/daemon.ts';
import { install, uninstall } from '../apps/runner/src/launchd.ts';
import { keychain, register, type TokenStore } from '../apps/runner/src/server.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';

// 상주 실행기를 가짜 서버, 가짜 launchctl과 함께 돌린다. 실제 서버와 도는 시험은 C01.db.test.ts에 있다.

const commands = vi.hoisted(() => ({ calls: [] as string[][], launchctl: '' }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const { promisify: wrap } = await import('node:util');
  const run = wrap(real.execFile);
  // 이 Mac의 launchd와 키체인에 닿지 않게 launchctl은 가짜로 바꾸고 security는 부르지 못하게 한다.
  const fake = (file: string, args: string[]) => {
    commands.calls.push([file, ...args]);
    return run(file === '/bin/launchctl' ? commands.launchctl : file === '/usr/bin/security' ? '/bin/cat' : file, file === '/usr/bin/security' ? [] : args);
  };
  return { ...real, execFile: Object.assign(() => { throw new Error('promisify로만 부른다'); }, { [wrap.custom]: fake }) as unknown as typeof execFile };
});
// launchd를 기다리는 간격만 줄인다.
vi.mock('node:timers/promises', async (original) => {
  const real = await original<typeof import('node:timers/promises')>();
  return { ...real, setTimeout: (ms: number) => real.setTimeout(ms / 20) };
});

let fake: Awaited<ReturnType<typeof fakeClients>>;
beforeEach(async () => {
  fake = await fakeClients();
  commands.calls.length = 0;
  // 시험이 띄운 실행기를 먼저 끝낸 뒤 지운다. 나중에 건 것부터 돈다.
  const { root } = fake;
  // 뒤에서 받던 것이 끊기며 실패 이유를 적는 순간과 겹칠 수 있어 다시 지운다.
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
});

/** 기다리는 시간만 줄인다. 공식 클라이언트의 제한 시간은 그대로 둔다. */
const hurry = () => {
  const real = setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    real(run, ms >= 200 && ms !== 30_000 ? ms / 200 : ms, ...args)) as typeof setTimeout);
  onTestFinished(() => spy.mockRestore());
};
const until = (check: () => unknown, timeout = 20_000) => expect.poll(check, { timeout, interval: 20 });

interface Row { id: string; provider: 'codex' | 'claude'; alias: string; status: string; released_at: string | null }

/** 로그인, 계정 목록과 상태 보고만 답하는 서버. 실시간 연결은 받지 않는다. */
const fakeServer = async () => {
  const state = {
    rows: [] as Row[], registered: true, tokens: 0, bodies: [] as string[], reports: [] as { p_account_id: string; p_status: string; p_login?: string }[],
    /** 토큰 갱신에 대신 줄 답. */
    refuse: undefined as { status: number; body: string; type?: string } | undefined,
    refreshed: 0, delay: 0, down: false,
    /** 서버가 받는 공개 키. 다르면 Supabase의 API 게이트웨이처럼 401로 막는다. */
    key: 'sb_publishable_test',
  };
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => void (async () => {
      const send = (status: number, value?: unknown, type = 'application/json') => {
        response.writeHead(status, { 'Content-Type': type, 'X-Supabase-Api-Version': '2024-01-01' });
        response.end(typeof value === 'string' ? value : value === undefined ? undefined : JSON.stringify(value));
      };
      if (state.down) return void request.socket.destroy();
      if (request.headers.apikey !== state.key) return send(401, { message: 'Invalid API key' });
      if (request.url!.startsWith('/auth/v1/token')) {
        state.refreshed += 1;
        await new Promise((resolve) => { setTimeout(resolve, state.delay); });
        if (state.refuse) return send(state.refuse.status, state.refuse.body, state.refuse.type);
        state.tokens += 1;
        return send(200, { access_token: `access-secret-${state.tokens}`, refresh_token: `refresh-secret-${state.tokens}`, token_type: 'bearer', expires_in: 3_600, user: { id: 'user' } });
      }
      state.bodies.push(body);
      if (request.url!.startsWith('/rest/v1/devices')) return send(200, state.registered ? [{ id: 'mac', accounts: state.rows }] : []);
      if (request.url === '/rest/v1/rpc/report_account') {
        const report = JSON.parse(body) as (typeof state.reports)[number];
        state.reports.push(report);
        state.rows.find(({ id }) => id === report.p_account_id)!.status = report.p_status;
        return send(204);
      }
      if (request.url === '/rest/v1/rpc/next_steps') return send(200, []);
      send(404, { message: 'NOT_FOUND' });
    })());
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  return { state, config: { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: 'sb_publishable_test', deviceId: 'mac' } };
};

const start = async () => {
  const { state, config } = await fakeServer();
  const saved = { token: 'refresh-secret-0' as string | undefined, locked: false };
  const store: TokenStore = { read: async () => saved.token, write: async (value) => {
    if (saved.locked) throw new Error('KEYCHAIN_FAILED');
    saved.token = value;
  }, clear: async () => { saved.token = undefined; } };
  const logs: string[] = [];
  const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); }));
  onTestFinished(() => { for (const spy of consoles) spy.mockRestore(); });
  const run = () => {
    const stop = new AbortController();
    let ended: string | undefined;
    const done = runDaemon({ root: fake.root, config, store, env: fake.env, signal: stop.signal, log: (line) => logs.push(line) }).then((result) => (ended = result));
    onTestFinished(async () => { stop.abort(); await done; });
    return { stop, done, ended: () => ended };
  };
  const row = async (provider: 'codex' | 'claude', alias: string, login = true) => {
    const id = randomUUID();
    if (login) {
      await saveAccount(fake.root, { id, provider, alias });
      await fake.choose(id, (provider === 'codex' ? codexLogin : claudeLogin)(alias));
      expect(await loginAccount(fake.root, id, async () => true, fake.env)).toBe('connected');
    }
    const added: Row = { id, provider, alias, status: 'unchecked', released_at: null };
    state.rows.push(added);
    return added;
  };
  return { state, config, saved, logs, run, row };
};

/** 두 공급자의 배포본 요청을 대신 받는 서버. 해시가 다른 것을 주거나, 받는 중에 멈춘다. 진짜 저장소에는 닿지 않는다. */
const fakeRegistry = async () => {
  const served = { urls: [] as string[], hang: false };
  const server = createServer((request, response) => {
    served.urls.push(request.url!);
    response.writeHead(200, { 'content-length': 100 });
    if (served.hang) response.write('x');
    else response.end('x'.repeat(100));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const real = globalThis.fetch;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    real(typeof input === 'string' ? input.replace('https://registry.npmjs.org', origin) : input, init));
  onTestFinished(() => spy.mockRestore());
  return { served, origin };
};
/** 확인한 버전이 바뀌어 전용 클라이언트가 없는 상태. */
const forget = (...providers: string[]) => Promise.all(providers.map((name) => rm(join(fake.root, 'clients', name), { recursive: true })));

describe('전용 클라이언트를 받지 못할 때', () => {
  test('계정이 여럿이고 실행기가 다시 떠도 한 번만 받고, 한 시간 뒤에 다시 받는다. 명령으로 부르면 바로 받는다', async () => {
    hurry();
    const { state, logs, run, row } = await start();
    await row('codex', 'one');
    await row('codex', 'two');
    const gone = await row('codex', 'gone');
    gone.released_at = '2026-12-29T00:00:00Z';
    await forget('codex');
    const { served, origin } = await fakeRegistry();
    /** 서버와 다섯 번 맞춘다. */
    const rounds = async () => {
      const lists = () => state.bodies.filter((body) => body === '').length;
      const [daemon, before] = [run(), lists()];
      await until(lists).toBeGreaterThanOrEqual(before + 5);
      daemon.stop.abort();
      await daemon.done;
    };
    await rounds();
    await rounds();
    expect(state.rows.map(({ status }) => status)).toEqual(['unconfirmed', 'unconfirmed', 'unchecked']);
    expect(await readdir(join(fake.root, 'accounts', gone.id))).toContain('released');
    expect(served.urls).toHaveLength(1);
    expect(logs.join('\n')).toContain('NOT_SENT');

    const old = new Date(Date.now() - 61 * 60_000);
    const dir = join(fake.root, 'clients/codex');
    for (const name of await readdir(dir)) await utimes(join(dir, name), old, old);
    await rounds();
    expect(served.urls).toHaveLength(2);

    // 사용자가 부른 명령은 기다리지 않는다.
    const preload = join(fake.root, 'preload.mjs');
    await writeFile(preload, `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace('https://registry.npmjs.org', '${origin}'), init);`);
    await symlink(fake.root, join(fake.root, '.iaser'));
    const command = async (...args: string[]) => {
      const child = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('../apps/runner/src/main.ts', import.meta.url)), ...args], { env: fake.env });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      await new Promise((resolve) => { child.on('close', resolve); });
      return output;
    };
    const login = await command('login', 'one');
    expect(served.urls).toHaveLength(3);
    expect(login).toMatch(/받습니다[^]*받지 못했/);
    const accounts = await command('accounts');
    expect(served.urls, '계정이 둘이어도 한 번').toHaveLength(4);
    for (const name of ['one', 'two']) expect(accounts).toMatch(new RegExp(`받습니다[^]*${name} +codex +전용 클라이언트가 없어`));
  });

  test('받다가 멈춰도 다른 공급자 계정의 상태 보고와 해제를 처리한다', async () => {
    const { state, run, row } = await start();
    await row('codex', 'stuck');
    const [claude, gone] = [await row('claude', 'live'), await row('claude', 'gone')];
    gone.released_at = '2026-12-29T00:00:00Z';
    await forget('codex');
    const { served } = await fakeRegistry();
    served.hang = true;
    run();
    await until(() => served.urls.length).toBe(1);
    await until(() => claude.status, 10_000).toBe('connected');
    await until(() => readdir(join(fake.root, 'accounts', gone.id)), 10_000).toContain('signed-out');
    await until(() => state.rows[0]!.status, 10_000).toBe('unconfirmed');
  });
});

describe('서버와 맞추기', () => {
  test('등록부가 깨졌거나 확인하지 못한 계정은 확인 실패로 보고하고, 나머지 계정은 계속 맞춘다', async () => {
    hurry();
    const { state, logs, run, row } = await start();
    const [torn, repinned, linked, healthy, released, lost] = [await row('codex', 'torn'), await row('codex', 'repinned'), await row('claude', 'linked'),
      await row('claude', 'healthy'), await row('codex', 'released'), await row('codex', 'lost')];
    for (const each of state.rows) each.status = 'connected';
    const file = (id: string, name: string) => join(fake.root, 'accounts', id, name);
    await writeFile(file(torn.id, 'account.json'), '{"id":');
    await writeFile(file(repinned.id, 'subject.json'), '');
    await chmod(file(linked.id, 'home'), 0o777);
    // 해제한 계정의 등록부가 깨져도 로그아웃까지 마친다. 서버에서 이미 지워진 계정은 쓰지 못하게만 한다.
    released.released_at = '2026-12-28T00:00:00Z';
    await writeFile(file(released.id, 'account.json'), '');
    state.rows.splice(state.rows.indexOf(lost), 1);
    await writeFile(file(lost.id, 'account.json'), '');
    run();
    await until(() => state.rows.map(({ alias, status }) => `${alias} ${status}`)).toEqual(['torn connected', 'repinned unconfirmed', 'linked unconfirmed', 'healthy connected', 'released connected']);
    await until(() => state.reports.map(({ p_account_id }) => p_account_id)).toContain(healthy.id);
    await until(() => readdir(join(fake.root, 'accounts', released.id))).toContain('signed-out');
    expect(await readdir(fake.home(released.id))).not.toContain('login.json');
    expect(await readdir(join(fake.root, 'accounts', lost.id))).toContain('released');
    expect(state.reports.map(({ p_account_id }) => p_account_id)).not.toContain(released.id);
    expect(logs.join('\n')).not.toMatch(/@example\.com|secret|accounts\//);
  });

  test('확인하는 사이에 다시 확인하라는 신호가 오면 끝난 뒤 한 번 더 확인한다', async () => {
    const { state, run, row } = await start();
    const { id } = await row('claude', 'dev');
    const login = await readFile(join(fake.home(id), 'login.json'), 'utf8');
    await rm(join(fake.home(id), 'login.json'));
    run();
    await until(() => state.rows[0]!.status).toBe('signed_out');
    // 조회가 옛 상태를 읽은 뒤 멈춰 있는 동안 다시 로그인했다.
    await writeFile(join(fake.home(id), 'hold'), '');
    const before = (await fake.calls(id)).length;
    expect(await poke(fake.root)).toBe(true);
    await until(async () => (await fake.calls(id)).length).toBe(before + 1);
    await writeFile(join(fake.home(id), 'login.json'), login);
    expect(await poke(fake.root)).toBe(true);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    await rm(join(fake.home(id), 'hold'));
    await until(() => state.rows[0]!.status, 5_000).toBe('connected');
  });

  test('알림을 받지 못해도 주기 조회로 계정 추가와 해제를 맞춘다', async () => {
    hurry();
    const { state, run, row } = await start();
    run();
    await until(() => state.bodies.length).toBeGreaterThan(0);
    const { id } = await row('codex', 'dev', false);
    await until(() => state.rows[0]!.status).toBe('signed_out');
    expect(await readdir(join(fake.root, 'accounts', id))).toContain('home');
    state.rows[0]!.released_at = '2026-12-28T00:00:00Z';
    await until(() => readdir(join(fake.root, 'accounts', id))).toContain('signed-out');
  });

  test.each([
    ['연결 끊김', undefined], ['서버 오류', { status: 500, body: '{}' }], ['요청 제한', { status: 429, body: '{"code":"over_request_rate_limit","message":"x"}' }],
    ['사용량 제한', { status: 402, body: '{"message":"exceed_usage"}' }], ['일시 중지한 프로젝트', { status: 540, body: 'paused', type: 'text/plain' }],
    ['코드가 낯선 서버 오류', { status: 540, body: '{"message":"paused"}' }],
    ['중간 서버의 차단 화면', { status: 403, body: '<html></html>', type: 'text/html' }],
    ['거부된 공개 키', { status: 401, body: '{"message":"Invalid API key"}' }], ['없는 경로', { status: 404, body: '{"message":"no Route matched"}' }],
    ['로그인 거부가 아닌 코드', { status: 400, body: '{"code":"validation_failed","message":"x"}' }], ['토큰이 없는 성공 응답', { status: 200, body: '{}' }],
  ])('로그인을 갱신하지 못해도(%s) 저장한 토큰을 지우거나 끝내지 않고, 풀리면 이어진다', async (_, refuse) => {
    hurry();
    const { state, saved, logs, run, row } = await start();
    await row('codex', 'dev');
    if (refuse) state.refuse = refuse;
    else state.down = true;
    const { ended } = run();
    await until(() => logs.join('\n')).toContain('OFFLINE');
    expect([saved.token, ended()]).toEqual(['refresh-secret-0', undefined]);
    state.refuse = undefined;
    state.down = false;
    const now = Date.now.bind(Date);
    // 클라이언트는 실패한 갱신을 1분 동안 다시 하지 않는다.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 120_000);
    onTestFinished(() => clock.mockRestore());
    await until(() => state.rows[0]!.status).toBe('connected');
    expect([saved.token, ended()]).toEqual(['refresh-secret-1', undefined]);
    expect(logs.join('\n')).not.toMatch(/secret|@example\.com/);
  });

  test.each([
    '{"code":"refresh_token_not_found","message":"x"}', '{"code":"refresh_token_already_used","message":"x"}', '{"code":"session_not_found","message":"x"}',
    '{"code":"session_expired","message":"x"}', '{"code":400,"error_code":"refresh_token_not_found","msg":"x"}',
  ])('서버가 로그인을 거부하면(%s) 토큰을 지우고 끝난다. 공급자 로그인은 그대로 둔다', async (body) => {
    const { state, saved, logs, run, row } = await start();
    const { id } = await row('codex', 'dev');
    state.refuse = { status: 400, body };
    expect(await run().done).toBe('ended');
    expect(logs.join('\n')).toContain('다시 등록하면 이 Mac의 기존 계정이 모두 해제됩니다');
    expect(saved.token).toBeUndefined();
    expect(await readdir(fake.home(id))).toContain('login.json');
  });

  test('키체인에 쓰지 못한 새 토큰은 다음 교체를 기다리지 않고 다시 쓴다', async () => {
    hurry();
    const { state, saved, logs, run, row } = await start();
    await row('codex', 'dev');
    saved.locked = true;
    run();
    await until(() => logs.join('\n')).toContain('KEYCHAIN_FAILED');
    await until(() => state.rows[0]!.status).toBe('connected');
    expect(saved.token).toBe('refresh-secret-0');
    saved.locked = false;
    await until(() => saved.token).toBe('refresh-secret-1');
    expect(state.refreshed).toBe(1);
  });

  test('이 Mac에 계정이 있으면 다시 등록하기 전에 모두 해제된다고 알리고 확인을 받는다', async () => {
    const { config, saved, row } = await start();
    const { id } = await row('codex', 'dev');
    const asked: string[] = [];
    // 가짜 서버는 등록 코드를 주지 않으므로, 확인을 지나면 SERVER_FAILED로 끝난다.
    const again = (answer: string) => register(fake.root, config, { read: async () => saved.token, write: async () => undefined, clear: async () => { saved.token = undefined; } }, {
      ask: async (question) => { asked.push(question); return answer; }, askSecret: async () => '', say: () => undefined,
    });
    for (const answer of ['n', '']) await expect(again(answer)).rejects.toThrow('CANCELLED');
    expect(asked[0]).toMatch(/계정 1개.*모두 해제/);
    expect(saved.token).toBe('refresh-secret-0');
    await expect(again('y')).rejects.toThrow('SERVER_FAILED');
    await releaseAccount(fake.root, id, fake.env);
    await expect(again('n')).rejects.toThrow('SERVER_FAILED');
    expect(asked).toHaveLength(3);
  });

  test('터미널의 질문은 입력을 기다리는 동안 지워지지 않고, 비밀번호는 보이지 않는다', async () => {
    const script = `import { ask } from ${JSON.stringify(new URL('../apps/runner/src/prompt.ts', import.meta.url).href)};
      const got = [await ask('이메일? '), await ask('비밀번호? ', true)];
      console.log(got.join() === 'kim,secret-1' ? '맞음' : '틀림');`;
    const child = spawn('python3', ['-I', '-c', 'import pty, sys; pty.spawn(sys.argv[1:])', process.execPath, '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    onTestFinished(() => { child.kill('SIGKILL'); });
    let shown = '';
    const answers = [['이메일? ', 'kim\r'], ['비밀번호? ', 'secret-1\r']];
    child.stdout.on('data', (chunk: Buffer) => {
      shown += chunk.toString();
      // 입력을 받을 준비가 된 뒤에 넣는다. 그 전에 넣은 글은 터미널이 되비친다.
      if (answers[0] && shown.includes(answers[0][0]!)) setTimeout((text) => child.stdin.write(text), 300, answers.shift()![1]!);
    });
    await once(child, 'close');
    expect(shown).toContain('맞음');
    // 화면을 지우는 제어 문자 뒤에 남은 글만 사용자에게 보인다.
    expect(shown.split('비밀번호? ')[0]!.split('\x1b[0J').at(-1)).toContain('이메일? ');
    expect(shown).not.toContain('secret');
  }, 20_000);

  describe('살아 있는 등록에서 register를 다시 부르면', () => {
    const prompt = { ask: async () => { throw new Error('ASKED'); }, askSecret: async () => '', say: () => undefined };
    const setup = async () => {
      const server = await start();
      const store: TokenStore = { read: async () => server.saved.token, write: async (value) => { server.saved.token = value; }, clear: async () => { server.saved.token = undefined; } };
      const file = join(fake.root, 'config.json');
      await writeFile(file, JSON.stringify(server.config));
      const { id } = await server.row('codex', 'dev');
      const again = (change: object, previous = server.config) => register(fake.root, { ...server.config, ...change }, store, prompt, previous);
      return { ...server, id, again, saved: server.saved, file: async () => JSON.parse(await readFile(file, 'utf8')) as object };
    };

    test('키가 다르면 키만 바꾸고, 같으면 이미 등록한 Mac이라고 알린다', async () => {
      const { config, state, saved, id, again, file } = await setup();
      state.key = 'sb_publishable_new';
      expect(await again({ key: state.key })).toEqual({ ...config, key: state.key });
      expect(await file()).toEqual({ ...config, key: state.key });
      expect(saved.token).toMatch(/^refresh-secret-/);
      expect(await isReleased(fake.root, id)).toBe(false);
      await expect(again({ key: state.key }, { ...config, key: state.key })).rejects.toThrow('ALREADY_REGISTERED');
    });

    test('주소를 다르게 적어도 같은 서버면 같은 등록으로 본다', async () => {
      const { config, state, again, file } = await setup();
      await expect(again({ url: `${config.url}/` })).rejects.toThrow('ALREADY_REGISTERED');
      state.key = 'sb_publishable_new';
      expect(await again({ url: `${config.url}/rest/`, key: state.key })).toEqual({ ...config, key: state.key });
      expect(await file()).toEqual({ ...config, key: state.key });
    });

    test('확인하지 못하면 묻지도 바꾸지도 않고 따로 알린다', async () => {
      hurry();
      const { config, state, saved, id, again, file } = await setup();
      state.key = 'sb_publishable_new';
      await expect(again({ key: 'sb_publishable_wrong' })).rejects.toThrow('REGISTRATION_UNCONFIRMED');
      state.down = true;
      await expect(again({ key: state.key })).rejects.toThrow('REGISTRATION_UNCONFIRMED');
      await expect(again({ url: 'https://other.example.com' })).rejects.toThrow('REGISTRATION_UNCONFIRMED');
      expect(await file()).toEqual(config);
      expect(saved.token).toBe('refresh-secret-0');
      expect(await isReleased(fake.root, id)).toBe(false);
    });
  });

  test('accounts 명령은 문제가 있는 계정만 표시하고 나머지를 계속 보여 준다', async () => {
    const home = join(fake.root, 'user');
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    await mkdir(home, { mode: 0o700 });
    for (const [index, id] of ids.entries()) await saveAccount(join(home, '.iaser'), { id, provider: 'codex', alias: `계정${index}` });
    await chmod(join(home, '.iaser/accounts', ids[0], 'home'), 0o777);
    await writeFile(join(home, '.iaser/accounts', ids[1], 'account.json'), '{');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../apps/runner/src/main.ts', import.meta.url)), 'accounts'], { env: { ...fake.env, HOME: home } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    expect(await new Promise((resolve) => { child.on('close', resolve); })).toBe(0);
    const line = (id: string) => output.split('\n').find((text) => text.includes(id));
    expect(line(ids[0])).toMatch(/계정0 .*폴더/);
    expect(line(ids[1])).toContain('확인하지 못함');
    expect(line(ids[2])).toMatch(/계정2 .*로그인 필요/);
  });

  test('서버에는 가린 식별자와 상태만 보내고, 기록과 명령 인수에 토큰과 이메일을 남기지 않는다', async () => {
    const { state, saved, logs, run, row } = await start();
    for (const provider of ['codex', 'claude'] as const) await row(provider, `${provider}-dev`);
    run();
    await until(() => state.reports.length).toBe(2);
    expect(state.reports).toEqual(state.rows.map(({ id }) => ({ p_account_id: id, p_status: 'connected', p_login: 'c•••@example.com' })));
    expect(state.bodies.join('\n')).not.toMatch(/-dev|user-|ws-|org-|secret|c01-/);
    expect(saved.token).toBe('refresh-secret-1');
    expect(logs.join('\n')).not.toMatch(/secret|@example\.com/);
    await keychain().write('refresh-secret-9');
    expect(commands.calls.filter(([file]) => file === '/usr/bin/security')).toEqual([['/usr/bin/security', '-i']]);
    expect(JSON.stringify((await fake.calls(state.rows[0]!.id)))).not.toContain('secret');
  });
});

describe('단일 실행', () => {
  /** 잠금을 쥔 채 비정상 종료한 실행기. */
  const crash = async () => {
    const code = `const { holdRunner } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../apps/runner/src/daemon.ts', import.meta.url))).href)});
      await holdRunner(${JSON.stringify(fake.root)}); process.kill(process.pid, 'SIGKILL');`;
    await new Promise((resolve) => { spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' }).on('close', resolve); });
    expect((await stat(join(fake.root, 'runner.sock'))).isSocket()).toBe(true);
  };

  test('비정상 종료 뒤 여럿이 동시에 다시 떠도 하나만 남고, 그 하나에 신호가 닿는다', async () => {
    for (let round = 0; round < 10; round += 1) {
      await crash();
      let poked = 0;
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => holdRunner(fake.root, () => { poked += 1; })));
      const held = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
      const errors = results.flatMap((result) => (result.status === 'rejected' ? [(result.reason as Error).message] : []));
      try {
        expect(held).toHaveLength(1);
        expect(new Set(errors)).toEqual(new Set(['ALREADY_RUNNING']));
        const before = poked;
        expect(await poke(fake.root)).toBe(true);
        await until(() => poked).toBeGreaterThan(before);
      } finally {
        await Promise.all(held.map((server) => new Promise((resolve) => server.close(resolve))));
      }
    }
  });

  test('종료 신호를 받으면 갱신 중이던 토큰을 저장하고 끝난다', async () => {
    const { state, config } = await fakeServer();
    state.delay = 1_500;
    const home = join(fake.root, 'user');
    await mkdir(join(home, '.iaser'), { recursive: true, mode: 0o700 });
    await chmod(join(home, '.iaser'), 0o700);
    await writeFile(join(home, '.iaser/config.json'), JSON.stringify(config));
    const token = join(fake.root, 'token');
    await writeFile(token, 'refresh-secret-0');
    // 이 Mac의 키체인 대신 파일을 쓴다.
    const preload = join(fake.root, 'preload.mjs');
    await writeFile(preload, `import cp from 'node:child_process'; import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { promisify } from 'node:util';
      cp.execFile = Object.assign(() => { throw new Error('막음'); }, { [promisify.custom]: (file, args) => {
        if (file !== '/usr/bin/security') throw new Error('막음');
        let done; const result = new Promise((resolve) => { done = resolve; });
        return Object.assign(result, { child: { stdin: { end: (input) => {
          if (args[0] === '-i') fs.writeFileSync(${JSON.stringify(token)}, input.match(/-w (\\S+)/)[1]);
          done({ stdout: args[0] === 'find-generic-password' ? fs.readFileSync(${JSON.stringify(token)}, 'utf8') : '' });
        } } } });
      } }); syncBuiltinESMExports();`);
    const child = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('../apps/runner/src/main.ts', import.meta.url)), 'run'], {
      env: { ...fake.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => { child.on('close', (code, signal) => resolve([code, signal])); });
    await until(() => state.refreshed).toBe(1);
    child.kill('SIGTERM');
    const [code] = await closed;
    expect(await readFile(token, 'utf8')).toBe('refresh-secret-1');
    // 0이면 launchd가 다시 띄우지 않는다. 0은 등록이 끝났을 때만 쓴다.
    expect(code).toBe(143);
    expect(output).not.toMatch(/secret/);
  });
});

describe('LaunchAgent', () => {
  /** 내린 뒤에도 잠시 남아 있고, 남아 있는 동안에는 새로 올리지 못하는 launchctl. */
  const fakeLaunchctl = async (lingers: number) => {
    commands.launchctl = join(fake.root, 'launchctl');
    const at = (name: string) => JSON.stringify(join(fake.root, name));
    await writeFile(commands.launchctl, `#!${process.execPath}
      const fs = require('node:fs'); const [command] = process.argv.slice(2);
      const left = fs.existsSync(${at('loaded')}) ? Number(fs.readFileSync(${at('loaded')}, 'utf8')) : 0;
      fs.appendFileSync(${at('order')}, command + '\\n');
      if (command === 'bootout') { if (left === 0) process.exit(3); if (left > Date.now() && left !== 9e15) process.exit(36); fs.writeFileSync(${at('loaded')}, String(Date.now() + ${lingers})); }
      if (command === 'print') process.exit(left > Date.now() ? 0 : 113);
      if (command === 'bootstrap') { if (left > Date.now()) process.exit(5); fs.writeFileSync(${at('loaded')}, '9e15'); }
    `);
    await chmod(commands.launchctl, 0o755);
  };
  const agent = () => join(fake.root, 'Library/LaunchAgents/app.iaser.runner.plist');
  beforeEach(() => {
    vi.stubEnv('HOME', fake.root);
    if (homedir() !== fake.root) throw new Error('이 Mac의 LaunchAgents를 건드릴 수 있어 멈춘다.');
    return () => void vi.unstubAllEnvs();
  });

  test('다시 설치할 때 옛 실행기가 완전히 내려간 뒤에 올린다', async () => {
    await fakeLaunchctl(700);
    vi.stubEnv('PATH', ['/repo/node_modules/.bin', '/pnpm/dist/node-gyp-bin', '/usr/bin', '/bin'].join(delimiter));
    for (let round = 0; round < 3; round += 1) await install(fake.root, '/app/main.ts');
    expect(await readFile(join(fake.root, 'loaded'), 'utf8')).toBe('9e15');
    expect((await stat(agent())).mode & 0o777).toBe(0o600);
    expect(await readFile(agent(), 'utf8')).toContain('<key>PATH</key><string>/usr/bin:/bin</string>');
    await uninstall();
    await uninstall();
    await expect(stat(agent())).rejects.toThrow('ENOENT');
    // 인수에는 이름과 경로만 있다.
    expect(new Set(commands.calls.flat().filter((word) => !word.startsWith('/')))).toEqual(new Set(['bootout', 'print', 'bootstrap', `gui/${process.getuid!()}`, `gui/${process.getuid!()}/app.iaser.runner`]));
  });

  test('끝내 내려가지 않으면 멈췄다고 하지 않고 설정 파일을 남긴다', async () => {
    await fakeLaunchctl(600_000);
    await install(fake.root, '/app/main.ts');
    await expect(uninstall()).rejects.toThrow('STILL_RUNNING');
    await expect(install(fake.root, '/app/main.ts')).rejects.toThrow('STILL_RUNNING');
    expect((await stat(agent())).isFile()).toBe(true);
    // 상태를 묻지 못한 것을 내려간 것으로 보지 않는다.
    await writeFile(commands.launchctl, '#!/bin/sh\nexit 1\n');
    await expect(uninstall()).rejects.toThrow('STILL_RUNNING');
  });
});

test('해제한 계정은 실행기를 다시 띄워도 로그아웃한 채로 남는다', async () => {
  const { state, run, row } = await start();
  const { id } = await row('claude', 'dev');
  expect(await releaseAccount(fake.root, id, fake.env)).toBe(true);
  state.rows[0]!.released_at = '2026-12-28T00:00:00Z';
  for (let round = 0; round < 2; round += 1) {
    const before = state.bodies.length;
    const daemon = run();
    await until(() => state.bodies.length).toBeGreaterThan(before);
    daemon.stop.abort();
    expect(await daemon.done).toBe('stopped');
  }
  expect(state.reports).toEqual([]);
  expect(await readdir(fake.home(id))).not.toContain('login.json');
});
