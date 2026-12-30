import type { Cost, ErrorCode, Mode, Provider } from '@iaser/contract';

export type ConnectorRun = {
  runId: string;
  accountId: string;
  mode: Mode;
  instruction: string;
  /** 이 단계에 허용한 작업 사본의 절대 경로. readonly에서는 쓰지 않는다. 자료와 지침 문서는 instruction에 담아 넘긴다. */
  workspace: string;
  /** 작업 사본 밖에서 읽기만 허용할 도구 폴더(Node, 연결된 의존성 등)의 절대 경로. */
  tools?: readonly string[];
  /** 중단되면 requestCancel과 같다. 쓰기 단계의 검사도 멈춘다. */
  signal?: AbortSignal;
  /**
   * 준비를 모두 마치고 전송을 기록하기 바로 전에 한 번 부른다. cost는 이번 실행에서 예상되는 비용이다. 여기서 서버의 선점, dispatch와
   * lookup을 마치고 허용된 비용 조건을 돌려준다. 던지면 보내지 않는다. 주지 않으면 구독에 포함된 실행만 보낸다.
   */
  permit?: (cost: Cost) => Promise<Cost>;
  /** 공급자가 실제로 시작한 것을 확인하면 한 번 부른다. 기다리지 않으며, 던져도 실행에 영향이 없다. */
  onStart?: (sessionRef: string) => unknown;
};

/** 세 항목 모두 필수다. 모르는 비용을 included로, 근거 없는 종료를 완료로 적지 않는다. */
export type ConnectorResult = {
  cost: Cost;
  /** 실제 세션 ID가 아닌 임의 참조. 대응표는 Mac에만 둔다. */
  sessionRef: string;
  /** 권한이 없어 거부된 도구의 이름. 인수와 명령은 비밀값일 수 있어 적지 않는다. */
  denied?: string[];
  stop: {
    reason: 'finished' | 'cancelled' | 'failed';
    /** 공식 클라이언트가 돌려준 종료 신호. 모델이 쓴 문장은 근거가 아니다. */
    evidence: string;
    /** 한도 소진, 인증 만료처럼 규격의 오류 코드로 구분되는 원인. */
    code?: ErrorCode;
  };
  /** 최종 응답 원문. 서버로 보내지 않는다. */
  output: string;
};

/** 공급자마다 하나씩 구현한다. 취소 요청의 접수는 중단 확인이 아니므로 결과는 lookup으로 확인한다. */
export interface Connector {
  readonly provider: Provider;
  start(run: ConnectorRun): Promise<ConnectorResult>;
  lookup(runId: string): Promise<ConnectorResult | 'running' | 'unknown'>;
  /** 아직 시작하지 않은 시도면 뒤에 오는 start가 NOT_SENT로 거부한다. */
  requestCancel(runId: string): Promise<void>;
}
