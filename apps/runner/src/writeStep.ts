import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ERROR_CODES, type ErrorCode, type Evidence, type RequestOf } from '@iaser/contract';
import { clientPath, writeJson } from './accounts.ts';
import { runChecks, type CheckRun, type CheckSet } from './checks.ts';
import type { Connector, ConnectorResult, ConnectorRun } from './connector.ts';
import { runDir } from './runs.ts';
import { openScope } from './scope.ts';
import { readWorkspace } from './version.ts';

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

/** code가 없을 때만 통과다. summary 말고는 서버로 보내지 않는다. */
export interface WriteOutcome {
  code?: ErrorCode;
  summary?: WriteSummary;
  evidence?: Evidence;
  result?: ConnectorResult;
  /** 재현 명령과 필수 검사의 로그. */
  logs: CheckRun[];
}

const toCode = (error: unknown): ErrorCode => {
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
  const logs: CheckRun[] = [];
  /** 검사마다 새 범위를 열어 공급자가 임시 폴더에 남긴 것을 물려받지 않는다. */
  const check = async (set: CheckSet) => {
    const scope = await openScope(root, run.workspace, run.tools);
    try {
      const records = await runChecks({
        workspace: scope.workspace, base, checks: set, scope,
        env: { PATH: clientPath(env.PATH), HOME: scope.temp, TMPDIR: scope.temp, LANG: env.LANG },
      });
      logs.push(...records.checks);
      return records;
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
    if ((await readWorkspace(run.workspace, base)).version !== baseVersion) return { code: 'STALE_INPUT', logs };
    const reproduction = await check([first]);
    if (reproduction.version !== baseVersion) return { code: 'VERSION_CHANGED', logs };

    result = await connector.start({ ...run, mode: 'write' });
    // 확정된 실행 실패에는 필수 검사를 돌리지 않았다.
    if (result.stop.reason !== 'finished') return { code: result.stop.code ?? 'CHECK_MISSING', result, logs };

    const { version, checks: ran } = await check(required);
    const { version: now, changes } = await readWorkspace(run.workspace, base);
    if (now !== version) return { code: 'VERSION_CHANGED', result, logs };
    const changesRef = randomUUID();
    await writeJson(join(runDir(root, run.runId), 'changes.json'), { changesRef, version, changes });

    const passed = ran.filter(({ exitCode }) => exitCode === 0).length;
    const verified = passed === required.length;
    return {
      ...(!verified && { code: 'CHECK_FAILED' as const }),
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
