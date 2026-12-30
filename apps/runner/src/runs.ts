import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Cost, Mode, Provider } from '@iaser/contract';
import { checkAccount, exists, holdAccount, isReleased, loginError, openAccount, privateDir, UUID, writeJson, type Client } from './accounts.ts';
import type { Connector, ConnectorResult, ConnectorRun } from './connector.ts';
import { withGuide } from './guide.ts';
import { MARKER, orphans, watchProcesses } from './processes.ts';
import { clientPrefix, openReviewScope, openScope, type Scope } from './scope.ts';

// 이 Mac의 실행 기록. 시도마다 폴더 하나를 쓴다.
//
//   runs/<시도 ID>/call.json     전송 직전에 한 번만 만든다. 계정·공급자·시도와 실제 세션의 대응표다
//                  discarded.json  보내지 않기로 한 기록. call.json 대신 만들며, 있으면 앞으로도 보내지 못한다
//                  result.json   끝난 것을 확인한 결과. 없으면 결과를 모르는 것이다
//                  verify.json   공급자가 끝난 뒤 검사를 시작할 때의 버전. 검사 중에 죽으면 이것으로 이어 간다
//                  changes.json  검사를 마친 버전의 변경 목록과 그 사본, 검사 목록
//                  review.json   읽기 전용 단계에서 실행기가 확인한 사실과 모델의 검토 의견
//                  job.json      공급자가 시작했을 때의 jobs 사본. jobs의 파일이 깨지거나 사라지면 이것으로 이어 간다
//                  ended         서버에서 끝난 것을 확인한 표시. 없는데 jobs에도 없으면 실행기를 띄울 때 서버에 묻는다
//   checks/<시도 ID>.json        재현 명령과 필수 검사의 로그. 하나가 끝날 때마다 다시 쓴다. 비밀값이 섞일 수 있어 Mac에만 둔다
//   jobs/<시도 ID>.json          서버에서 끝나지 않은 시도와 아직 받지 않은 보고(loop.ts)
//
// 지시문은 적지 않는다. runs에 폴더가 있으면 이미 보냈을 수 있으므로 다시 보내지 않는다.

/** 해제한 계정의 sessionId는 지운다. */
interface Call { runId: string; accountId: string; provider: Provider; sessionRef: string; sessionId?: string }

export const runDir = (root: string, runId: string) => {
  if (!UUID.test(runId)) throw new Error('ACCESS_DENIED');
  return join(root, 'runs', runId);
};

/** 폴더를 처음 만든 한 프로세스만 통과한다. 전원이 꺼져도 남도록 디스크까지 내린 뒤 돌려준다. */
async function recordOnce(root: string, runId: string, name: 'call.json' | 'discarded.json', value: object): Promise<void> {
  const runs = await privateDir(join(root, 'runs'));
  const dir = runDir(root, runId);
  await mkdir(dir, { mode: 0o700 }).catch((cause: NodeJS.ErrnoException) => {
    throw cause.code === 'EEXIST' ? new Error('RESULT_UNKNOWN') : new Error('NOT_SENT', { cause });
  });
  try {
    const file = await open(join(dir, name), 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    for (const path of [dir, runs]) {
      const folder = await open(path);
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  } catch (cause) {
    // 디스크가 가득 찼을 때 등. 아직 보내지 않았으므로 반쪽 기록을 지운다.
    await rm(dir, { recursive: true, force: true });
    throw new Error('NOT_SENT', { cause });
  }
}

/**
 * 호출을 허용받았지만 보내지 않은 시도를 버린다. 참이면 보낸 적이 없고 앞으로도 보내지 못하므로 서버에 NOT_SENT를 보고해도 된다.
 * 거짓이면 이미 보냈을 수 있다. 전송 기록과 같은 폴더를 다투므로 둘 가운데 하나만 된다.
 */
export async function discardRun(root: string, runId: string): Promise<boolean> {
  try {
    await recordOnce(root, runId, 'discarded.json', { runId });
    return true;
  } catch (error) {
    if ((error as Error).message !== 'RESULT_UNKNOWN') throw error;
    return (await readRecord(join(runDir(root, runId), 'discarded.json'))) !== undefined;
  }
}

/** 해제한 계정의 실행을 끝내고 세션 대응표에서 실제 세션 ID를 지운다. 폴더는 다시 보내지 않는 근거라 남긴다. 모두 끝냈으면 참이다. */
export async function stopAccountRuns(root: string, accountId: string): Promise<boolean> {
  const names = await readdir(join(root, 'runs')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let stopped = true;
  for (const name of names.filter((each) => UUID.test(each))) {
    const file = join(root, 'runs', name, 'call.json');
    const call = await readRecord<Call>(file);
    if (call?.accountId !== accountId || call.sessionId === undefined) continue;
    if (await (await watchProcesses(call.sessionRef, [])).stop().catch(() => false)) await writeJson(file, { ...call, sessionId: undefined });
    else stopped = false;
  }
  return stopped;
}

/**
 * 결과를 받지 못하고 중단된 시도의 끝을 이 Mac의 기록으로 정한다. 공급자를 다시 부르지 않는다. 남은 공급자 프로세스를 먼저 끝낸다.
 * NOT_SENT면 보낸 적이 없고 앞으로도 보내지 못한다. RESULT_UNKNOWN이면 보냈을 수 있지만 끝을 모른다. dirs에서 부모를 잃고 도는
 * 프로세스가 있으면 우리 것인지 알 수 없어 끝내지 않고 RESULT_UNKNOWN으로 답한다.
 */
export async function recoverRun(root: string, connector: Connector, runId: string, dirs: readonly string[] = []): Promise<ConnectorResult | 'NOT_SENT' | 'RESULT_UNKNOWN'> {
  if ((await connector.lookup(runId)) === 'running') return 'RESULT_UNKNOWN';
  const call = await readRecord<Call>(join(runDir(root, runId), 'call.json'));
  if (!call?.sessionRef) return (await discardRun(root, runId)) ? 'NOT_SENT' : 'RESULT_UNKNOWN';
  const quiet = await watchProcesses(call.sessionRef, []).then(({ stop }) => stop()).catch(() => false)
    && (await orphans(dirs).catch(() => undefined))?.length === 0;
  const result = await connector.lookup(runId);
  return !quiet || typeof result === 'string' ? 'RESULT_UNKNOWN' : result;
}

/** 없거나 잘린 기록은 undefined. */
export const readRecord = async <T>(path: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }
};

export interface Drive {
  mode: Mode;
  client: Client;
  scope: Scope;
  /** 공급자에게 보낼 글 전부. 쓰기 단계에서는 저장소의 지침 문서를 앞에 붙였다. */
  instruction: string;
  /** 취소를 요청받으면 중단된다. */
  cancelled: AbortSignal;
  /** 공급자 클라이언트를 띄운다. 끝낼 때 자식까지 찾을 수 있게 표식을 붙인다. */
  spawn: (file: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => ChildProcess;
  /** 지시를 보내기 바로 전에 예상 비용과 함께 한 번 부른다. 허용된 비용 조건을 돌려주며, 던지면 보내지 않는다. */
  record: (sessionId: string, cost: Cost) => Promise<Cost>;
  /** 공급자가 실제로 시작했을 때 부른다. */
  started: () => void;
}

/**
 * 두 커넥터가 같이 쓰는 실행 순서. 범위 확인 → 로그인 주체 대조 → 공급자 준비 → 허용(permit) → 영속 기록 → 전송 → 종료 확인.
 * 기록하기 전의 실패는 규격의 오류 코드로 던지며 같은 시도로 다시 부를 수 있다. 기록한 뒤에는 결과로만 돌려준다.
 */
export function localConnector(
  root: string, provider: Provider, env: NodeJS.ProcessEnv, drive: (run: Drive) => Promise<Omit<ConnectorResult, 'sessionRef'>>,
): Connector {
  const running = new Map<string, AbortController>();
  /** 시작하기 전에 취소한 시도. 시도 ID는 다시 쓰지 않으므로 지우지 않는다. */
  const refused = new Set<string>();

  async function start({ runId, accountId, mode, instruction, workspace, tools, signal, permit, onStart }: ConnectorRun): Promise<ConnectorResult> {
    const dir = runDir(root, runId);
    if (running.has(runId)) throw new Error('RESULT_UNKNOWN');
    if (refused.has(runId)) throw new Error('NOT_SENT');
    const cancel = new AbortController();
    running.set(runId, cancel);
    const abort = () => cancel.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort);
    let scope: Scope | undefined;
    let held: Awaited<ReturnType<typeof holdAccount>> | undefined;
    try {
      // 이미 보냈거나 버린 시도면 준비도 허용도 하지 않는다. 동시에 시작한 쪽은 recordOnce가 막는다.
      if (await exists(dir)) throw new Error('RESULT_UNKNOWN');
      scope = mode === 'write' ? await openScope(root, workspace, tools) : await openReviewScope(root, tools);
      const prompt = mode === 'write' ? await withGuide(scope.workspace, provider, instruction) : instruction;
      const sessionRef = randomUUID();
      const processes = await watchProcesses(sessionRef, [scope.workspace, scope.temp]);
      const client = await holdAccount(root, accountId, 'run').then((lock) => {
        held = lock;
        return openAccount(root, accountId, env);
      }).catch((cause: Error) => {
        // 계정 폴더가 링크로 바뀌었거나, 등록부가 깨졌거나, 다시 로그인하는 중이다. 규격에는 확인할 수 없는 계정이다.
        throw /^(FOLDER_NOT_PRIVATE|ACCOUNT_NOT_FOUND|ACCOUNT_BUSY)$/.test(cause.message) ? new Error('ACCOUNT_MISMATCH', { cause }) : cause;
      });
      if (client.account.provider !== provider) throw new Error('ACCESS_DENIED');
      const marker = `${sessionRef}.${scope.owner}`;
      const prefix = mode === 'write' ? [] : await clientPrefix(root, provider, client.home, scope);
      let recorded = false;
      let result: ConnectorResult | undefined;
      let failure: unknown;
      try {
        result = { sessionRef, ...await drive({
          mode, client, scope, instruction: prompt, cancelled: cancel.signal,
          spawn: (file, args, cwd, extra) => {
            const [program, ...rest] = [...prefix, file, ...args];
            return spawn(program!, rest, {
              cwd, env: { ...client.env, ...extra, [MARKER]: marker }, stdio: ['pipe', 'pipe', 'ignore'], detached: true,
            });
          },
          record: async (sessionId, cost) => {
            if (cancel.signal.aborted) throw new Error('NOT_SENT');
            const allowed = permit ? await permit(cost) : 'included';
            // 승인은 승인한 비용 조건에만 쓴다. 서버는 계정 설정을 더해 예상보다 넓게 볼 수 있고, 추가 비용의 승인은 모르는 비용을 포함한다.
            if (cost !== 'included' && allowed !== cost && allowed !== 'extra') throw new Error(cost === 'extra' ? 'EXTRA_COST' : 'COST_UNKNOWN');
            if (cancel.signal.aborted) throw new Error('NOT_SENT');
            if (await isReleased(root, accountId)) throw new Error('ACCESS_DENIED');
            await recordOnce(root, runId, 'call.json', { runId, accountId, provider, sessionRef, sessionId } satisfies Call);
            // 해제는 표시를 남긴 뒤 기록을 훑는다. 기록한 뒤에 다시 보면 둘 가운데 하나는 상대를 본다.
            if (await isReleased(root, accountId)) {
              await rm(runDir(root, runId), { recursive: true, force: true });
              throw new Error('ACCESS_DENIED');
            }
            recorded = true;
            return allowed;
          },
          started: () => {
            void Promise.resolve(sessionRef).then(onStart).catch(() => undefined);
          },
        }) };
      } catch (error) {
        result = undefined;
        failure = error;
      }
      const stopped = await processes.stop().catch(() => false);
      if (!recorded) {
        // 준비하다 클라이언트가 끝난 것이다. 보내지 않았으므로 결과를 모르는 것과 구분한다.
        if ((failure as Error | undefined)?.message === 'RESULT_UNKNOWN' && !(await exists(dir))) throw new Error('NOT_SENT', { cause: failure });
        throw failure ?? new Error('NOT_SENT');
      }
      if (result) {
        // 실행하는 사이에 로그인이 바뀌었으면 다른 계정이나 종량제로 썼을 수 있다. 확인하지 못한 것도 같다. 남은 프로세스가 확인한 뒤에
        // 바꾸지 못하게 모두 끝내고 본다.
        const { status } = await checkAccount(root, accountId, env).catch(() => ({ status: 'unconfirmed' as const }));
        if (status !== 'connected') {
          result = {
            ...result, cost: 'unknown',
            ...(result.stop.reason === 'finished' && { stop: { reason: 'failed', evidence: `login ${status}`, code: loginError(status) } }),
          };
        }
      }
      // 해제하면 실행기가 클라이언트를 스스로 끝낸다.
      if (!result && stopped && (cancel.signal.aborted || await isReleased(root, accountId).catch(() => false))) {
        result = { sessionRef, cost: 'unknown', output: '', stop: { reason: 'cancelled', evidence: 'client stopped' } };
      }
      if (!result || !stopped) {
        // 끝난 모습을 확인하지 못했다. 결과로 저장하지 않아 lookup은 unknown으로 답한다.
        return {
          sessionRef, cost: result?.cost ?? 'unknown', output: result?.output ?? '',
          stop: {
            reason: 'failed', evidence: stopped ? 'client exited without a result' : 'processes left',
            code: cancel.signal.aborted ? 'CANCEL_UNCONFIRMED' : 'RESULT_UNKNOWN',
          },
        };
      }
      // 디스크가 가득 차 적지 못해도 지금 확인한 결과는 맞다. 다시 띄운 실행기는 기록이 없어 결과를 모르는 것으로 본다.
      await writeJson(join(runDir(root, runId), 'result.json'), result).catch(() => undefined);
      return result;
    } finally {
      running.delete(runId);
      signal?.removeEventListener('abort', abort);
      held?.close();
      await scope?.remove();
    }
  }

  return {
    provider,
    start,
    lookup: async (runId) => {
      if (running.has(runId)) return 'running';
      const call = await readRecord<Call>(join(runDir(root, runId), 'call.json'));
      if (!call) return 'unknown';
      if (call.provider !== provider || await isReleased(root, call.accountId)) throw new Error('ACCESS_DENIED');
      const result = await readRecord<ConnectorResult>(join(runDir(root, runId), 'result.json'));
      return result && result.sessionRef === call.sessionRef ? result : 'unknown';
    },
    requestCancel: async (runId) => {
      refused.add(runId);
      running.get(runId)?.abort();
    },
  };
}

/** 클라이언트가 스스로 끝나지 않으면 차례로 더 센 신호를 보낸다. 자식은 watchProcesses가 끝낸다. */
export async function endClient(child: ChildProcess, signals: NodeJS.Signals[], waitMs = 5_000): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  for (const signal of signals) {
    child.kill(signal);
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([
      closed.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
    clearTimeout(timer);
    if (done) return;
  }
}
