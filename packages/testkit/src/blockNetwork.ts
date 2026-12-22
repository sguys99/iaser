import { appendFileSync } from 'node:fs';
import dgram from 'node:dgram';
import net from 'node:net';

const isLocal = (host: unknown) =>
  host === undefined || host === '' || /^(localhost|127(\.\d+){3}|::1)$/.test(String(host));

/** 이 프로세스의 외부 TCP·UDP 연결을 막고 대상을 로그에 한 줄씩 적는다. 되돌리는 함수를 준다. */
export function blockNetwork(log: string): () => void {
  const deny = (host: unknown, port: unknown) => {
    appendFileSync(log, `${String(host)}:${String(port)}\n`);
    return Object.assign(new Error('시험에서 외부 네트워크 연결을 막았다.'), { code: 'EACCES' });
  };

  const { connect } = net.Socket.prototype;
  // http, https, tls, http2와 내장 fetch·WebSocket이 모두 이 함수로 연결한다.
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.connect는 정규화한 인수 배열을 첫 인수로 넘긴다.
    const [first, second] = (Array.isArray(args[0]) ? args[0] : args) as unknown[];
    const target = (
      typeof first === 'object' && first !== null
        ? first
        : Number.isNaN(Number(first))
          ? { path: first }
          : { port: first, host: typeof second === 'string' ? second : undefined }
    ) as { path?: unknown; host?: unknown; port?: unknown };
    if (target.path || isLocal(target.host)) return Reflect.apply(connect, this, args);
    const error = deny(target.host, target.port);
    process.nextTick(() => this.destroy(error));
    return this;
  } as typeof connect;

  const { send, connect: connectUdp } = dgram.Socket.prototype;
  dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
    // send(msg, [offset, length,] port, address, callback). 문자열 인수는 메시지 뒤의 주소뿐이다.
    const host = args.slice(1).find((arg) => typeof arg === 'string');
    if (isLocal(host)) return Reflect.apply(send, this, args);
    throw deny(host, 'udp');
  } as typeof send;
  dgram.Socket.prototype.connect = function (this: dgram.Socket, ...args: unknown[]) {
    if (typeof args[1] !== 'string' || isLocal(args[1])) return Reflect.apply(connectUdp, this, args);
    throw deny(args[1], args[0]);
  } as typeof connectUdp;

  return () => {
    net.Socket.prototype.connect = connect;
    Object.assign(dgram.Socket.prototype, { send, connect: connectUdp });
  };
}

// 자식 프로세스에서는 NODE_OPTIONS의 --import로 이 파일이 먼저 실행된다.
if (process.env.IASER_NETWORK_LOG) blockNetwork(process.env.IASER_NETWORK_LOG);
