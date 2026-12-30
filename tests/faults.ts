import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, type Provider, type StepInput } from '@iaser/contract';
import { addCheckSet, addFolder } from '@iaser/runner';
import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { startRuns } from '../apps/runner/src/loop.ts';
import { marked } from '../apps/runner/src/processes.ts';
import { openNet, type Fault, type Upstream } from './faultNet.ts';
import { FIX, loopSetup } from './loopSetup.ts';

// 연결 단절, 강제 종료와 실행기 두 대의 경합. 서버 대역(macOS)과 임시 Supabase(CI)에서 같은 시나리오를 돌린다.
// 전송 횟수는 실행기의 말이 아니라 가짜 공급자가 받은 지시의 수로 센다.

export type Setup = Awaited<ReturnType<typeof loopSetup>>;
type Input = Pick<StepInput, 'accountId' | 'provider' | 'scopeRef' | 'baseVersion' | 'checkSetRef' | 'instruction'>;
export interface Backend {
  deviceId: string; key: string; token: string; upstream: Upstream;
  account: (provider: Provider) => Promise<string>;
  /** 접수하고 시도 ID를 돌려준다. */
  submit: (input: Input) => Promise<string>;
  /** `<상태> <코드>` */
  state: (runId: string) => Promise<string>;
  cancel: (runId: string) => Promise<unknown>;
  /** 선점 기한이 지난 것으로 한다. */
  expire: (runId: string) => Promise<unknown>;
  /** 호출을 허용한 횟수. */
  allowed: (runId: string) => Promise<number>;
}

/** 어디에도 새면 안 되는 지시문. */
const SECRET = '새면안되는지시문';
const DONE = 'succeeded';
const UNSENT = 'failed NOT_SENT';
const soon = { timeout: 100_000, interval: 100 };
const there = (path: string) => access(path).then(() => true, () => false);

export function faults(title: string, available: boolean, open: (set: Setup) => Promise<Backend>) {
  describe.skipIf(!available)(title, () => {
    let set: Setup;
    let backend: Backend;
    let net: Awaited<ReturnType<typeof openNet>>;
    let gate: string;
    const cleanups: (() => unknown)[] = [];
    const logs: string[] = [];
    const roots: string[] = [];

    beforeEach(async () => {
      set = await loopSetup();
      cleanups.push(set.remove);
      backend = await open(set);
      net = await openNet(backend.upstream);
      cleanups.push(net.close);
      gate = join(set.fake.root, 'gate');
      await mkdir(gate);
      // hold가 있는 동안 끝나지 않는 검사. 재현과 필수 검사를 겸한다.
      await writeFile(join(gate, 'gate.cjs'), `const { existsSync } = require('node:fs');
        while (existsSync(__dirname + '/hold')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        process.exit(existsSync('메모.txt') ? 0 : 1);`);
      roots.splice(0, roots.length, set.fake.root);
      logs.length = 0;
    });
    afterEach(async () => {
      for (const clean of cleanups.splice(0).reverse()) await clean();
      const said = JSON.stringify([logs, net.sent]);
      for (const text of [SECRET, '메모', 'real-session', ...roots]) expect(said, text).not.toContain(text);
    }, 60_000);

    const ready = async (provider: Provider = 'codex') => {
      const accountId = await backend.account(provider);
      await set.account(accountId, provider);
      const { workspace, base } = await set.folder();
      roots.push(workspace);
      const { scopeRef } = await addFolder(set.fake.root, workspace, [gate, dirname(dirname(process.execPath))]);
      const checkSetRef = await addCheckSet(set.fake.root, [[process.execPath, join(gate, 'gate.cjs')]]);
      const submit = (change: Partial<Input> = {}) => backend.submit({ accountId, provider, scopeRef, baseVersion: base, checkSetRef, instruction: SECRET, ...change });
      return { accountId, workspace, submit, sent: async () => (await set.fake.sent(accountId)).length };
    };
    const begin = async (from: Pick<Setup, 'fake' | 'connectors'> = set) => {
      const client = createClient(net.url, backend.key, { accessToken: () => Promise.resolve(backend.token) });
      const runs = await startRuns({
        root: from.fake.root, client, deviceId: backend.deviceId, checks: new Map(), log: (line) => logs.push(line), env: from.fake.env, connectors: from.connectors,
      });
      const timer = setInterval(runs.tick, 200);
      const stop = () => {
        clearInterval(timer);
        return runs.stop();
      };
      cleanups.push(stop);
      return stop;
    };
    /** 상주 실행기와 같은 순서로 도는 별도 프로세스. */
    const launch = () => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('R01.process.ts', import.meta.url)), JSON.stringify({
        root: set.fake.root, url: net.url, key: backend.key, token: backend.token, deviceId: backend.deviceId, env: set.fake.env,
      })], { stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => logs.push(text));
      const exited = once(child, 'exit');
      const kill = async () => {
        child.kill('SIGKILL');
        await exited;
      };
      cleanups.push(kill);
      return { kill, exited };
    };
    const jobs = () => readdir(join(set.fake.root, 'jobs')).catch(() => []);
    /** 조건에 맞는 요청을 times번 끊는다. 다 끊었는지 답한다. */
    const drop = (times: number, matches: (at: Parameters<Fault>[0]) => boolean) => {
      let left = times;
      net.fault = (at) => {
        if (left === 0 || !matches(at)) return undefined;
        left -= 1;
        return 'drop';
      };
      return () => left === 0;
    };
    /** 상태를 기다린다. 다 끊은 뒤에도 선점에 머물면 기한을 넘긴다. */
    const settled = async (runId: string, expected: string, dropped = () => false) => {
      let held = 0;
      await expect.poll(async () => {
        const now = await backend.state(runId);
        held = now === 'claimed' && dropped() ? held + 1 : 0;
        // 정상으로 지나가는 선점과 구분하려고 잠시 지켜본다.
        if (held === 30) await backend.expire(runId);
        return now;
      }, soon).toBe(expected);
    };

    describe('연결 단절', () => {
      const asking = ({ op, data, phase, body }: Parameters<Fault>[0], runId: string) => op === 'lookup' && body.runId === runId && (phase === 'before' || (data as { state?: string }).state === 'dispatching');
      test.each<[string, 'before' | 'after', number, string, number]>([
        ['next_steps', 'before', 2, DONE, 1], ['next_steps', 'after', 1, DONE, 1], ['resolve', 'before', 1, DONE, 1], ['resolve', 'after', 1, DONE, 1],
        ['claim', 'before', 1, DONE, 1], ['claim', 'after', 1, DONE, 1], ['claim', 'before', 3, DONE, 1], ['claim', 'after', 3, DONE, 1],
        ['dispatch', 'before', 1, DONE, 1], ['dispatch', 'after', 1, DONE, 1], ['dispatch', 'before', 3, DONE, 1], ['dispatch', 'after', 3, UNSENT, 0],
        ['lookup', 'before', 1, DONE, 1], ['lookup', 'after', 1, DONE, 1], ['lookup', 'before', 3, UNSENT, 0], ['lookup', 'after', 3, UNSENT, 0],
        ['progress', 'before', 4, DONE, 1], ['progress', 'after', 4, DONE, 1], ['result', 'before', 4, DONE, 1], ['result', 'after', 4, DONE, 1],
      ])('%s을(를) %s에서 %i번 끊으면 %s, 전송 %i번', async (op, phase, times, expected, sends) => {
        const { submit, sent } = await ready();
        const runId = await submit();
        let allowed = false;
        const dropped = drop(times, (at) => {
          if (at.op === 'dispatch' && at.phase === 'after') allowed = true;
          return op === 'lookup' ? allowed && at.phase === phase && asking(at, runId) : at.op === op && at.phase === phase;
        });
        await begin();
        await settled(runId, expected, dropped);
        await expect.poll(jobs, soon).toEqual([]);
        expect(dropped(), '정한 만큼 끊었다').toBe(true);
        expect([await sent(), await backend.allowed(runId)]).toEqual([sends, 1]);
        const events = net.sent.filter((each) => each.op === 'result').map(({ body }) => body.eventId);
        expect(new Set(events).size).toBe(sends);
      }, 120_000);

      test.each(['before', 'after'] as const)('보내기 전의 error를 %s에서 끊어도 이유를 보고한다', async (phase) => {
        for (const times of [1, 3]) {
          const { submit, sent } = await ready();
          const runId = await submit({ checkSetRef: 'checks1' });
          const dropped = drop(times, (at) => at.op === 'error' && at.phase === phase);
          const stop = await begin();
          await settled(runId, 'failed CHECK_MISSING', dropped);
          await expect.poll(dropped, soon).toBe(true);
          expect([await sent(), await backend.allowed(runId)]).toEqual([0, 0]);
          await stop();
        }
      }, 200_000);

      test.each(['before', 'after'] as const)('결과를 모른다는 error를 %s에서 끊어도 곧 조회 대기로 두고 다시 보내지 않는다', async (phase) => {
        const { accountId, submit, sent } = await ready();
        await set.fake.plan(accountId, { ...FIX, die: true });
        const runId = await submit();
        const dropped = drop(4, (at) => at.op === 'error' && at.phase === phase);
        await begin();
        await settled(runId, 'reconciling TIMEOUT');
        await expect.poll(() => net.sent.some(({ op, body }) => op === 'error' && body.code === 'RESULT_UNKNOWN'), soon).toBe(true);
        expect([dropped(), await sent(), await backend.allowed(runId), (await jobs()).length]).toEqual([true, 1, 1, 1]);
      }, 120_000);

      test.each(['before', 'after'] as const)('cancelResult를 %s에서 끊어도 멈춘 것을 한 번만 확정한다', async (phase) => {
        const { accountId, submit, sent } = await ready();
        await set.fake.plan(accountId, { ...FIX, hang: true });
        const runId = await submit();
        const dropped = drop(4, (at) => at.op === 'cancelResult' && at.phase === phase);
        await begin();
        await settled(runId, 'running');
        await backend.cancel(runId);
        await settled(runId, 'cancelled');
        await expect.poll(jobs, soon).toEqual([]);
        expect([dropped(), await sent()]).toEqual([true, 1]);
        expect(new Set(net.sent.filter(({ op }) => op === 'cancelResult').map(({ body }) => body.eventId)).size).toBe(1);
      }, 120_000);

      test('늦게 온 작은 순번의 조회 답으로 돌고 있는 실행을 멈추지 않는다', async () => {
        const { accountId, submit, sent } = await ready();
        await set.fake.plan(accountId, { sh: 'sleep 2; echo 1 > 메모.txt' });
        const runId = await submit();
        let old = 0;
        net.fault = ({ op, phase, data }) => {
          const now = data as { state?: string } | undefined;
          if (op !== 'lookup' || phase !== 'after' || now?.state !== 'running') return undefined;
          old += 1;
          return old % 2 ? undefined : { data: { ...now, seq: 1, state: 'queued', events: [] } };
        };
        await begin();
        await settled(runId, DONE);
        expect(old).toBeGreaterThan(1);
        expect(await sent()).toBe(1);
      }, 120_000);

      test('허용한 답이 선점 기한보다 늦게 오면 버린다', async () => {
        const { submit, sent } = await ready();
        const runId = await submit();
        const now = Date.now;
        cleanups.push(() => { Date.now = now; });
        net.fault = ({ op, phase }) => {
          if (op === 'dispatch' && phase === 'after') Date.now = () => now() + 61_000;
        };
        await begin();
        await settled(runId, UNSENT);
        expect(await sent()).toBe(0);
      }, 120_000);
    });

    describe('SIGKILL', () => {
      /** 이 요청에서 실행기를 죽인다. after면 서버는 처리한 뒤다. */
      const at = (op: string, phase: 'before' | 'after', state?: string) => (kill: () => Promise<void>) => new Promise<void>((resolve) => {
        net.fault = async (each) => {
          if (each.op !== op || each.phase !== phase || (state && (each.data as { state?: string }).state !== state)) return undefined;
          net.fault = undefined;
          await kill();
          resolve();
          return 'drop';
        };
      });
      const checking = async () => (await marked((line) => line.includes(join(gate, 'gate.cjs')))).length > 0;

      test('재현하는 동안 죽으면 처음부터 다시 해 한 번만 보낸다', async () => {
        const { submit, sent } = await ready();
        await writeFile(join(gate, 'hold'), '');
        const runId = await submit();
        const { kill } = launch();
        await expect.poll(checking, soon).toBe(true);
        await kill();
        await rm(join(gate, 'hold'));
        expect([await backend.state(runId), await sent()]).toEqual(['queued', 0]);
        launch();
        await settled(runId, DONE);
        expect([await sent(), await backend.allowed(runId)]).toEqual([1, 1]);
      }, 120_000);

      test.each<[string, string, ReturnType<typeof at>, number, number]>([
        ['선점한 뒤', DONE, at('claim', 'after'), 1, 1],
        ['허용을 묻기 전', DONE, at('dispatch', 'before'), 1, 1],
        ['허용한 뒤', UNSENT, at('dispatch', 'after'), 0, 1],
        ['마지막 확인의 답을 받기 전', UNSENT, at('lookup', 'after', 'dispatching'), 0, 1],
        ['진행을 보고하는 동안', 'reconciling TIMEOUT', at('progress', 'after'), 1, 1],
        ['결과를 보고하기 전', DONE, at('result', 'before'), 1, 1],
        ['결과를 보고한 뒤', DONE, at('result', 'after'), 1, 1],
      ])('%s 죽으면 %s', async (name, expected, killAt, sends, allowed) => {
        const { accountId, submit, sent } = await ready();
        if (name.startsWith('진행')) await set.fake.plan(accountId, { ...FIX, hang: true });
        const runId = await submit();
        const { kill } = launch();
        await killAt(kill);
        const reported = net.sent.find(({ op }) => op === 'result')?.body;
        launch();
        await settled(runId, expected, () => true);
        if (!expected.startsWith('reconciling')) await expect.poll(jobs, soon).toEqual([]);
        expect([await sent(), await backend.allowed(runId)]).toEqual([sends, allowed]);
        for (const { body } of net.sent.filter(({ op }) => reported && op === 'result')) expect({ ...body, id: 0 }).toEqual({ ...reported, id: 0 });
      }, 120_000);

      describe.each(PROVIDERS)('%s', (provider) => {
        test.each([['기록한 뒤 보내기 전', 0], ['보낸 뒤', 1]] as const)('%s 죽으면 남은 공급자를 끝내고 조회 대기에 두며 다시 보내지 않는다', async (name, sends) => {
          const { accountId, submit, sent } = await ready(provider);
          await set.fake.plan(accountId, { ...FIX, hang: true, deaf: true });
          const holding = join(set.fake.home(accountId), 'hold-send');
          if (sends === 0) await writeFile(holding, '');
          const runId = await submit();
          const { kill } = launch();
          const call = join(set.fake.root, 'runs', runId, 'call.json');
          await expect.poll(async () => await there(call) && (sends === 0 || await sent() === 1), soon).toBe(true);
          await kill();
          const { sessionRef } = JSON.parse(await readFile(call, 'utf8')) as { sessionRef: string };
          launch();
          await expect.poll(() => net.sent.some(({ op, body }) => op === 'error' && body.code === 'RESULT_UNKNOWN'), soon).toBe(true);
          expect(await marked((line) => line.includes(sessionRef)), name).toEqual([]);
          await rm(holding, { force: true });
          await new Promise((resolve) => { setTimeout(resolve, 2_000); });
          expect([await backend.state(runId), await sent(), await backend.allowed(runId)]).toEqual(['reconciling TIMEOUT', sends, 1]);
        }, 120_000);
      });

      test('검사하는 동안 죽으면 공급자를 다시 부르지 않고 검사부터 이어 간다', async () => {
        const { accountId, submit, sent } = await ready();
        // 재현이 끝난 뒤에 멈춤 표시를 만든다.
        await set.fake.plan(accountId, { sh: `echo 1 > 메모.txt; touch '${join(gate, 'hold')}'` });
        const runId = await submit();
        const { kill } = launch();
        await expect.poll(async () => await there(join(set.fake.root, 'runs', runId, 'verify.json')) && await checking(), soon).toBe(true);
        await kill();
        await rm(join(gate, 'hold'));
        launch();
        await settled(runId, DONE);
        expect([await sent(), await backend.allowed(runId)]).toEqual([1, 1]);
      }, 120_000);

      test('검사하다 죽은 사이에 취소되면 검사를 더 하지 않고 취소로 끝낸다', async () => {
        const { accountId, submit, sent } = await ready();
        await set.fake.plan(accountId, { sh: `echo 1 > 메모.txt; touch '${join(gate, 'hold')}'` });
        const runId = await submit();
        const { kill } = launch();
        await expect.poll(async () => await there(join(set.fake.root, 'runs', runId, 'verify.json')) && await checking(), soon).toBe(true);
        await kill();
        await backend.cancel(runId);
        // 끝나지 않는 검사를 그대로 두어, 다시 검사하면 멈춘다.
        launch();
        await settled(runId, 'cancelled');
        expect([await sent(), await checking()]).toEqual([1, false]);
      }, 120_000);
    });

    describe('실행기 두 대', () => {
      /** 같은 계정, 폴더와 검사를 아는 다른 등록부. */
      const twin = async (accountId: string) => {
        const other = await loopSetup();
        cleanups.push(other.remove);
        roots.push(other.fake.root);
        await other.account(accountId, 'codex');
        for (const name of ['folders.json', 'check-sets.json']) await copyFile(join(set.fake.root, name), join(other.fake.root, name));
        return other;
      };
      /** 두 실행기가 같은 단계를 받게 하고, op을 둘 다 보낼 때까지 붙잡았다가 함께 놓는다. */
      const together = (op: string, stepIds: unknown[], held = new Set<unknown>()) => {
        let release = () => {};
        const both = new Promise<void>((resolve) => { release = resolve; });
        net.fault = async (at) => {
          if (at.op === 'next_steps' && at.phase === 'after') return { data: stepIds };
          if (at.op !== op || at.phase !== 'before') return undefined;
          held.add(at.body.id);
          if (held.size >= 2) release();
          await Promise.race([both, new Promise((resolve) => { setTimeout(resolve, 5_000); })]);
          return undefined;
        };
      };

      test.each([['다른 등록부', false], ['같은 등록부', true]])('%s로 동시에 선점해도 한 번만 허용받고 한 번만 보낸다', async (_, same) => {
        for (let round = 0; round < 3; round += 1) {
          const { accountId, workspace, submit, sent } = await ready();
          const other = same ? undefined : await twin(accountId);
          const before = net.sent.length;
          const runId = await submit();
          const { data: stepId } = await backend.upstream('step', { runId }, {});
          together('claim', [stepId]);
          const stops = [await begin(), await begin(other)];
          // 상주 실행기는 등록부를 잠가 두 대가 뜨지 않는다. 그래도 겹치면 진 쪽이 폐기한 기록이 이긴 쪽의 전송을 막을 수 있다. 두 번 보내지는 않는다.
          if (same) await expect.poll(() => backend.state(runId), soon).toMatch(/^(succeeded|failed NOT_SENT)$/);
          else await settled(runId, DONE);
          const done = await backend.state(runId) === DONE;
          const claims = net.sent.slice(before).filter(({ op }) => op === 'claim');
          expect(new Set(claims.map(({ body }) => body.id)).size, '둘 다 선점을 시도했다').toBeGreaterThan(1);
          expect([await sent() + (other ? (await other.fake.sent(accountId)).length : 0), same ? await backend.allowed(runId) <= 1 : await backend.allowed(runId)]).toEqual([done ? 1 : 0, same || 1]);
          for (const stop of stops) await stop();
          expect(await there(join(workspace, '메모.txt'))).toBe(done);
          net.fault = undefined;
        }
      }, 200_000);

      test('기한이 지난 선점의 늦은 호출 요청은 새 선점이 받은 허용을 가로채지 못한다', async () => {
        const { accountId, submit, sent } = await ready();
        const other = await twin(accountId);
        const runId = await submit();
        const { data: stepId } = await backend.upstream('step', { runId }, {});
        let late: (() => void) | undefined;
        net.fault = async ({ op, phase, body }) => {
          if (op === 'next_steps' && phase === 'after') return { data: [stepId] };
          if (op !== 'dispatch' || phase !== 'before' || body.epoch !== 1) return undefined;
          await new Promise<void>((resolve) => { late = resolve; });
          return undefined;
        };
        await begin();
        await expect.poll(() => late !== undefined, soon).toBe(true);
        await backend.expire(runId);
        // 새 선점은 호출을 허용받고 실행하는 중이다.
        await other.fake.plan(accountId, { sh: 'sleep 6; echo 1 > 메모.txt' });
        await begin(other);
        await settled(runId, 'running');
        late!();
        await settled(runId, DONE);
        await expect.poll(jobs, soon).toEqual([]);
        expect([await sent(), (await other.fake.sent(accountId)).length, await backend.allowed(runId)]).toEqual([0, 1, 1]);
      }, 120_000);
    });

    describe('깨진 기록', () => {
      test('형식이 다른 실행 기록이 있어도 다른 단계를 처리하고, 그 시도는 다시 보내지 않는다', async () => {
        const dir = join(set.fake.root, 'jobs');
        await mkdir(dir);
        const broken = ['{', 'null', '[]', '{}', '', '"글"'].map((text) => [randomUUID(), text] as const);
        for (const [id, text] of broken) await writeFile(join(dir, `${id}.json`), text);
        for (const change of [{}, { reports: [] }, { reports: {} }, { reports: [], step: null }]) {
          const id = randomUUID();
          await writeFile(join(dir, `${id}.json`), JSON.stringify({ runId: id, epoch: 1, ...change }));
        }
        const { submit, sent } = await ready();
        const runId = await submit();
        await begin();
        await settled(runId, DONE);
        expect(await sent()).toBe(1);
        expect(logs.filter((line) => line.includes('기록이 깨져')).length).toBe(10);
      }, 120_000);

      test('서버가 답하지 못하는 단계가 있어도 뒤의 단계를 처리한다', async () => {
        const { submit, sent } = await ready();
        const { data: stuck } = await backend.upstream('step', { runId: await submit() }, {});
        const runId = await submit();
        net.fault = ({ op, body }) => (op === 'resolve' && body.stepId === stuck ? 'drop' : undefined);
        await begin();
        await settled(runId, DONE);
        expect(await sent()).toBe(1);
      }, 120_000);

      test.each(['folders.json', 'check-sets.json'])('%s이 깨졌으면 보내지 않고 이유를 보고한다', async (name) => {
        const { submit, sent } = await ready();
        const runId = await submit();
        const path = join(set.fake.root, name);
        const kept = JSON.parse(await readFile(path, 'utf8')) as object;
        const another = await submit();
        const expected = name === 'folders.json' ? 'failed ACCESS_DENIED' : 'failed CHECK_MISSING';
        await writeFile(path, '{"');
        const stop = await begin();
        await settled(runId, expected);
        await settled(another, expected);
        await stop();
        await writeFile(path, JSON.stringify(Object.fromEntries(Object.keys(kept).map((ref) => [ref, {}]))));
        const last = await submit();
        await begin();
        await settled(last, expected);
        expect(await sent()).toBe(0);
      }, 120_000);

      test('허용받은 뒤 전송 기록을 적지 못하면 보내지 않고, 적을 수 있게 되면 폐기했다고 보고한다', async () => {
        const { submit, sent } = await ready();
        const runId = await submit();
        const runs = join(set.fake.root, 'runs');
        net.fault = async ({ op, phase }) => {
          if (op === 'dispatch' && phase === 'after') await writeFile(runs, '');
        };
        await begin();
        await expect.poll(() => logs.some((line) => line.includes('LOCAL_FAILED') || line.includes('처리하지 못했습니다')), soon).toBe(true);
        expect([await backend.state(runId), await sent()]).toEqual(['dispatching', 0]);
        await rm(runs);
        await settled(runId, UNSENT);
        expect(await sent()).toBe(0);
      }, 120_000);

      test('보낸 뒤 디스크에 더 적지 못해도 규격의 코드로 끝내고, 다시 켜도 다시 보내지 않는다', async () => {
        const { submit, sent } = await ready();
        const runId = await submit();
        const locked = [join(set.fake.root, 'runs', runId), join(set.fake.root, 'jobs')];
        const lock = (mode: number) => Promise.all(locked.map((path) => chmod(path, mode)));
        net.fault = async ({ op, phase }) => {
          if (op === 'progress' && phase === 'before') await lock(0o500);
        };
        const stop = await begin();
        try {
          await settled(runId, 'failed CHECK_MISSING');
        } finally {
          await stop();
          net.fault = undefined;
          await lock(0o700);
        }
        expect(logs.filter((line) => line.includes('여유 공간'))).toHaveLength(1);
        expect(await jobs()).toEqual([`${runId}.json`]);
        await begin();
        await expect.poll(jobs, soon).toEqual([]);
        expect([await sent(), await backend.allowed(runId), await backend.state(runId)]).toEqual([1, 1, 'failed CHECK_MISSING']);
      }, 120_000);
    });

    test('풀렸다고 답하지만 실행하면 다시 막히는 로그인은 한 번만 되돌린다', async () => {
      const { accountId, submit, sent } = await ready();
      // 조회에는 로그인됐다고 하고 실행할 프로세스에서만 로그아웃이라고 답한다.
      await set.fake.plan(accountId, { login: { account: null } });
      const runId = await submit();
      await begin();
      const claims = () => net.sent.filter(({ op }) => op === 'claim').length;
      await expect.poll(claims, soon).toBe(2);
      await settled(runId, 'waiting AUTH_EXPIRED');
      await new Promise((resolve) => { setTimeout(resolve, 5_000); });
      expect([claims(), net.sent.filter(({ op }) => op === 'requeue_waiting').length, await sent(), await backend.allowed(runId)]).toEqual([2, 1, 0, 0]);
    }, 120_000);
  });
}
