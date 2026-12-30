import { randomUUID } from 'node:crypto';
import { faults } from './faults.ts';
import { standIn } from './standIn.ts';

// 서버 대역과 도는 장애 시험. 검사 명령의 격리(sandbox-exec)가 있는 macOS에서만 돈다. 같은 시나리오를 R01.fault.db.test.ts가 임시 Supabase와 돌린다.

faults('장애와 경합 (서버 대역, macOS에서만)', process.platform === 'darwin', async (set) => {
  const deviceId = randomUUID();
  const server = standIn({ deviceId, checkSetRef: set.checkSetRef });
  const run = (runId: string) => server.runs.get(runId)!;
  return {
    deviceId, key: 'key', token: 'token',
    upstream: async (op, body) => ({ status: 200, data: op === 'step' ? run(String(body.runId)).input.stepId : server.handle(op, body) }),
    account: async () => randomUUID(),
    submit: async (input) => server.submit(input).runId,
    state: async (runId) => [run(runId).state, run(runId).code].filter(Boolean).join(' '),
    cancel: async (runId) => server.move(run(runId), 'cancel_pending'),
    expire: async (runId) => server.move(run(runId), 'queued'),
    allowed: async (runId) => run(runId).past.filter((state) => state === 'dispatching').length,
  };
});
