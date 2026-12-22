import type { Clock, Cost, Provider } from '@iaser/contract';
import type { Connector, ConnectorResult, ConnectorRun } from '@iaser/runner';

/** 외부를 호출하지 않는 커넥터. 중복 실행을 드러내기 위해 같은 runId도 부를 때마다 센다. */
export function fakeProvider(options: {
  provider: Provider;
  clock: Clock;
  cost?: Cost;
  /** 쓰기 단계에서 작업 사본에 할 수정. 읽기 전용 단계에서는 부르지 않는다. */
  edit?: (workspace: string) => Promise<void>;
}) {
  const { provider, clock, cost = 'included', edit } = options;
  const calls: { runId: string; accountId: string; mode: ConnectorRun['mode']; at: string }[] = [];
  /** 구독에 포함되지 않았거나 포함 여부를 모르는 호출. */
  const charges: { runId: string; cost: Cost }[] = [];
  const results = new Map<string, ConnectorResult>();

  const connector: Connector = {
    provider,
    async start({ runId, accountId, mode, workspace }) {
      calls.push({ runId, accountId, mode, at: clock().toISOString() });
      if (cost !== 'included') charges.push({ runId, cost });
      if (mode === 'write') await edit?.(workspace);
      const result: ConnectorResult = {
        cost,
        sessionRef: `fake-${provider}-${calls.length}`,
        stop: { reason: 'finished', evidence: '가짜 공급자 종료' },
        output: '가짜 응답',
      };
      results.set(runId, result);
      return result;
    },
    async lookup(runId) {
      return results.get(runId) ?? 'unknown';
    },
    async requestCancel() {},
  };
  return { ...connector, calls, charges };
}
