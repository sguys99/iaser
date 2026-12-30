import { execFile } from 'node:child_process';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const STOP_TIMEOUT_MS = 5_000;

/** 실행기가 띄운 프로그램과 그 자식을 알아보는 환경 변수. */
export const MARKER = 'IASER_RUN';

/** PATH에 심은 같은 이름의 프로그램을 믿지 않게 절대 경로로 부른다. */
export const lines = async (file: string, args: string[]) => {
  // lsof는 읽지 못한 프로세스가 하나라도 있으면 답을 다 내고도 1로 끝난다. 신호로 끝났으면 답이 잘린 것이라 쓰지 않는다.
  const { stdout } = await exec(file, args, { maxBuffer: Infinity }).catch((error: { stdout?: string; signal?: string | null }) => {
    if (error.stdout && !error.signal) return { stdout: error.stdout };
    throw error;
  });
  return stdout.split('\n');
};

/** 공급자가 한 줄에 하나씩 내는 JSON을 받는다. node:readline은 JSON 문자열에 그대로 올 수 있는 U+2028에서도 줄을 나눠 답을 잃는다. */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  let rest = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const [first, ...more] = chunk.split('\n');
    rest += first;
    for (const next of more) {
      onLine(rest);
      rest = next;
    }
  }).on('end', () => onLine(rest));
}

/** 환경 변수까지 든 줄이 matches에 맞는 프로세스. */
export const marked = async (matches: (line: string) => boolean) =>
  (await lines('/bin/ps', [process.platform === 'darwin' ? '-axEww' : 'axeww', '-o', 'pid=,command=']))
    .filter(matches).map((line) => Number.parseInt(line, 10));

/** 끝났는지 확실하지 않으면 도는 것으로 본다. */
export const running = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** 부모를 잃은 채 dirs 안에서 도는 프로세스. macOS는 /bin/sleep 같은 시스템 프로그램의 환경을 보여 주지 않아 표식만으로는 놓친다. */
export async function orphans(dirs: readonly string[]): Promise<number[]> {
  if (dirs.length === 0) return [];
  const found: number[] = [];
  let pid = 0;
  let parent = 0;
  for (const line of await lines(process.platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof', ['-nPw', '-a', '-u', `${process.getuid!()}`, '-d', 'cwd', '-F', 'pRn'])) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    if (line[0] === 'R') parent = Number(line.slice(1));
    if (line[0] === 'n' && parent === 1 && dirs.some((dir) => `${line.slice(1)}/`.startsWith(`${dir}/`))) found.push(pid);
  }
  return found;
}

/** find가 찾는 것을 모두 끝내고 하나도 남지 않았을 때만 참이다. 목록을 읽지 못하면 제한 시간 안에서 다시 읽는다. */
export async function stopAll(find: () => Promise<readonly number[]>): Promise<boolean> {
  for (const until = Date.now() + STOP_TIMEOUT_MS; ;) {
    const left = await find().catch(() => undefined);
    if (left?.length === 0) return true;
    if (Date.now() > until) return false;
    for (const pid of left ?? []) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 그 사이에 끝났다. 남았으면 다음 바퀴에서 다시 보인다.
      }
    }
    await sleep(50);
  }
}

/**
 * 표식이 붙은 프로세스와 dirs에 남은 프로세스를 지켜본다. stop은 모두 끝내고 하나도 남지 않았을 때만 참이다.
 * 부르기 전부터 dirs에서 돌던 사용자의 프로세스는 건드리지 않는다.
 * shortcut: 시스템 프로그램만으로 별도 세션을 만들고 작업 폴더까지 옮긴 프로세스는 찾지 못한다. 그래도 격리는 물려받아 사본 밖을
 * 바꾸지 못하며, 신뢰하지 않는 저장소를 받으면 가상 머신으로 옮긴다.
 */
export async function watchProcesses(mark: string, dirs: readonly string[]): Promise<{ stop: () => Promise<boolean> }> {
  const before = new Set(await orphans(dirs));
  return {
    stop: () => stopAll(async () => [
      ...await marked((line) => line.includes(`${MARKER}=${mark}`)), ...(await orphans(dirs)).filter((pid) => !before.has(pid)),
    ]),
  };
}
