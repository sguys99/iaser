import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Mode, Provider } from '@iaser/contract';
import { checkAccount, isReleased, loginError, openAccount, privateDir, UUID, writeJson, type Client } from './accounts.ts';
import type { Connector, ConnectorResult, ConnectorRun } from './connector.ts';
import { withGuide } from './guide.ts';
import { MARKER, watchProcesses } from './processes.ts';
import { clientPrefix, openReviewScope, openScope, type Scope } from './scope.ts';

// 이 Mac의 실행 기록. 시도마다 폴더 하나를 쓴다.
//
//   runs/<시도 ID>/call.json     전송 직전에 한 번만 만든다. 계정·공급자·시도와 실제 세션의 대응표다
//                  result.json   끝난 것을 확인한 결과. 없으면 결과를 모르는 것이다
//                  changes.json  검사를 마친 버전의 변경 목록
//                  review.json   읽기 전용 단계에서 실행기가 확인한 사실과 모델의 검토 의견
//   checks/<시도 ID>.json        재현 명령과 필수 검사의 로그. 하나가 끝날 때마다 다시 쓴다. 비밀값이 섞일 수 있어 Mac에만 둔다
//
// 지시문은 적지 않는다. runs에 폴더가 있으면 이미 보냈을 수 있으므로 다시 보내지 않는다.

interface Call { runId: string; accountId: string; provider: Provider; sessionRef: string; sessionId: string }

export const runDir = (root: string, runId: string) => {
  if (!UUID.test(runId)) throw new Error('ACCESS_DENIED');
  return join(root, 'runs', runId);
};

/** 폴더를 처음 만든 한 프로세스만 통과한다. 전원이 꺼져도 남도록 디스크까지 내린 뒤 돌려준다. */
async function recordCall(root: string, call: Call): Promise<void> {
  const runs = await privateDir(join(root, 'runs'));
  const dir = runDir(root, call.runId);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'EEXIST' ? new Error('RESULT_UNKNOWN') : error;
  });
  const file = await open(join(dir, 'call.json'), 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(call));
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
  /** 지시를 보내기 바로 전에 한 번 부른다. 던지면 보내지 않는다. */
  record: (sessionId: string) => Promise<void>;
}

/**
 * 두 커넥터가 같이 쓰는 실행 순서. 로그인 주체 대조 → 범위 확인 → 공급자 준비 → 영속 기록 → 전송 → 종료 확인.
 * 기록하기 전의 실패는 규격의 오류 코드로 던지며 같은 시도로 다시 부를 수 있다. 기록한 뒤에는 결과로만 돌려준다.
 */
export function localConnector(
  root: string, provider: Provider, env: NodeJS.ProcessEnv, drive: (run: Drive) => Promise<Omit<ConnectorResult, 'sessionRef'>>,
): Connector {
  const running = new Map<string, AbortController>();
  /** 시작하기 전에 취소한 시도. 시도 ID는 다시 쓰지 않으므로 지우지 않는다. */
  const refused = new Set<string>();

  async function start({ runId, accountId, mode, instruction, workspace, tools }: ConnectorRun): Promise<ConnectorResult> {
    runDir(root, runId);
    if (running.has(runId)) throw new Error('RESULT_UNKNOWN');
    if (refused.has(runId)) throw new Error('NOT_SENT');
    const cancel = new AbortController();
    running.set(runId, cancel);
    let scope: Scope | undefined;
    try {
      scope = mode === 'write' ? await openScope(root, workspace, tools) : await openReviewScope(root, tools);
      const prompt = mode === 'write' ? await withGuide(scope.workspace, provider, instruction) : instruction;
      const sessionRef = randomUUID();
      const processes = await watchProcesses(sessionRef, [scope.workspace, scope.temp]);
      const client = await openAccount(root, accountId, env).catch((cause: Error) => {
        // 계정 폴더가 링크로 바뀌었거나 등록부가 깨졌다. 규격에는 확인할 수 없는 계정이다.
        throw /^(FOLDER_NOT_PRIVATE|ACCOUNT_NOT_FOUND)$/.test(cause.message) ? new Error('ACCOUNT_MISMATCH', { cause }) : cause;
      });
      if (client.account.provider !== provider) throw new Error('ACCESS_DENIED');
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
              cwd, env: { ...client.env, ...extra, [MARKER]: sessionRef }, stdio: ['pipe', 'pipe', 'ignore'], detached: true,
            });
          },
          record: async (sessionId) => {
            if (await isReleased(root, accountId)) throw new Error('ACCESS_DENIED');
            if (cancel.signal.aborted) throw new Error('NOT_SENT');
            await recordCall(root, { runId, accountId, provider, sessionRef, sessionId });
            recorded = true;
          },
        }) };
      } catch (error) {
        result = undefined;
        failure = error;
      }
      const stopped = await processes.stop().catch(() => false);
      if (!recorded) throw failure ?? new Error('NOT_SENT');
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
      if (!result && stopped && cancel.signal.aborted) {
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
      await writeJson(join(runDir(root, runId), 'result.json'), result);
      return result;
    } finally {
      running.delete(runId);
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
