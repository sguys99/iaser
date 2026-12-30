import { randomUUID } from 'node:crypto';
import type { State, StepInput } from '@iaser/contract';
import type { SupabaseClient } from '@supabase/supabase-js';

// DB 없이 순환을 돌리는 서버의 작은 대역. 규격 전체의 판정은 임시 Supabase와 도는 시험이 본다.

export interface Run { runId: string; input: StepInput; state: State; code?: string; seq: number; epoch: number; cost: string; past: State[]; claimId?: unknown; dispatchId?: unknown; approval?: { id: string; cost: string } }

/** 규격 5장의 상태 전이 가운데 순환이 만나는 것만 흉내 낸다. */
export function standIn(defaults: { deviceId: string; checkSetRef: string }) {
  const runs = new Map<string, Run>();
  const events = new Map<string, { body: string; answer: object }>();
  const state = {
    calls: [] as { op: string; body: Record<string, unknown> }[],
    /** 연산마다 처리한 뒤 답을 버릴 횟수. */
    lose: {} as Record<string, number>,
    down: false, refuseDispatch: false, denied: new Set<string>(), blocked: undefined as string | undefined, billing: 'included',
    /** 연산을 처리하기 바로 전에 부른다. */
    before: undefined as ((op: string, run?: Run) => unknown) | undefined,
  };
  const move = (run: Run, to: State, code?: string) => { Object.assign(run, { state: to, code, seq: run.seq + 1 }); run.past.push(to); };
  const status = (run: Run) => ({ seq: run.seq, state: run.state, ...(run.code && { code: run.code }) });
  const handle = (op: string, body: Record<string, unknown>): object | unknown[] | number => {
    if (op === 'next_steps') return [...runs.values()].filter((run) => run.state === 'queued').map(({ input }) => input.stepId);
    if (op === 'requeue_waiting') {
      const found = [...runs.values()].filter((run) => run.input.accountId === body.p_account_id && run.state === 'waiting' && run.code === body.p_code);
      for (const run of found) move(run, 'queued');
      return found.length;
    }
    const { id } = body;
    if (op === 'resolve') {
      const run = [...runs.values()].find(({ input }) => input.stepId === body.stepId)!;
      if (state.denied.has(run.input.stepId)) return { id, code: 'ACCESS_DENIED' };
      return { id, runId: run.runId, attempt: 1, ...status(run), ...(run.state === 'queued' && { input: run.input }) };
    }
    const run = runs.get(String(body.runId));
    if (!run) return { id, code: 'ACCESS_DENIED' };
    const reject = (code: string) => ({ id, code, state: run.state, seq: run.seq });
    if (op === 'lookup') {
      return { id, ...status(run), events: [], ...(['reconciling', 'cancel_pending'].includes(run.state) && { lookupSeq: run.seq }), ...(run.state === 'dispatching' && { cost: run.cost }),
        ...(['dispatching', 'running', 'reconciling', 'cancel_pending'].includes(run.state) && { epoch: run.epoch }) };
    }
    if (op === 'claim') {
      if (state.blocked) return reject(state.blocked);
      if (run.state === 'queued') { move(run, 'claimed'); run.epoch += 1; run.claimId = id; }
      else if (run.state !== 'claimed' || run.claimId !== id) return reject('STALE_INPUT');
      return { id, ...status(run), epoch: run.epoch, leaseUntil: new Date(Date.now() + 60_000).toISOString(), ...(run.approval && { approvalId: run.approval.id }) };
    }
    if (op === 'dispatch') {
      if (run.state === 'dispatching' && run.dispatchId === id && run.epoch === body.epoch) return state.refuseDispatch ? reject('STALE_INPUT') : { id, ...status(run) };
      if (run.state !== 'claimed' || run.epoch !== body.epoch) return reject('STALE_INPUT');
      const cost = [body.cost, state.billing].includes('extra') ? 'extra' : body.cost === 'included' && state.billing === 'included' ? 'included' : 'unknown';
      if (cost !== 'included' && !(run.approval && run.approval.id === body.approvalId && run.approval.cost === cost)) {
        move(run, 'waiting', cost === 'extra' ? 'EXTRA_COST' : 'COST_UNKNOWN');
        return { id, ...status(run) };
      }
      run.cost = cost;
      run.dispatchId = id;
      move(run, 'dispatching');
      return { id, ...status(run) };
    }
    const text = JSON.stringify({ ...body, id: undefined });
    const past = events.get(String(body.eventId));
    if (past) return past.body === text ? { ...past.answer, id } : reject('ID_CONFLICT');
    if (body.epoch !== run.epoch) return reject('STALE_INPUT');
    if (!['claimed', 'dispatching', 'running', 'reconciling', 'cancel_pending'].includes(run.state)) return reject('ALREADY_FINISHED');
    if (op === 'progress') move(run, run.state === 'cancel_pending' ? 'cancel_pending' : 'running');
    else if (op === 'cancelResult') move(run, 'cancelled');
    else if (op === 'result') {
      const { verified, failed } = body.summary as { verified: boolean; failed?: number };
      move(run, verified ? 'succeeded' : 'failed', verified ? undefined : failed ? 'CHECK_FAILED' : 'PROVIDER_FAILED');
    } else if (body.code === 'TIMEOUT') move(run, run.state === 'cancel_pending' ? 'cancel_pending' : 'reconciling', 'TIMEOUT');
    else if (body.code !== 'RESULT_UNKNOWN') {
      const waits = run.state === 'claimed' && ['AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED'].includes(String(body.code));
      move(run, waits ? 'waiting' : body.code === 'NOT_SENT' && run.state === 'cancel_pending' ? 'cancelled' : 'failed', String(body.code));
    }
    const answer = { id, ...status(run), ...(op === 'result' && { merge: 'held' }) };
    events.set(String(body.eventId), { body: text, answer });
    return answer;
  };
  const client = {
    rpc: async (op: string, body: Record<string, unknown> = {}) => {
      if (state.down) return { data: null, error: { message: 'Error: OFFLINE' } };
      await state.before?.(op, runs.get(String(body.runId)));
      state.calls.push({ op, body });
      const data = structuredClone(handle(op, body));
      if (state.lose[op]) {
        state.lose[op] -= 1;
        return { data: null, error: { message: 'Error: OFFLINE' } };
      }
      return { data, error: null };
    },
  } as unknown as SupabaseClient;
  return {
    client, state, move, handle, runs,
    submit: (input: Partial<StepInput> & Pick<StepInput, 'accountId' | 'scopeRef' | 'baseVersion'>): Run => {
      const run: Run = {
        runId: randomUUID(), state: 'queued', seq: 1, epoch: 0, cost: 'included', past: [],
        input: {
          projectId: randomUUID(), windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, provider: 'codex', mode: 'write',
          location: 'mac', ...defaults, deadline: new Date(Date.now() + 3_600_000).toISOString(), instruction: '고쳐 줘', ...input,
        },
      };
      runs.set(run.runId, run);
      return run;
    },
    sent: (op: string) => state.calls.filter((call) => call.op === op).map(({ body }) => body),
  };
}
