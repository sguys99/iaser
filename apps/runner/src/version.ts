import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { clientPath } from './accounts.ts';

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
  // 사본 안에서 고쳐도 다른 이름이 가리키는 사본 밖의 파일까지 바뀐다. 경로로 가두는 격리는 이것을 막지 못한다.
  if (found.nlink > 1) throw new Error('ACCESS_DENIED');
  if (!found.isFile()) throw new Error('파일이나 링크가 아닌 항목은 버전으로 식별할 수 없다.');
  return { mode: found.mode & 0o100 ? '100755' : '100644', data: await readFile(path) };
}

/** UTF-8이 아닌 경로는 다른 이름으로 바뀌어 변경을 놓치므로 오류로 멈춘다. */
const decode = (data: Buffer) => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new Error('UTF-8이 아닌 이름이 있으면 버전으로 식별할 수 없다.');
  }
};

/**
 * macOS의 파일 시스템은 한글 자모를 합친 이름(NFC)과 푼 이름(NFD)을 같은 파일로 다루므로 합친 이름으로 맞춘다.
 * shortcut: 둘을 구분하는 네트워크·외장 디스크를 macOS에 연결하면 이름만 다른 두 파일을 하나로 본다. 그런 위치를 지원할 때 고친다.
 */
const canonical = (path: string) => (process.platform === 'darwin' ? path.normalize('NFC') : path);

/**
 * 무시되지 않은 파일과 링크의 경로. Git은 읽을 수 없는 폴더, 하위의 `.git`, FIFO를 알리지 않고 건너뛰므로
 * 직접 순회하고 식별할 수 없는 항목에서 멈춘다. 무시된 폴더에는 들어가지 않는다.
 */
async function listFiles(root: string, ignored: (entries: Entry[]) => Promise<Set<string>>) {
  const files: string[] = [];
  const hidden: string[] = [];
  let folders = [''];
  while (folders.length > 0) {
    const entries: Entry[] = [];
    for (const folder of folders) {
      const found = await readdir(join(root, folder), { withFileTypes: true, encoding: 'buffer' }).catch(
        (cause: unknown) => {
          throw new Error(`읽을 수 없는 폴더가 있으면 버전으로 식별할 수 없다: ${folder}`, { cause });
        },
      );
      for (const item of found) {
        const name = canonical(decode(item.name));
        if (name === '.git') {
          if (folder === '') continue;
          throw new Error(`하위 저장소(.git 항목)가 있으면 버전으로 식별할 수 없다: ${folder}`);
        }
        // 무시 판정용 임시 폴더에 같은 이름의 폴더가 생기면 Git이 기준 커밋의 규칙을 읽지 않는다.
        if (item.isDirectory() && name.toLowerCase() === '.gitignore') {
          throw new Error(`.gitignore가 폴더면 버전으로 식별할 수 없다: ${folder}`);
        }
        entries.push({ path: join(folder, name), isFolder: item.isDirectory() });
      }
    }
    const skipped = await ignored(entries);
    hidden.push(...skipped);
    const kept = entries.filter(({ path }) => !skipped.has(path));
    files.push(...kept.filter(({ isFolder }) => !isFolder).map(({ path }) => path));
    folders = kept.filter(({ isFolder }) => isFolder).map(({ path }) => path);
  }
  return { files, hidden };
}
type Entry = { path: string; isFolder: boolean };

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
 * shortcut: 기준 커밋이 무시하는 파일과 최상위 `.git` 안의 내용은 보지 않으며, Git 객체 자체를 위조하면 알아채지 못한다. 신뢰하지
 * 않는 코드를 돌릴 때는 scope.ts의 격리가 `.git` 쓰기를 막는다.
 * shortcut: 추적 중인 .gitignore가 든 무시된 폴더나 `*`가 든 이름은 Git이 무시로 답하지 않을 때가 있다. 버전에 더 넣거나 멈출 뿐 숨기지는 않는다.
 * shortcut: 부를 때마다 추적 파일을 모두 읽는다. 큰 저장소에서 검사 앞뒤가 느려지면 R03에서 캐시를 검토한다.
 */
export const workspaceVersion = async (workspace: string, base: string) => (await readWorkspace(workspace, base)).version;

/**
 * 버전에 들지 않는 항목 가운데 since(밀리초) 뒤에 바뀌거나 없어진 것. 의존성을 바꿔 검사를 통과시켜도 드러나게 한다.
 * 사본 밖과 이어진 하드 링크가 있으면 ACCESS_DENIED로 던진다. ctime은 파일을 고친 쪽이 되돌릴 수 없다. shortcut: 무시된 폴더를 모두 순회한다. 큰 저장소에서 느려지면 R03에서 검토한다.
 */
export async function touchedSince(root: string, paths: readonly string[], since: number): Promise<string[]> {
  const touched: string[] = [];
  const linked = new Map<number, number>();
  await visit(root, paths, since, touched, linked);
  // 이름을 모두 찾지 못한 하드 링크는 사본 밖과 이어져 있다. 패키지가 자기 파일끼리 이은 것은 괜찮다.
  if ([...linked.values()].some((left) => left > 0)) throw new Error('ACCESS_DENIED');
  return touched;
}

async function visit(root: string, paths: readonly string[], since: number, touched: string[], linked: Map<number, number>): Promise<void> {
  for (const path of paths) {
    const found = await stat(join(root, path));
    if (!found || found.ctimeMs >= since) touched.push(path);
    if (found?.isFile() && found.nlink > 1) linked.set(found.ino, (linked.get(found.ino) ?? found.nlink) - 1);
    if (found?.isDirectory()) await visit(root, (await readdir(join(root, path))).map((name) => join(path, name)), since, touched, linked);
  }
}

export type Change = { path: string; kind: 'A' | 'M' | 'D'; mode: string; sha256: string };
/** 기준 커밋에 있는 파일이나 링크. */
export type Committed = { mode: string; data: Buffer };

/**
 * 작업 사본의 버전과, 같은 때에 읽은 변경 목록. ignored는 버전에 들지 않는 최상단 항목이다.
 * onChange를 주면 해시를 계산한 바로 그 바이트를 넘긴다. 추가면 before가, 삭제면 after가 없다.
 * committed는 기준 커밋의 파일 가운데 wanted가 고른 것이다. 사본에서 바뀌었는지와 상관없다.
 */
export async function readWorkspace(
  workspace: string, base: string, onChange?: (path: string, before: Committed | undefined, after: Buffer | undefined) => void,
  wanted: (path: string) => boolean = () => false,
): Promise<{ version: string; changes: Change[]; ignored: string[]; committed: Map<string, Committed> }> {
  const root = await realpath(workspace);
  const temp = await mkdtemp(join(tmpdir(), 'iaser-index-'));
  try {
    const raw = async (cwd: string, env: NodeJS.ProcessEnv, args: string[], input = '') => {
      const running = exec('git', args, {
        cwd,
        encoding: 'buffer',
        maxBuffer: Infinity,
        env: {
          PATH: clientPath(process.env.PATH),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          // 다른 객체로 바꿔 보여 주는 설정과, 없는 객체를 받으려고 프로그램을 부르는 동작을 끈다.
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          ...env,
        },
      });
      // Git이 입력을 다 읽기 전에 실패하면 종료 코드로 알 수 있다.
      running.child.stdin!.on('error', () => {}).end(input);
      return (await running).stdout;
    };
    const run = async (...args: Parameters<typeof raw>) => decode(await raw(...args));
    // 작업 저장소의 설정을 읽는 명령은 프로그램을 실행하지 않는 rev-parse뿐이다.
    const revParse = async (...args: string[]) =>
      (await run(root, {}, ['rev-parse', ...args])).replace(/\n$/, '');
    if ((await realpath(await revParse('--show-toplevel'))) !== root) {
      throw new Error('작업 사본이 저장소의 최상위 폴더가 아니다.');
    }
    const commit = await revParse('--verify', '--end-of-options', `${base}^{commit}`);
    const objects = await revParse('--path-format=absolute', '--git-path', 'objects');

    // 훅·필터·fsmonitor가 실행되거나 변경을 숨기지 못하게 설정이 없는 임시 저장소에서 객체만 빌려 읽는다.
    const gitDir = join(temp, 'git');
    const format = commit.length === 40 ? 'sha1' : 'sha256';
    await run(temp, {}, ['init', '--quiet', '--bare', '--template=', `--object-format=${format}`, gitDir]);
    const tree = join(temp, 'tree');
    await mkdir(tree);
    const objectEnv = { GIT_DIR: gitDir, GIT_WORK_TREE: tree, GIT_OBJECT_DIRECTORY: objects };
    const git = (args: string[], input?: string) =>
      run(
        tree,
        objectEnv,
        // 기기와 관계없이 규칙의 대소문자를 구분한다.
        ['-c', 'core.ignoreCase=false', ...args],
        input,
      );
    const tracked = (await git(['ls-tree', '-r', '-z', '--full-tree', commit]))
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [, mode, type, hash, path] = /^(\d+) (\w+) (\w+)\t([^]+)$/.exec(line)!;
        return { mode: mode!, type: type!, hash: hash!, path: path! };
      });
    if (tracked.some(({ type }) => type !== 'blob')) {
      throw new Error('하위 저장소(하위 모듈)가 든 저장소는 아직 지원하지 않는다. 버전으로 식별할 수 없다.');
    }

    // Git은 .gitignore가 작업 폴더에 없고 색인에 skip-worktree로 있으면 색인의 내용을 읽는다.
    // 빈 작업 폴더를 쓰므로 작업 중 추가·변경된 .gitignore 대신 기준 커밋의 규칙만 적용된다.
    const rules = tracked.filter(
      ({ mode, path }) => mode !== '120000' && /(^|\/)\.gitignore$/.test(path),
    );
    const index = rules.map(({ hash, path }) => `100644 ${hash}\t${canonical(path)}\0`).join('');
    await git(['update-index', '-z', '--index-info'], index);
    const rulePaths = rules.map(({ path }) => `${canonical(path)}\0`).join('');
    await git(['update-index', '-z', '--skip-worktree', '--stdin'], rulePaths);
    const ignored = async (entries: Entry[]) => {
      if (rules.length === 0 || entries.length === 0) return new Set<string>();
      // `이름/` 규칙은 폴더에만 맞으므로 임시 작업 폴더에 폴더만 만들어 종류를 알려 준다.
      for (const { path, isFolder } of entries) if (isFolder) await mkdir(join(tree, path));
      // `:`로 시작하는 이름을 Git이 경로 지시어로 읽지 않게 `./`를 붙인다.
      const paths = entries.map(({ path }) => `./${path}\0`).join('');
      const matched = await git(['check-ignore', '-z', '--stdin'], paths).catch((error) => {
        // 1은 무시되는 경로가 없다는 뜻이고 실패는 128이다.
        if (error.code === 1) return '';
        throw error;
      });
      return new Set(matched.split('\0').filter(Boolean).map((path) => path.slice(2)));
    };
    const { files: listed, hidden } = await listFiles(root, ignored);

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

    const changes: Change[] = [];
    const committed = new Map<string, Committed>();
    const blob = async (mode: string, hash: string) => ({ mode, data: await raw(tree, objectEnv, ['cat-file', 'blob', hash]) });
    for (const { path, mode, hash } of tracked) {
      if (wanted(path)) committed.set(path, await blob(mode, hash));
      const entry = (await isRealFolder(dirname(path))) && (await readEntry(join(root, path)));
      if (entry && entry.mode === mode && blobHash(entry.data, hash) === hash) continue;
      if (!entry) changes.push({ path, kind: 'D', mode: '000000', sha256: '' });
      else changes.push({ path, kind: 'M', mode: entry.mode, sha256: sha256(entry.data) });
      if (onChange) onChange(path, await blob(mode, hash), entry ? entry.data : undefined);
    }
    const trackedPaths = new Set(tracked.map(({ path }) => canonical(path)));
    for (const path of listed) {
      if (trackedPaths.has(path)) continue;
      const entry = await readEntry(join(root, path));
      if (!entry) throw new Error('VERSION_CHANGED');
      changes.push({ path, kind: 'A', mode: entry.mode, sha256: sha256(entry.data) });
      onChange?.(path, undefined, entry.data);
    }
    if (changes.length === 0) return { version: commit, changes, ignored: hidden, committed };
    changes.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

    const hash = createHash('sha256').update(`${commit}\0`);
    for (const change of changes) hash.update([change.path, change.kind, change.mode, change.sha256, ''].join('\0'));
    return { version: `h:${hash.digest('hex')}`, changes, ignored: hidden, committed };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
