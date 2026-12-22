import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blockNetwork } from './blockNetwork.ts';

/**
 * 이 프로세스와 `env`로 띄운 자식 프로세스의 외부 연결을 막고 센다.
 * Node 프로세스는 소켓에서 막고, curl·git 같은 다른 프로그램은 모두 거절하는 프록시로 보낸다.
 * shortcut: 프록시 설정을 무시하는 Node 외 프로그램은 막지 못한다. 신뢰하지 않는 코드를 돌리는 C02·C03에서 OS 격리로 바꾼다.
 */
export async function networkGuard() {
  const home = await mkdtemp(join(tmpdir(), 'iaser-guard-'));
  const log = join(home, 'network.log');
  await writeFile(log, '');

  const proxy = createServer((request, response) => {
    appendFileSync(log, `${request.url}\n`);
    response.writeHead(403).end();
  });
  proxy.on('connect', (request, socket) => {
    appendFileSync(log, `${request.url}\n`);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const restore = blockNetwork(log);

  // 부모 환경에서는 PATH만 넘긴다. HOME도 빈 폴더라 공급자 로그인 정보와 API 키가 닿지 않는다.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmpdir(),
    LANG: 'C.UTF-8',
    CI: '1',
    NODE_OPTIONS: `--import=${new URL('./blockNetwork.ts', import.meta.url).href}`,
    IASER_NETWORK_LOG: log,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    // SSH는 프록시를 따르지 않으므로 Git에서 http만 허용한다.
    GIT_ALLOW_PROTOCOL: 'file:http:https',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  return {
    env,
    /** 막은 연결의 대상. 순서대로 한 건씩. */
    blocked: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean),
    async close() {
      restore();
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
      await rm(home, { recursive: true, force: true });
    },
  };
}
