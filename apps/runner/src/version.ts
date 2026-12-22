import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, readlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function fingerprint(path: string): Promise<[mode: string, hash: string]> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) {
    return ['120000', sha256(await readlink(path, { encoding: 'buffer' }))];
  }
  if (stat.isFile()) return [stat.mode & 0o100 ? '100755' : '100644', sha256(await readFile(path))];
  throw new Error('파일이나 링크가 아닌 변경은 버전으로 식별할 수 없다(하위 저장소 등).');
}

/**
 * 작업 사본의 버전(커넥터 계약 3.4절). 기준 커밋과 같으면 커밋 해시, 다르면 `h:`와 SHA-256.
 * 직렬화: `기준 커밋\0` 뒤에 경로의 UTF-8 바이트순으로 `경로\0종류\0모드\0내용 SHA-256\0`.
 * 종류는 A·M·D이고 삭제의 모드는 000000, 내용 해시는 빈 문자열이다.
 */
export async function workspaceVersion(workspace: string, base: string): Promise<string> {
  const temp = await mkdtemp(join(tmpdir(), 'iaser-index-'));
  try {
    const git = async (...args: string[]) => {
      // 저장소·사용자 설정이 변경을 숨기거나 프로그램을 실행하지 못하게 한다.
      const fixed = ['core.fileMode=true', 'core.autocrlf=false', 'core.fsmonitor=false'];
      const { stdout } = await exec('git', [...fixed.flatMap((c) => ['-c', c]), ...args], {
        cwd: workspace,
        maxBuffer: Infinity,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          // 스테이징 여부와 assume-unchanged 표시에 좌우되지 않게 기준 커밋만 담은 새 색인을 쓴다.
          GIT_INDEX_FILE: join(temp, 'index'),
        },
      });
      return stdout;
    };
    const commit = (await git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`)).trim();
    const root = (await git('rev-parse', '--show-toplevel')).replace(/\n$/, '');
    await git('read-tree', commit);
    const diff = await git('-C', root, 'diff', '--no-ext-diff', '--no-renames', '--name-status', '-z');
    // .git/info/exclude로 숨긴 파일도 드러나도록 저장소의 .gitignore만 따른다.
    const added = await git('-C', root, 'ls-files', '-z', '--others', '--exclude-per-directory=.gitignore');

    const changes: { path: string; kind: 'A' | 'M' | 'D' }[] = [];
    const fields = diff.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      changes.push({ path: fields[i + 1]!, kind: fields[i] === 'D' ? 'D' : 'M' });
    }
    for (const path of added.split('\0').filter(Boolean)) changes.push({ path, kind: 'A' });
    if (changes.length === 0) return commit;
    changes.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

    const hash = createHash('sha256').update(`${commit}\0`);
    for (const { path, kind } of changes) {
      const [mode, content] = kind === 'D' ? ['000000', ''] : await fingerprint(join(root, path));
      hash.update([path, kind, mode, content, ''].join('\0'));
    }
    return `h:${hash.digest('hex')}`;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
