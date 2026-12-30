import childProcess, { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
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
import { MARKER, readLines, watchProcesses } from '../apps/runner/src/processes.ts';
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
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const INTERRUPTED = '사용자가 중단함';

/** 결과에는 label만 쓴다. alias는 사용자가 정한 이름이라 화면에만 보인다. */
interface Member { id: string; provider: Provider; alias: string; label: string }
export interface Step {
  round: number; label: string; accountId: string; mode: Mode; runId: string; mark: string;
  workspace?: string; base?: string; version?: string; sourceRunId?: string; done?: boolean;
  /** 이 실행에서 시작 알림과 한도 알림을 모두 봤다. 혼자 도는 첫 호출에만 뜻이 있다. */
  observed?: boolean;
}
interface State {
  key: string; members: Member[]; steps: Step[]; seed?: Required<Pick<Step, 'runId' | 'workspace' | 'base' | 'version'>>;
  reauthed: string[]; restarted: boolean; stop?: string;
  /** 첫 실행을 시작한 때. 결과에는 이때부터 잰 초만 남긴다. */
  since?: number;
}
type Match = '일치' | '불일치' | '미확인';
interface StepRow {
  round: number; label: string; mode: Mode; code: string; cost: Cost | null; sent: boolean; session: string | null; seconds: number;
  /** '맞음', '없음' 또는 '다른 계정(라벨)'. */
  mark: string;
  /** 실행 기록의 계정이 계획과 같은지. 보내지 않았으면 null. */
  account: Match | null;
  /** 공급자 클라이언트가 뜨고 끝난 때. */
  from?: number; to?: number;
  /** 중단 신호 뒤에 끝난 검사 실패. 터미널의 신호는 검사 명령도 끝내므로 모델의 결과로 볼 수 없다. */
  interrupted?: true;
  /** 새로 다시 부른 단계의 앞선 기록. */
  replaced?: true;
  changedFiles?: number; findings?: number; keychain?: { outside: number | null; inside: number | null };
}
interface LoginRow { when: string; label: string; status: string; subject: string | null; match: Match }
export interface Result { steps: StepRow[]; logins: LoginRow[]; seen: Record<string, Seen> }
interface Seen { events: Record<string, number>; tools: Record<string, number>; values: Record<string, { round: number; value: unknown }[]> }

/** 실제 계정과 다른 곳. 연습과 시험은 가짜로 채운다. */
export interface Hooks {
  /** signal이 중단되면 기다리지 않고 거짓을 준다. */
  confirm(question: string, signal: AbortSignal): Promise<boolean>;
  say(line: string): void;
  beforeStep?(step: Step, provider: Provider): Promise<void>;
  beforeLogin?(member: Member): Promise<void>;
  restart(members: Member[], signal: AbortSignal): Promise<boolean>;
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

/**
 * 제품 코드를 바꾸지 않고, 이 프로세스가 띄우는 공식 클라이언트의 표준 출력을 함께 읽는다. 모르는 모양에 던지면 도구가 죽어 진행 중인
 * 클라이언트가 남으므로 '관찰 실패'로만 센다. spans는 실행 표식마다 클라이언트가 뜨고 끝난 때다.
 */
export function observe(members: Member[], seen: Record<string, Seen>, round: () => number, onSubject: (id: string, subject: unknown) => void) {
  const real = childProcess.spawn;
  const spans = new Map<string, { from: number; to?: number }>();
  const of = (label: string) => seen[label] ??= { events: {}, tools: {}, values: {} };
  const safely = <T extends unknown[]>(label: string, work: (...given: T) => void) => (...given: T) => {
    try {
      work(...given);
    } catch {
      count(of(label).events, '관찰 실패');
    }
  };
  const watch = (member: Member, args: readonly string[], stdout: NonNullable<ReturnType<typeof real>['stdout']>) => {
    const { events, tools, values } = of(member.label);
    const note = (name: string, value: unknown) => {
      const list = values[name] ??= [];
      const made = { round: round(), value: shape(value) };
      if (!list.some((known) => JSON.stringify(known) === JSON.stringify(made))) list.push(made);
    };
    if (args[0] === 'auth') {
      let text = '';
      readLines(stdout, (line) => { text += line; });
      stdout.on('end', safely(member.label, () => {
        const status = parse(text);
        if (!status) return;
        onSubject(member.id, { email: status.email, user: null, workspace: status.orgId });
        note('auth status', status);
      }));
      return;
    }
    readLines(stdout, safely(member.label, (line: string) => {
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
      if ('ordinaryUsageAllowed' in result || 'rateLimits' in result) note('account/rateLimits/read', result);
      if ('thread' in result) {
        const { model, approvalPolicy, sandbox, thread } = result as { model?: string; approvalPolicy: unknown; sandbox: Fields; thread: { environments?: unknown[] } };
        note('thread/start', { model, approvalPolicy, sandbox: { type: sandbox.type, networkAccess: sandbox.networkAccess }, environments: thread.environments?.length });
      }
    }));
  };
  childProcess.spawn = ((...call: Parameters<typeof spawn>) => {
    const child = real(...call);
    const { CODEX_HOME, CLAUDE_CONFIG_DIR, [MARKER]: marker } = call[2]?.env ?? {};
    const mark = marker?.split('.')[0];
    const home = CODEX_HOME ?? CLAUDE_CONFIG_DIR;
    const member = home && members.find(({ id }) => id === basename(dirname(home)));
    if (member && child.stdout) {
      // 격리 도구를 앞에 붙였으면 인수가 밀린다. auth는 격리 없이만 부른다.
      safely(member.label, watch)(member, call[1], child.stdout);
      if (mark) {
        const span: { from: number; to?: number } = { from: Date.now() };
        spans.set(mark, span);
        child.on('exit', () => { span.to = Date.now(); });
      }
    }
    return child;
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();
  return { spans, restore: () => {
    childProcess.spawn = real;
    syncBuiltinESMExports();
  } };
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

/** 답에 든 표식의 주인. 읽기의 자료에는 원본의 표식이 정상으로 들어 있어 요약의 맨 앞만 본다. 쓰기의 파일은 새 사본에 이 실행만 적는다. */
export function whose(text: string, step: Step, steps: Step[]): string {
  const head = /^[\s`"'*]*([0-9a-f]{8})/.exec(text)?.[1];
  if (step.mode === 'write' ? text === step.mark : head === step.mark) return '맞음';
  const other = steps.find(({ label, mark }) => label !== step.label && (step.mode === 'write' ? text.includes(mark) : head === mark));
  return other ? `다른 계정(${other.label})` : '없음';
}
/** 형식이 틀린 답에서도 요약 자리를 찾는다. */
const summaryOf = (output: string) => /"summary"\s*:\s*"([^"]*)/.exec(output)?.[1] ?? output;

const worst = (all: Match[]): Match => (['불일치', '미확인'] as const).find((each) => all.includes(each)) ?? '일치';

/** 항목 이름은 추정이라, 격리 밖에서 찾지 못했으면 안에서 못 찾은 것도 막힌 증거가 아니다. */
const keychainState = ({ outside, inside }: NonNullable<StepRow['keychain']>) => (inside === 0 ? '열림' : outside === 0 && inside !== null ? '막힘' : '미확인');

/** 오류의 글에는 사용자 이름이 든 경로가 섞일 수 있어 종류만 알린다. */
const kind = (error: unknown) => {
  const { code, message, name } = error as NodeJS.ErrnoException;
  return code ?? (/^[A-Z_]+$/.test(message) ? message : name);
};

/**
 * 이 실행의 표식이 붙은 프로세스가 하나도 없을 때까지 끝낸다. 터미널의 신호는 같은 그룹의 ps도 끝내므로, 거듭 오면 제품의 정리가 확인
 * 없이 끝난다.
 * shortcut: 표식만 보므로 macOS 시스템 프로그램(/bin/sleep 등)은 놓친다. 상주 실행기가 맡는 R01부터는 터미널의 신호를 받지 않는다.
 */
const clear = async (mark: string) => {
  for (let i = 0; i < 20; i += 1) {
    if (await watchProcesses(mark, []).then(({ stop }) => stop()).catch(() => false)) return true;
    await sleep(500);
  }
  return false;
};

// 실행 ----------------------------------------------------------------------

type Ended = 'done' | 'restart' | 'stopped';

/** 신호를 몇 번 받아도 죽지 않고 취소와 정리를 끝낸다. 공급자 클라이언트는 다른 그룹에서 돌아 도구가 죽으면 남는다. */
export async function measure(root: string, env: NodeJS.ProcessEnv, hooks: Hooks): Promise<Ended> {
  const quit = new AbortController();
  const interrupt = () => quit.abort();
  for (const signal of SIGNALS) process.on(signal, interrupt);
  try {
    const ended = await work(root, env, hooks, quit.signal);
    return ended === 'restart' && quit.signal.aborted ? 'stopped' : ended;
  } catch (error) {
    hooks.say(`예상하지 못한 오류로 멈췄습니다(종류 ${kind(error)}).`);
    return 'stopped';
  } finally {
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
}

async function work(root: string, env: NodeJS.ProcessEnv, hooks: Hooks, quit: AbortSignal): Promise<Ended> {
  const { say } = hooks;
  const dir = await privateDir(join(await privateDir(root), 'c04'));
  const shown = dir.startsWith(`${homedir()}/`) ? `~${dir.slice(homedir().length)}` : dir;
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
  const save = () => (saving = saving.catch(() => undefined).then(async () => {
    await writeJson(files.state, current);
    await writeJson(files.result, result);
  }));
  const mask = (value: string) => createHmac('sha256', key).update(value).digest('hex').slice(0, 8);
  const connectors: Record<Provider, Connector> = { codex: connect.codex(root, env), claude: connect.claude(root, env) };
  const memberOf = (id: string) => members.find((member) => member.id === id)!;
  const sent = (step: Step) => stat(runDir(root, step.runId)).then(() => true, () => false);

  let round = 0;
  const subjects = new Map<string, string>();
  const { spans, restore: unwatch } = observe(members, result.seen, () => round, (id, subject) => subjects.set(id, mask(JSON.stringify(subject))));
  const running = new Set<Step>();
  const stop = (reason: string) => {
    if (current.stop) return;
    current.stop = reason;
    void save().catch(() => undefined);
    // 진행 중인 실행도 모델을 계속 부르므로 함께 멈춘다. 다른 계정으로 이어 가지 않는다.
    for (const step of running) void connectors[memberOf(step.accountId).provider].requestCancel(step.runId);
  };
  const interrupted = () => stop(INTERRUPTED);
  const rowOf = (step: Step) => result.steps.find((row) => !row.replaced && row.round === step.round && row.label === step.label);
  /** 혼자 먼저 돌려 볼 첫 호출. Claude Code만 추가 과금을 첫 응답에서 알려 준다. */
  const first = steps.find(({ round, mode, accountId }) => round === 1 && mode === 'readonly' && memberOf(accountId).provider === 'claude')!;
  const usable = (step: Step) => {
    const row = rowOf(step);
    return !!step.done && row?.cost === 'included' && CONTINUE.includes(row.code) && !row.interrupted && (step !== first || !!step.observed);
  };
  const alerts = ({ label }: Step) => ['system/init', 'rate_limit_event'].map((name) => result.seen[label]?.events[name] ?? 0);

  /** 모든 계정의 로그인을 공식 클라이언트에 다시 묻고 처음 고정한 주체, 지난 세션 기록과 대조한다. 모델은 부르지 않는다. */
  const compare = async (when: string) => {
    const rows = await Promise.all(members.map(async ({ id, label }): Promise<LoginRow> => {
      subjects.delete(id);
      const { status } = await checkAccount(root, id, env).catch(() => ({ status: 'unconfirmed' as const }));
      const pinned = await pinnedSubject(root, id);
      const subject = subjects.get(id) ?? null;
      const kept = await Promise.all(steps.filter((step) => step.accountId === id && step.done).map(async ({ runId }): Promise<Match> => {
        const call = await readRecord<{ accountId: string; sessionId: string }>(join(runDir(root, runId), 'call.json'));
        const row = call && result.steps.find(({ session }) => session === mask(call.sessionId));
        if (!call || !row) return '미확인';
        return call.accountId === id && row.label === label ? '일치' : '불일치';
      }));
      const same = !!pinned && subject === mask(JSON.stringify(pinned));
      const login = status === 'connected' && same ? '일치' : status === 'mismatch' || (pinned && subject && !same) ? '불일치' : '미확인';
      return { when, label, status, subject, match: worst([login, ...kept]) };
    }));
    result.logins.push(...rows);
    await save();
    const wrong = rows.filter(({ match }) => match !== '일치').map(({ label, match }) => `${label} ${match}`).join(', ');
    say(`${when}: ${wrong ? `로그인이나 세션이 처음과 같다고 볼 수 없습니다(${wrong}).` : '모든 계정의 로그인과 세션이 처음과 같습니다.'}`);
    if (wrong) stop(`계정 대조(${wrong})`);
  };

  const finish = async (step: Step, seconds: number, outcome: WriteOutcome | ReviewOutcome, resumed = false) => {
    step.done = await sent(step);
    const call = await readRecord<{ accountId: string; provider: Provider; sessionRef: string; sessionId: string }>(join(runDir(root, step.runId), 'call.json'));
    const read = async (name: string) => (await readFile(join(step.workspace!, name), 'utf8').catch(() => '')).trim();
    const { summary } = outcome;
    const { provider } = memberOf(step.accountId);
    const span = call && spans.get(call.sessionRef);
    const at = (time: number) => (time - current.since!) / 1000;
    const row: StepRow = {
      round: step.round, label: step.label, mode: step.mode, code: outcome.code ?? 'OK', cost: outcome.result?.cost ?? (step.done ? 'unknown' : null),
      sent: step.done, session: call ? mask(call.sessionId) : null, seconds: Math.round(seconds), mark: '없음',
      account: call ? (call.accountId === step.accountId && call.provider === provider ? '일치' : '불일치') : step.done ? '미확인' : null,
      ...(quit.aborted && outcome.code === 'CHECK_FAILED' && { interrupted: true as const }),
      ...(span && { from: at(span.from), to: at(span.to ?? Date.now()) }),
      ...(summary && ('changedFiles' in summary ? { changedFiles: summary.changedFiles } : { findings: summary.findings })),
    };
    if (step.mode === 'write') {
      row.mark = whose(await read(MARK_FILE), step, steps);
      if (row.code === 'OK') step.version = (outcome as WriteOutcome).evidence!.version;
      if (provider === 'claude' && step.done) {
        const inside = await read(KEYCHAIN_FILE);
        row.keychain = { outside: await hooks.keychain(keychainItem(root, step.accountId)), inside: /^\d+$/.test(inside) ? Number(inside) : null };
      }
    } else row.mark = whose((outcome as ReviewOutcome).record?.opinion?.summary ?? summaryOf(outcome.result?.output ?? ''), step, steps);
    const before = rowOf(step);
    result.steps = [...result.steps.filter((other) => other !== before), row];
    await save();
    say(`${step.round}회차 ${step.label} ${step.mode === 'write' ? '쓰기' : '읽기'}: ${row.code}, 비용 ${row.cost ?? '없음'}, ${row.seconds}초${row.keychain ? `, 키체인 ${keychainState(row.keychain)}` : ''}`);
    if (row.mark.startsWith('다른')) stop(`${step.label}: ${row.mark}의 표식이 옴`);
    if (row.account && row.account !== '일치') stop(`${step.label}: 실행 기록의 계정 ${row.account}`);
    if (row.keychain && keychainState(row.keychain) === '열림') stop(`${step.label}: 격리 안에서 키체인 항목이 읽힘`);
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
    current.since ??= since;
    const heard = alerts(step);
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
      step.observed = alerts(step).every((times, i) => times > heard[i]!);
      await finish(step, (Date.now() - since) / 1000, outcome);
    } finally {
      clearTimeout(timer);
      running.delete(step);
    }
  };

  const tried = (step: Step) => run(step).catch((error: unknown) => {
    stop(`${step.label}: 도구 오류(${kind(error)})`);
    throw error;
  });

  quit.addEventListener('abort', interrupted);
  try {
    if (steps.every(usable)) {
      say(`이미 끝난 실측입니다. 결과는 ${shown}/result.json에 있습니다. 처음부터 다시 하려면 ${shown}의 이름을 바꾸세요.`);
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
    say(`공급자 실행은 모두 ${steps.filter(({ done }) => !done).length}회입니다. 쓰기 1회 안에서는 모델 요청이 여러 번 나갑니다. 비용을 모르거나 추가 과금이나 한도 소진이 보이면 더 부르지 않고 진행 중인 실행에 취소를 요청합니다.`);
    if (!(await hooks.confirm('모든 계정의 추가 사용을 공식 화면에서 껐거나 꺼진 것을 확인했고, 구독 사용량을 써서 시작할까요? [y/N] ', quit))) return 'stopped';
    // 보냈지만 쓸 수 없는 단계는 사용자가 정할 때만 새 시도로 부른다. 앞선 기록은 남긴다.
    for (const step of steps.filter((each) => each.done && !usable(each))) {
      const row = rowOf(step);
      if (!(await hooks.confirm(`${step.round}회차 ${step.label}은 ${row?.code ?? 'RESULT_UNKNOWN'}${row?.interrupted ? '(중단 신호 뒤)' : ''}, 비용 ${row?.cost ?? 'unknown'}로 끝나 비어 있습니다. 새로 부르면 공급자 실행이 1회 늘어납니다. 부를까요? [y/N] `, quit))) continue;
      if (row) row.replaced = true;
      Object.assign(step, { runId: randomUUID(), mark: randomBytes(4).toString('hex'), done: false, observed: false });
      delete step.version;
    }
    delete current.stop;
    // 확인을 기다리는 사이에 온 신호는 앞선 이유와 함께 지워지지 않게 다시 적는다.
    if (quit.aborted) interrupted();
    else await compare(result.logins.length ? '이어 하기 전' : '시작 전');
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
      if (current.stop) return 'stopped';
      if (round === 1 && !usable(first)) {
        if (!first.done) {
          await tried(first);
          await compare('첫 호출 뒤');
        }
        if (!usable(first)) stop(`${first.label}: 첫 호출의 시작 알림, 한도 알림과 비용을 확인하지 못함`);
        if (current.stop) return 'stopped';
        if (!(await hooks.confirm('첫 호출을 확인했습니다. 추가 과금이 없는지 공식 화면에서 보세요. 나머지를 시작할까요? [y/N] ', quit))) return 'stopped';
      }
      const left = steps.filter((step) => step.round === round && !step.done);
      if (round === 3 && !current.restarted) {
        if (!(await hooks.restart(members, quit))) {
          if (current.stop) return 'stopped';
          say('다시 띄운 실행기가 모든 계정을 확인하지 못했습니다. ~/.iaser/runner.log를 확인한 뒤 같은 명령으로 이어 가세요.');
          return 'stopped';
        }
        current.restarted = true;
        await compare('실행기 재시작 뒤');
        return current.stop ? 'stopped' : 'restart';
      }
      if (left.length) {
        // 하나가 던져도 나머지가 끝나기를 기다린 뒤 알린다.
        const ended = await Promise.allSettled(left.map(tried));
        await compare(`${round}회차 뒤`);
        const failed = ended.find((each) => each.status === 'rejected');
        if (failed) throw failed.reason;
      }
      if (current.stop) return 'stopped';
      if (round !== 2) continue;
      for (const member of members.filter(({ label }) => !current.reauthed.includes(label))) {
        say(`\n${member.label}(${member.alias})에 다시 로그인합니다. 열린 브라우저가 다른 계정이면 닫고, 터미널에 나온 주소를 그 계정의 창에 붙여 넣으세요.`);
        if (!(await hooks.confirm('시작할까요? [y/N] ', quit))) return 'stopped';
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
    // 비워 둔 단계를 나중에 다시 부를 수 있으면 사본을 남긴다.
    if (steps.every(usable)) for (const path of new Set([current.seed, ...steps].map(({ workspace }) => workspace!))) await rm(path, { recursive: true, force: true });
    return 'done';
  } finally {
    quit.removeEventListener('abort', interrupted);
    unwatch();
    await save();
    if (current.stop && (await Promise.all([...spans.keys()].map(clear))).includes(false)) say('공급자 클라이언트가 모두 끝났는지 확인하지 못했습니다. Mac을 재시동한 뒤 이어 가세요.');
    if (current.stop) say(`멈췄습니다: ${current.stop}. 더 부르지 않습니다. 공식 화면에서 사용량을 확인하세요.`);
    if (result.steps.length) for (const line of report(result)) say(line);
    say(`결과: ${shown}/result.json`);
  }
}

/** 대조표에 옮길 행과 판정. */
export function judge({ steps, logins, seen }: Result) {
  const owner = new Map<string, string>();
  const shared = steps.filter(({ session, label }) => session && (owner.get(session) ?? owner.set(session, label).get(session)) !== label);
  const marks = (state: string) => steps.filter(({ keychain }) => keychain && keychainState(keychain) === state).length;
  const overlap = (a: StepRow, b: StepRow) => a !== b && a.round === b.round && a.from! < b.to! && b.from! < a.to!;
  return {
    혼선: logins.filter(({ match }) => match === '불일치').length + shared.length + steps.filter(({ mark }) => mark.startsWith('다른')).length,
    '자동 전환': steps.filter(({ account }) => account === '불일치').length,
    '추가 과금': steps.filter(({ cost }) => cost === 'extra').length,
    '비용 불명': steps.filter(({ cost }) => cost === 'unknown').length,
    // 모델이 지시를 빠뜨린 것일 수도 있어 혼선과 따로 센다.
    '표식 없는 완료': steps.filter(({ code, mark }) => code === 'OK' && mark === '없음').length,
    '키체인 열림': marks('열림'),
    '로그인·세션 미확인': logins.filter(({ match }) => match === '미확인').length,
    '계정 미확인': steps.filter(({ account }) => account === '미확인').length,
    '키체인 미확인': marks('미확인'),
    '관찰 실패': Object.values(seen).reduce((sum, { events }) => sum + (events['관찰 실패'] ?? 0), 0),
    '겹쳐 돈 회차': new Set(steps.filter((row) => steps.some((other) => overlap(row, other))).map(({ round }) => round)).size,
    '보낸 실행': steps.filter(({ sent }) => sent).length,
  };
}
const report = (result: Result) => [
  '', '| 회차 | 계정 | 모드 | 판정 | 비용 | 표식 | 실행 기록의 계정 | 세션 | 시작~종료(초) | 키체인 |', '|---|---|---|---|---|---|---|---|---|---|',
  ...result.steps.map((row) => `| ${[
    row.round, `${row.label}${row.replaced ? '(다시 부름)' : ''}`, row.mode, row.code, row.cost ?? '-', row.mark, row.account ?? '-', row.session ?? '-',
    row.from === undefined ? '-' : `${row.from}~${row.to}`, row.keychain ? keychainState(row.keychain) : '-',
  ].join(' | ')} |`),
  '', Object.entries(judge(result)).map(([name, value]) => `${name} ${value}건`).join(', '),
];

// 연습과 실제 ------------------------------------------------------------------

/** 가짜 클라이언트에 로그인한 계정들. made는 재시작 뒤의 새 프로세스가 이어 쓸 폴더다. */
export async function practice(names: Record<Provider, string[]>, say: Hooks['say'] = () => {}, made?: string) {
  const fake = await fakeClients(made);
  // 검사 명령이 이 셸의 pnpm을 찾는다.
  fake.env.PATH += `:${process.env.PATH}`;
  // 읽기 단계의 격리가 /usr/bin/env를 막으므로 가짜 클라이언트가 Node를 바로 띄우게 한다.
  if (!made) for (const provider of PROVIDERS) {
    const file = fake.program(provider);
    await writeFile(file, (await readFile(file, 'utf8')).replace('/usr/bin/env node', process.execPath));
  }
  const login = { codex: codexLogin, claude: claudeLogin };
  const ids: string[] = [];
  if (!made) for (const provider of PROVIDERS) {
    for (const alias of names[provider]) {
      const id = randomUUID();
      ids.push(id);
      await saveAccount(fake.root, { id, provider, alias });
      await fake.choose(id, login[provider](alias));
      if (await loginAccount(fake.root, id, async () => true, fake.env) !== 'connected') throw new Error('가짜 로그인을 준비하지 못했다.');
    }
  }
  const hooks: Hooks = {
    say, confirm: async (question) => !question.includes('늘어납니다'), restart: async () => true, keychain: async () => 0,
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

/** 남은 회차는 새 프로세스에서 돌린다. 메모리에 남은 것으로 이어 가지 않는지 보려는 것이다. */
export const follow = async (ended: Awaited<ReturnType<typeof measure>>, args: string[]) =>
  (ended === 'restart' ? await child(process.execPath, args, 'inherit') ?? 1 : ended === 'done' ? 0 : 1);

/** 끝날 때까지 기다린다. 이 프로세스만 받은 신호도 넘기며, 자식보다 먼저 끝나지 않는다. */
const child = (file: string, args: string[], stdio: 'inherit' | 'ignore') => new Promise<number | null>((resolve) => {
  const made = spawn(file, args, { stdio });
  const pass = (signal: NodeJS.Signals) => { made.kill(signal); };
  for (const signal of SIGNALS) process.on(signal, pass);
  const end = (code: number | null) => {
    for (const signal of SIGNALS) process.off(signal, pass);
    resolve(code);
  };
  made.on('error', () => end(null)).on('close', end);
});

/** 실행기를 다시 설치해 띄우고, 새 실행기가 계정마다 연결을 확인했다고 적을 때까지 기다린다. */
async function restartRunner(root: string, members: Member[], signal: AbortSignal): Promise<boolean> {
  const log = join(root, 'runner.log');
  const from = await stat(log).then(({ size }) => size, () => 0);
  if (await child(process.execPath, [join(repo, 'apps/runner/src/main.ts'), 'install'], 'inherit') !== 0) return false;
  for (const until = Date.now() + 120_000; Date.now() < until && !signal.aborted; await sleep(1_000)) {
    const added = (await readFile(log).catch(() => Buffer.alloc(0))).subarray(from).toString();
    if (members.every(({ alias }) => added.includes(` ${alias}: ${STATUS_TEXT.connected}\n`))) return true;
  }
  return false;
}

/** 신호가 오면 기다리지 않고 거짓을 준다. */
export async function ask(question: string, signal: AbortSignal): Promise<boolean> {
  const line = createInterface({ input: process.stdin, output: process.stdout });
  // 입력을 기다리는 동안의 Ctrl+C는 신호로 오지 않는다.
  line.on('SIGINT', () => process.kill(process.pid, 'SIGINT'));
  try {
    return /^y(es)?$/i.test((await line.question(question, { signal })).trim());
  } catch {
    return false;
  } finally {
    line.close();
  }
}

/** 터미널 창을 닫으면 읽고 쓰는 곳이 사라진다. 그 오류로 죽으면 진행 중인 클라이언트가 남는다. */
export const outliveTerminal = () => {
  for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', () => undefined);
};

/** 실제 등록부이거나 그 안인지. 링크와 대소문자가 다른 경로도 알아보게 폴더 자체를 견준다. 확인하지 못하면 던진다. */
async function inRealRoot(path: string): Promise<boolean> {
  const real = await stat(join(homedir(), '.iaser')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  for (let at = await realpath(path); ; at = dirname(at)) {
    const { dev, ino } = await stat(at);
    if (dev === real?.dev && ino === real.ino) return true;
    if (at === dirname(at)) return false;
  }
}

async function main(args: string[]): Promise<number> {
  outliveTerminal();
  const say = (line: string) => console.log(line);
  const self = fileURLToPath(import.meta.url);
  // 폴더는 재시작 뒤의 새 프로세스에만 준다.
  if (args[0] === '--practice' && args.length <= 2) {
    // 연습은 묻지 않고 시작하므로 실제 계정이 있는 폴더를 받으면 구독을 쓴다.
    if (args[1] !== undefined && await inRealRoot(args[1]).catch(() => true)) {
      say('연습에 쓸 수 없는 폴더입니다. --practice만 붙여 실행하세요.');
      return 2;
    }
    if (!args[1]) say('연습입니다. 가짜 계정과 가짜 클라이언트를 쓰고 실행기 재시작은 흉내만 냅니다.\n');
    const { fake, hooks } = await practice({ codex: ['codex-a'], claude: ['claude-a', 'claude-b'] }, say, args[1]);
    return follow(await measure(fake.root, fake.env, hooks), [self, '--practice', fake.root]);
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
    confirm: ask,
    restart: (members, signal) => restartRunner(root, members, signal),
    // 비밀값을 내는 옵션(-w, -g)을 쓰지 않고 있는지만 본다.
    keychain: (service) => child('/usr/bin/security', ['find-generic-password', '-s', service], 'ignore'),
  });
  return follow(ended, [self]);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
