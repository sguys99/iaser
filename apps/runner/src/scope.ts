import { execFile } from 'node:child_process';
import { access, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { clientPath } from './accounts.ts';

const exec = promisify(execFile);

/** 명령을 돌리는 데 필요한 시스템 폴더. 사용자의 파일은 들어 있지 않다. */
export const SYSTEM_DIRS = ['/System', '/usr', '/opt', '/Library/Developer'] as const;

/** 한 실행에 허용한 파일 범위. 경로는 모두 링크를 푼 절대 경로다. */
export interface Scope {
  workspace: string;
  /** 이 실행만 쓰는 임시 폴더. */
  temp: string;
  /** 읽기만 허용하는 Git 폴더. 연결된 worktree면 본 저장소의 `.git`도 들어 있다. */
  gitDirs: string[];
  /** 읽기만 허용하는 도구 폴더. */
  tools: string[];
  remove: () => Promise<void>;
}

const holds = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);

/** 열어 주면 홈이나 계정 폴더까지 드러나는 경로면 ACCESS_DENIED로 던진다. */
export async function checkOpen(root: string, paths: readonly string[]): Promise<void> {
  const [home, accounts] = [await realpath(homedir()), join(await realpath(root), 'accounts')];
  for (const path of paths) {
    // 공급자의 권한 규칙은 경로를 무늬로 읽는다. 기호가 들면 막으려던 경로와 어긋난다.
    if (/[*?[\]{}()!\\"\n]/.test(path)) throw new Error('ACCESS_DENIED');
    if (holds(path, home) || holds(path, accounts) || holds(accounts, path)) throw new Error('ACCESS_DENIED');
  }
}

export async function openScope(root: string, workspace: string, tools: readonly string[] = []): Promise<Scope> {
  const [folder, ...readable] = await Promise.all([workspace, ...tools].map((path) => realpath(path)));
  const git = async (...args: string[]) => (await exec('git', ['rev-parse', '--path-format=absolute', ...args], {
    cwd: folder, env: { PATH: clientPath(process.env.PATH), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })).stdout.trimEnd();
  const gitDirs = [...new Set([join(folder!, '.git'), await realpath(await git('--absolute-git-dir')), await realpath(await git('--git-common-dir'))])];
  await checkOpen(root, [folder!, ...readable, ...gitDirs]);
  // macOS의 tmpdir()은 길다. 소켓 경로가 상한을 넘으면 Claude Code가 막아 둔 /tmp로 되돌아가 임시 파일을 쓰지 못한다.
  const temp = await realpath(await mkdtemp('/tmp/iaser-'));
  return { workspace: folder!, temp, gitDirs, tools: readable, remove: () => rm(temp, { recursive: true, force: true }) };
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
