import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { Provider } from '@iaser/contract';
import { checkDir, clientPath, privateDir, readJson, writeJson } from './accounts.ts';
import { MARKER, marked, orphans, running, stopAll } from './processes.ts';

const exec = promisify(execFile);

/** 명령을 돌리는 데 필요한 시스템 폴더. Homebrew의 프로그램과 설정(etc)도 들어 있다. etc를 막으면 Homebrew의 git이 설정을 읽지 못해 멈춘다. */
export const SYSTEM_DIRS = ['/System', '/usr', '/opt', '/Library/Developer'] as const;
/** 그 안에서 막는 폴더. Homebrew로 띄운 데이터베이스와 서비스의 자료, 로그, 소켓이 있다. */
export const SERVICE_DIRS = ['/opt/homebrew/var', '/usr/local/var'] as const;

/** 한 실행에 허용한 파일 범위. 경로는 모두 링크를 푼 절대 경로다. */
export interface Scope {
  workspace: string;
  /** 이 실행만 쓰는 임시 폴더. */
  temp: string;
  /** `<등록부 표시>.<실행기의 프로세스 번호>`. 프로세스의 표식에 붙여, 비정상 종료 뒤 누가 남긴 것인지 가린다. */
  owner: string;
  /** 읽기만 허용하는 Git 폴더. 연결된 worktree면 본 저장소의 `.git`도 들어 있다. */
  gitDirs: string[];
  /** 읽기만 허용하는 도구 폴더. */
  tools: string[];
  remove: () => Promise<void>;
}

const holds = (dir: string, path: string) => dir === '/' || path === dir || path.startsWith(`${dir}/`);

/** 열어 주면 홈이나 계정 폴더까지 드러나는 경로면 ACCESS_DENIED로 던진다. */
export async function checkOpen(root: string, paths: readonly string[]): Promise<void> {
  const [home, accounts] = [await realpath(homedir()), join(await realpath(root), 'accounts')];
  for (const path of paths) {
    // 공급자의 권한 규칙은 경로를 무늬로 읽는다. 기호가 들면 막으려던 경로와 어긋난다.
    if (/[*?[\]{}()!\\"\n]/.test(path)) throw new Error('ACCESS_DENIED');
    if (holds(path, home) || holds(path, accounts) || holds(accounts, path)) throw new Error('ACCESS_DENIED');
  }
}

/** 같은 Mac에서 다른 폴더로 도는 실행기(시험, 실측 도구)와 구분한다. */
const rootTag = async (root: string) => createHash('sha256').update(await realpath(root)).digest('hex').slice(0, 8);

const TEMP_NAME = /^iaser-(settings-)?\w{6}$/;

/**
 * 이 실행기의 임시 폴더. 만든 실행기의 프로세스 번호를 temps/<폴더 이름>에 적어 비정상 종료 뒤 치울 수 있게 한다. 이름에 넣으면 길어져
 * Claude Code의 소켓 경로가 상한을 넘고, 막아 둔 /tmp로 되돌아가 임시 파일을 쓰지 못한다. macOS의 tmpdir()도 길어 쓰지 않는다.
 */
export async function makeTemp(root: string, kind: '' | 'settings-' = ''): Promise<{ temp: string; remove: () => Promise<void> }> {
  const temps = await privateDir(join(root, 'temps'));
  const temp = await realpath(await mkdtemp(`/tmp/iaser-${kind}`));
  const note = join(temps, basename(temp));
  const clear = async () => {
    if (await remove(temp)) await rm(note, { force: true }).catch(() => undefined);
  };
  await writeFile(note, String(process.pid), { mode: 0o600 }).catch(async (error: unknown) => {
    await clear();
    throw error;
  });
  return { temp, remove: clear };
}

/**
 * 비정상 종료한 실행기가 남긴 프로세스와 임시 폴더를 치운다. 실행기를 띄우고 첫 실행을 시작하기 전에 한 번 부른다. 모두 끝냈으면 참이다.
 * 같은 등록부를 쓰던 실행기의 표시가 있고 그 실행기가 이미 끝난 것만 대상이다. 번호가 다른 프로세스에 다시 쓰였으면 살아 있는 것으로 보고
 * 둔다. 자기 번호와 같은 표시는 아직 아무것도 시작하지 않았으므로 지난 실행기의 것이다.
 */
export async function cleanUp(root: string): Promise<boolean> {
  const tag = await rootTag(root);
  const dead = (pid: number) => pid > 0 && (pid === process.pid || !running(pid));
  const temps = await privateDir(join(root, 'temps'));
  const left: { dir: string; note: string }[] = [];
  for (const name of (await readdir(temps)).filter((each) => TEMP_NAME.test(each))) {
    const note = join(temps, name);
    if (!dead(Number(await readFile(note, 'utf8')))) continue;
    const dir = join('/tmp', name);
    // 재시작하면 /tmp가 비고, 다른 사용자가 같은 이름을 만들 수 있다.
    if (await checkDir(dir).then(() => true, () => false)) left.push({ dir: await realpath(dir), note });
    else await rm(note, { force: true });
  }
  const mark = new RegExp(` ${MARKER}=[0-9a-f-]{36}\\.${tag}\\.(\\d+)(?= |$)`);
  const stopped = await stopAll(async () => [
    ...await marked((line) => dead(Number(mark.exec(line)?.[1] ?? 0))), ...await orphans(left.map(({ dir }) => dir)),
  ]);
  if (stopped) for (const { dir, note } of left) if (await remove(dir)) await rm(note, { force: true });
  return stopped;
}

/** scopeRef 하나가 허용하는 범위. 경로는 모두 링크를 푼 절대 경로다. tools는 읽기만 허용할 도구 폴더다. */
export interface Folder { workspace: string; tools: string[] }

const isFolder = (value: unknown): value is Folder => {
  const { workspace, tools } = (value ?? {}) as Partial<Record<keyof Folder, unknown>>;
  return typeof workspace === 'string' && Array.isArray(tools) && [workspace, ...tools].every((path) => typeof path === 'string' && isAbsolute(path));
};

/** 등록한 폴더 전부. 깨졌으면 덮어쓰지 않게 던진다. */
export async function listFolders(root: string): Promise<Record<string, unknown>> {
  const folders = await readJson(join(root, 'folders.json'));
  if (folders === null) throw new Error('FILE_BROKEN');
  return folders ?? {};
}

/**
 * scopeRef가 가리키는 작업 폴더와 도구 폴더. 이 Mac의 folders.json에 있는 것만 실행한다. 없거나, 깨졌거나, 등록한 뒤 다른 곳을 가리키는
 * 링크로 바뀌었으면 ACCESS_DENIED로 던진다. 서버가 준 값을 경로로 쓰지 않는다.
 */
export async function scopeFolder(root: string, scopeRef: string): Promise<Folder> {
  const folders = await listFolders(root).catch(() => ({}) as Record<string, unknown>);
  const folder = Object.hasOwn(folders, scopeRef) ? folders[scopeRef] : undefined;
  if (!isFolder(folder)) throw new Error('ACCESS_DENIED');
  const paths = [folder.workspace, ...folder.tools];
  for (const path of paths) if ((await realpath(path).catch(() => undefined)) !== path) throw new Error('ACCESS_DENIED');
  await checkOpen(root, paths);
  return folder;
}

/** 저장소가 아니라 온갖 자료가 모이는 폴더. 홈 바로 아래의 이름이다. */
const WIDE = ['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures', 'Public'];

/**
 * 작업 폴더를 등록하고 새 scopeRef를 돌려준다. 링크는 풀어서 적는다. Git 저장소의 최상위 폴더가 아니거나 홈, 계정 폴더까지 드러나는
 * 곳이면 FOLDER_REFUSED로 던진다. 같은 범위를 다시 등록하면 처음 참조를 돌려준다. 참조는 임의 값이라 경로를 알 수 없다.
 */
export async function addFolder(root: string, path: string, tools: readonly string[] = []): Promise<{ scopeRef: string } & Folder> {
  await privateDir(root);
  const refuse = (cause: unknown) => { throw new Error('FOLDER_REFUSED', { cause }); };
  if (![path, ...tools].every(isAbsolute)) refuse('상대 경로');
  const [workspace, ...readable] = await Promise.all([path, ...tools].map((each) => realpath(each))).catch(refuse) as [string, ...string[]];
  const [home, store] = [await realpath(homedir()), await realpath(root)];
  if (holds(store, workspace) || WIDE.some((name) => workspace === join(home, name))) refuse('넓은 폴더');
  await checkOpen(root, [workspace, ...readable]).catch(refuse);
  if ((await realpath(await gitAt(workspace, '--show-toplevel').catch(refuse) as string)) !== workspace) refuse('최상위 폴더가 아님');
  const folders = await listFolders(root);
  const folder: Folder = { workspace, tools: readable };
  const known = Object.keys(folders).find((ref) => JSON.stringify(folders[ref]) === JSON.stringify(folder));
  const scopeRef = known ?? randomUUID();
  if (!known) await writeJson(join(root, 'folders.json'), { ...folders, [scopeRef]: folder });
  return { scopeRef, ...folder };
}

/** 등록을 지운다. 폴더의 내용은 건드리지 않는다. 이미 실행 중인 시도는 멈추지 않는다. */
export async function removeFolder(root: string, scopeRef: string): Promise<void> {
  const folders = await listFolders(root);
  if (!Object.hasOwn(folders, scopeRef)) throw new Error('FOLDER_NOT_FOUND');
  await writeJson(join(root, 'folders.json'), Object.fromEntries(Object.entries(folders).filter(([ref]) => ref !== scopeRef)));
}

/** 작업 저장소의 설정을 읽지만 프로그램은 실행하지 않는 rev-parse만 부른다. */
const gitAt = async (folder: string, ...args: string[]) => (await exec('git', ['rev-parse', '--path-format=absolute', ...args], {
  cwd: folder, env: { PATH: clientPath(process.env.PATH), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
})).stdout.trimEnd();

/** 버전을 계산하는 기준 커밋. 모델은 `.git`을 고치지 못하므로 실행하는 동안 사용자만 바꿀 수 있다. */
export const headCommit = (folder: string) => gitAt(folder, '--verify', 'HEAD^{commit}');

/** 지웠으면 참이다. 지우지 못해도 던지지 않는다. 이미 확정한 결과를 덮으면 안 되고, 남은 폴더는 소유자만 읽는다. */
async function remove(temp: string): Promise<boolean> {
  const clear = () => rm(temp, { recursive: true, force: true });
  return clear().catch(async () => {
    // 명령이 권한을 거둔 폴더. 폴더만 되돌린다. 파일은 바깥과 이어진 하드 링크일 수 있다.
    await exec('/usr/bin/find', [temp, '-type', 'd', '-exec', '/bin/chmod', 'u+rwx', '{}', ';']);
    await clear();
  }).then(() => true, () => false);
}

const ownerOf = async (root: string) => `${await rootTag(root)}.${process.pid}`;

export async function openScope(root: string, workspace: string, tools: readonly string[] = []): Promise<Scope> {
  const [folder, ...readable] = await Promise.all([workspace, ...tools].map((path) => realpath(path)));
  const gitDirs = [...new Set([
    join(folder!, '.git'), await realpath(await gitAt(folder!, '--absolute-git-dir')), await realpath(await gitAt(folder!, '--git-common-dir')),
  ])];
  await checkOpen(root, [folder!, ...readable, ...gitDirs]);
  return { workspace: folder!, ...await makeTemp(root), owner: await ownerOf(root), gitDirs, tools: readable };
}

/** 읽기 전용 단계의 범위. 자료는 지시문에 담아 보내므로 작업 사본도 `.git`도 열지 않고 빈 임시 폴더에서 돌린다. */
export async function openReviewScope(root: string, tools: readonly string[] = []): Promise<Scope> {
  const readable = await Promise.all(tools.map((path) => realpath(path)));
  await checkOpen(root, readable);
  const made = await makeTemp(root);
  return { workspace: made.temp, ...made, owner: await ownerOf(root), gitDirs: [], tools: readable };
}

const SANDBOX = '/usr/bin/sandbox-exec';

/** 터미널 장치(/dev/tty*)는 넣지 않는다. 읽으면 사용자가 다른 창에 입력하는 글을 가로챈다. */
const DEVICES = ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/dtracehelper'];

/**
 * Node와 Git이 읽는 기기 정보. 다른 프로세스의 인수와 환경 변수(kern.procargs2)는 이 목록이 아니라 profile의 `(deny process-info*)`가 막는다.
 * macOS 26에서는 그 줄이 없으면 `deny default`만으로 막히지 않는다.
 */
const SYSCTLS = [
  '(sysctl-name-prefix "hw.")', '(sysctl-name-prefix "machdep.cpu.")',
  ...['argmax', 'boottime', 'hostname', 'maxfilesperproc', 'maxproc', 'osproductversion', 'osrelease', 'ostype', 'osvariant_status', 'osversion', 'secure_kernel', 'usrstack64', 'version']
    .map((name) => `(sysctl-name "kern.${name}")`),
  '(sysctl-name "sysctl.proc_cputype")', '(sysctl-name "vm.loadavg")',
].join(' ');

function profile({ workspace, temp, gitDirs, tools }: Scope): string {
  const list = (kind: string, paths: readonly string[]) => paths.map((path) => `(${kind} ${JSON.stringify(path)})`).join(' ');
  const open = [workspace, temp, ...gitDirs, ...tools];
  const parents = new Set<string>();
  for (let path of open) while ((path = dirname(path)) !== '/') parents.add(path);
  return `(version 1)
(deny default)
(allow process-fork process-exec)
(allow sysctl-read ${SYSCTLS})
(deny process-info*)
(allow signal process-info* (target same-sandbox))
(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))
(allow file-read-metadata ${list('literal', [...parents, '/Library', '/etc', '/var', '/tmp', '/private/var', '/private/tmp'])})
(allow file-read* (literal "/") ${list('subpath', [...SYSTEM_DIRS, '/bin', '/sbin', '/private/etc', '/private/var/select', '/private/var/db/timezone', '/private/var/db/dyld', '/dev/fd', ...open])} ${list('literal', DEVICES)})
(deny file-read* ${list('subpath', SERVICE_DIRS)})
(allow file-write* ${list('subpath', [workspace, temp])} (literal "/dev/null"))
(allow file-ioctl (literal "/dev/null") (literal "/dev/dtracehelper"))
(deny file-write* ${list('subpath', gitDirs)})
(deny file-write-unlink ${list('literal', [workspace, temp])})`;
}

/**
 * 실행기의 검사 명령을 가두는 앞부분. 네트워크, DNS, 키체인, 다른 앱에 말을 거는 길을 모두 닫고 사본과 임시 폴더에만 쓰게 한다.
 * 격리 도구가 없으면 던진다. 공급자의 명령은 각자의 격리 기능을 쓴다. Seatbelt는 겹쳐 걸 수 없다.
 */
export async function sandboxPrefix(scope: Scope): Promise<string[]> {
  await access(SANDBOX);
  return [SANDBOX, '-p', profile(scope)];
}

/**
 * 계정 폴더에서 다음 실행의 도구와 요청을 바꾸는 이름. 쓰기 단계에서 Codex는 config.toml의 MCP 서버와 알림 프로그램을 격리 밖에 띄우고,
 * Claude Code는 .claude.json과 .config.json의 env로 로그인 토큰을 실은 요청을 다른 서버에 보낸다. JSON은 로그인 파일만 연다.
 * 나머지 상태 파일은 이름을 다 알 수 없어 열어 두고 이것만 막는다. 대소문자나 ſ와 s처럼
 * macOS가 같은 이름으로 보는 것은 격리의 정규식도 같게 본다. 클라이언트 버전을 바꾸면 다시 확인한다.
 */
const SETTINGS = [
  '[^/]*\\.(toml|md|json)', '\\.env',
  'agents', 'commands', 'hooks', 'memories', 'output-styles', 'plugins', 'prompts', 'rules', 'skills', 'workflows',
].join('|');

/**
 * 읽기 전용 단계에서 공급자 클라이언트 전체를 가두는 앞부분. 공급자의 도구 제한이 풀려도 쓰기와 명령 실행을 막는 두 번째 겹이다.
 * 클라이언트가 모델 API와 로그인 갱신을 스스로 하므로 TCP와 DNS, 자기 계정 폴더 쓰기는 열어 둔다. 갱신한 로그인을 적지 못하면 그
 * 계정의 로그인이 깨진다. 안쪽에서는 공급자의 격리를 다시 걸 수 없어 명령을 돌리는 쓰기 단계에는 쓸 수 없다.
 */
export async function clientPrefix(root: string, provider: Provider, home: string, { temp, tools }: Scope): Promise<string[]> {
  await access(SANDBOX);
  const [store, user, login] = [await realpath(root), await realpath(homedir()), await realpath(home)];
  const list = (paths: readonly string[]) => paths.map((path) => `(subpath ${JSON.stringify(path)})`).join(' ');
  const programs = [join(store, 'clients', provider), ...tools];
  // 토큰을 갱신하는 동안 `<설정 폴더>.lock`을 만든다. Claude Code의 로그인은 키체인에 있고 security 명령으로 읽고 쓴다.
  const writable = [temp, login, `${login}.lock`];
  // 하위 폴더에는 macOS의 다른 앱이 쓰는 키체인이 있다. security 명령은 바로 아래의 파일만 쓴다.
  const keychains = provider === 'claude' ? `(require-all (subpath ${JSON.stringify(join(user, 'Library/Keychains'))}) (regex #"/Library/Keychains(/[^/]*)?$"))` : '';
  const mds = provider === 'claude' ? '(regex #"^/private/var/folders/[^/]+/[^/]+/C/mds(/|$)")' : '';
  return [SANDBOX, '-p', `(version 1)
(allow default)
(deny file-write*)
(allow file-write* ${list(writable)} ${keychains} ${mds} (literal "/dev/null") (literal "/dev/dtracehelper"))
(deny file-write* (require-all (subpath ${JSON.stringify(login)}) (regex #"/accounts/[^/]+/home/(${SETTINGS})(/|$)")))
(allow file-write* ${['auth.json', '.credentials.json'].map((name) => `(literal ${JSON.stringify(join(login, name))})`).join(' ')})
(deny file-write-unlink (literal ${JSON.stringify(login)}))
(deny file-read-data file-read-xattr ${list(['/Users', '/Volumes', '/private/tmp', '/private/var/folders', ...SERVICE_DIRS, user, store])})
(allow file-read-data file-read-xattr ${list([...writable, ...programs])} ${keychains} ${mds}${provider === 'claude' ? ` (literal ${JSON.stringify(join(user, 'Library/Preferences/com.apple.security.plist'))})` : ''})
(deny process-exec*)
(allow process-exec* ${list(programs)}${provider === 'claude' ? ' (literal "/usr/bin/security")' : ''})
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny signal)
(allow signal (target same-sandbox))
(deny appleevent-send)
(deny lsopen)
(deny network*)
(allow network-outbound (remote tcp "*:*") (literal "/private/var/run/mDNSResponder"))`];
}
