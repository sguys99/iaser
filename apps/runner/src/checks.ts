import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { privateDir, readJson, writeJson } from './accounts.ts';
import { MARKER, watchProcesses } from './processes.ts';
import { sandboxPrefix, type Scope } from './scope.ts';
import { workspaceVersion } from './version.ts';

/** 프로젝트에 등록한 필수 검사. 셸을 거치지 않도록 인수 배열로 둔다. */
export type CheckSet = readonly (readonly [string, ...string[]])[];

const isCheckSet = (value: unknown): value is CheckSet => Array.isArray(value) && value.length > 0
  && value.every((check) => Array.isArray(check) && check.length > 0 && check.every((word) => typeof word === 'string') && check[0] !== '');

/**
 * 필수 검사 목록을 이 Mac의 check-sets.json에 등록하고 checkSetRef를 돌려준다. 참조는 내용의 해시라 등록한 목록은 바뀌지 않는다.
 * 서버에는 참조만 간다. 형식이 다르면 CHECKS_INVALID로 던진다.
 */
export async function addCheckSet(root: string, value: unknown): Promise<string> {
  if (!isCheckSet(value)) throw new Error('CHECKS_INVALID');
  const ref = `c:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
  await privateDir(root);
  await writeJson(join(root, 'check-sets.json'), { ...await checkSets(root), [ref]: value });
  return ref;
}

/** 등록한 목록 전부. 깨졌으면 덮어쓰지 않게 던진다. */
export async function checkSets(root: string): Promise<Record<string, unknown>> {
  const sets = await readJson(join(root, 'check-sets.json'));
  if (sets === null) throw new Error('FILE_BROKEN');
  return sets ?? {};
}

/** 등록하지 않은 참조면 CHECK_MISSING으로 던진다. 기본 목록은 없다. */
export async function findCheckSet(root: string, ref: string): Promise<CheckSet> {
  const sets = await checkSets(root).catch(() => ({}) as Record<string, unknown>);
  const found = Object.hasOwn(sets, ref) ? sets[ref] : undefined;
  if (!isCheckSet(found)) throw new Error('CHECK_MISSING');
  return found;
}

export type CheckRun = {
  command: string;
  /** 신호로 끝난 검사는 null이며 통과가 아니다. */
  exitCode: number | null;
  version: string;
  /** Mac에만 두는 로그. */
  output: string;
};

/** 검사 도중에 취소돼 남은 프로세스까지 끝냈다. */
export const CANCELLED = 'CANCELLED';

// shortcut: 실행 시간 제한이 없어 멈춘 검사를 계속 기다린다. R03에서 작업 시간 한도를 정하면 넣는다.
async function run(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv, scope: Scope | null, signal?: AbortSignal) {
  const mark = randomUUID();
  const dirs = scope ? [scope.workspace, scope.temp] : [];
  const processes = await watchProcesses(mark, dirs);
  return new Promise<{ exitCode: number | null; output: string }>((resolve, reject) => {
    const [file, ...args] = command;
    const child = spawn(file!, args, { cwd, env: { ...env, [MARKER]: scope ? `${mark}.${scope.owner}` : mark }, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stopped: Promise<boolean> | undefined;
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    const cancel = () => {
      stopped ??= processes.stop().catch(() => false);
      stopped.then((all) => reject(new Error(all ? CANCELLED : 'RESULT_UNKNOWN')), reject);
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel);
    // 뒤에 남은 자식이 출력을 쥐고 있으면 close가 오지 않는다.
    child.on('exit', () => {
      signal?.removeEventListener('abort', cancel);
      stopped ??= processes.stop().catch(() => false);
      stopped.then((all) => {
        if (!all) reject(new Error('RESULT_UNKNOWN'));
      }, reject);
    });
    child.on('close', (exitCode) => {
      stopped?.then((all) => {
        if (all) resolve({ exitCode, output: Buffer.concat(chunks).toString() });
      }, reject);
    });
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
  /** 검사를 가둘 범위. 모델이 고친 코드를 돌릴 때는 반드시 준다. null은 이 저장소의 예제처럼 믿는 코드에만 쓴다. */
  scope: Scope | null;
  /** 검사 하나가 끝날 때마다 부른다. */
  onCheck?: (check: CheckRun) => Promise<void>;
  /** 중단되면 돌던 검사를 끝내고 CANCELLED로 던진다. */
  signal?: AbortSignal;
}): Promise<{ version: string; checks: CheckRun[] }> {
  const { workspace, base, checks, env, scope, onCheck, signal } = options;
  if (checks.length === 0) throw new Error('CHECK_MISSING');
  const prefix = scope ? await sandboxPrefix(scope) : [];
  const version = await workspaceVersion(workspace, base);
  const records: CheckRun[] = [];
  for (const check of checks) {
    if (signal?.aborted) throw new Error(CANCELLED);
    const result = await run([...prefix, ...check], workspace, env, scope, signal);
    if ((await workspaceVersion(workspace, base)) !== version) throw new Error('VERSION_CHANGED');
    const record = { command: check.join(' '), version, ...result };
    records.push(record);
    await onCheck?.(record);
  }
  return { version, checks: records };
}
