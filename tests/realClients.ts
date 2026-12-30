import { execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Provider } from '@iaser/contract';
import pins from '../apps/runner/clients.json' with { type: 'json' };
import { codexLogin, claudeLogin, type fakeClients } from './fakeClients.ts';

// 이 Mac에 설치된 실제 codex와 claude를 임시 설정 폴더와 이 컴퓨터의 모의 API로 돌린다. 계정, 구독, 키체인을 쓰지 않는다.
// 제품 코드는 그대로 두고 전용 클라이언트 자리에 놓은 껍데기가 로그인 답과 API 주소만 바꾼다. 격리 설정에는 손대지 않는다.

/** input은 Codex의 코드 모드(exec)에 주는 JavaScript다. */
export type ToolCall = { tool: string; args: object; input?: string };

/** PATH에 있는 실제 프로그램 가운데 확인한 버전. 없으면 undefined. CI는 실행기의 설치 코드로 받아 PATH에 넣는다. */
export function installed(name: Provider): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      if (execFileSync(join(dir, name), ['--version'], { encoding: 'utf8' }).split(/\s/).includes(pins[name].version)) return realpathSync(join(dir, name));
    } catch {
      // 다음 폴더를 본다.
    }
  }
  return undefined;
}

/** 정해진 도구 호출을 차례로 돌려주고, 돌아온 도구 결과를 모은다. */
export async function mockApi(calls: ToolCall[], answer = '모든 검사를 통과했습니다.') {
  const outputs: string[] = [];
  const requests: string[] = [];
  type Item = { type?: string; role?: string };
  let seen = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const codex = request.url!.includes('/responses');
      if (!codex && !/^\/v1\/messages(\?|$)/.test(request.url!)) return void response.writeHead(404).end();
      requests.push(body);
      const input = JSON.parse(body) as { input?: Item[]; messages?: Item[]; model: string };
      const items = input.input ?? input.messages!;
      // 모델이 부른 명령은 빼고 새로 돌아온 것만 모은다. 클라이언트가 결과 뒤에 안내를 덧붙일 때가 있다.
      if (requests.length > 1) outputs.push(items.slice(seen).filter(({ type, role }) => type !== 'function_call' && type !== 'custom_tool_call' && role !== 'assistant').map((item) => JSON.stringify(item)).join('\n'));
      seen = items.length;
      const call = calls[requests.length - 1];
      const id = `call_${requests.length}`;
      response.writeHead(200, {
        'content-type': 'text/event-stream', 'anthropic-ratelimit-unified-status': 'allowed',
        'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-reset': '4102444800',
      });
      const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      if (codex) {
        send('response.created', { response: { id } });
        send('response.output_item.done', { output_index: 0, item: call
          ? call.input !== undefined ? { type: 'custom_tool_call', call_id: id, name: call.tool, input: call.input }
            : { type: 'function_call', call_id: id, name: call.tool, arguments: JSON.stringify(call.args) }
          : { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text: answer }] } });
        send('response.completed', { response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      } else {
        send('message_start', { message: { id, type: 'message', role: 'assistant', model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
        send('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id, name: call.tool, input: {} } : { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: call
          ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } : { type: 'text_delta', text: answer } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
        send('message_stop', {});
      }
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, outputs, requests, close: () => server.close() };
}

/** 가짜 클라이언트 자리에 실제 프로그램을 부르는 껍데기를 놓는다. */
export async function useReal({ bin, program }: Awaited<ReturnType<typeof fakeClients>>, provider: Provider, real: string, port: number, name: string) {
  const script = provider === 'codex' ? `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const asked = new Map();
if (process.argv.includes('--version')) return void spawn(${JSON.stringify(real)}, ['--version'], { stdio: 'inherit' });
const child = spawn(${JSON.stringify(real)}, [...process.argv.slice(2), '-c', 'model_providers.mock={name="mock",base_url="http://127.0.0.1:${port}/v1",wire_api="responses"}', '-c', 'model_provider="mock"'], { stdio: ['pipe', 'pipe', 'ignore'] });
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  asked.set(id, method);
  child.stdin.write(line + '\\n');
}).on('close', () => child.stdin.end());
createInterface({ input: child.stdout }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  const answers = { 'account/read': ${JSON.stringify({ requiresOpenaiAuth: true, ...codexLogin(name) })}, 'account/rateLimits/read': { ordinaryUsageAllowed: true, rateLimits: { credits: { hasCredits: false, unlimited: false, balance: null } } } };
  const result = method === undefined && answers[asked.get(id)];
  console.log(result ? JSON.stringify({ id, result }) : line);
});
child.on('exit', (code) => process.exit(code ?? 1));
` : `#!/bin/sh
if [ "$1" = auth ]; then
  printf '{"configDirectory":"%s",%s' "$CLAUDE_CONFIG_DIR" ${`'${JSON.stringify({ apiProvider: 'firstParty', ...claudeLogin(name) }).slice(1)}'`}
  exit 0
fi
export ANTHROPIC_BASE_URL=http://127.0.0.1:${port} CLAUDE_CODE_OAUTH_TOKEN=test-token
exec ${JSON.stringify(real)} "$@"
`;
  await writeFile(program(provider), script);
  await chmod(program(provider), 0o755);
  // Claude Code는 로그인을 찾으려고 security를 부른다. 시험이 이 Mac의 키체인에 닿지 않게 없다고 답한다.
  await writeFile(join(bin, 'security'), '#!/bin/sh\nexit 44\n');
  await chmod(join(bin, 'security'), 0o755);
  return dirname(dirname(real));
}
