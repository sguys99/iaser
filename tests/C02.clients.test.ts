import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installClient, openClient } from '@iaser/runner';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// 전용 클라이언트의 설치. 진짜 배포본 대신 이 컴퓨터의 서버가 주는 작은 묶음을 임시 폴더에 받는다.

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return { ...real, statfs: async (path: string) => ({ ...await real.statfs(path), ...(disk.full && { bavail: 1 }) }) };
});

const exec = promisify(execFile);
const module_ = fileURLToPath(new URL('../apps/runner/src/clients.ts', import.meta.url));

let root: string;
let url: string;
let served: { count: number; body: Buffer; mode: 'all' | 'cut' | 'hang' | 'missing' };
const cleanups: (() => unknown)[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'c02-clients-')));
  served = { count: 0, body: await pack('1'), mode: 'all' };
  const server = createServer((_, response) => {
    served.count += 1;
    if (served.mode === 'missing') return void response.writeHead(404).end();
    response.writeHead(200, { 'content-length': served.body.length });
    if (served.mode === 'all') return void response.end(served.body);
    response.write(served.body.subarray(0, 40), () => { if (served.mode === 'cut') response.destroy(); });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client.tgz`;
  cleanups.push(() => rm(root, { recursive: true, force: true }), () => { server.closeAllConnections(); server.close(); });
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** 실행하면 version을 찍는 배포본. npm 묶음처럼 package 폴더에 들어 있다. */
async function pack(version: string): Promise<Buffer> {
  const dir = join(root, `묶음${version}`);
  await mkdir(join(dir, 'package/bin'), { recursive: true });
  await writeFile(join(dir, 'package/bin/codex'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  // 설치 스크립트가 있어도 돌리지 않는다.
  await writeFile(join(dir, 'package/package.json'), JSON.stringify({ scripts: { postinstall: `touch '${root}/설치 스크립트'` } }));
  await exec('/usr/bin/tar', ['-czf', join(dir, 'x.tgz'), '-C', dir, 'package']);
  return readFile(join(dir, 'x.tgz'));
}
const pin = (version = '1') => ({ version, url, sha512: createHash('sha512').update(served.body).digest('base64'), bin: 'bin/codex' });
const versions = async () => (await readdir(join(root, 'clients/codex'))).filter((name) => !name.endsWith('.tried'));
const run = async (file: string) => (await exec(file)).stdout.trim();

test('해시가 맞는 배포본을 소유자 전용 폴더에 한 번만 받고, 설치 스크립트를 돌리지 않는다', async () => {
  const { dir, file } = await installClient(root, 'codex', pin());
  expect(dir).toBe(join(root, 'clients/codex/1'));
  expect(await run(file)).toBe('1');
  expect(await installClient(root, 'codex', pin())).toMatchObject({ file });
  expect(served.count).toBe(1);
  expect(await versions()).toEqual(['1']);
  for (const path of ['clients', 'clients/codex', 'clients/codex/1']) expect((await stat(join(root, path))).mode & 0o777, path).toBe(0o700);
  await expect(access(join(root, '설치 스크립트'))).rejects.toThrow('ENOENT');
});

test('해시가 다르거나, 끊기거나, 없거나, 실행 파일이 없으면 거부하고 아무것도 남기지 않으며, 다음에는 다시 받는다', async () => {
  const good = pin();
  const refused = async (change: object) => {
    await expect(installClient(root, 'codex', { ...good, ...change })).rejects.toThrow('NOT_SENT');
    expect(await versions()).toEqual([]);
  };
  await refused({ sha512: createHash('sha512').update('다른 배포본').digest('base64') });
  await refused({ bin: 'bin/없음' });
  await refused({ url: 'http://127.0.0.1:1/client.tgz' });
  for (const mode of ['cut', 'missing'] as const) {
    served.mode = mode;
    await refused({});
  }
  served.mode = 'all';
  const { count } = served;
  disk.full = true;
  cleanups.push(() => { disk.full = false; });
  await refused({});
  expect(served.count, '공간이 모자라면 받기 시작하지 않는다').toBe(count);
  disk.full = false;
  expect(await run((await installClient(root, 'codex', good)).file)).toBe('1');
});

test('받다가 멈추면 30초 안에 끊는다', async () => {
  served.mode = 'hang';
  const real = setTimeout;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((work: () => void, ms = 0) => real(work, ms === 30_000 ? 300 : ms)) as typeof setTimeout);
  cleanups.push(() => spy.mockRestore());
  await expect(installClient(root, 'codex', pin())).rejects.toThrow('NOT_SENT');
  expect(await versions()).toEqual([]);
});

test('실행기는 기다리지 않고 뒤에서 한 번만 받고, 받은 뒤에는 그것을 쓴다', async () => {
  const open = () => openClient(root, 'codex', pin()).then(({ file }) => file, (error: Error) => error.message);
  expect(await Promise.all([open(), open()])).toEqual(['NOT_SENT', 'NOT_SENT']);
  await expect.poll(open).toBe(join(root, 'clients/codex/1/bin/codex'));
  expect(served.count).toBe(1);
  // 버전 폴더의 이름이 먼저 생기고 받던 조각은 그 뒤에 지운다.
  await expect.poll(() => readdir(join(root, 'clients/codex'))).toEqual(['1']);
});

const install = () => spawn(process.execPath, ['--input-type=module', '-e',
  `import { installClient } from ${JSON.stringify(module_)}; console.log((await installClient(${JSON.stringify(root)}, 'codex', ${JSON.stringify(pin())})).file);`]);

test('받는 중에 강제 종료돼도 반쪽 설치를 쓰지 않고, 남은 조각은 다음 설치가 치운다', async () => {
  served.mode = 'hang';
  const child = install();
  await expect.poll(() => served.count, { timeout: 20_000 }).toBe(1);
  await expect.poll(versions).toEqual([expect.stringMatching(`^\\.${child.pid}-`)]);
  // 지금 받고 있는 다른 프로세스의 것은 건드리지 않는다.
  served.mode = 'all';
  await installClient(root, 'codex', pin('2'));
  expect(await versions()).toHaveLength(2);
  child.kill('SIGKILL');
  await once(child, 'exit');
  expect(await run((await installClient(root, 'codex', pin())).file)).toBe('1');
  expect((await versions()).sort()).toEqual(['1', '2']);
});

test('두 프로세스가 동시에 받아도 둘 다 온전한 것을 쓴다', async () => {
  const outputs = await Promise.all([install(), install()].map(async (child) => {
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    return [code, output.trim()];
  }));
  expect(outputs).toEqual([1, 2].map(() => [0, join(root, 'clients/codex/1/bin/codex')]));
  expect(await run(outputs[0]![1] as string)).toBe('1');
  expect(await versions()).toEqual(['1']);
});

test('확인한 버전이 바뀌면 새로 받고, 받지 못하면 지난 버전을 대신 쓰지 않는다', async () => {
  const old = await installClient(root, 'codex', pin());
  served.body = await pack('2');
  served.mode = 'missing';
  await expect(installClient(root, 'codex', pin('2'))).rejects.toThrow('NOT_SENT');
  served.mode = 'all';
  const { file } = await installClient(root, 'codex', pin('2'));
  expect([await run(file), await run(old.file)]).toEqual(['2', '1']);
});

test('버전 폴더가 다른 곳을 가리키는 링크면 쓰지 않는다', async () => {
  await installClient(root, 'codex', pin());
  await symlink(join(root, 'clients/codex/1'), join(root, 'clients/codex/2'));
  await expect(installClient(root, 'codex', pin('2'))).rejects.toThrow('FOLDER_NOT_PRIVATE');
});
