import type { Cost, Mode, Provider } from '@iaser/contract';

export type ConnectorRun = {
  runId: string;
  accountId: string;
  mode: Mode;
  instruction: string;
  /** 이 단계에 허용한 작업 사본의 절대 경로. */
  workspace: string;
};

/** 세 항목 모두 필수다. 모르는 비용을 included로, 근거 없는 종료를 완료로 적지 않는다. */
export type ConnectorResult = {
  cost: Cost;
  /** 실제 세션 ID가 아닌 임의 참조. 대응표는 Mac에만 둔다. */
  sessionRef: string;
  stop: {
    reason: 'finished' | 'cancelled' | 'failed';
    /** 공식 클라이언트가 돌려준 종료 신호. 모델이 쓴 문장은 근거가 아니다. */
    evidence: string;
  };
  /** 최종 응답 원문. 서버로 보내지 않는다. */
  output: string;
};

/** 공급자마다 하나씩 구현한다. 취소 요청의 접수는 중단 확인이 아니므로 결과는 lookup으로 확인한다. */
export interface Connector {
  readonly provider: Provider;
  start(run: ConnectorRun): Promise<ConnectorResult>;
  lookup(runId: string): Promise<ConnectorResult | 'running' | 'unknown'>;
  requestCancel(runId: string): Promise<void>;
}
