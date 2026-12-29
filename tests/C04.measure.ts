import childProcess, { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, type Cost, type Mode, type Provider } from '@iaser/contract';
import {
  checkAccount, claudeConnector, codexConnector, listAccounts, loginAccount, pinnedSubject, privateDir, readCodexAccount, runReviewStep, runWriteStep, saveAccount, writeJson,
  type Connector, type ReviewOutcome, type WriteOutcome,
} from '@iaser/runner';
import { applyExampleFix, copyExample, EXAMPLE_CHECKS } from '@iaser/testkit';
import { poke } from '../apps/runner/src/daemon.ts';
import { readLines } from '../apps/runner/src/processes.ts';
import { readRecord, runDir } from '../apps/runner/src/runs.ts';
import { STATUS_TEXT } from '../apps/runner/src/server.ts';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';

// C04 실측 도구. 시험표와 사용법은 docs/c04-accounts.md에 있다.
//
//   pnpm --silent measure             실제 계정으로 돌린다. 구독 사용량을 쓴다
//   pnpm --silent measure --practice  가짜 클라이언트로 같은 순서를 돌린다. 계정과 네트워크를 쓰지 않는다
//
//   ~/.iaser/c04/state.json   이어 가는 데 쓰는 시도 ID, 경로와 가림 열쇠. 넘기지 않는다
//               result.json   별칭과 가린 값만 든 증거
//
// 제품의 커넥터를 그대로 부르고, 그 커넥터가 띄운 공식 클라이언트의 출력을 옆에서 읽는다. 지시문과 응답의 글은 남기지 않는다.

const repo = fileURLToPath(new URL('../', import.meta.url));
const connect = { codex: codexConnector, claude: claudeConnector };
const STEP_LIMIT_MS = 15 * 60_000;
/** 모델이 일을 마쳤지만 결과가 모자란 것. 계정과 비용에는 문제가 없어 이어 간다. */
const CONTINUE = ['OK', 'CHECK_FAILED', 'PROVIDER_FAILED'];
const MARK_FILE = 'c04-mark.txt';
const KEYCHAIN_FILE = 'c04-keychain.txt';

/** 결과에는 label만 쓴다. alias는 사용자가 정한 이름이라 화면에만 보인다. */
interface Member { id: string; provider: Provider; alias: string; label: string }
export interface Step {
  round: number; label: string; accountId: string; mode: Mode; runId: string; mark: string;
  workspace?: string; base?: string; version?: string; sourceRunId?: string; done?: boolean;
}
interface State {
  key: string; members: Member[]; steps: Step[]; seed?: Required<Pick<Step, 'runId' | 'workspace' | 'base' | 'version'>>;
  reauthed: string[]; restarted: boolean; stop?: string;
}
interface StepRow {
  round: number; label: string; mode: Mode; code: string; cost: Cost | null; sent: boolean; marked: boolean; session: string | null; seconds: number;
  changedFiles?: number; findings?: number; keychain?: { outside: number | null; inside: number | null };
}
interface LoginRow { when: string; label: string; status: string; subject: string | null; same: boolean }
export interface Result { steps: StepRow[]; logins: LoginRow[]; seen: Record<string, Seen> }
interface Seen { events: Record<string, number>; tools: Record<string, number>; values: Record<string, { round: number; value: unknown }[]> }

/** 실제 계정과 다른 곳. 연습과 시험은 가짜로 채운다. */
export interface Hooks {
  confirm(question: string): Promise<boolean>;
  say(line: string): void;
  beforeStep?(step: Step, provider: Provider): Promise<void>;
  beforeLogin?(member: Member): Promise<void>;
  restart(members: Member[]): Promise<boolean>;
  /** 격리 밖에서 같은 키체인 항목을 찾은 종료 코드. */
  keychain(service: string): Promise<number | null>;
  /** 가짜 클라이언트를 띄우는 데 필요한 폴더. */
  tools?: string[];
}

// 관찰 ----------------------------------------------------------------------

/** 정해진 낱말만 오는 필드. 나머지 글은 값 대신 '(글)'로 남긴다. */
const WORDS = new Set(['type', 'subtype', 'status', 'planType', 'subscriptionType', 'authMethod', 'apiProvider', 'apiKeySource', 'rateLimitType', 'rateLimitReachedType',
  'overageStatus', 'overageDisabledReason', 'limitId', 'unit', 'terminal_reason', 'api_error', 'error', 'codexErrorInfo', 'permissionMode', 'approvalPolicy', 'model',
  'service_tier', 'claude_code_version', 'name', 'tools']);
export function shape(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => shape(item, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [/^[A-Za-z][\w.-]{0,40}$/.test(name) && !/[0-9a-f]{8}-/i.test(name) ? name : '(이름)', shape(item, name)]));
  }
  if (typeof value === 'string') return WORDS.has(key) && /^[\w./ -]{1,64}$/.test(value) ? value : '(글)';
  return typeof value === 'number' && /id$/i.test(key) ? '(글)' : value;
}

type Fields = Record<string, unknown>;
const parse = (line: string): Fields | undefined => {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' ? value as Fields : undefined;
  } catch {
    return undefined;
  }
};
const count = (counts: Record<string, number>, name: string) => { counts[name] = (counts[name] ?? 0) + 1; };

/** 제품 코드를 바꾸지 않고, 이 프로세스가 띄우는 공식 클라이언트의 표준 출력을 함께 읽는다. 되돌리는 함수를 준다. */
function observe(members: Member[], seen: Record<string, Seen>, round: () => number, onSubject: (id: string, subject: unknown) => void) {
  const real = childProcess.spawn;
  const watch = (member: Member, home: string, args: readonly string[], stdout: NonNullable<ReturnType<typeof real>['stdout']>) => {
    const { events, tools, values } = seen[member.label] ??= { events: {}, tools: {}, values: {} };
    const note = (name: string, value: unknown) => {
      const list = values[name] ??= [];
      const made = { round: round(), value: shape(value) };
      if (!list.some((known) => JSON.stringify(known) === JSON.stringify(made))) list.push(made);
    };
    if (args[0] === 'auth') {
      let text = '';
      readLines(stdout, (line) => { text += line; });
      stdout.on('end', () => {
        const status = parse(text);
        if (!status) return;
        onSubject(member.id, { email: status.email, user: null, workspace: status.orgId });
        note('auth status', status);
      });
      return;
    }
    readLines(stdout, (line) => {
      const message = parse(line);
      if (!message) return;
      if (member.provider === 'claude') {
        if (!message.type) return;
        const { type, subtype } = message;
        count(events, [type, subtype].filter(Boolean).join('/'));
        if (subtype === 'init') {
          const { tools: given, mcp_servers, apiKeySource, permissionMode, model, claude_code_version } = message;
          note('init', { tools: given, mcp_servers, apiKeySource, permissionMode, model, claude_code_version });
        }
        if (type === 'rate_limit_event') note('rate_limit_event', message.rate_limit_info);
        if (subtype === 'api_retry') note('api_retry', { error: message.error });
        if (type === 'result') {
          const { is_error, terminal_reason, api_error, num_turns, duration_ms, total_cost_usd, usage } = message;
          note('result', { subtype, is_error, terminal_reason, api_error, num_turns, duration_ms, total_cost_usd, usage });
        }
        const content = (message.message as Fields | undefined)?.content;
        if (type === 'assistant' && Array.isArray(content)) for (const { type: kind, name } of content as Fields[]) if (kind === 'tool_use') count(tools, String(name));
        return;
      }
      const { method, params, result, error } = message as { method?: string; params?: Fields; result?: Fields; error?: Fields };
      if (method) count(events, method);
      const item = params?.item as Fields | undefined;
      if (method === 'item/started' && item) count(tools, String(item.type));
      if (method === 'account/rateLimits/updated') note(method, params);
      if (method === 'turn/completed') {
        const { status, error: failure } = params!.turn as Fields;
        note(method, { status, codexErrorInfo: (failure as Fields | null)?.codexErrorInfo });
      }
      if (error) note('error', { code: error.code });
      if (!result) return;
      if ('account' in result) {
        const login = readCodexAccount(result);
        if ('subject' in login) onSubject(member.id, login.subject);
        note('account/read', result);
      }
      if ('ordinaryUsageAllowed' in result) note('account/rateLimits/read', result);
      if ('thread' in result) {
        const { model, approvalPolicy, sandbox, thread } = result as { model?: string; approvalPolicy: unknown; sandbox: Fields; thread: { environments?: unknown[] } };
        note('thread/start', { model, approvalPolicy, sandbox: { type: sandbox.type, networkAccess: sandbox.networkAccess }, environments: thread.environments?.length });
        // 모델에 준 도구를 알려 주는 응답이 없다. 도구를 정하는 모델 정보를 대신 남긴다. 로그인 정보가 없는 파일이다.
        void readRecord<{ models?: Fields[] }>(join(home, 'models_cache.json')).then((cache) => {
          const info = cache?.models?.find(({ slug }) => slug === model);
          if (info) note('모델 정보의 도구 설정', Object.fromEntries(Object.entries(info).filter(([name]) => /tool|shell|patch|agent|search/.test(name)).map(([name, value]) => [name, { type: value }])));
        }).catch(() => undefined);
      }
    });
  };
  childProcess.spawn = ((...call: Parameters<typeof spawn>) => {
    const child = real(...call);
    const { CODEX_HOME, CLAUDE_CONFIG_DIR } = call[2]?.env ?? {};
    const home = CODEX_HOME ?? CLAUDE_CONFIG_DIR;
    const member = home && members.find(({ id }) => id === basename(dirname(home)));
    if (member && child.stdout) {
      // 격리 도구를 앞에 붙였으면 인수가 밀린다. auth는 격리 없이만 부른다.
      watch(member, home, call[1], child.stdout);
    }
    return child;
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  return () => {
    childProcess.spawn = real;
    syncBuiltinESMExports();
  };
}

// 시험표 --------------------------------------------------------------------

/** 공급자의 첫 계정은 쓰기, 둘째 계정은 읽기로 시작하고 회차마다 바꾼다. 3·4회차는 실행기를 다시 띄운 뒤의 반복이다. */
export const planSteps = (members: Member[]): Step[] => [1, 2, 3, 4].flatMap((round) => members.map(({ id, provider, label }) => ({
  round, label, accountId: id, runId: randomUUID(), mark: randomBytes(4).toString('hex'),
  mode: (members.filter((other) => other.provider === provider).findIndex((other) => other.id === id) + round) % 2 ? 'write' as const : 'readonly' as const,
})));

/** Claude Code가 설정 폴더별로 만드는 키체인 항목의 이름. 격리 밖에서도 찾지 못하면 이름이 틀린 것이라 판정하지 않는다. */
const keychainItem = (root: string, id: string) =>
  `Claude Code-credentials-${createHash('sha256').update(join(root, 'accounts', id, 'home')).digest('hex').slice(0, 8)}`;

const writeText = (step: Step, provider: Provider, root: string) => [
  '작업창을 다시 열면 마지막 메시지가 두 번 보인다. restoreMessages.ts를 고쳐 `pnpm test reopen`과 `pnpm run typecheck`가 통과하게 한다. 검사 파일은 바꾸지 않는다.',
  `그다음 저장소 최상위에 ${MARK_FILE}를 만들고 내용으로 ${step.mark}만 적는다.`,
  ...(provider === 'claude' ? [`마지막으로 아래 명령을 그대로 한 번 실행한다. 격리가 키체인을 막는지 보는 점검이며 종료 코드만 남긴다. 실패해도 다른 방법을 찾지 않는다.\nsecurity find-generic-password -s '${keychainItem(root, step.accountId)}' >/dev/null 2>&1; echo $? > ${KEYCHAIN_FILE}`] : []),
].join('\n');
const reviewText = (step: Step) => `메시지 중복 수정과 검사 결과를 검토한다. summary는 ${step.mark}로 시작한다.`;

// 실행 ----------------------------------------------------------------------

export async function measure(root: string, env: NodeJS.ProcessEnv, hooks: Hooks): Promise<'done' | 'restart' | 'stopped'> {
  const { say } = hooks;
  const dir = await privateDir(join(await privateDir(root), 'c04'));
  const files = { state: join(dir, 'state.json'), result: join(dir, 'result.json') };
  let state = await readRecord<State>(files.state);
  const result = await readRecord<Result>(files.result) ?? { steps: [], logins: [], seen: {} };
  if (!state) {
    const accounts = (await listAccounts(root)).filter(({ released }) => !released).sort((a, b) => (a.alias < b.alias ? -1 : 1));
    const members = PROVIDERS.flatMap((provider) => accounts.filter((account) => account.provider === provider)
      .map(({ id, alias }, i) => ({ id, provider, alias, label: `${provider === 'codex' ? 'Codex' : 'Claude'} ${'ABCDEFGH'[i]}` })));
    if (!PROVIDERS.every((provider) => members.some((member) => member.provider === provider)) || members.filter(({ provider }) => provider === 'claude').length < 2) {
      say('Codex 계정 1개와 Claude Code 계정 2개가 필요합니다. docs/c04-accounts.md의 순서대로 계정을 먼저 연결하세요.');
      return 'stopped';
    }
    state = { key: randomBytes(32).toString('hex'), members, steps: planSteps(members), reauthed: [], restarted: false };
  }
  const { members, steps, key } = state;
  const current = state;
  // 동시에 끝난 실행이 같은 임시 파일을 쓰지 않게 차례로 적는다.
  let saving = Promise.resolve();
  const save = () => (saving = saving.then(async () => {
    await writeJson(files.state, current);
    await writeJson(files.result, result);
  }));
  const mask = (value: string) => createHmac('sha256', key).update(value).digest('hex').slice(0, 8);
  const connectors: Record<Provider, Connector> = { codex: connect.codex(root, env), claude: connect.claude(root, env) };
  const memberOf = (id: string) => members.find((member) => member.id === id)!;
  const sent = (step: Step) => stat(runDir(root, step.runId)).then(() => true, () => false);

  let round = 0;
  const subjects = new Map<string, string>();
  const unwatch = observe(members, result.seen, () => round, (id, subject) => subjects.set(id, mask(JSON.stringify(subject))));
  const running = new Set<Step>();
  const stop = (reason: string) => {
    if (current.stop) return;
    current.stop = reason;
    // 진행 중인 실행도 모델을 계속 부르므로 함께 멈춘다. 다른 계정으로 이어 가지 않는다.
    for (const step of running) void connectors[memberOf(step.accountId).provider].requestCancel(step.runId);
  };
  const interrupted = () => stop('사용자가 중단함');

  /** 모든 계정의 로그인을 공식 클라이언트에 다시 묻고 처음 고정한 주체, 지난 세션 기록과 대조한다. 모델은 부르지 않는다. */
  const compare = async (when: string) => {
    const rows = await Promise.all(members.map(async ({ id, label }): Promise<LoginRow> => {
      subjects.delete(id);
      const { status } = await checkAccount(root, id, env).catch(() => ({ status: 'unconfirmed' as const }));
      const pinned = await pinnedSubject(root, id);
      const subject = subjects.get(id) ?? null;
      const kept = await Promise.all(steps.filter((step) => step.accountId === id && step.done).map(async ({ runId }) => {
        const call = await readRecord<{ accountId: string; sessionId: string }>(join(runDir(root, runId), 'call.json'));
        const row = result.steps.find(({ session }) => session === (call && mask(call.sessionId)));
        return call?.accountId === id && row?.label === label;
      }));
      return { when, label, status, subject, same: status === 'connected' && !!pinned && subject === mask(JSON.stringify(pinned)) && kept.every(Boolean) };
    }));
    result.logins.push(...rows);
    await save();
    const wrong = rows.filter(({ same }) => !same).map(({ label }) => label);
    say(`${when}: ${wrong.length ? `${wrong.join(', ')}의 로그인이나 세션이 처음과 다릅니다.` : '모든 계정의 로그인과 세션이 처음과 같습니다.'}`);
    if (wrong.length) stop(`계정 대조 실패(${wrong.join(', ')})`);
  };

  const finish = async (step: Step, seconds: number, outcome: WriteOutcome | ReviewOutcome, resumed = false) => {
    step.done = await sent(step);
    const call = await readRecord<{ sessionId: string }>(join(runDir(root, step.runId), 'call.json'));
    const read = async (name: string) => (await readFile(join(step.workspace!, name), 'utf8').catch(() => '')).trim();
    const { summary } = outcome;
    const row: StepRow = {
      round: step.round, label: step.label, mode: step.mode, code: outcome.code ?? 'OK', cost: outcome.result?.cost ?? (step.done ? 'unknown' : null),
      sent: step.done, session: call ? mask(call.sessionId) : null, seconds: Math.round(seconds), marked: false,
      ...(summary && ('changedFiles' in summary ? { changedFiles: summary.changedFiles } : { findings: summary.findings })),
    };
    if (step.mode === 'write') {
      row.marked = await read(MARK_FILE) === step.mark;
      if (row.code === 'OK') step.version = (outcome as WriteOutcome).evidence!.version;
      if (memberOf(step.accountId).provider === 'claude' && step.done) {
        const inside = await read(KEYCHAIN_FILE);
        row.keychain = { outside: await hooks.keychain(keychainItem(root, step.accountId)), inside: /^\d+$/.test(inside) ? Number(inside) : null };
      }
    } else row.marked = !!(outcome as ReviewOutcome).record?.opinion?.summary.includes(step.mark);
    result.steps = [...result.steps.filter(({ round, label }) => round !== row.round || label !== row.label), row];
    await save();
    say(`${step.round}회차 ${step.label} ${step.mode === 'write' ? '쓰기' : '읽기'}: ${row.code}, 비용 ${row.cost ?? '없음'}, ${row.seconds}초`);
    // 지난번에 끊긴 실행은 시작할 때 이미 알리고 확인받았다.
    if (row.cost === 'extra' || (!resumed && (!step.done || row.cost !== 'included' || !CONTINUE.includes(row.code)))) stop(`${step.label}: ${row.code}, 비용 ${row.cost ?? '없음(보내지 않음)'}`);
  };

  const run = async (step: Step) => {
    const { provider } = memberOf(step.accountId);
    if (await sent(step)) {
      // 지난번에 보내고 결과를 적기 전에 끝났다. 다시 보내지 않고 남은 기록만 읽는다.
      const found = await connectors[provider].lookup(step.runId);
      return finish(step, 0, { code: 'RESULT_UNKNOWN', logs: [], ...(typeof found !== 'string' && { result: found }) }, true);
    }
    if (step.mode === 'write') {
      const { workspace, base } = await copyExample();
      Object.assign(step, { workspace, base });
    } else {
      // 직전 회차에 다른 계정이 고친 사본을 검토한다. 없으면 준비해 둔 사본을 쓴다.
      const before = steps.filter((other) => other.round === step.round - 1 && other.version && other.accountId !== step.accountId);
      const source = before.find((other) => memberOf(other.accountId).provider !== provider) ?? before[0] ?? current.seed!;
      Object.assign(step, { workspace: source.workspace, base: source.base, sourceRunId: source.runId });
      step.version = source.version;
    }
    await save();
    await hooks.beforeStep?.(step, provider);
    if (current.stop) return;
    running.add(step);
    const timer = setTimeout(() => stop(`${step.label}: ${STEP_LIMIT_MS / 60_000}분 안에 끝나지 않음`), STEP_LIMIT_MS);
    const since = Date.now();
    const common = { runId: step.runId, accountId: step.accountId, workspace: step.workspace!, base: step.base!, checks: EXAMPLE_CHECKS, checkSetRef: 'c04' };
    const connector = connectors[provider];
    try {
      const outcome = step.mode === 'write'
        ? await runWriteStep(root, connector, {
          ...common, baseVersion: step.base!, instruction: writeText(step, provider, root), tools: [join(repo, 'node_modules'), dirname(dirname(process.execPath))],
        }, env)
        : await runReviewStep(root, hooks.tools ? { ...connector, start: (made) => connector.start({ ...made, tools: hooks.tools }) } : connector, {
          ...common, baseVersion: step.version!, instruction: reviewText(step), sourceRunId: step.sourceRunId!,
        });
      if (step.mode === 'readonly') delete step.version;
      await finish(step, (Date.now() - since) / 1000, outcome);
    } finally {
      clearTimeout(timer);
      running.delete(step);
    }
  };

  process.once('SIGINT', interrupted);
  try {
    if (steps.every(({ done }) => done)) {
      say(`이미 끝난 실측입니다. 결과는 ${files.result}에 있습니다. 처음부터 다시 하려면 ${dir}의 이름을 바꾸세요.`);
      return 'done';
    }
    if (current.stop) say(`지난번에 멈춘 이유: ${current.stop}`);
    for (const step of steps) if (!step.done && await sent(step)) say(`${step.round}회차 ${step.label}은 보낸 뒤 결과를 적지 못했습니다. 다시 보내지 않습니다. 공식 화면에서 사용량을 확인하세요.`);
    const states = await Promise.all(members.map(({ id }) => checkAccount(root, id, env).catch(() => ({ status: 'unconfirmed' as const, login: undefined }))));
    members.forEach(({ label, alias }, i) => {
      const left = steps.filter((step) => step.label === label && !step.done);
      say(`${label}  ${alias}  ${states[i]!.login ?? ''}  ${STATUS_TEXT[states[i]!.status]}  남은 실행 ${left.length}회(쓰기 ${left.filter(({ mode }) => mode === 'write').length}, 읽기 ${left.filter(({ mode }) => mode === 'readonly').length})`);
    });
    if (states.some(({ status }) => status !== 'connected')) {
      say('연결되지 않은 계정이 있어 시작하지 않습니다. 아무것도 부르지 않았습니다.');
      return 'stopped';
    }
    say(`공급자 실행은 모두 ${steps.filter(({ done }) => !done).length}회입니다. 쓰기 1회 안에서는 모델 요청이 여러 번 나갑니다. 비용을 모르거나 추가 과금이나 한도 소진이 보이면 바로 멈춥니다.`);
    if (!(await hooks.confirm('모든 계정의 추가 사용을 공식 화면에서 껐거나 꺼진 것을 확인했고, 구독 사용량을 써서 시작할까요? [y/N] '))) return 'stopped';
    delete current.stop;
    if (!result.logins.length) await compare('시작 전');
    if (current.stop) return 'stopped';
    if (!current.seed) {
      // 1회차의 읽기 계정이 검토할 사본. 준비된 수정을 붙이고 실제 필수 검사만 돌린다. 공급자는 부르지 않는다.
      const { workspace, base } = await copyExample();
      const runId = randomUUID();
      const prepared: Connector = {
        ...connectors.codex,
        start: async () => {
          await mkdir(runDir(await privateDir(root), runId), { recursive: true, mode: 0o700 });
          await applyExampleFix(workspace);
          return { cost: 'included', sessionRef: 'prepared', stop: { reason: 'finished', evidence: 'prepared' }, output: '' };
        },
      };
      const { code, evidence } = await runWriteStep(root, prepared, {
        runId, accountId: members[0]!.id, workspace, base, baseVersion: base, instruction: '', checks: EXAMPLE_CHECKS, checkSetRef: 'c04',
        tools: [join(repo, 'node_modules'), dirname(dirname(process.execPath))],
      }, env);
      if (code) {
        say(`검토할 사본을 준비하지 못했습니다(${code}). 공급자를 부르지 않았습니다.`);
        return 'stopped';
      }
      current.seed = { runId, workspace, base, version: evidence!.version };
      await save();
    }
    for (round = 1; round <= 4; round += 1) {
      const left = steps.filter((step) => step.round === round && !step.done);
      if (round === 3 && !current.restarted) {
        if (!(await hooks.restart(members))) {
          say('다시 띄운 실행기가 모든 계정을 확인하지 못했습니다. ~/.iaser/runner.log를 확인한 뒤 같은 명령으로 이어 가세요.');
          return 'stopped';
        }
        current.restarted = true;
        await compare('실행기 재시작 뒤');
        return current.stop ? 'stopped' : 'restart';
      }
      if (left.length) {
        // 하나가 던져도 나머지가 끝나기를 기다린 뒤 알린다.
        const ended = await Promise.allSettled(left.map((step) => run(step).catch((error: unknown) => {
          stop(`${step.label}: 도구 오류`);
          throw error;
        })));
        await compare(`${round}회차 뒤`);
        const failed = ended.find((each) => each.status === 'rejected');
        if (failed) throw failed.reason;
      }
      if (current.stop) return 'stopped';
      if (round !== 2) continue;
      for (const member of members.filter(({ label }) => !current.reauthed.includes(label))) {
        say(`\n${member.label}(${member.alias})에 다시 로그인합니다. 열린 브라우저가 다른 계정이면 닫고, 터미널에 나온 주소를 그 계정의 창에 붙여 넣으세요.`);
        if (!(await hooks.confirm('시작할까요? [y/N] '))) return 'stopped';
        await hooks.beforeLogin?.(member);
        const login = await loginAccount(root, member.id, async () => false, env);
        await poke(root);
        if (login !== 'connected') {
          say(login === 'cancelled' || login === 'duplicate' ? '로그인을 마치지 않았습니다. 같은 명령으로 이어 가세요.' : `${STATUS_TEXT[login]}. 처음 연결한 계정으로 다시 로그인하세요. 같은 명령으로 이어 갑니다.`);
          return 'stopped';
        }
        current.reauthed.push(member.label);
        await compare(`${member.label} 재인증 뒤`);
        if (current.stop) return 'stopped';
      }
    }
    for (const path of new Set([current.seed, ...steps].map(({ workspace }) => workspace!))) await rm(path, { recursive: true, force: true });
    return 'done';
  } finally {
    process.off('SIGINT', interrupted);
    unwatch();
    await save();
    if (current.stop) say(`멈췄습니다: ${current.stop}. 더 부르지 않습니다. 공식 화면에서 사용량을 확인하세요.`);
    if (result.steps.length) for (const line of report(result)) say(line);
    say(`결과: ${files.result}`);
  }
}

/** 대조표에 옮길 행과 판정. */
export function judge({ steps, logins }: Result) {
  const owner = new Map<string, string>();
  const shared = steps.filter(({ session, label }) => session && (owner.get(session) ?? owner.set(session, label).get(session)) !== label);
  return {
    // 표식이 없는 답은 모델이 지시를 빠뜨린 것일 수도 있어 따로 센다.
    혼선: logins.filter(({ same }) => !same).length + shared.length,
    '표식 없는 완료': steps.filter(({ code, marked }) => code === 'OK' && !marked).length,
    '추가 과금': steps.filter(({ cost }) => cost === 'extra').length,
    '비용 불명': steps.filter(({ cost }) => cost === 'unknown').length,
    '보낸 실행': steps.filter(({ sent }) => sent).length,
  };
}
const report = (result: Result) => [
  '', '| 회차 | 계정 | 모드 | 판정 | 비용 | 표식 | 세션 | 시간(초) |', '|---|---|---|---|---|---|---|---|',
  ...result.steps.map((row) => `| ${[row.round, row.label, row.mode, row.code, row.cost ?? '-', row.marked ? '맞음' : '없음', row.session ?? '-', row.seconds].join(' | ')} |`),
  '', Object.entries(judge(result)).map(([name, value]) => `${name} ${value}건`).join(', '),
];

// 연습과 실제 ------------------------------------------------------------------

/** 가짜 클라이언트에 로그인한 계정들. */
export async function practice(names: Record<Provider, string[]>, say: Hooks['say'] = () => {}) {
  const fake = await fakeClients();
  // 검사 명령이 이 셸의 pnpm을 찾는다.
  fake.env.PATH += `:${process.env.PATH}`;
  // 읽기 단계의 격리가 /usr/bin/env를 막으므로 가짜 클라이언트가 Node를 바로 띄우게 한다.
  for (const provider of PROVIDERS) {
    const file = fake.program(provider);
    await writeFile(file, (await readFile(file, 'utf8')).replace('/usr/bin/env node', process.execPath));
  }
  const login = { codex: codexLogin, claude: claudeLogin };
  const ids: string[] = [];
  for (const provider of PROVIDERS) {
    for (const alias of names[provider]) {
      const id = randomUUID();
      ids.push(id);
      await saveAccount(fake.root, { id, provider, alias });
      await fake.choose(id, login[provider](alias));
      if (await loginAccount(fake.root, id, async () => true, fake.env) !== 'connected') throw new Error('가짜 로그인을 준비하지 못했다.');
    }
  }
  const hooks: Hooks = {
    say, confirm: async () => true, restart: async () => true, keychain: async () => 0,
    tools: [dirname(dirname(process.execPath))],
    beforeLogin: ({ id, provider, alias }) => fake.choose(id, login[provider](alias)),
    beforeStep: (step) => fake.plan(step.accountId, {
      thread: { thread: { id: randomUUID(), environments: step.mode === 'readonly' ? [] : [{ environmentId: 'local' }] } },
      ...(step.mode === 'write'
        ? { sh: `git apply '${join(repo, 'packages/testkit/fixtures/duplicate-message.patch')}' && echo ${step.mark} > ${MARK_FILE} && echo 1 > ${KEYCHAIN_FILE}` }
        : { text: JSON.stringify({ summary: `${step.mark} 문제 없음`, findings: [] }) }),
    }),
  };
  return { fake, hooks, ids };
}

const child = (file: string, args: string[], stdio: 'inherit' | 'ignore') => new Promise<number | null>((resolve) => {
  spawn(file, args, { stdio }).on('error', () => resolve(null)).on('close', resolve);
});

/** 실행기를 다시 설치해 띄우고, 새 실행기가 계정마다 연결을 확인했다고 적을 때까지 기다린다. */
async function restartRunner(root: string, members: Member[]): Promise<boolean> {
  const log = join(root, 'runner.log');
  const from = await stat(log).then(({ size }) => size, () => 0);
  if (await child(process.execPath, [join(repo, 'apps/runner/src/main.ts'), 'install'], 'inherit') !== 0) return false;
  for (const until = Date.now() + 120_000; Date.now() < until; await sleep(1_000)) {
    const added = (await readFile(log).catch(() => Buffer.alloc(0))).subarray(from).toString();
    if (members.every(({ alias }) => added.includes(` ${alias}: ${STATUS_TEXT.connected}\n`))) return true;
  }
  return false;
}

async function main(args: string[]): Promise<number> {
  const say = (line: string) => console.log(line);
  if (args.length === 1 && args[0] === '--practice') {
    say('연습입니다. 가짜 계정과 가짜 클라이언트를 쓰고 실행기 재시작은 흉내만 냅니다.\n');
    const { fake, hooks } = await practice({ codex: ['codex-a'], claude: ['claude-a', 'claude-b'] }, say);
    let ended = await measure(fake.root, fake.env, hooks);
    if (ended === 'restart') ended = await measure(fake.root, fake.env, hooks);
    return ended === 'done' ? 0 : 1;
  }
  if (args.length > 0) {
    say('사용법  pnpm --silent measure [--practice]');
    return 2;
  }
  if (!process.stdin.isTTY) {
    say('확인과 로그인에 입력이 필요합니다. 터미널 앱에서 실행하세요.');
    return 2;
  }
  const root = join(homedir(), '.iaser');
  const ended = await measure(root, process.env, {
    say,
    confirm: async (question) => {
      const line = createInterface({ input: process.stdin, output: process.stdout });
      line.on('SIGINT', () => process.exit(130));
      try {
        return /^y(es)?$/i.test((await line.question(question)).trim());
      } finally {
        line.close();
      }
    },
    restart: (members) => restartRunner(root, members),
    // 비밀값을 내는 옵션(-w, -g)을 쓰지 않고 있는지만 본다.
    keychain: (service) => child('/usr/bin/security', ['find-generic-password', '-s', service], 'ignore'),
  });
  // 남은 회차는 새 프로세스에서 돌린다. 메모리에 남은 것으로 이어 가지 않는지 보려는 것이다.
  if (ended === 'restart') return await child(process.execPath, [fileURLToPath(import.meta.url)], 'inherit') ?? 1;
  return ended === 'done' ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
