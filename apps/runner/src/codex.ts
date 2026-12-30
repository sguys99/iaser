import { dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Cost, ErrorCode, Mode } from '@iaser/contract';
import manifest from '../package.json' with { type: 'json' };
import { CODEX_OPTIONS, confirmLogin, INCLUDED_PLANS, openAccount, readCodexAccount } from './accounts.ts';
import { openClient } from './clients.ts';
import type { Connector } from './connector.ts';
import { readLines } from './processes.ts';
import { endClient, localConnector, type Drive } from './runs.ts';
import { checkOpen, SERVICE_DIRS, SYSTEM_DIRS, type Scope } from './scope.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const INTERRUPT_TIMEOUT_MS = 10_000;
/**
 * 나와도 되는 `item/started`의 종류. 다른 종류가 나오면 끄려던 도구가 켜진 것이므로 바로 끝낸다. 이름은 codex-cli 0.179.0의 형식 정의
 * (`codex app-server generate-ts --experimental`의 ThreadItem)에서 확인했다. 실측에는 앞의 둘과 commandExecution만 나왔다(C04).
 */
const ITEMS: Record<Mode, unknown[]> = {
  readonly: ['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'],
  write: ['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction', 'commandExecution', 'fileChange', 'imageView'],
};

type Fields = Record<string, unknown>;
type Message = { id?: number | string; method?: string; params?: Fields; result?: Fields; error?: unknown };

/** App Server와 주고받는 줄 단위 JSON-RPC. */
function connect(child: ChildProcess, onEvent: (method: string, params: Fields) => void) {
  const waiting = new Map<number | string, { resolve: (result: Fields) => void; reject: (error: Error) => void }>();
  const closed = new Promise<never>((_, reject) => {
    const fail = () => {
      const error = new Error('RESULT_UNKNOWN');
      for (const { reject: refuse } of waiting.values()) refuse(error);
      reject(error);
    };
    child.on('error', fail);
    child.on('close', fail);
  });
  closed.catch(() => undefined);
  child.stdin!.on('error', () => undefined);
  const send = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  readLines(child.stdout!, (line) => {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    const { id, method, params, result } = message;
    // 서버가 먼저 묻는 것은 승인 요청이다. 자동으로 승인하지 않는다.
    if (method !== undefined && id !== undefined) send({ id, error: { code: -32000, message: 'iaser는 실행 중 승인하지 않는다.' } });
    else if (method !== undefined) onEvent(method, params ?? {});
    else if (id !== undefined) {
      const request = waiting.get(id);
      waiting.delete(id);
      if (result) request?.resolve(result);
      else request?.reject(new Error('NOT_SENT'));
    }
  });
  let last = 0;
  return {
    closed,
    notify: (method: string) => send({ method }),
    call: (method: string, params: object) => new Promise<Fields>((resolve, reject) => {
      const id = ++last;
      const timer = setTimeout(() => reject(new Error('RESULT_UNKNOWN')), REQUEST_TIMEOUT_MS);
      const settle = <T>(done: (value: T) => void) => (value: T) => {
        clearTimeout(timer);
        done(value);
      };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      // 이미 끝난 프로세스에 물으면 제한 시간까지 기다리지 않는다.
      closed.catch(settle(reject));
      send({ id, method, params });
    }),
  };
}

/** release는 전용 클라이언트의 폴더다. 격리 도우미가 자기 실행 파일을 다시 띄우므로 읽을 수 있어야 한다. */
function config(mode: Mode, { workspace, temp, gitDirs, tools }: Scope, release: string) {
  const allow = (access: 'read' | 'write' | 'deny', paths: readonly string[]) => Object.fromEntries(paths.map((path) => [path, access]));
  return {
    default_permissions: 'iaser',
    permissions: {
      iaser: mode === 'readonly' ? {
        extends: ':read-only',
        filesystem: { ':root': 'deny', ':minimal': 'read', ':slash_tmp': 'deny', ':tmpdir': 'deny', ...allow('read', [workspace]), ...allow('deny', SERVICE_DIRS) },
      } : {
        extends: ':workspace',
        filesystem: {
          ':root': 'deny', ':minimal': 'read', ':slash_tmp': 'deny', ':tmpdir': 'deny',
          ...allow('read', [...SYSTEM_DIRS, release, ...tools]), ...allow('write', [workspace, temp]), ...allow('read', gitDirs),
          ...allow('deny', SERVICE_DIRS),
        },
      },
    },
    // 정하지 않으면 App Server가 사본을 스스로 신뢰해 저장소의 .codex/config.toml을 읽고 거기 적힌 MCP 서버를 격리 밖에서 띄운다.
    projects: Object.fromEntries([workspace, ...gitDirs.map((dir) => dirname(dir))].map((path) => [path, { trust_level: 'untrusted' }])),
    shell_environment_policy: { exclude: ['GIT_DIR'], set: { HOME: temp, TMPDIR: temp, TMPPREFIX: join(temp, 'zsh'), GIT_CONFIG_GLOBAL: '/dev/null' } },
    allow_login_shell: false,
    web_search: 'disabled',
    // features의 multi_agent만으로는 모델 목록이 정한 하위 에이전트 도구가 꺼지지 않는다.
    agents: { enabled: false },
    tools: { experimental_request_user_input: { enabled: false } },
    features: {
      apps: false, plugins: false, hooks: false, multi_agent: false, goals: false, shell_snapshot: false, image_generation: false,
      browser_use: false, browser_use_external: false, in_app_browser: false, computer_use: false, remote_plugin: false, tool_suggest: false,
      skill_mcp_dependency_install: false, workspace_dependencies: false, model_catalog_lookup: false, sleep_tool: false,
      // apply_patch는 끄는 설정이 없어 목록에 남는다. 실행 환경을 주지 않아(environments) 불러도 거부된다.
      ...(mode === 'readonly' && { shell_tool: false, unified_exec: false, view_image: false }),
    },
  };
}

/** App Server가 실제로 적용했다고 답한 격리. 요청과 다르면 지시를 보내지 않는다. */
function isolated(mode: Mode, started: Fields, { workspace, temp }: Scope): boolean {
  const sandbox = (started.sandbox ?? {}) as Fields;
  const roots = sandbox.writableRoots;
  const environments = (started.thread as Fields | undefined)?.environments;
  return started.cwd === workspace && started.approvalPolicy === 'never'
    && (started.activePermissionProfile as Fields | null)?.id === 'iaser'
    && sandbox.networkAccess === false
    && (mode === 'readonly' ? sandbox.type === 'readOnly' && Array.isArray(environments) && environments.length === 0
      : sandbox.type === 'workspaceWrite' && sandbox.excludeSlashTmp === true && sandbox.excludeTmpdirEnvVar === true
        && Array.isArray(roots) && roots.every((path) => path === workspace || path === temp));
}

const word = (value: unknown) => (/^\w{1,64}$/.test(String(value)) ? String(value) : '알 수 없음');

/** 크레딧을 쓸 수 있으면 참, 쓸 수 없으면 거짓, 알려 주지 않으면 undefined. */
function hasCredits(limits: Fields | undefined): boolean | undefined {
  const credits = limits?.credits as Fields | null | undefined;
  if (credits?.hasCredits === true || credits?.unlimited === true) return true;
  return credits?.hasCredits === false && credits.unlimited === false ? false : undefined;
}

/**
 * account/rateLimits/read의 답으로 보는 비용. 포함 사용량이 남아 있어도 크레딧이 있으면 실행하는 사이에 한도를 넘어 자동으로 쓸 수
 * 있으므로 extra다. 크레딧이 없다고 알려 주지 않으면 unknown이다. 실측한 정상 좌석은 둘 다 거짓으로 알려 준다(C04).
 */
function costOf(plan: unknown, answer: Fields): Cost | 'QUOTA_EXHAUSTED' {
  const all = [answer.rateLimits, ...Object.values(answer.rateLimitsByLimitId ?? {})] as (Fields | undefined)[];
  const credits = all.map(hasCredits);
  if (credits.includes(true)) return 'extra';
  if (answer.ordinaryUsageAllowed === false || all.some((limits) => limits?.spendControlReached === true)) return 'QUOTA_EXHAUSTED';
  return answer.ordinaryUsageAllowed === true && credits[0] === false && INCLUDED_PLANS.includes(plan) ? 'included' : 'unknown';
}

/** 실행 중의 account/rateLimits/updated. 바뀐 값만 오므로 비었으면 그대로인 것이다. */
const limitCode = (limits: Fields | undefined): ErrorCode | undefined =>
  (hasCredits(limits) ? 'EXTRA_COST' : limits?.rateLimitReachedType || limits?.spendControlReached === true ? 'QUOTA_EXHAUSTED' : undefined);

async function drive({ mode, client, scope, instruction, cancelled, record, started: onStart, ...run }: Drive, root: string) {
  let output = '';
  /** 허용된 비용 조건. 한도를 처음 읽기 전에 온 알림은 그 답에 들어 있으므로 보지 않는다. */
  let allowed: Cost | undefined;
  /** 실행기가 스스로 끝낸 까닭. */
  let refused: { code: ErrorCode; evidence: string } | undefined;
  let finish!: (turn: Fields) => void;
  const completed = new Promise<Fields>((resolve) => { finish = resolve; });
  // App Server는 격리 밖에서 git status를 불러 저장소 설정의 필터를 실행한다. 필터가 사본의 스크립트면 모델이 고친 코드가 격리 밖에서
  // 돈다. App Server의 git만 저장소를 찾지 못하게 하고, 격리된 명령에는 GIT_DIR을 넘기지 않는다.
  // HOME을 그대로 주면 지시문의 `$이름`이 사용자의 ~/.agents/skills를 불러온다. 로그인은 HOME이 아니라 CODEX_HOME에 있다.
  const { file, dir: release } = await openClient(root, 'codex');
  await checkOpen(root, [release]);
  const child = run.spawn(file, [...CODEX_OPTIONS, 'app-server'], client.home, { GIT_DIR: '/dev/null', HOME: client.home });
  const refuse = (code: ErrorCode, evidence: string) => {
    refused ??= { code, evidence };
    child.kill('SIGKILL');
  };
  const server = connect(child, (method, params) => {
    const item = (params.item ?? {}) as Fields;
    if (method === 'item/completed' && item.type === 'agentMessage') output = String(item.text);
    if (method === 'turn/completed') finish(params.turn as Fields);
    if (method === 'item/started' && !ITEMS[mode].includes(item.type)) refuse('ACCESS_DENIED', `item ${word(item.type)}`);
    const code = method === 'account/rateLimits/updated' && allowed && allowed !== 'extra' ? limitCode(params.rateLimits as Fields | undefined) : undefined;
    if (code) refuse(code, 'rate limits updated');
  });
  try {
    const { codexHome } = await server.call('initialize', {
      clientInfo: { name: 'iaser', version: manifest.version }, capabilities: { experimentalApi: true },
    });
    if (codexHome !== client.home) throw new Error('ACCOUNT_MISMATCH');
    server.notify('initialized');
    // 앞서 대조한 것은 다른 프로세스다. 지시를 받을 바로 이 프로세스의 로그인을 다시 본다.
    const login = await server.call('account/read', { refreshToken: false });
    await confirmLogin(root, client, () => Promise.resolve(readCodexAccount(login)));
    const plan = (login.account as Fields).planType;
    const expected = costOf(plan, await server.call('account/rateLimits/read', {}));
    if (expected === 'QUOTA_EXHAUSTED') throw new Error(expected);

    const started = await server.call('thread/start', {
      cwd: scope.workspace, approvalPolicy: 'never', config: config(mode, scope, release), ...(mode === 'readonly' && { environments: [] }),
    });
    if (!isolated(mode, started, scope)) throw new Error('ACCESS_DENIED');
    const threadId = String((started.thread as Fields).id);
    allowed = expected;
    allowed = await record(threadId, expected);

    const { turn } = await server.call('turn/start', { threadId, input: [{ type: 'text', text: instruction }] });
    onStart();
    const interrupt = () => {
      server.call('turn/interrupt', { threadId, turnId: (turn as Fields).id }).catch(() => undefined);
      setTimeout(() => child.kill('SIGKILL'), INTERRUPT_TIMEOUT_MS).unref();
    };
    if (cancelled.aborted) interrupt();
    else cancelled.addEventListener('abort', interrupt);
    const { status, error } = await Promise.race([completed, server.closed]);
    // 실행 중에 포함 사용량을 넘겼으면 크레딧을 썼을 수 있다.
    const after = await server.call('account/rateLimits/read', {}).catch(() => undefined);
    // 완료 알림이 바로 뒤따라와도 거부한 실행은 완료가 아니다. 한도에 닿기만 하고 끝난 일은 버리지 않는다.
    if (refused && !(refused.code === 'QUOTA_EXHAUSTED' && status === 'completed')) throw new Error(refused.code);
    const spent = after && costOf(plan, after);
    const cost: Cost = !spent || spent === 'QUOTA_EXHAUSTED' ? 'unknown' : spent;
    const info = (error as Fields | null)?.codexErrorInfo;
    const code: ErrorCode | undefined = info === 'usageLimitExceeded' ? 'QUOTA_EXHAUSTED' : info === 'unauthorized' ? 'AUTH_EXPIRED' : undefined;
    const reason = status === 'completed' ? 'finished' as const : status === 'interrupted' && cancelled.aborted ? 'cancelled' as const : 'failed' as const;
    return { cost, output, stop: { reason, evidence: `turn ${String(status)}`, ...(code && { code }) } };
  } catch (error) {
    // 기록하기 전이면 localConnector가 이 결과를 버리고 보내지 않은 것으로 답한다.
    if (!refused) throw error;
    return { cost: refused.code === 'EXTRA_COST' ? 'extra' as const : 'unknown' as const, output, stop: { reason: 'failed' as const, ...refused } };
  } finally {
    child.stdin!.end();
    await endClient(child, ['SIGTERM', 'SIGKILL']);
  }
}

/** 지시를 보내지 않고 지금 한도만 묻는다. 소진되지 않았으면 참이다. 로그인이 고정한 주체가 아니면 던진다. */
export async function quotaLeft(root: string, accountId: string, env = process.env): Promise<boolean> {
  const client = await openAccount(root, accountId, env);
  const { file } = await openClient(root, 'codex');
  const child = spawn(file, [...CODEX_OPTIONS, 'app-server'], {
    cwd: client.home, env: { ...client.env, GIT_DIR: '/dev/null', HOME: client.home }, stdio: ['pipe', 'pipe', 'ignore'], detached: true,
  });
  const server = connect(child, () => undefined);
  try {
    await server.call('initialize', { clientInfo: { name: 'iaser', version: manifest.version } });
    server.notify('initialized');
    return costOf(undefined, await server.call('account/rateLimits/read', {})) !== 'QUOTA_EXHAUSTED';
  } finally {
    child.stdin!.end();
    await endClient(child, ['SIGTERM', 'SIGKILL']);
  }
}

/** Codex App Server. https://learn.chatgpt.com/docs/app-server */
export const codexConnector = (root: string, env = process.env): Connector => localConnector(root, 'codex', env, (run) => drive(run, root));
