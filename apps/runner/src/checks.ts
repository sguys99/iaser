import { spawn } from 'node:child_process';
import { workspaceVersion } from './version.ts';

/** 프로젝트에 등록한 필수 검사. 셸을 거치지 않도록 인수 배열로 둔다. */
export type CheckSet = readonly (readonly [string, ...string[]])[];

export type CheckRun = {
  command: string;
  /** 신호로 끝난 검사는 null이며 통과가 아니다. */
  exitCode: number | null;
  version: string;
  /** Mac에만 두는 로그. */
  output: string;
};

// shortcut: 실행 시간 제한이 없어 멈춘 검사를 계속 기다린다. R03에서 작업 시간 한도를 정하면 넣는다.
function run([file, ...args]: CheckSet[number], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ exitCode: number | null; output: string }>((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (exitCode) => resolve({ exitCode, output: Buffer.concat(chunks).toString() }));
  });
}

/**
 * 등록된 필수 검사를 실행기가 직접 실행하고 종료 코드를 기록한다. 통과 판정은 부르는 쪽이 한다.
 * 검사하는 동안 작업 사본이 바뀌면 어느 버전의 결과인지 알 수 없으므로 VERSION_CHANGED로 던진다.
 */
export async function runChecks(options: {
  workspace: string;
  base: string;
  checks: CheckSet;
  /** 부르는 쪽이 허용한 환경 변수만 전달한다. */
  env: NodeJS.ProcessEnv;
}): Promise<{ version: string; checks: CheckRun[] }> {
  const { workspace, base, checks, env } = options;
  if (checks.length === 0) throw new Error('CHECK_MISSING');
  const version = await workspaceVersion(workspace, base);
  const records: CheckRun[] = [];
  for (const check of checks) {
    const result = await run(check, workspace, env);
    if ((await workspaceVersion(workspace, base)) !== version) throw new Error('VERSION_CHANGED');
    records.push({ command: check.join(' '), version, ...result });
  }
  return { version, checks: records };
}
