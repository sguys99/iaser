import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, constants, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Provider } from '@iaser/contract';
import pins from '../clients.json' with { type: 'json' };
import { checkDir, privateDir } from './accounts.ts';

// iaser가 쓰는 공식 클라이언트. 격리를 확인한 버전만 clients.json에 적고, CI와 시험도 같은 값을 쓴다.
//
//   clients/<공급자>/<버전>/   해시를 확인한 공식 배포본. 다 푼 뒤 한 번에 이 이름으로 옮긴다
//
// 사용자가 평소 쓰는 CLI(PATH)는 찾지도 바꾸지도 않는다. npm의 설치 스크립트도 돌리지 않는다.
// shortcut: Apple Silicon용 배포본만 적었다. Intel Mac을 지원하면 기종별로 나눈다.
// shortcut: 지난 버전의 폴더를 지우지 않는다(공급자마다 350~400MB). 버전을 자주 바꾸면 쓰는 프로세스가 없을 때 지운다.

/** bin은 배포본 안의 실행 파일이다. */
export interface Pin { version: string; url: string; sha512: string; bin: string }

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

const running = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

async function download(parent: string, dir: string, { url, sha512, bin }: Pin): Promise<void> {
  // 받다가 끝난 프로세스가 남긴 것. 다른 프로세스가 지금 받는 것은 둔다.
  for (const name of await readdir(parent)) {
    const pid = Number(/^\.(\d+)-/.exec(name)?.[1]);
    if (pid && !running(pid)) await rm(join(parent, name), { recursive: true, force: true });
  }
  const draft = join(parent, `.${process.pid}-${randomUUID()}`);
  const files = join(draft, 'files');
  try {
    await mkdir(files, { recursive: true, mode: 0o700 });
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || !response.body) throw new Error('NOT_SENT');
    const hash = createHash('sha512');
    const archive = join(draft, 'package.tgz');
    await pipeline(response.body, async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive, { mode: 0o600 }));
    if (hash.digest('base64') !== sha512) throw new Error('NOT_SENT');
    await promisify(execFile)('/usr/bin/tar', ['-xzf', archive, '-C', files, '--strip-components', '1']);
    await access(join(files, bin), constants.X_OK);
    // 다른 프로세스가 먼저 마쳤으면 그것을 쓴다. 내용은 같다.
    await rename(files, dir).catch(() => checkDir(dir));
  } finally {
    await rm(draft, { recursive: true, force: true });
  }
}

/** 확인한 버전의 전용 클라이언트. 없으면 받는다. 받지 못했거나 해시가 다르면 NOT_SENT로 던진다. */
export async function installClient(root: string, provider: Provider, pin: Pin = pins[provider]): Promise<{ dir: string; file: string; version: string }> {
  await privateDir(join(root, 'clients'));
  const parent = await privateDir(join(root, 'clients', provider));
  const dir = join(parent, pin.version);
  await checkDir(dir).catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    await download(parent, dir, pin).catch((cause: unknown) => { throw new Error('NOT_SENT', { cause }); });
  });
  return { dir, file: join(dir, pin.bin), version: pin.version };
}
