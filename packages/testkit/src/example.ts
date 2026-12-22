import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CheckSet } from '@iaser/runner';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../../', import.meta.url));

/** 예제 저장소의 필수 검사. 첫 번째가 오류 재현 명령이다. */
export const EXAMPLE_CHECKS = [
  ['pnpm', 'test', 'reopen'],
  ['pnpm', 'run', 'typecheck'],
] as const satisfies CheckSet;

/** 사용자와 시스템의 Git 설정이 커밋 해시에 섞이지 않게 한다. */
const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'iaser',
  GIT_AUTHOR_EMAIL: 'iaser@example.com',
  GIT_AUTHOR_DATE: '2026-12-18T14:00:00+09:00',
  GIT_COMMITTER_NAME: 'iaser',
  GIT_COMMITTER_EMAIL: 'iaser@example.com',
  GIT_COMMITTER_DATE: '2026-12-18T14:00:00+09:00',
};

const git = async (cwd: string, ...args: string[]) =>
  (await exec('git', args, { cwd, env: gitEnv })).stdout.trim();

/** 예제를 임시 폴더에 복사하고 어느 기기에서나 해시가 같은 기준 커밋을 만든다. */
export async function copyExample() {
  const workspace = await mkdtemp(join(tmpdir(), 'iaser-example-'));
  await cp(join(repo, 'examples/duplicate-message'), workspace, {
    recursive: true,
    filter: (source) => !['node_modules', '.DS_Store'].includes(basename(source)),
  });
  await git(workspace, 'init', '--quiet', '--initial-branch=main', '--object-format=sha1');
  await git(workspace, 'add', '--all');
  await git(workspace, 'commit', '--quiet', '--message=예제 기준 상태');
  // 타입 검사용 의존성은 이 저장소에 설치된 것을 연결한다. 설치도 네트워크도 필요 없다.
  await symlink(join(repo, 'node_modules'), join(workspace, 'node_modules'));
  return {
    workspace,
    base: await git(workspace, 'rev-parse', 'HEAD'),
    remove: () => rm(workspace, { recursive: true, force: true }),
  };
}

/** 시험용 정답 수정. 예제 저장소에는 넣지 않는다. */
export async function applyExampleFix(workspace: string): Promise<void> {
  await git(workspace, 'apply', join(repo, 'packages/testkit/fixtures/duplicate-message.patch'));
}
