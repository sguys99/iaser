import { randomUUID } from 'node:crypto';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { MODES, PROVIDERS, type ErrorCode, type Mode, type Provider, type Rejection, type ResponseOf, type State, type StepInput } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';
import { checkAccount, exists, privateDir, UUID, writeJson } from './accounts.ts';
import { findCheckSet } from './checks.ts';
import { claudeConnector } from './claude.ts';
import { codexConnector, quotaLeft } from './codex.ts';
import type { Connector } from './connector.ts';
import { recoverReviewStep, runReviewStep, type ReviewOutcome } from './reviewStep.ts';
import { readRecord, recoverRun, runDir } from './runs.ts';
import { headCommit, scopeFolder } from './scope.ts';
import { nextSteps, request, requeueWaiting, type Body, type Checks } from './server.ts';
import { confirmVersion, recoverWriteStep, runWriteStep, stopCode, toCode, type WriteOutcome, type WriteStep } from './writeStep.ts';

// 서버의 단계를 받아 실행하고 보고하는 순환. 규격은 docs/connector-contract.md 3~5장이다.
//
// 전송은 runs/<시도 ID>를 처음 만든 한 번뿐이다(runs.ts). 여기서는 호출을 허용받기 전에 jobs/<시도 ID>.json을 적고, 서버에서 그 시도가
// 끝난 것을 확인한 뒤에 지운다. 그래서 언제 끊기거나 죽어도 남은 파일마다 서버의 상태를 묻고 이 Mac의 기록으로 이어 간다. 그 파일이 깨지거나
// 사라졌으면 파일 이름이나 runs의 폴더에서 시도 ID를 얻어 되살린다(restore).

const IDLE_POLL_MS = 60_000;
/** 실행 중이거나 보내지 못한 보고가 있을 때. 알림을 놓쳐도 취소를 이 간격 안에 안다. */
const ACTIVE_POLL_MS = 15_000;
/** 서버의 선점 기한. */
const LEASE_MS = 60_000;
/** 서버가 취소를 요청하는 실행 시간. 서버에 닿지 못하는 동안에는 실행기가 직접 지킨다. */
const RUN_LIMIT_MS = 60 * 60_000;
/** 권한이 없는 단계를 다시 묻거나, 결과를 모르는 시도의 기록을 다시 보는 간격. */
const HOLD_MS = 5 * 60_000;
/** 로그인과 한도를 공식 클라이언트에 다시 묻는 간격. */
const RECHECK_MS = 10 * 60_000;

const CALLED: unknown[] = ['dispatching', 'running', 'reconciling', 'cancel_pending'] satisfies State[];
const ENDED: unknown[] = ['succeeded', 'failed', 'cancelled', 'superseded', 'closed_unknown'] satisfies State[];
/** 기다리면 풀리는 사유. 호출하기 전에만 대기가 된다. */
const WAITS: unknown[] = ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED'] satisfies ErrorCode[];
/** 호출하기 전에 error로 보고할 수 있는 나머지. 그 밖의 코드는 NOT_SENT로 바꾼다. */
const REFUSALS: unknown[] = [...WAITS, 'ACCESS_DENIED', 'CHECK_FAILED', 'CHECK_MISSING', 'STALE_INPUT', 'VERSION_CHANGED'];

/** 서버가 받을 때까지 같은 내용으로 보내는 보고. */
interface Report { op: 'progress' | 'result' | 'error' | 'cancelResult'; body: { eventId: string } & Record<string, unknown> }

/** jobs/<시도 ID>.json. 지시문은 적지 않는다. */
interface Job {
  runId: string;
  epoch: number;
  mode: Mode;
  provider: Provider;
  inputVersion: number;
  deadline: string;
  calledAt: number;
  step: Omit<WriteStep, 'instruction' | 'signal' | 'permit' | 'onStart'>;
  reports: Report[];
  /** 호출하지 않고 기다리는 사유. */
  waiting?: ErrorCode;
  /** 서버가 마지막 보고를 받지 않았다. 다시 판정하지 않고 결과를 모르는 것으로 둔다. */
  refused?: boolean;
  /** 입력까지 잃고 시도 ID와 선점 번호만 되살렸다. 결과가 있어도 검사하거나 대조할 수 없다. */
  bare?: boolean;
  /** 결과를 모른다고 보고한 조회 구간과, 마지막으로 기록을 본 조회 구간. */
  toldSeq?: number;
  triedSeq?: number;
  retryAt?: number;
}

/** 지금 돌고 있는 일. permitting에서는 permit이 상태를 직접 확인한다. */
interface Live {
  stage: 'preparing' | 'permitting' | 'called';
  stop: AbortController;
  epoch?: number;
  /** 서버가 이미 알거나 다시 줄 시도라 보고하지 않는다. */
  quiet?: boolean;
  done?: Promise<void>;
}

/** 읽은 기록으로 이어 갈 수 있는지 본다. 모자란 것을 믿고 돌면 순환 전체가 멈춘다. */
const usable = (job: Partial<Job> | null | undefined, runId: string): job is Job => job?.runId === runId && Number.isInteger(job.epoch)
  && Array.isArray(job.reports) && job.reports.every((report) => typeof (report as Report | null)?.body?.eventId === 'string')
  && MODES.includes(job.mode!) && PROVIDERS.includes(job.provider!) && typeof job.calledAt === 'number' && typeof job.deadline === 'string'
  && typeof job.step?.accountId === 'string' && typeof job.step.workspace === 'string';

const event = () => ({ eventId: randomUUID() });
const errorReport = (code: string, session: object = {}): Report => ({ op: 'error', body: { ...event(), ...session, code } });

/** 검토할 버전을 이 Mac에서 만들고 검사한 쓰기 시도. 없으면 CHECK_MISSING으로 던진다. 통과했는지는 runReviewStep이 본다. */
async function findSource(root: string, { workspace, baseVersion, checkSetRef }: Pick<WriteStep, 'workspace' | 'baseVersion' | 'checkSetRef'>): Promise<string> {
  let latest: { id: string; at: number } | undefined;
  for (const id of (await readdir(await privateDir(join(root, 'runs')))).filter((name) => UUID.test(name))) {
    const path = join(runDir(root, id), 'changes.json');
    const saved = await readRecord<{ workspace?: string; version?: string; checkSetRef?: string }>(path);
    if (saved?.workspace !== workspace || saved.version !== baseVersion || saved.checkSetRef !== checkSetRef) continue;
    const at = (await stat(path)).mtimeMs;
    if (!latest || at > latest.at) latest = { id, at };
  }
  if (!latest) throw new Error('CHECK_MISSING');
  return latest.id;
}

export interface Runs {
  /** 바로 서버를 본다. */
  tick: () => void;
  /** 사용자가 로그인을 바꿨을 수 있다. 대기 사유를 기다리지 않고 다시 확인한다. */
  recheck: () => void;
  /** 돌던 것을 모두 멈추고 끝나기를 기다린다. 보고하지 못한 것은 다음 실행기가 이어 간다. */
  stop: () => Promise<void>;
}

/** 순환을 시작한다. 지난 실행기가 남긴 것을 치우고(cleanUp) 계정을 한 번 맞춘 뒤에 부른다. */
export async function startRuns({
  root, client, deviceId, checks, log, env = process.env, connectors = { codex: codexConnector(root, env), claude: claudeConnector(root, env) },
}: {
  root: string; client: SupabaseClient; deviceId: string; checks: Checks; log: (line: string) => void; env?: NodeJS.ProcessEnv;
  connectors?: Record<Provider, Connector>;
}): Promise<Runs> {
  const dir = await privateDir(join(root, 'jobs'));
  const jobs = new Map<string, Job>();
  const lives = new Map<string, Live>();
  /** 실행 중인 계정과 작업 사본. 같은 계정이나 같은 사본은 한 번에 하나만 돌린다. */
  const busy = new Set<string>();
  /** 큐에서 받았지만 계정이나 사본이 바빠 아직 시작하지 못한 단계. */
  const backlog = new Set<string>();
  const held = new Map<string, number>();
  const rechecks = new Map<string, { at: number; ok: Promise<boolean> }>();
  const known = new Map<string, ResponseOf<'lookup'>>();
  /** 실행 기록을 잃었을 수 있어 서버에 물어야 하는 시도. */
  const lost = new Set<string>();
  const chains = new WeakMap<Job, Promise<void>>();
  let stopping = false;
  let pending = false;
  let wake = () => {};
  let full = false;
  let failing = false;

  const tick = () => {
    pending = true;
    wake();
  };
  const tell = (runId: string, line: string) => log(`실행 ${runId.slice(0, 8)}: ${line}`);
  const file = (runId: string) => join(dir, `${runId}.json`);

  for (const name of await readdir(dir)) {
    const id = basename(name, '.json');
    if (!UUID.test(id)) continue;
    const job = await readRecord<Partial<Job> | null>(join(dir, name));
    if (usable(job, id)) jobs.set(id, { ...job, retryAt: undefined });
    else {
      lost.add(id);
      tell(id, '남은 기록이 깨져 서버의 상태와 다른 기록을 확인합니다.');
    }
  }
  // 아직 실행한 적이 없으면 폴더가 없다.
  for (const id of await readdir(join(root, 'runs')).catch(() => [])) {
    if (UUID.test(id) && !jobs.has(id) && !(await exists(join(runDir(root, id), 'ended')))) lost.add(id);
  }

  const save = (job: Job) => writeJson(file(job.runId), job);
  /** 적지 못해도 메모리의 것으로 계속 보낸다. 그 사이에 죽으면 runs의 기록으로 다시 판정한다. */
  const keep = async (job: Job) => {
    const failed = await save(job).then(() => false, () => true);
    if (failed && !full) log('실행 기록을 디스크에 남기지 못했습니다. 여유 공간을 확인하세요.');
    full = failed;
  };
  const drop = async ({ runId }: Pick<Job, 'runId'>) => {
    jobs.delete(runId);
    known.delete(runId);
    // 보내지 않은 시도에는 폴더가 없다. 적지 못하면 다음에 띄울 때 한 번 더 묻는다.
    await writeFile(join(runDir(root, runId), 'ended'), '', { mode: 0o600 }).catch(() => undefined);
    await rm(file(runId), { force: true }).catch(() => undefined);
  };

  /** 서버의 지금 상태. 늦게 도착한 답이 아는 순번보다 작으면 아는 상태를 돌려준다. */
  const look = async (runId: string, tries = 1): Promise<ResponseOf<'lookup'> | Rejection> => {
    const answer = await request(client, 'lookup', { runId, afterSeq: known.get(runId)?.seq ?? 0 }, tries);
    if (!('events' in answer)) return answer;
    const seen = known.get(runId);
    if (seen && answer.seq < seen.seq) return seen;
    known.set(runId, answer);
    return answer;
  };

  /** 보고를 순서대로 보낸다. 답을 받지 못한 것은 남겨 두고 다음 차례에 같은 내용으로 다시 보낸다. */
  const deliver = (job: Job, ...reports: Report[]): Promise<void> => {
    job.reports.push(...reports);
    const next = (chains.get(job) ?? Promise.resolve()).then(() => flush(job)).catch(() => undefined);
    chains.set(job, next);
    return next;
  };
  async function flush(job: Job): Promise<void> {
    while (jobs.get(job.runId) === job && job.reports[0]) {
      await keep(job);
      const { op, body } = job.reports[0];
      const answer = await request(client, op, { runId: job.runId, epoch: job.epoch, ...body } as unknown as Body<typeof op>);
      if (ENDED.includes(answer.state)) {
        tell(job.runId, `${answer.state}${'code' in answer && answer.code ? ` ${answer.code}` : ''}`);
        return drop(job);
      }
      job.reports.shift();
      if (op !== 'progress') {
        tell(job.runId, `서버가 ${op} 보고를 받지 않았습니다(${('code' in answer && answer.code) || answer.state}).`);
        job.refused = true;
      }
      await keep(job);
    }
  }

  /** 끝을 확인하지 못했다. 서버를 조회 상태로 두고 지금 구간의 결과를 모른다고 알린다. 다시 실행하지 않는다. */
  async function unknown(job: Job, code: 'TIMEOUT' | 'CANCEL_UNCONFIRMED' = 'TIMEOUT'): Promise<void> {
    const { runId, epoch } = job;
    const call = await readRecord<{ sessionRef?: string }>(join(runDir(root, runId), 'call.json'));
    const about = { runId, epoch, ...(call?.sessionRef && { sessionRef: call.sessionRef }) };
    let now = await look(runId, 3);
    if (now.state === 'dispatching' || now.state === 'running') {
      await request(client, 'error', { ...about, ...event(), code }, 3);
      now = await look(runId, 3);
    }
    const lookupSeq = 'lookupSeq' in now ? now.lookupSeq : undefined;
    const told = lookupSeq === undefined || lookupSeq === job.toldSeq;
    if (!told) await request(client, 'error', { ...about, ...event(), code: 'RESULT_UNKNOWN', lookupSeq }, 3);
    // 끝까지 알렸을 때만 쉰다. 중간에 끊기면 다음 차례에 기록을 보고 다시 알린다.
    job.triedSeq = lookupSeq;
    job.retryAt = Date.now() + HOLD_MS;
    if (told) return;
    job.toldSeq = lookupSeq;
    await keep(job);
    tell(runId, '결과를 확인하지 못했습니다. 다시 실행하지 않고 사용자의 종료 확인을 기다립니다.');
  }

  /** 보낸 시도의 판정을 보고로 바꾼다. result가 없으면 보냈는지부터 기록으로 가려야 하므로 attend에 맡긴다. */
  async function conclude(job: Job, outcome: WriteOutcome | ReviewOutcome): Promise<void> {
    const { code, result, summary } = outcome;
    if (!result) return;
    const { runId, step, inputVersion } = job;
    const session = { sessionRef: result.sessionRef };
    if (result.denied) tell(runId, `권한이 없어 거부된 도구: ${result.denied.join(', ')}`);
    if (WAITS.includes(code)) checks.delete(step.accountId);
    if (code === 'RESULT_UNKNOWN' || code === 'CANCEL_UNCONFIRMED') return unknown(job, code === 'CANCEL_UNCONFIRMED' ? code : undefined);
    if (code === 'CANCELLED') {
      // 실행기를 끄느라 멈춘 것은 다음 실행기가 기록으로 정한다. 검사 중이었으면 검사부터 이어 간다.
      if (stopping) return;
      // 서버가 취소를 요청하지 않았는데 멈춘 것은 이 Mac에서 끝난 실행이다.
      const asked = (await look(runId, 3)).state === 'cancel_pending';
      return deliver(job, asked ? { op: 'cancelResult', body: { ...event(), ...session, outcome: 'stopped' } } : errorReport('PROVIDER_FAILED', session));
    }
    const facts = 'record' in outcome ? outcome.record?.facts : undefined;
    const version = 'evidence' in outcome ? outcome.evidence?.version : facts?.version;
    if (!summary || !version) return deliver(job, errorReport(code ?? 'PROVIDER_FAILED', session));
    const changed = code === 'WRITE_DETECTED' ? undefined : await confirmVersion(step.workspace, step.base, version);
    return deliver(job, changed ? errorReport(changed, session) : {
      op: 'result', body: { ...event(), ...session, inputVersion, version, checkedVersion: facts?.checkedVersion ?? version, checkSetRef: step.checkSetRef, summary },
    });
  }

  /** 호출하지 않은 시도를 끝내거나 대기시킨다. job은 대기 사유를 다시 확인할 때 쓴다. */
  async function refuse(live: Live, runId: string, code: string, job?: Omit<Job, 'epoch' | 'calledAt'>): Promise<void> {
    if (live.epoch === undefined) {
      const claimed = await request(client, 'claim', { runId, deviceId }, 3);
      if (!('epoch' in claimed)) return;
      live.epoch = claimed.epoch;
    }
    const told = (REFUSALS.includes(code) ? code : 'NOT_SENT') as 'NOT_SENT';
    if (job && WAITS.includes(told)) {
      checks.delete(job.step.accountId);
      // 답을 받지 못해도 대기에 들어갔는지 나중에 물을 수 있게 먼저 적는다.
      const waiting: Job = { ...job, epoch: live.epoch, calledAt: 0, waiting: told };
      jobs.set(runId, waiting);
      await keep(waiting);
    }
    const { state } = await request(client, 'error', { runId, epoch: live.epoch, ...event(), code: told }, 3);
    tell(runId, `보내지 않았습니다(${told}, ${state}).`);
  }

  async function execute(live: Live, runId: string, input: StepInput): Promise<void> {
    const { mode, provider, accountId, baseVersion, checkSetRef, instruction, inputVersion, deadline } = input;
    let step: Job['step'];
    let sourceRunId = '';
    try {
      const { workspace, tools } = await scopeFolder(root, input.scopeRef);
      const set = await findCheckSet(root, checkSetRef);
      // 검토는 도구를 쓰지 않으므로 아무 폴더도 더 열지 않는다.
      step = { runId, accountId, workspace, tools: mode === 'write' ? tools : [], base: await headCommit(workspace), baseVersion, checks: set, checkSetRef };
      if (mode === 'readonly') sourceRunId = await findSource(root, step);
    } catch (error) {
      return refuse(live, runId, toCode(error, false).code);
    }
    const draft = { runId, mode, provider, inputVersion, deadline, step, reports: [] };

    /** 전송을 기록하기 바로 전에 한 번 불린다. 선점, 호출 허용과 마지막 확인을 마치고 서버가 판정한 비용을 돌려준다. */
    const permit = async (cost: 'included' | 'extra' | 'unknown') => {
      live.stage = 'permitting';
      live.quiet = true;
      const since = Date.now();
      const claimed = await request(client, 'claim', { runId, deviceId }, 3);
      // 정지, 중지, 로그인 문제와 다른 선점은 시도를 바꾸지 않는다. 풀리면 큐가 다시 준다.
      if (!('epoch' in claimed)) throw new Error('NOT_SENT');
      live.epoch = claimed.epoch;
      live.quiet = false;
      const job: Job = { ...draft, epoch: claimed.epoch, calledAt: since };
      // 적지 못하면 호출을 허용받지 않는다. 죽은 뒤 이어 갈 수 없다.
      await save(job);
      jobs.set(runId, job);
      live.quiet = true;
      const allowed = await request(client, 'dispatch', { runId, epoch: job.epoch, cost, ...(claimed.approvalId && { approvalId: claimed.approvalId }) }, 3);
      if (!CALLED.includes(allowed.state)) {
        await drop(job);
        throw new Error('NOT_SENT');
      }
      // 코드가 있으면 허용이 아니라 거부나 취소다. 상태가 dispatching이어도 이 요청을 허용한 것이 아니다.
      if ('code' in allowed && allowed.code) throw new Error('NOT_SENT');
      const now = await look(runId, 3);
      // 늦게 받은 허용은 버린다. 보내지 않았다는 것은 attend가 폐기 기록으로 확인해 보고한다.
      if (now.state !== 'dispatching' || !('cost' in now) || !now.cost || Date.now() - since >= LEASE_MS) throw new Error('NOT_SENT');
      live.stage = 'called';
      tell(runId, `${provider}에 보냅니다.`);
      return now.cost;
    };
    const hooks = {
      instruction, permit, signal: live.stop.signal,
      onStart: (sessionRef: string) => {
        const job = jobs.get(runId);
        if (!job) return;
        void writeJson(join(runDir(root, runId), 'job.json'), job).catch(() => undefined);
        void deliver(job, { op: 'progress', body: { ...event(), sessionRef, phase: mode === 'write' ? 'edit' : 'review' } });
      },
    };
    const outcome = mode === 'write'
      ? await runWriteStep(root, connectors[provider], { ...step, ...hooks }, env)
      : await runReviewStep(root, connectors[provider], { ...step, sourceRunId, ...hooks });
    const job = jobs.get(runId);
    if (job) return conclude(job, outcome);
    if (live.quiet || live.stop.signal.aborted) return;
    return refuse(live, runId, outcome.code ?? 'NOT_SENT', draft);
  }

  /**
   * 실행 기록을 잃은 시도를 되살린다. 서버에서 호출한 뒤로 남아 있을 때만 선점 번호를 받는다. 공급자를 다시 부르지 않고, 되살린 뒤에는
   * 다른 시도처럼 attend가 이어 간다.
   */
  async function restore(runId: string): Promise<void> {
    if (jobs.has(runId) || lives.has(runId)) return void lost.delete(runId);
    const now = await look(runId);
    // 호출하지 않은 선점은 곧 풀린다.
    if (now.state === 'claimed') return;
    if ('events' in now && now.epoch !== undefined) {
      const copy = await readRecord<Partial<Job> | null>(join(runDir(root, runId), 'job.json'));
      const call = await readRecord<{ accountId?: string; provider?: Provider } | null>(join(runDir(root, runId), 'call.json'));
      const job: Job = usable(copy, runId) && copy.epoch === now.epoch ? { ...copy, reports: [] } : {
        runId, epoch: now.epoch, mode: 'readonly', provider: PROVIDERS.find((name) => name === call?.provider) ?? 'codex', inputVersion: 0, deadline: '', calledAt: 0,
        step: { runId, accountId: String(call?.accountId ?? ''), workspace: '', tools: [], base: '', baseVersion: '', checks: [], checkSetRef: '' }, reports: [], bare: true,
      };
      jobs.set(runId, job);
      await keep(job);
    } else await drop({ runId });
    lost.delete(runId);
  }

  /** 입력을 잃은 시도는 실패하거나 멈춘 까닭까지만 안다. 보내지 않았다는 것도 다른 등록부의 선점일 수 있어 확정하지 않는다. */
  async function recoverBare({ runId, provider }: Job): Promise<WriteOutcome> {
    const found = await recoverRun(root, connectors[provider], runId).catch(() => 'RESULT_UNKNOWN' as const);
    const code = typeof found === 'string' ? undefined : stopCode(found);
    return typeof found === 'string' || !code ? { code: 'RESULT_UNKNOWN', logs: [] } : { code, result: found, logs: [] };
  }

  /** 중단된 시도를 이 Mac의 기록으로 끝낸다. 공급자를 다시 부르지 않는다. */
  async function recover(live: Live, job: Job, { state, lookupSeq }: ResponseOf<'lookup'>): Promise<void> {
    job.retryAt = Date.now() + HOLD_MS;
    job.triedSeq = lookupSeq;
    try {
      if (job.refused) return await unknown(job);
      // 취소를 요청받았으면 검사를 새로 돌리지 않는다.
      if (state === 'cancel_pending') live.stop.abort();
      const connector = connectors[job.provider];
      const outcome = job.bare ? await recoverBare(job) : job.mode === 'write'
        ? await recoverWriteStep(root, connector, { ...job.step, instruction: '', signal: live.stop.signal }, env)
        : await recoverReviewStep(root, connector, job.runId);
      if (outcome.result) return await conclude(job, outcome);
      if (outcome.code === 'NOT_SENT') return await deliver(job, errorReport('NOT_SENT'));
      return await unknown(job);
    } catch (error) {
      job.retryAt = Date.now() + ACTIVE_POLL_MS;
      throw error;
    }
  }

  /** 대기 사유가 풀린 것을 공식 클라이언트에 물어 확인했을 때만 큐로 돌린다. 확인 한 번으로 한 번만 돌린다. */
  async function release(job: Job): Promise<void> {
    const { provider, waiting, step: { accountId } } = job;
    const key = `${accountId} ${waiting}`;
    const check = () => (waiting !== 'QUOTA_EXHAUSTED' ? checkAccount(root, accountId, env).then(({ status }) => status === 'connected')
      // Claude의 한도는 부르기 전에 알 수 없어 이 사유로 기다리지 않는다.
      : provider === 'codex' ? quotaLeft(root, accountId, env) : Promise.resolve(false)).catch(() => false);
    let last = rechecks.get(key);
    if (!last || (Date.now() - last.at >= RECHECK_MS && !(await last.ok))) {
      last = { at: Date.now(), ok: check() };
      rechecks.set(key, last);
    }
    if (!(await last.ok) || (await requeueWaiting(client, accountId, waiting!)) === 0) return;
    last.ok = Promise.resolve(false);
    tell(job.runId, `${waiting}이(가) 풀려 큐로 돌렸습니다.`);
    await drop(job);
    tick();
  }

  function launch(runId: string, keys: string[], stage: Live['stage'], work: (live: Live) => Promise<void>): void {
    if (stopping || lives.has(runId) || keys.some((key) => busy.has(key))) return;
    const live: Live = { stage, stop: new AbortController() };
    lives.set(runId, live);
    for (const key of keys) busy.add(key);
    live.done = work(live).catch(({ message }: Error) => {
      tell(runId, `처리하지 못했습니다(${/^[A-Z_]+$/.test(message) ? message : 'LOCAL_FAILED'}). 다시 확인합니다.`);
    }).finally(() => {
      lives.delete(runId);
      for (const key of keys) busy.delete(key);
      if (!jobs.has(runId)) known.delete(runId);
      // 비워 준 계정과 사본을 기다리는 단계가 있을 수 있다.
      if (keys.length > 0) tick();
    });
  }

  /** 돌고 있는 시도가 서버에서도 살아 있는지 본다. 취소, 중지, 해제, 권한 철회와 시간 초과가 모두 여기로 온다. */
  async function watch(runId: string, live: Live): Promise<void> {
    const { stage } = live;
    if (stage === 'permitting') return;
    const job = jobs.get(runId);
    const now = await look(runId).catch(() => undefined);
    if (live.stage !== stage) return;
    const over = job && !job.waiting && Date.now() >= Math.min(job.calledAt + RUN_LIMIT_MS, Date.parse(job.deadline));
    const alive = !now ? stage === 'preparing' || !over : stage === 'preparing' ? now.state === 'queued'
      : job?.waiting ? true : now.state !== 'cancel_pending' && CALLED.includes(now.state);
    if (!alive) live.stop.abort();
  }

  /** 서버에서 끝나지 않은 시도를 이어 간다. */
  async function attend(job: Job): Promise<void> {
    const { runId, step } = job;
    if (job.reports.length > 0) await deliver(job);
    if (stopping || jobs.get(runId) !== job || job.reports.length > 0 || lives.has(runId)) return;
    const now = await look(runId);
    // 상태가 없는 거부는 기록을 지웠거나 이 Mac의 시도가 아니라는 뜻이다. 앞으로도 받지 않는다.
    if (!('events' in now) || ENDED.includes(now.state)) return drop(job);
    // 허용을 물었는데 답을 받지 못했다. 선점이 끝날 때까지는 늦은 허용이 올 수 있다.
    if (now.state === 'claimed') return;
    if (job.waiting) {
      if (now.state !== 'waiting' || now.code !== job.waiting) return drop(job);
      return launch(runId, [], 'called', () => release(job));
    }
    if (!CALLED.includes(now.state)) return drop(job);
    if ((job.retryAt ?? 0) > Date.now() && now.lookupSeq === job.triedSeq) return;
    launch(runId, [step.accountId, step.workspace], 'called', (live) => recover(live, job, now));
  }

  async function offer(stepId: string): Promise<void> {
    if ((held.get(stepId) ?? 0) > Date.now()) return void backlog.delete(stepId);
    const answer = await request(client, 'resolve', { stepId, deviceId });
    if (!('runId' in answer) || !answer.input) {
      backlog.delete(stepId);
      // 큐에는 남아 있지만 권한이 없는 단계다. 신뢰나 권한이 바뀔 때까지 천천히 묻는다.
      if ('runId' in answer) held.delete(stepId);
      else held.set(stepId, Date.now() + HOLD_MS);
      return;
    }
    const { runId, input } = answer;
    const left = jobs.get(runId);
    if (left?.waiting && !lives.has(runId)) await drop(left);
    if (jobs.has(runId) || lives.has(runId)) return void backlog.delete(stepId);
    const folder = await scopeFolder(root, input.scopeRef).catch(() => undefined);
    const keys = [input.accountId, ...(folder ? [folder.workspace] : [])];
    if (keys.some((key) => busy.has(key))) return;
    backlog.delete(stepId);
    launch(runId, keys, 'preparing', (live) => execute(live, runId, input));
  }

  async function round(): Promise<void> {
    await Promise.all([...lives].map(([runId, live]) => watch(runId, live)));
    await Promise.all([...lost].map((runId) => restore(runId).catch(() => undefined)));
    await Promise.all([...jobs.values()].map((job) => attend(job).catch(() => undefined)));
    for (const stepId of await nextSteps(client)) backlog.add(stepId);
    // 한 단계가 실패해도 뒤의 단계는 처리한다.
    const failures: unknown[] = [];
    for (const stepId of backlog) if (!stopping) await offer(stepId).catch((error: unknown) => failures.push(error));
    if (failures.length > 0) throw failures[0];
  }

  const loop = (async () => {
    while (!stopping) {
      pending = false;
      try {
        await round();
        failing = false;
      } catch (error) {
        const { message } = error as Error;
        if (!failing) log(`서버에서 할 일을 받지 못했습니다(${/^[A-Z_]+$/.test(message) ? message : 'LOCAL_FAILED'}). 계속 다시 시도합니다.`);
        failing = true;
      }
      if (pending || stopping) continue;
      const active = lives.size > 0 || [...jobs.values()].some(({ reports }) => reports.length > 0);
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
      });
      clearTimeout(timer);
    }
  })();

  return {
    tick,
    recheck: () => {
      rechecks.clear();
      tick();
    },
    stop: async () => {
      stopping = true;
      for (const { stop } of lives.values()) stop.abort();
      wake();
      await Promise.all([...lives.values()].map(({ done }) => done));
      await loop;
    },
  };
}
