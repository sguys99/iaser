import { rm } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { lockFile, privateDir } from './accounts.ts';
import { startRuns, type Runs } from './loop.ts';
import { cleanUp } from './scope.ts';
import { connect, sync, type Checks, type Config, type TokenStore } from './server.ts';

const POLL_MS = 60_000;
const RESUBSCRIBE_MS = 2_000;

const socketPath = (root: string) => join(root, 'runner.sock');

/** 상주 실행기에 계정을 다시 확인하라고 알린다. 실행기가 없으면 false다. 접속 자체가 신호이고 주고받는 내용은 없다. */
export const poke = (root: string) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection(socketPath(root), () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });

/** 실행기를 한 Mac에 하나만 띄운다. 둘이 같은 갱신 토큰을 쓰면 로그인이 끊긴다. 이미 있으면 ALREADY_RUNNING으로 던진다. */
export async function holdRunner(root: string, onPoke = () => {}): Promise<Server> {
  await privateDir(root);
  const held = lockFile(join(root, 'runner.lock'));
  if (!held) throw new Error('ALREADY_RUNNING');
  // 잠금을 쥐었으므로 남아 있는 소켓은 비정상 종료한 실행기의 것이다.
  await rm(socketPath(root), { force: true });
  return new Promise<Server>((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
      onPoke();
    });
    server.on('error', (error) => {
      held.close();
      reject(error);
    });
    server.on('close', () => held.close());
    server.listen(socketPath(root), () => resolve(server));
  });
}

/** 기기의 비공개 채널을 구독한다. 오래 쉰 뒤의 첫 구독은 MissingPartition으로 실패할 수 있어 끊기면 새 채널로 다시 구독한다. */
export function subscribe(client: SupabaseClient, deviceId: string, onEvent: () => void): () => Promise<void> {
  let current: RealtimeChannel | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const open = async () => {
    await client.realtime.setAuth();
    if (stopped) return;
    const channel = client.channel(`device:${deviceId}`, { config: { private: true } });
    current = channel;
    channel.on('broadcast', { event: '*' }, onEvent).subscribe((status) => {
      if (stopped || current !== channel) return;
      // 구독하기 전에 놓친 알림이 있을 수 있다.
      if (status === 'SUBSCRIBED') return onEvent();
      current = undefined;
      void client.removeChannel(channel);
      retry();
    });
  };
  const retry = () => {
    timer = setTimeout(() => void open().catch(retry), RESUBSCRIBE_MS);
  };
  void open().catch(retry);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await client.removeAllChannels();
  };
}

/**
 * 상주 실행기. 알림을 받으면 바로, 받지 못해도 1분마다 계정을 서버와 맞춘다. 앱 창과 무관하게 돈다.
 * 단계를 받아 실행하는 순환(loop.ts)은 계정을 처음 맞춘 뒤 따로 돈다. 로그인을 확인하느라 취소가 늦어지지 않게 한다.
 * 등록이 해제됐거나 로그인이 끝나면 'ended'로 끝난다. 서버에 닿지 못하면 끝내지 않고 계속 시도한다.
 */
export async function runDaemon(options: {
  root: string; config: Config; store: TokenStore; log: (line: string) => void; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
}): Promise<'ended' | 'stopped'> {
  const { root, config, store, log, signal, env } = options;
  const checks: Checks = new Map();
  let pending: boolean;
  let recheck = false;
  let wake = () => {};
  let runs: Runs | undefined;
  const again = () => {
    pending = true;
    wake();
    runs?.tick();
  };
  const server = await holdRunner(root, () => {
    // 지금 확인하던 결과가 뒤늦게 적힐 수 있어 다음 차례를 시작할 때 비운다.
    recheck = true;
    again();
    runs?.recheck();
  });
  signal?.addEventListener('abort', () => {
    again();
    // 계정을 확인하는 중이어도 돌던 실행부터 멈춘다. launchd는 20초 뒤에 강제로 끝낸다.
    void runs?.stop();
  });
  let client: SupabaseClient | undefined;
  let unsubscribe: (() => Promise<void>) | undefined;
  let offline = false;
  try {
    if (!(await cleanUp(root).catch(() => false))) log('지난 실행기가 남긴 프로세스나 임시 폴더를 모두 치우지 못했습니다.');
    while (!signal?.aborted) {
      pending = false;
      if (recheck) checks.clear();
      recheck = false;
      try {
        client ??= await connect(config, store);
        if (!(await sync(client, root, config.deviceId, checks, log, env))) {
          log('이 Mac의 등록이 끝났습니다. 다시 쓰려면 register를 실행하세요. 다시 등록하면 이 Mac의 기존 계정이 모두 해제됩니다.');
          return 'ended';
        }
        unsubscribe ??= subscribe(client, config.deviceId, again);
        if (!signal?.aborted) runs ??= await startRuns({ root, client, deviceId: config.deviceId, checks, log, env });
        if (offline) log('서버에 다시 연결했습니다.');
        offline = false;
      } catch (error) {
        const code = /^[A-Z_]+$/.test((error as Error).message) ? (error as Error).message : 'LOCAL_FAILED';
        if (!offline) log(`서버와 맞추지 못했습니다(${code}). 계속 다시 시도합니다.`);
        offline = true;
      }
      if (pending) continue;
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, POLL_MS);
      });
      clearTimeout(timer);
    }
    return 'stopped';
  } finally {
    await unsubscribe?.();
    await runs?.stop();
    await client?.auth.stopAutoRefresh();
    server.close();
  }
}
