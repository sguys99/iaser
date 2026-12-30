import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// 실행기와 서버 사이의 연결. 요청이 서버에 닿기 전이나 처리한 답이 돌아오기 전에 끊고, 붙잡고, 지난 답으로 바꾼다. 실행기는 제품과 같은
// supabase-js로 붙으므로 따로 띄운 프로세스에도 그대로 쓴다.

export type Body = Record<string, unknown>;
/** 답을 돌려주는 진짜 서버나 대역. */
export type Upstream = (op: string, body: Body, headers: Record<string, string>) => Promise<{ status: number; data: unknown }>;
/** 요청을 넘기기 전(before)과 답을 받은 뒤(after)에 부른다. 'drop'이면 거기서 끊고, { data }면 서버의 답 대신 그 값을 준다. */
export type Fault = (at: { op: string; body: Body; phase: 'before' | 'after'; data?: unknown }) => unknown;

export async function openNet(upstream: Upstream) {
  const net = {
    fault: undefined as Fault | undefined,
    /** 실행기가 보낸 요청 전부. 닿기 전에 끊은 것도 든다. */
    sent: [] as { op: string; body: Body }[],
    url: '', close: () => {},
  };
  const server = createServer((request, response) => {
    let text = '';
    request.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => void (async () => {
      const op = request.url!.split('/').at(-1)!;
      const body = (text ? JSON.parse(text) : {}) as Body;
      net.sent.push({ op, body });
      let answer: { status: number; data: unknown } | undefined;
      for (const phase of ['before', 'after'] as const) {
        if (phase === 'after') answer ??= await upstream(op, body, request.headers as Record<string, string>);
        const change = await net.fault?.({ op, body, phase, data: answer?.data });
        if (change === 'drop') return void request.socket.destroy();
        if (change) answer = { status: 200, data: (change as { data: unknown }).data };
      }
      response.writeHead(answer!.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer!.data));
    })().catch(() => request.socket.destroy()));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  net.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  net.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return net;
}
