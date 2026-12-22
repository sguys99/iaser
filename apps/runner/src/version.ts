import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const stat = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });

/** 파일이나 링크의 모드와 실제 바이트. 없거나 폴더면 undefined. */
async function readEntry(path: string): Promise<{ mode: string; data: Buffer } | undefined> {
  const found = await stat(path);
  if (!found || found.isDirectory()) return undefined;
  if (found.isSymbolicLink()) {
    return { mode: '120000', data: await readlink(path, { encoding: 'buffer' }) };
  }
  if (!found.isFile()) throw new Error('파일이나 링크가 아닌 항목은 버전으로 식별할 수 없다.');
  return { mode: found.mode & 0o100 ? '100755' : '100644', data: await readFile(path) };
}

/** Git이 파일 내용에 붙이는 해시. 길이로 저장소의 해시 방식을 구분한다. */
const blobHash = (data: Buffer, like: string) =>
  createHash(like.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${data.length}\0`)
    .update(data)
    .digest('hex');

/**
 * 작업 사본의 버전(커넥터 계약 3.4절). 기준 커밋과 같으면 커밋 해시, 다르면 `h:`와 SHA-256.
 * 직렬화: `기준 커밋\0` 뒤에 경로의 UTF-8 바이트순으로 `경로\0종류\0모드\0내용 SHA-256\0`.
 * 종류는 A·M·D이고 삭제의 모드는 000000, 내용 해시는 빈 문자열이다.
 * 줄 끝 변환이나 필터 없이 파일의 바이트를 기준 커밋과 대조하고, 기준 커밋의 .gitignore만 따른다.
 * shortcut: 기준 커밋이 무시하는 파일과 `.git` 안의 내용은 보지 않으며, Git 객체 자체를 위조하면 알아채지 못한다. 신뢰하지
 * 않는 코드를 돌리는 C02·C03의 OS 격리에서 `.git` 쓰기를 막아야 한다.
 * shortcut: 부를 때마다 추적 파일을 모두 읽는다. 큰 저장소에서 검사 앞뒤가 느려지면 R03에서 캐시를 검토한다.
 */
export async function workspaceVersion(workspace: string, base: string): Promise<string> {
  const root = await realpath(workspace);
  const temp = await mkdtemp(join(tmpdir(), 'iaser-index-'));
  try {
    const run = async (env: NodeJS.ProcessEnv, ...args: string[]) => {
      const { stdout } = await exec('git', args, {
        cwd: root,
        encoding: 'buffer',
        maxBuffer: Infinity,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          // 다른 객체로 바꿔 보여 주는 설정과, 없는 객체를 받으려고 프로그램을 부르는 동작을 끈다.
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          ...env,
        },
      });
      // UTF-8이 아닌 경로는 다른 이름으로 바뀌어 변경을 놓치므로 오류로 멈춘다.
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
    };
    // 작업 저장소의 설정을 읽는 명령은 프로그램을 실행하지 않는 rev-parse뿐이다.
    const revParse = async (...args: string[]) =>
      (await run({}, 'rev-parse', ...args)).replace(/\n$/, '');
    if ((await realpath(await revParse('--show-toplevel'))) !== root) {
      throw new Error('작업 사본이 저장소의 최상위 폴더가 아니다.');
    }
    const commit = await revParse('--verify', '--end-of-options', `${base}^{commit}`);
    const objects = await revParse('--path-format=absolute', '--git-path', 'objects');

    // 훅·필터·fsmonitor가 실행되거나 변경을 숨기지 못하게 설정이 없는 임시 저장소에서 객체만 빌려 읽는다.
    const gitDir = join(temp, 'git');
    const format = commit.length === 40 ? 'sha1' : 'sha256';
    await run({}, 'init', '--quiet', '--bare', '--template=', `--object-format=${format}`, gitDir);
    const git = (...args: string[]) =>
      run(
        { GIT_DIR: gitDir, GIT_WORK_TREE: root, GIT_OBJECT_DIRECTORY: objects },
        ...['-c', 'core.ignoreCase=false', ...args],
      );
    const tracked = (await git('ls-tree', '-r', '-z', '--full-tree', commit))
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [, mode, type, hash, path] = /^(\d+) (\w+) (\w+)\t([^]+)$/.exec(line)!;
        return { mode: mode!, type: type!, hash: hash!, path: path! };
      });
    if (tracked.some(({ type }) => type !== 'blob')) {
      throw new Error('하위 저장소가 있으면 버전으로 식별할 수 없다.');
    }

    // Git은 폴더별 규칙 파일이 작업 폴더에 없고 색인에 skip-worktree로 있으면 색인의 내용을 읽는다.
    // 겹치지 않는 이름으로 넣어 작업 중 추가·변경된 .gitignore 대신 기준 커밋의 규칙을 쓰게 한다.
    const ruleName = `.gitignore-${randomUUID()}`;
    const rules = tracked
      .filter(({ mode, path }) => mode !== '120000' && /(^|\/)\.gitignore$/.test(path))
      .map(({ hash, path }) => ({ hash, path: join(dirname(path), ruleName) }));
    if (rules.length > 0) {
      const entries = rules.flatMap(({ hash, path }) => ['--cacheinfo', `100644,${hash},${path}`]);
      await git('update-index', '--add', ...entries);
      await git('update-index', '--skip-worktree', '--', ...rules.map(({ path }) => path));
    }
    const listed = await git('ls-files', '-z', '--others', `--exclude-per-directory=${ruleName}`);

    const realFolders = new Map([['.', true]]);
    /** 중간 폴더가 링크로 바뀌면 사본 밖의 파일을 읽게 되므로 실제 폴더만 인정한다. */
    const isRealFolder = async (path: string): Promise<boolean> => {
      const known = realFolders.get(path);
      if (known !== undefined) return known;
      const real =
        (await isRealFolder(dirname(path))) && !!(await stat(join(root, path)))?.isDirectory();
      realFolders.set(path, real);
      return real;
    };

    const changes: { path: string; fields: [kind: string, mode: string, content: string] }[] = [];
    for (const { path, mode, hash } of tracked) {
      const entry = (await isRealFolder(dirname(path))) && (await readEntry(join(root, path)));
      if (!entry) changes.push({ path, fields: ['D', '000000', ''] });
      else if (entry.mode !== mode || blobHash(entry.data, hash) !== hash) {
        changes.push({ path, fields: ['M', entry.mode, sha256(entry.data)] });
      }
    }
    const trackedPaths = new Set(tracked.map(({ path }) => path));
    for (const path of listed.split('\0')) {
      if (path === '' || trackedPaths.has(path)) continue;
      // Git은 하위 저장소의 내용을 펼치지 않고 폴더 이름만 알려 준다.
      const entry = path.endsWith('/') ? undefined : await readEntry(join(root, path));
      if (!entry) throw new Error('하위 저장소가 있으면 버전으로 식별할 수 없다.');
      changes.push({ path, fields: ['A', entry.mode, sha256(entry.data)] });
    }
    if (changes.length === 0) return commit;
    changes.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

    const hash = createHash('sha256').update(`${commit}\0`);
    for (const { path, fields } of changes) hash.update([path, ...fields, ''].join('\0'));
    return `h:${hash.digest('hex')}`;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
