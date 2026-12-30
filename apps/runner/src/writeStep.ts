import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ERROR_CODES, type ErrorCode, type Evidence, type RequestOf } from '@iaser/contract';
import { clientPath, privateDir, writeJson } from './accounts.ts';
import { CANCELLED, runChecks, type CheckRun, type CheckSet } from './checks.ts';
import type { Connector, ConnectorResult, ConnectorRun } from './connector.ts';
import { readRecord, recoverRun, runDir } from './runs.ts';
import { openScope } from './scope.ts';
import { readWorkspace, touchedSince, workspaceVersion } from './version.ts';

export type WriteSummary = Extract<RequestOf<'result'>['summary'], { changedFiles: number }>;

export interface WriteStep extends Omit<ConnectorRun, 'mode'> {
  /** 버전을 계산하는 기준 커밋. */
  base: string;
  /** 접수할 때의 작업 사본 버전. */
  baseVersion: string;
  /** 등록된 필수 검사. 첫 번째가 오류 재현 명령이다. */
  checks: CheckSet;
  checkSetRef: string;
}

/** code가 없을 때만 통과다. summary 말고는 서버로 보내지 않는다. CANCELLED는 중단을 확인했다는 뜻이고 error가 아니라 cancelResult로 보고한다. */
export interface WriteOutcome {
  code?: ErrorCode | 'CANCELLED';
  summary?: WriteSummary;
  evidence?: Evidence;
  result?: ConnectorResult;
  /** 재현 명령과 필수 검사의 로그. */
  logs: CheckRun[];
  /** 규격에 없어 코드로 옮긴 원래 오류. 경로가 섞일 수 있어 이 Mac 밖이나 실행기 로그에 그대로 내지 않는다. */
  cause?: unknown;
}

/** runs/<시도 ID>/verify.json. 공급자가 끝난 바로 뒤의 사본. */
interface Verify { version: string; ignored: string[]; since: number }

/**
 * 던져진 오류를 규격의 코드로 옮긴다. 규격에 없는 오류는 보내기 전이면 NOT_SENT다. 보낸 뒤에는 디스크가 가득 찼을 때처럼 이 Mac이 검사를
 * 마치거나 적지 못한 것이면 CHECK_MISSING, 하위 `.git`이나 FIFO처럼 모델이 버전으로 식별할 수 없는 사본을 만든 것이면 PROVIDER_FAILED다.
 */
export function toCode(error: unknown, sent: boolean): { code: ErrorCode | 'CANCELLED'; cause?: unknown } {
  const { message = '', code: raw } = (error ?? {}) as { message?: string; code?: unknown };
  // 보내기 전에 멈춘 것은 공급자의 중단을 확인한 것이 아니라 보내지 않은 것이다.
  if (message === CANCELLED) return { code: sent ? 'CANCELLED' : 'NOT_SENT' };
  const code = ERROR_CODES.find((known) => known === message);
  return code ? { code } : { code: !sent ? 'NOT_SENT' : raw !== undefined ? 'CHECK_MISSING' : 'PROVIDER_FAILED', cause: error };
}

/** 끝난 실행의 판정. 공급자가 완료했으면 undefined다. */
export const stopCode = ({ stop }: ConnectorResult): ErrorCode | 'CANCELLED' | undefined =>
  (stop.reason === 'cancelled' ? 'CANCELLED' : stop.reason === 'failed' ? stop.code ?? 'PROVIDER_FAILED' : undefined);

/** 서버에 결과를 내기 바로 전에 사본을 다시 대조한다. 쓰기는 evidence.version, 검토는 facts.baseVersion을 준다. 식별할 수 없게 바뀐 것도 바뀐 것이다. */
export const confirmVersion = async (workspace: string, base: string, version: string): Promise<'VERSION_CHANGED' | undefined> =>
  ((await workspaceVersion(workspace, base).catch(() => undefined)) === version ? undefined : 'VERSION_CHANGED');

/** 한 단계의 검사와 판정. logs는 하나가 끝날 때마다 채우고 적는다. */
function judge(root: string, workspace: string, { base, baseVersion, checks, checkSetRef, runId, tools, signal }: WriteStep, env: NodeJS.ProcessEnv, logs: CheckRun[]) {
  const required = [...new Map(checks.map((item) => [JSON.stringify(item), item])).values()];
  /** 실행기가 도중에 죽어도 남도록 하나가 끝날 때마다 적는다. */
  const onCheck = async (done: CheckRun) => {
    logs.push(done);
    await writeJson(join(await privateDir(join(root, 'checks')), `${basename(runDir(root, runId))}.json`), logs);
  };
  /** 검사마다 새 범위를 열어 공급자가 임시 폴더에 남긴 것을 물려받지 않는다. */
  const check = async (set: CheckSet) => {
    const scope = await openScope(root, workspace, tools);
    try {
      return await runChecks({
        workspace: scope.workspace, base, checks: set, scope, onCheck, signal,
        env: { PATH: clientPath(env.PATH), HOME: scope.temp, TMPDIR: scope.temp, LANG: env.LANG },
      });
    } finally {
      await scope.remove();
    }
  };
  // 신호로 끝난 검사는 종료 코드가 없다. 규격은 정수를 요구하므로 통과가 아닌 값으로 적는다.
  const record = ({ command, exitCode, version }: CheckRun) => ({ command, exitCode: exitCode ?? -1, version });

  /** 공급자가 끝낸 사본을 검사하고 판정한다. */
  const verify = async (result: ConnectorResult, reproduction: CheckRun, before: Verify): Promise<WriteOutcome> => {
    const { version, checks: ran } = await check(required);
    const { version: now, changes, ignored: last } = await readWorkspace(workspace, base);
    // 공급자가 끝난 뒤에 다른 것이 고친 사본은 이 실행의 결과가 아니다.
    if (now !== version || version !== before.version) return { code: 'VERSION_CHANGED', result, logs };
    // 검사가 바꾼 의존성도 넣는다.
    const ignored = await touchedSince(workspace, [...new Set([...before.ignored, ...last])], before.since);
    const changesRef = randomUUID();
    await writeJson(join(runDir(root, runId), 'changes.json'), { changesRef, workspace, checkSetRef, version, changes, ignored });

    const passed = ran.filter(({ exitCode }) => exitCode === 0).length;
    const allPassed = passed === required.length;
    const verified = allPassed && version !== baseVersion;
    return {
      // 바꾼 것이 없으면 처음부터 통과하던 검사일 뿐이다. 수정한 결과로 인정하지 않는다.
      ...(!verified && { code: allPassed ? 'PROVIDER_FAILED' as const : 'CHECK_FAILED' as const }),
      summary: { verified, changedFiles: changes.length, required: required.length, passed, failed: required.length - passed, merge: 'held' },
      evidence: {
        runId, sessionRef: result.sessionRef, changesRef, baseVersion,
        reproduction: record(reproduction), checkSetRef, version, checks: ran.map(record) as Evidence['checks'],
      },
      result, logs,
    };
  };
  return { required, check, verify };
}

/**
 * 쓰기 단계 하나를 끝까지 돌린다. 버전 대조 → 오류 재현 → 공급자 실행 → 종료 확인 → 필수 검사 → 판정.
 * 통과 여부는 실행기가 직접 돌린 검사로만 정하고 모델의 응답은 보지 않는다. 오래 걸리는 재현까지 마친 뒤에 step.permit을 부른다.
 */
export async function runWriteStep(root: string, connector: Connector, step: WriteStep, env = process.env): Promise<WriteOutcome> {
  const { runId, base, baseVersion } = step;
  const logs: CheckRun[] = [];
  let result: ConnectorResult | undefined;
  let called = false;
  try {
    // 링크로 받았으면 처음 가리킨 폴더만 쓴다. 도중에 링크를 바꿔도 다른 폴더를 검사하지 않는다.
    const workspace = await realpath(step.workspace);
    const { required, check, verify } = judge(root, workspace, step, env, logs);
    const [first] = required;
    if (!first) return { code: 'CHECK_MISSING', logs };
    const before = await readWorkspace(workspace, base);
    if (before.version !== baseVersion) return { code: 'STALE_INPUT', logs };
    // 검사가 도는 사본에 바깥과 이어진 파일이 있으면 격리 안에서도 바깥이 바뀐다.
    await touchedSince(workspace, before.ignored, Infinity);
    const reproduction = await check([first]);
    if (reproduction.version !== baseVersion) return { code: 'VERSION_CHANGED', logs };

    const since = Date.now();
    called = true;
    result = await connector.start({ ...step, workspace, mode: 'write' });
    const code = stopCode(result);
    if (code) return { code, result, logs };
    const after = await readWorkspace(workspace, base);
    const saved = { version: after.version, ignored: [...new Set([...before.ignored, ...after.ignored])], since };
    await touchedSince(workspace, saved.ignored, since);
    await writeJson(join(runDir(root, runId), 'verify.json'), saved);
    return await verify(result, reproduction.checks[0]!, saved);
  } catch (error) {
    const failed = toCode(error, result !== undefined);
    // 재현 명령의 끝을 확인하지 못한 것은 공급자의 결과를 모르는 것이 아니다.
    return { ...failed, ...(!called && failed.code === 'RESULT_UNKNOWN' && { code: 'NOT_SENT', cause: error }), result, logs };
  }
}

/**
 * 실행기가 도중에 죽은 쓰기 단계를 이 Mac의 기록으로 마친다. 공급자를 다시 부르지 않는다. 결과가 있으면 필수 검사를 처음부터 다시 돌려
 * 판정한다. 검사를 시작하기 전에 죽어 견줄 기록이 없으면 CHECK_MISSING으로 끝낸다. NOT_SENT와 RESULT_UNKNOWN은 recoverRun과 같다.
 */
export async function recoverWriteStep(root: string, connector: Connector, step: WriteStep, env = process.env): Promise<WriteOutcome> {
  const logs: CheckRun[] = [];
  let result: ConnectorResult | undefined;
  try {
    const workspace = await realpath(step.workspace);
    const found = await recoverRun(root, connector, step.runId, [workspace]);
    if (typeof found === 'string') return { code: found, logs };
    result = found;
    const code = stopCode(result);
    if (code) return { code, result, logs };
    const dir = runDir(root, step.runId);
    const saved = await readRecord<Verify>(join(dir, 'verify.json'));
    const recorded = await readRecord<CheckRun[]>(join(root, 'checks', `${basename(dir)}.json`));
    const reproduction = Array.isArray(recorded) ? recorded[0] : undefined;
    const { required, verify } = judge(root, workspace, step, env, logs);
    if (!saved || reproduction?.version !== step.baseVersion || required.length === 0) return { code: 'CHECK_MISSING', result, logs };
    logs.push(reproduction);
    return await verify(result, reproduction, saved);
  } catch (error) {
    // 결과를 찾기 전의 오류로는 보냈는지 알 수 없다.
    return { ...(result ? toCode(error, true) : { code: 'RESULT_UNKNOWN' as const, cause: error }), result, logs };
  }
}
