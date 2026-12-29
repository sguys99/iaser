import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ERROR_CODES, type ErrorCode, type Evidence, type RequestOf } from '@iaser/contract';
import { clientPath, privateDir, writeJson } from './accounts.ts';
import { runChecks, type CheckRun, type CheckSet } from './checks.ts';
import type { Connector, ConnectorResult, ConnectorRun } from './connector.ts';
import { runDir } from './runs.ts';
import { openScope } from './scope.ts';
import { readWorkspace, touchedSince } from './version.ts';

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
}

/** 규격의 오류 코드가 아니면 그대로 던진다. */
export const toCode = (error: unknown): ErrorCode => {
  const message = error instanceof Error ? error.message : '';
  const code = ERROR_CODES.find((known) => known === message);
  if (!code) throw error;
  return code;
};

/**
 * 쓰기 단계 하나를 끝까지 돌린다. 버전 대조 → 오류 재현 → 공급자 실행 → 종료 확인 → 필수 검사 → 판정.
 * 통과 여부는 실행기가 직접 돌린 검사로만 정하고 모델의 응답은 보지 않는다. 규격에 없는 오류는 그대로 던진다.
 */
export async function runWriteStep(root: string, connector: Connector, step: WriteStep, env = process.env): Promise<WriteOutcome> {
  const { base, baseVersion, checks, checkSetRef, ...run } = step;
  // 링크로 받았으면 처음 가리킨 폴더만 쓴다. 도중에 링크를 바꿔도 다른 폴더를 검사하지 않는다.
  run.workspace = await realpath(run.workspace);
  const logs: CheckRun[] = [];
  /** 실행기가 도중에 죽어도 남도록 하나가 끝날 때마다 적는다. */
  const onCheck = async (done: CheckRun) => {
    logs.push(done);
    await writeJson(join(await privateDir(join(root, 'checks')), `${basename(runDir(root, run.runId))}.json`), logs);
  };
  /** 검사마다 새 범위를 열어 공급자가 임시 폴더에 남긴 것을 물려받지 않는다. */
  const check = async (set: CheckSet) => {
    const scope = await openScope(root, run.workspace, run.tools);
    try {
      return await runChecks({
        workspace: scope.workspace, base, checks: set, scope, onCheck,
        env: { PATH: clientPath(env.PATH), HOME: scope.temp, TMPDIR: scope.temp, LANG: env.LANG },
      });
    } finally {
      await scope.remove();
    }
  };
  // 신호로 끝난 검사는 종료 코드가 없다. 규격은 정수를 요구하므로 통과가 아닌 값으로 적는다.
  const record = ({ command, exitCode, version }: CheckRun) => ({ command, exitCode: exitCode ?? -1, version });

  let result: ConnectorResult | undefined;
  try {
    const required = [...new Map(checks.map((item) => [JSON.stringify(item), item])).values()];
    const [first] = required;
    if (!first) return { code: 'CHECK_MISSING', logs };
    const before = await readWorkspace(run.workspace, base);
    if (before.version !== baseVersion) return { code: 'STALE_INPUT', logs };
    // 검사가 도는 사본에 바깥과 이어진 파일이 있으면 격리 안에서도 바깥이 바뀐다.
    await touchedSince(run.workspace, before.ignored, Infinity);
    const reproduction = await check([first]);
    if (reproduction.version !== baseVersion) return { code: 'VERSION_CHANGED', logs };

    const since = Date.now();
    result = await connector.start({ ...run, mode: 'write' });
    if (result.stop.reason === 'cancelled') return { code: 'CANCELLED', result, logs };
    if (result.stop.reason === 'failed') return { code: result.stop.code ?? 'PROVIDER_FAILED', result, logs };
    const after = await readWorkspace(run.workspace, base);
    await touchedSince(run.workspace, [...new Set([...before.ignored, ...after.ignored])], since);

    const { version, checks: ran } = await check(required);
    const { version: now, changes, ignored: last } = await readWorkspace(run.workspace, base);
    if (now !== version) return { code: 'VERSION_CHANGED', result, logs };
    // 검사가 바꾼 의존성도 넣는다.
    const ignored = await touchedSince(run.workspace, [...new Set([...before.ignored, ...after.ignored, ...last])], since);
    const changesRef = randomUUID();
    await writeJson(join(runDir(root, run.runId), 'changes.json'), { changesRef, version, changes, ignored });

    const passed = ran.filter(({ exitCode }) => exitCode === 0).length;
    const allPassed = passed === required.length;
    const verified = allPassed && version !== baseVersion;
    return {
      // 바꾼 것이 없으면 처음부터 통과하던 검사일 뿐이다. 수정한 결과로 인정하지 않는다.
      ...(!verified && { code: allPassed ? 'PROVIDER_FAILED' as const : 'CHECK_FAILED' as const }),
      summary: { verified, changedFiles: changes.length, required: required.length, passed, failed: required.length - passed, merge: 'held' },
      evidence: {
        runId: run.runId, sessionRef: result.sessionRef, changesRef, baseVersion,
        reproduction: record(reproduction.checks[0]!), checkSetRef, version, checks: ran.map(record) as Evidence['checks'],
      },
      result, logs,
    };
  } catch (error) {
    return { code: toCode(error), result, logs };
  }
}
