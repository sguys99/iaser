import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, constants, mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Provider } from '@iaser/contract';
import pins from '../clients.json' with { type: 'json' };
import { checkDir, privateDir } from './accounts.ts';
import { running } from './processes.ts';

// iaser가 쓰는 공식 클라이언트. 격리를 확인한 버전만 clients.json에 적고, CI와 시험도 같은 값을 쓴다.
//
//   clients/<공급자>/<버전>/   해시를 확인한 공식 배포본. 다 푼 뒤 한 번에 이 이름으로 옮긴다
//             <버전>.tried   받기 시작한 시각. 실패하면 이유를 적고 마치면 지운다. 받는 중에 죽어도 남는다
//
// 사용자가 평소 쓰는 CLI(PATH)는 찾지도 바꾸지도 않는다. npm의 설치 스크립트도 돌리지 않는다.
// shortcut: Apple Silicon용 배포본만 적었다. Intel Mac을 지원하면 기종별로 나눈다.
// shortcut: 지난 버전의 폴더를 지우지 않는다(공급자마다 350~400MB). 버전을 자주 바꾸면 쓰는 프로세스가 없을 때 지운다.

/** bin은 배포본 안의 실행 파일이다. */
export interface Pin { version: string; url: string; sha512: string; bin: string }

/** 뒤에서 받을 때 다시 시도하는 간격이자 한 번의 상한. */
const RETRY_MS = 60 * 60_000;
const STALL_MS = 30_000;
/** 묶음과 푼 파일이 잠시 함께 있다. */
const NEEDED_BYTES = 1e9;

/** 받지 못한 이유. 원래 오류에는 경로나 주소가 섞일 수 있어 정한 낱말만 남긴다. */
function whyFailed(error: unknown): string {
  const { message, code, name, cause } = error as NodeJS.ErrnoException & { cause?: { code?: string } };
  if (/^(NO_SPACE|HASH_MISMATCH|HTTP_\d+)$/.test(message)) return message;
  if (code === 'ENOSPC') return 'NO_SPACE';
  if (name === 'AbortError' || name === 'TimeoutError') return 'STALLED';
  // fetch의 연결 실패와 받는 도중의 끊김은 TypeError다.
  if (name === 'TypeError' || cause?.code) return 'CONNECT_FAILED';
  return 'INSTALL_FAILED';
}

async function download(parent: string, dir: string, pin: Pin): Promise<void> {
  try {
    await receive(parent, dir, pin);
  } catch (error) {
    const reason = whyFailed(error);
    await writeFile(`${dir}.tried`, reason, { mode: 0o600 }).catch(() => undefined);
    throw new Error(reason, { cause: error });
  }
}

async function receive(parent: string, dir: string, { url, sha512, bin }: Pin): Promise<void> {
  await writeFile(`${dir}.tried`, '', { mode: 0o600 });
  // 받다가 끝난 프로세스가 남긴 것. 다른 프로세스가 지금 받는 것은 둔다.
  for (const name of await readdir(parent)) {
    const pid = Number(/^\.(\d+)-/.exec(name)?.[1]);
    if (pid && !running(pid)) await rm(join(parent, name), { recursive: true, force: true });
  }
  const draft = join(parent, `.${process.pid}-${randomUUID()}`);
  const files = join(draft, 'files');
  const stalled = new AbortController();
  const timer = setTimeout(() => stalled.abort(), STALL_MS);
  try {
    const { bavail, bsize } = await statfs(parent);
    if (bavail * bsize < NEEDED_BYTES) throw new Error('NO_SPACE');
    await mkdir(files, { recursive: true, mode: 0o700 });
    const response = await fetch(url, { signal: AbortSignal.any([stalled.signal, AbortSignal.timeout(RETRY_MS)]) });
    if (!response.ok || !response.body) throw new Error(`HTTP_${response.status}`);
    const hash = createHash('sha512');
    const archive = join(draft, 'package.tgz');
    await pipeline(response.body, async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        timer.refresh();
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive, { mode: 0o600 }));
    if (hash.digest('base64') !== sha512) throw new Error('HASH_MISMATCH');
    await promisify(execFile)('/usr/bin/tar', ['-xzf', archive, '-C', files, '--strip-components', '1']);
    await access(join(files, bin), constants.X_OK);
    // 다른 프로세스가 먼저 마쳤으면 그것을 쓴다. 내용은 같다.
    await rename(files, dir).catch(() => checkDir(dir));
    await rm(`${dir}.tried`, { force: true });
  } finally {
    clearTimeout(timer);
    await rm(draft, { recursive: true, force: true });
  }
}

interface Installed { dir: string; file: string; version: string }

async function find(root: string, provider: Provider, pin: Pin): Promise<Installed & { parent: string; ready: boolean }> {
  await privateDir(join(root, 'clients'));
  const parent = await privateDir(join(root, 'clients', provider));
  const dir = join(parent, pin.version);
  const ready = await checkDir(dir).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  return { dir, file: join(dir, pin.bin), version: pin.version, parent, ready };
}

/** 확인한 버전의 전용 클라이언트를 갖춘다. 없으면 바로 받고 끝날 때까지 기다린다. 받지 못했거나 해시가 다르면 NOT_SENT로 던진다. */
export async function installClient(root: string, provider: Provider, pin: Pin = pins[provider], onDownload = () => {}): Promise<Installed> {
  const { parent, ready, ...found } = await find(root, provider, pin);
  if (!ready) {
    onDownload();
    await download(parent, found.dir, pin).catch((cause: unknown) => { throw new Error('NOT_SENT', { cause }); });
  }
  return found;
}

/** 지금 뒤에서 받는 폴더. */
const downloading = new Set<string>();

/**
 * 이미 갖춘 전용 클라이언트. 없거나 폴더를 믿을 수 없으면 기다리지 않고 NOT_SENT로 던진다. 없으면 뒤에서 받기 시작하며, 한 시간 안에
 * 시작한 적이 있으면 다시 받지 않는다. 지난번에 받지 못한 이유는 cause에 있다. 상주 실행기가 받지 못하는 배포본을 되풀이해 받거나 다른 계정의 처리를 미루지 않게 한다.
 */
export async function openClient(root: string, provider: Provider, pin: Pin = pins[provider]): Promise<Installed> {
  const { parent, ready, ...found } = await find(root, provider, pin).catch((cause: unknown) => { throw new Error('NOT_SENT', { cause }); });
  if (ready) return found;
  if (!downloading.has(found.dir)) {
    downloading.add(found.dir);
    // mtimeMs에는 소수가 있어, 내리지 않으면 방금 적은 것이 미래로 보여 다시 받는다.
    const age = await stat(`${found.dir}.tried`).then(({ mtimeMs }) => Date.now() - Math.floor(mtimeMs), () => RETRY_MS);
    if (age >= 0 && age < RETRY_MS) downloading.delete(found.dir);
    else void download(parent, found.dir, pin).catch(() => undefined).finally(() => downloading.delete(found.dir));
  }
  const reason = await readFile(`${found.dir}.tried`, 'utf8').catch(() => '');
  throw new Error('NOT_SENT', reason ? { cause: new Error(reason) } : undefined);
}
