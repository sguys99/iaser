import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Cost, ErrorCode, Mode } from '@iaser/contract';
import { openClient } from './clients.ts';
import type { Connector } from './connector.ts';
import { readLines } from './processes.ts';
import { endClient, localConnector, type Drive } from './runs.ts';
import { makeTemp, SERVICE_DIRS, SYSTEM_DIRS, type Scope } from './scope.ts';

/** 읽기 전용 단계의 자료는 지시문에 담으므로 도구를 하나도 주지 않는다. */
const TOOLS = { write: ['Bash', 'Edit', 'Read', 'Write'], readonly: [] } as const satisfies Record<Mode, readonly string[]>;

type Fields = Record<string, unknown>;

/** 사용자·저장소 설정 대신 이 값만 쓴다. https://code.claude.com/docs/en/settings */
const settings = (mode: Mode, { workspace, temp, gitDirs, tools }: Scope) => ({
  permissions: {
    allow: mode === 'readonly' ? [] : ['Bash', `Edit(/${workspace}/**)`],
    // Read 거부는 명령의 격리에도 적용된다. '*'는 MCP까지 모든 도구를 뺀다.
    deny: [...(mode === 'readonly' ? ['*'] : []), ...gitDirs.flatMap((dir) => [`Edit(/${dir})`, `Edit(/${dir}/**)`]), ...SERVICE_DIRS.map((dir) => `Read(/${dir}/**)`)],
    blockReadsOutsideWorkingDirectories: true,
    blockWritesOutsideWorkingDirectories: true,
  },
  disableAllHooks: true,
  sandbox: {
    enabled: true,
    // 격리를 켜지 못하면 명령을 그냥 돌리지 않고 끝낸다.
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: true,
    filesystem: {
      denyRead: ['//private/tmp', '//private/var/folders', '//Library/Keychains'],
      allowRead: [workspace, temp, ...gitDirs, ...tools, ...SYSTEM_DIRS],
      allowWrite: [temp],
      denyWrite: gitDirs,
    },
    network: { allowedDomains: [], strictAllowlist: true },
  },
});

const args = (mode: Mode, file: string, sessionId: string) => [
  '-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config', '--no-chrome',
  '--tools', TOOLS[mode].join(','), '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
  '--session-id', sessionId, '--settings', file,
];

/** 클라이언트가 시작하며 밝힌 도구와 인증. 요청과 다르면 바로 끝낸다. */
const expected = (mode: Mode, init: Fields, sessionId: string, { workspace }: Scope) =>
  init.session_id === sessionId && init.cwd === workspace && init.permissionMode === 'dontAsk' && init.apiKeySource === 'none'
  && Array.isArray(init.mcp_servers) && init.mcp_servers.length === 0
  && Array.isArray(init.tools) && [...init.tools as string[]].sort().join() === TOOLS[mode].join();

async function drive({ mode, client, scope, instruction, cancelled, record, started, ...run }: Drive) {
  const sessionId = randomUUID();
  const { file: program } = await openClient(client.root, 'claude');
  // 인수에는 허용 경로가 드러나지 않게 파일로 준다. 실행 범위 밖에 두어 모델이 읽거나 고치지 못한다.
  // 읽기 전용 단계에는 읽거나 고칠 도구가 없고, 바깥 격리가 임시 폴더 말고는 /tmp를 막는다.
  const own = mode === 'write' ? await makeTemp(client.root, 'settings-') : undefined;
  const folder = own?.temp ?? join(scope.temp, 'settings');
  const remove = async () => own?.remove();
  const file = join(folder, 'settings.json');
  let allowed: Cost;
  try {
    if (!own) await mkdir(folder, { mode: 0o700 });
    await writeFile(file, JSON.stringify(settings(mode, scope)), { mode: 0o600 });
    // 추가 사용으로 넘어갈지는 호출 전에 알 수 없다. 로그인이 구독인 것까지만 확인했고, 나머지는 서버의 계정 과금 설정으로 판정한다.
    allowed = await record(sessionId, 'included');
  } catch (error) {
    await remove();
    throw error;
  }
  const child = run.spawn(program, args(mode, file, sessionId), scope.workspace, {
    CLAUDE_CODE_TMPDIR: scope.temp, TMPDIR: scope.temp, GIT_CONFIG_GLOBAL: '/dev/null',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  let seen: Cost | undefined;
  let code: ErrorCode | undefined;
  let ready = false;
  let result: Fields | undefined;
  const denied = new Set<string>();
  const deny = (name: unknown) => denied.add(/^\w{1,64}$/.test(String(name)) ? String(name) : '알 수 없음');
  const refuse = (reason: ErrorCode) => {
    code = reason;
    child.kill('SIGKILL');
  };
  const read = (line: string) => {
    let event: Fields;
    try {
      event = JSON.parse(line) as Fields;
    } catch {
      return;
    }
    if (event.type === 'system' && event.subtype === 'init') {
      ready = expected(mode, event, sessionId, scope);
      if (!ready) refuse('ACCESS_DENIED');
      else started();
    }
    if (event.type === 'system' && event.subtype === 'permission_denied') deny(event.tool_name);
    if (event.type === 'system' && event.subtype === 'api_retry' && event.error === 'authentication_failed') code ??= 'AUTH_EXPIRED';
    if (event.type === 'rate_limit_event') {
      const info = (event.rate_limit_info ?? {}) as Fields;
      if (info.isUsingOverage === true) {
        seen = 'extra';
        if (allowed !== 'extra') refuse('EXTRA_COST');
      } else if (seen !== 'extra') {
        // 한 번이라도 모르는 값이 오면 구독으로 두지 않는다.
        seen = info.isUsingOverage === false && typeof info.rateLimitType === 'string' && seen !== 'unknown' ? 'included' : 'unknown';
      }
    }
    if (event.type === 'result') result = event;
  };
  const cancel = () => void endClient(child, ['SIGINT', 'SIGTERM', 'SIGKILL']);
  try {
    const closed = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      // 뒤에 남은 자식이 출력을 쥐고 있으면 close가 오지 않는다.
      child.on('exit', (exitCode) => setTimeout(() => resolve(exitCode), 200));
      child.on('close', resolve);
    });
    readLines(child.stdout!, read);
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(instruction);
    if (cancelled.aborted) cancel();
    else cancelled.addEventListener('abort', cancel);
    const exitCode = await closed;
    const cost = seen ?? 'unknown';

    const output = typeof result?.result === 'string' ? result.result : '';
    const names = denied.size > 0 && { denied: [...denied] };
    const evidence = `exit ${exitCode}, ${String(result?.terminal_reason ?? 'no result')}`;
    if (ready && exitCode === 0 && result?.terminal_reason === 'completed' && result.is_error === false && code !== 'EXTRA_COST') {
      return { cost, ...names, output, stop: { reason: 'finished' as const, evidence } };
    }
    if (cancelled.aborted) return { cost, ...names, output, stop: { reason: 'cancelled' as const, evidence } };
    if (result?.api_error === 'usage_limit_reached') code = 'QUOTA_EXHAUSTED';
    // 스스로 끝낸 것도 아니고 결과도 없으면 어디까지 했는지 모른다.
    if (!result && !code) throw new Error('RESULT_UNKNOWN');
    return { cost, ...names, output, stop: { reason: 'failed' as const, evidence, ...(code && { code }) } };
  } finally {
    await endClient(child, ['SIGKILL']);
    await remove();
  }
}

/** Claude Code의 비대화형 실행. https://code.claude.com/docs/en/headless */
export const claudeConnector = (root: string, env = process.env): Connector => localConnector(root, 'claude', env, drive);
