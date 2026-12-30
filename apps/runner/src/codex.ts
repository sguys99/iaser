import { dirname, join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Cost, ErrorCode, Mode } from '@iaser/contract';
import manifest from '../package.json' with { type: 'json' };
import { CODEX_OPTIONS, confirmLogin, readCodexAccount } from './accounts.ts';
import { openClient } from './clients.ts';
import type { Connector } from './connector.ts';
import { readLines } from './processes.ts';
import { endClient, localConnector, type Drive } from './runs.ts';
import { checkOpen, SERVICE_DIRS, SYSTEM_DIRS, type Scope } from './scope.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const INTERRUPT_TIMEOUT_MS = 10_000;
/** 좌석이나 개인 구독으로 사용량이 포함되는 요금제. 나머지는 사용량 과금이거나 확인하지 못했다. self_serve_business_prolite는 5시간 한도가 없는 Business 좌석으로 추정한다(2026-12-30 사용자 승인). */
const INCLUDED_PLANS: unknown[] = ['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'business', 'self_serve_business_prolite', 'edu'];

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

async function drive({ mode, client, scope, instruction, cancelled, record, ...run }: Drive, root: string) {
  let output = '';
  let finish!: (turn: Fields) => void;
  const completed = new Promise<Fields>((resolve) => { finish = resolve; });
  // App Server는 격리 밖에서 git status를 불러 저장소 설정의 필터를 실행한다. 필터가 사본의 스크립트면 모델이 고친 코드가 격리 밖에서
  // 돈다. App Server의 git만 저장소를 찾지 못하게 하고, 격리된 명령에는 GIT_DIR을 넘기지 않는다.
  // HOME을 그대로 주면 지시문의 `$이름`이 사용자의 ~/.agents/skills를 불러온다. 로그인은 HOME이 아니라 CODEX_HOME에 있다.
  const { file, dir: release } = await openClient(root, 'codex');
  await checkOpen(root, [release]);
  const child = run.spawn(file, [...CODEX_OPTIONS, 'app-server'], client.home, { GIT_DIR: '/dev/null', HOME: client.home });
  const server = connect(child, (method, params) => {
    const item = (params.item ?? {}) as Fields;
    if (method === 'item/completed' && item.type === 'agentMessage') output = String(item.text);
    if (method === 'turn/completed') finish(params.turn as Fields);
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
    if (!INCLUDED_PLANS.includes((login.account as Fields).planType)) throw new Error('COST_UNKNOWN');
    const limits = await server.call('account/rateLimits/read', {});
    if (limits.ordinaryUsageAllowed === false) {
      const credits = (limits.rateLimits as Fields | undefined)?.credits as Fields | null | undefined;
      throw new Error(credits?.hasCredits || credits?.unlimited ? 'EXTRA_COST' : 'QUOTA_EXHAUSTED');
    }
    if (limits.ordinaryUsageAllowed !== true) throw new Error('COST_UNKNOWN');

    const started = await server.call('thread/start', {
      cwd: scope.workspace, approvalPolicy: 'never', config: config(mode, scope, release), ...(mode === 'readonly' && { environments: [] }),
    });
    if (!isolated(mode, started, scope)) throw new Error('ACCESS_DENIED');
    const threadId = String((started.thread as Fields).id);
    await record(threadId);

    const { turn } = await server.call('turn/start', { threadId, input: [{ type: 'text', text: instruction }] });
    const interrupt = () => {
      server.call('turn/interrupt', { threadId, turnId: (turn as Fields).id }).catch(() => undefined);
      setTimeout(() => child.kill('SIGKILL'), INTERRUPT_TIMEOUT_MS).unref();
    };
    if (cancelled.aborted) interrupt();
    else cancelled.addEventListener('abort', interrupt);
    const { status, error } = await Promise.race([completed, server.closed]);
    // 실행 중에 포함 사용량을 넘겼으면 크레딧을 썼을 수 있다.
    const after = await server.call('account/rateLimits/read', {}).catch(() => undefined);
    const cost: Cost = after?.ordinaryUsageAllowed === true ? 'included' : 'unknown';
    const info = (error as Fields | null)?.codexErrorInfo;
    const code: ErrorCode | undefined = info === 'usageLimitExceeded' ? 'QUOTA_EXHAUSTED' : info === 'unauthorized' ? 'AUTH_EXPIRED' : undefined;
    const reason = status === 'completed' ? 'finished' as const : status === 'interrupted' && cancelled.aborted ? 'cancelled' as const : 'failed' as const;
    return { cost, output, stop: { reason, evidence: `turn ${String(status)}`, ...(code && { code }) } };
  } finally {
    child.stdin!.end();
    await endClient(child, ['SIGTERM', 'SIGKILL']);
  }
}

/** Codex App Server. https://learn.chatgpt.com/docs/app-server */
export const codexConnector = (root: string, env = process.env): Connector => localConnector(root, 'codex', env, (run) => drive(run, root));
