import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PROVIDERS, type Provider } from '@iaser/contract';
import pins from '../apps/runner/clients.json' with { type: 'json' };

// 공식 클라이언트(codex, claude)를 흉내 내는 스크립트. 설정 폴더의 login.json이 지금 로그인이고, 로그인 명령은 next.json을 옮긴다.
// hold 파일이 있는 동안 로그인과 조회의 답을 미루고, 로그인 값의 hang은 자식을 띄운 채 답하지 않으며('escape'면 자식이 별도 세션으로 빠져나간다) exit는 종료 코드를 바꾼다.
// 실제 계정과 네트워크를 쓰지 않는다. 답의 형식은 codex-cli 0.179.0의 JSON 스키마와 Claude Code 2.1.358의 출력에서 옮겼다.

const SCRIPT = `#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const codex = basename(process.argv[1]) === 'codex';
const home = codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
// 앞에 붙는 공통 옵션은 따로 적는다.
const options = process.argv[2] === '-c' ? process.argv.slice(2, 4) : [];
const args = process.argv.slice(2 + options.length).join(' ');
if (args === '--version') {
  console.log(existsSync(join(home, 'version')) ? readFileSync(join(home, 'version'), 'utf8') : codex ? 'codex-cli PIN_CODEX' : 'PIN_CLAUDE (Claude Code)');
  process.exit(0);
}
const file = (name) => join(home, name);
appendFileSync(file('calls.jsonl'), JSON.stringify({ args, options, env: process.env }) + '\\n');
const read = () => (existsSync(file('login.json')) ? JSON.parse(readFileSync(file('login.json'), 'utf8')) : null);
const now = read();
// turn.json이 이번 실행에서 할 일이다. sh는 모델 대신 작업 폴더에서 돌리는 명령이고 text는 마지막 답이다.
const plan = () => (existsSync(file('turn.json')) ? JSON.parse(readFileSync(file('turn.json'), 'utf8')) : {});
const answer = () => plan().text ?? '모든 검사를 통과했습니다.';
let workspace;
// hold-send가 있는 동안에는 떠 있지만 지시를 아직 받지 않은 것이다.
const hold = () => { while (existsSync(file('hold-send'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); };
const act = (cwd, done) => {
  const { sh, hang, die } = plan();
  if (sh) spawnSync('/bin/sh', ['-c', sh], { cwd });
  if (die) process.exit(1);
  done(hang);
};
if (/login|status|app-server/.test(args)) while (existsSync(file('hold'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
// flaky가 있으면 이번 조회만 답하지 않고 끝난다.
if (/status|app-server/.test(args) && existsSync(file('flaky'))) {
  rmSync(file('flaky'));
  process.exit(3);
}
if (now && now.hang && /status|app-server/.test(args)) {
  // npm으로 설치한 클라이언트처럼 실제 프로그램을 자식으로 띄운다.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: now.hang === 'escape' });
  writeFileSync(file('pids.json'), JSON.stringify([...(existsSync(file('pids.json')) ? JSON.parse(readFileSync(file('pids.json'), 'utf8')) : []), process.pid, child.pid]));
} else if (args === 'login' || args === 'auth login --claudeai') {
  if (!existsSync(file('next.json'))) process.exit(1);
  renameSync(file('next.json'), file('login.json'));
} else if (args === 'logout' || args === 'auth logout') {
  if (existsSync(file('stuck'))) process.exit(1);
  rmSync(file('login.json'), { force: true });
} else if (args === 'auth status --json') {
  const login = now;
  if (login && login.raw !== undefined) process.stdout.write(login.raw);
  else console.log(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', configDirectory: home, ...login }, null, 2));
  process.exitCode = login ? login.exit || 0 : 1;
} else if (args === 'app-server') {
  let running = false;
  const receive = (line) => {
    const { id, method, params } = JSON.parse(line);
    // 실행할 때만 권한 프로필(실험 기능)을 쓴다. turn.json의 login은 그 프로세스만의 로그인이다.
    if (method === 'initialize') running = !!params.capabilities;
    const login = (running && plan().login) || read();
    if (login && login.raw !== undefined) return void process.stdout.write(login.raw + '\\n', () => process.exit(1));
    if (method === 'initialize') console.log(JSON.stringify({ id, result: { codexHome: (login && login.codexHome) || home } }));
    if (method === 'account/rateLimits/read') console.log(JSON.stringify({ id, result: { ordinaryUsageAllowed: true, rateLimits: { credits: { hasCredits: false, unlimited: false, balance: null } }, ...plan().limits } }));
    if (method === 'thread/start') {
      const { cwd, approvalPolicy, config } = params;
      const readonly = config.permissions.iaser.extends === ':read-only';
      const [temp] = Object.entries(config.permissions.iaser.filesystem).filter(([path, access]) => access === 'write' && path !== cwd).map(([path]) => path);
      workspace = cwd;
      console.log(JSON.stringify({ id, result: {
        thread: { id: 'real-session', environments: params.environments || [{ environmentId: 'local' }] }, cwd, approvalPolicy, activePermissionProfile: { id: config.default_permissions },
        sandbox: readonly ? { type: 'readOnly', networkAccess: false } : { type: 'workspaceWrite', writableRoots: [temp], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true }, ...plan().thread,
      } }));
    }
    const turn = (change) => console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't', status: 'completed', error: null, ...change } } }));
    if (method === 'turn/start') {
      hold();
      appendFileSync(file('sent.jsonl'), JSON.stringify(params.input[0].text) + '\\n');
      console.log(JSON.stringify({ id, result: { turn: { id: 't' } } }));
      // 실행 중에 오는 알림.
      for (const event of plan().notify || []) console.log(JSON.stringify(event));
      act(workspace, (hang) => {
        for (const text of [...(plan().before || []), answer()]) console.log(JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', text } } }));
        if (!hang) turn(plan().turn);
      });
    }
    if (method === 'turn/interrupt' && !plan().deaf) {
      console.log(JSON.stringify({ id, result: {} }));
      turn({ status: 'interrupted' });
    }
    if (method === 'account/read') {
      console.log(JSON.stringify({ method: 'remoteControl/status/changed', params: {} }));
      console.log(JSON.stringify({ id, result: { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null, ...login } }));
    }
  };
  // 실제 클라이언트처럼 줄바꿈으로만 나눈다.
  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    const lines = (rest + chunk).split('\\n');
    rest = lines.pop();
    lines.forEach(receive);
  });
} else if (process.argv[2] === '-p') {
  const value = (name) => process.argv[process.argv.indexOf(name) + 1];
  const say = (event) => console.log(JSON.stringify({ session_id: value('--session-id'), ...event }));
  hold();
  appendFileSync(file('sent.jsonl'), JSON.stringify(readFileSync(0, 'utf8')) + '\\n');
  say({ type: 'system', subtype: 'init', cwd: process.cwd(), permissionMode: value('--permission-mode'), apiKeySource: 'none', mcp_servers: [], tools: value('--tools').split(',').filter(Boolean), ...plan().init });
  for (const event of plan().events || [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', isUsingOverage: false } }]) say(event);
  if (!plan().deaf) process.on('SIGINT', () => {
    say({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools' });
    process.exit(0);
  });
  else for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {});
  act(process.cwd(), (hang) => {
    if (hang) return void setInterval(() => {}, 1000);
    const result = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: answer(), ...plan().result };
    say(result);
    process.exitCode = result.is_error ? 1 : 0;
  });
} else process.exit(64);
`;

/** 공식 클라이언트가 답하는 구독 로그인. */
export const codexLogin = (name: string, change: object = {}) => ({
  account: { type: 'chatgpt', email: `${name}@example.com`, planType: 'plus' }, userId: `user-${name}`, workspaceRouting: { chatgptAccountId: `ws-${name}` }, ...change,
});
export const claudeLogin = (name: string, change: object = {}) => ({
  loggedIn: true, authMethod: 'claude.ai', email: `${name}@example.com`, orgId: `org-${name}`, subscriptionType: 'max', ...change,
});

/** 임시 등록부와, 전용 클라이언트 자리에 미리 놓은 가짜 클라이언트. made를 주면 다른 프로세스가 만든 것을 이어 쓴다. */
export async function fakeClients(made?: string) {
  const root = made ?? await realpath(await mkdtemp(join(tmpdir(), 'c01-')));
  const bin = join(root, 'bin');
  if (!made) await mkdir(bin);
  const program = (name: Provider) => join(root, 'clients', name, pins[name].version, pins[name].bin);
  if (!made) for (const name of PROVIDERS) {
    await mkdir(dirname(program(name)), { recursive: true, mode: 0o700 });
    await writeFile(program(name), SCRIPT.replace('PIN_CODEX', pins.codex.version).replace('PIN_CLAUDE', pins.claude.version));
    await chmod(program(name), 0o755);
  }
  const home = (id: string) => join(root, 'accounts', id, 'home');
  return {
    root,
    /** PATH의 맨 앞. */
    bin,
    program,
    env: { HOME: root, USER: 'tester', PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } as NodeJS.ProcessEnv,
    home,
    /** 다음 공식 로그인에서 사용자가 고를 계정. */
    choose: (id: string, login: object) => writeFile(join(home(id), 'next.json'), JSON.stringify(login)),
    /** 로그인을 거치지 않고 지금 상태를 바꾼다. */
    set: (id: string, login: object) => writeFile(join(home(id), 'login.json'), JSON.stringify(login)),
    /** 다음 실행에서 모델 대신 할 일. */
    plan: (id: string, turn: object) => writeFile(join(home(id), 'turn.json'), JSON.stringify(turn)),
    /** 공급자에 보낸 지시. */
    sent: async (id: string) => (await readFile(join(home(id), 'sent.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line) as string),
    calls: async (id: string) => (await readFile(join(home(id), 'calls.jsonl'), 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as { args: string; options: string[]; env: Record<string, string> }),
  };
}
