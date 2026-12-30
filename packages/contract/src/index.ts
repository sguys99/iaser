// docs/connector-contract.md(메시지 규격 v=1)의 형식. 상태 전이와 승인 소비는 서버가 맡는다.

export { removeSecrets, replaceSecrets, SECRET_MARK } from './secrets.ts';

export type Guard<T> = (value: unknown) => value is T;
type Infer<G> = G extends Guard<infer T> ? T : never;
type Shape = Record<string, Guard<unknown>>;
type Fields<S extends Shape> = { [K in keyof S]: Infer<S[K]> };
type Simplify<T> = { [K in keyof T]: T[K] };

const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
/** DB의 public.instruction과 같은 상한. */
const instruction = (v: unknown): v is string => text(v) && v.length <= 20_000;
const integer = (v: unknown): v is number => Number.isSafeInteger(v);
/** 개수와 afterSeq. 0 이상. */
const count = (v: unknown): v is number => integer(v) && v >= 0;
/** 버전, 시도, 선점 번호, 순번. 1 이상. */
const ordinal = (v: unknown): v is number => integer(v) && v >= 1;
/** 없는 날짜(2월 30일 등)는 되돌린 값이 달라지므로 거른다. */
const utc = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(v)) return false;
  const ms = Date.parse(v);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === v.slice(0, 19);
};
const oneOf =
  <const T extends readonly (string | number)[]>(...values: T) =>
  (v: unknown): v is T[number] =>
    (values as readonly unknown[]).includes(v);
const list =
  <T>(item: Guard<T>) =>
  (v: unknown): v is T[] =>
    Array.isArray(v) && v.every(item);
/** 빈 검사 목록은 통과 근거가 아니다(3.4절). */
const nonEmpty =
  <T>(items: Guard<T[]>) =>
  (v: unknown): v is T[] =>
    items(v) && v.length > 0;
const either =
  <A, B>(a: Guard<A>, b: Guard<B>) =>
  (v: unknown): v is A | B =>
    a(v) || b(v);

/** 정의하지 않은 필드가 있거나 필수 필드가 빠지면 거부한다. */
const object =
  <R extends Shape, O extends Shape = Record<never, never>>(required: R, optional?: O) =>
  (v: unknown): v is Simplify<Fields<R> & Partial<Fields<O>>> => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
    const record = v as Record<string, unknown>;
    return (
      Object.keys(required).every((key) => Object.hasOwn(record, key)) &&
      Object.keys(record).every((key) => {
        const guard = Object.hasOwn(required, key)
          ? required[key]
          : optional && Object.hasOwn(optional, key)
            ? optional[key]
            : undefined;
        return guard !== undefined && guard(record[key]);
      })
    );
  };

export const PROVIDERS = ['codex', 'claude'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const MODES = ['write', 'readonly'] as const;
export type Mode = (typeof MODES)[number];

export const COSTS = ['included', 'extra', 'unknown'] as const;
export type Cost = (typeof COSTS)[number];

/** 건별 승인이 필요한 행위(4.1절). 비용 말고는 그 Mac에서 원문을 본 세션만 승인할 수 있다. */
export const APPROVAL_ACTIONS = [
  'extra_cost',
  'send',
  'publish',
  'pay',
  'delete_source',
  'merge',
  'deploy',
  'expand_permission',
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const STATES = [
  'queued',
  'waiting',
  'claimed',
  'dispatching',
  'running',
  'reconciling',
  'cancel_pending',
  'succeeded',
  'failed',
  'cancelled',
  'superseded',
  'closed_unknown',
] as const;
export type State = (typeof STATES)[number];

/** 계정의 연결 상태. DB의 public.account_status와 같다. 뒤의 다섯은 Mac 실행기가 확인해 보고한다. */
export const ACCOUNT_STATUSES = ['unchecked', 'connected', 'signed_out', 'mismatch', 'not_subscription', 'unconfirmed'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** 6절 시험표의 오류 코드. 실행기는 원시 오류를 이 가운데 하나로 바꿔 보고한다. */
const RUN_ERRORS = [
  'ACCESS_DENIED',
  'ACCOUNT_MISMATCH',
  'ALREADY_FINISHED',
  'APPROVAL_EXPIRED',
  'AUTH_EXPIRED',
  'CANCEL_UNCONFIRMED',
  'CHECK_FAILED',
  'CHECK_MISSING',
  'COST_UNKNOWN',
  'EXTRA_COST',
  'ID_CONFLICT',
  'NOT_SENT',
  'PROVIDER_FAILED',
  'QUOTA_EXHAUSTED',
  'STALE_INPUT',
  'TIMEOUT',
  'VERSION_CHANGED',
  'WRITE_DETECTED',
] as const;
export const ERROR_CODES = [
  ...RUN_ERRORS,
  'RESULT_UNKNOWN',
  'STOP_ACTIVE',
  'ACCOUNT_PAUSED',
  'INVALID_REQUEST',
  'UNSUPPORTED_VERSION',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

const state = oneOf(...STATES);
const code = oneOf(...ERROR_CODES);
const held = oneOf('held');

const input = {
  projectId: text,
  windowId: text,
  taskId: text,
  stepId: text,
  inputVersion: ordinal,
  provider: oneOf(...PROVIDERS),
  mode: oneOf(...MODES),
  accountId: text,
  location: oneOf('mac'),
  deviceId: text,
  scopeRef: text,
  baseVersion: text,
  checkSetRef: text,
  deadline: utc,
  instruction,
};

const writeSummary = object({
  verified: bool,
  changedFiles: count,
  required: count,
  passed: count,
  failed: count,
  merge: held,
});
const readonlyFields = object({
  verified: bool,
  unchanged: bool,
  findings: count,
  blocking: count,
  merge: held,
});
const readonlySummary = (v: unknown): v is Infer<typeof readonlyFields> =>
  readonlyFields(v) && v.blocking <= v.findings;

const head = <const Op extends string>(op: Op) => ({ v: oneOf(1), op: oneOf(op), id: text });
/** 실행기가 고정된 시도와 선점 번호로 보내는 보고. */
const report = { runId: text, epoch: ordinal, eventId: text };

/**
 * 서버로 보낼 수 있는 필드의 전부(동기화 허용 목록). 여기 없는 필드가 있으면 parseRequest가 거부한다.
 * 서버는 supabase/migrations의 `private.<연산>_request` 타입으로 한 번 더 거부하므로 함께 고친다.
 */
const REQUESTS = {
  submit: object({ ...head('submit'), ...input }),
  resolve: object({ ...head('resolve'), stepId: text, deviceId: text }),
  claim: object({ ...head('claim'), runId: text, deviceId: text }),
  dispatch: object(
    { ...head('dispatch'), runId: text, epoch: ordinal, cost: oneOf(...COSTS) },
    { approvalId: text },
  ),
  progress: object({
    ...head('progress'),
    ...report,
    sessionRef: text,
    phase: oneOf('reproduce', 'edit', 'check', 'read', 'review'),
  }),
  result: object({
    ...head('result'),
    ...report,
    sessionRef: text,
    inputVersion: ordinal,
    version: text,
    checkedVersion: text,
    checkSetRef: text,
    summary: either(writeSummary, readonlySummary),
  }),
  cancelResult: object(
    { ...head('cancelResult'), ...report, outcome: oneOf('stopped', 'too_late') },
    { sessionRef: text },
  ),
  // 결과 불명 보고에만 조회 구간 번호가 붙는다.
  error: either(
    object({ ...head('error'), ...report, code: oneOf(...RUN_ERRORS) }, { sessionRef: text }),
    object(
      { ...head('error'), ...report, code: oneOf('RESULT_UNKNOWN'), lookupSeq: ordinal },
      { sessionRef: text },
    ),
  ),
  lookup: object({ ...head('lookup'), runId: text, afterSeq: count }),
  decide: object({
    ...head('decide'),
    runId: text,
    approvalId: text,
    bindingRef: text,
    decision: oneOf('approve', 'deny'),
  }),
  cancel: object({ ...head('cancel'), runId: text, inputVersion: ordinal }),
  confirmStopped: object({
    ...head('confirmStopped'),
    runId: text,
    inputVersion: ordinal,
    lookupSeq: ordinal,
  }),
  retry: object({ ...head('retry'), runId: text, inputVersion: ordinal }),
};
export const OPERATIONS = Object.keys(REQUESTS) as Operation[];

const status = { id: text, seq: ordinal, state };
const reason = { code };
const attempt = { runId: text, attempt: ordinal };

const RESPONSES = {
  submit: object({ ...status, ...attempt }, reason),
  resolve: object({ ...status, ...attempt }, { ...reason, input: object(input) }),
  claim: object({ ...status, epoch: ordinal, leaseUntil: utc }, { approvalId: text }),
  dispatch: object(status, reason),
  progress: object(status, reason),
  result: object({ ...status, merge: held }, reason),
  cancelResult: object(status, reason),
  error: object(status, { ...reason, next: oneOf('lookup') }),
  lookup: object(
    { ...status, events: list(object({ seq: ordinal, state }, reason)) },
    {
      ...reason,
      lookupSeq: ordinal,
      /** 호출을 허용한 선점 번호. 호출한 뒤 지정된 Mac에만 준다. 실행 기록을 잃은 실행기가 보고하는 데 쓴다. */
      epoch: ordinal,
      /** 호출을 허용한 비용 조건. `dispatching`에서 실행기에만 준다. */
      cost: oneOf(...COSTS),
      pendingApproval: object(
        {
          approvalId: text,
          bindingRef: text,
          action: oneOf(...APPROVAL_ACTIONS),
          accountId: text,
          stepId: text,
          inputVersion: ordinal,
          scopeRef: text,
          cost: oneOf(...COSTS),
          expiresAt: utc,
        },
        { targetRef: text },
      ),
    },
  ),
  decide: object({ ...status, approval: oneOf('granted', 'denied') }, reason),
  cancel: object(status, reason),
  confirmStopped: object(status, reason),
  retry: object({ ...status, ...attempt }, reason),
} satisfies Record<Operation, Guard<unknown>>;

export type Operation = keyof typeof REQUESTS;
export type RequestOf<Op extends Operation> = Infer<(typeof REQUESTS)[Op]>;
export type ResponseOf<Op extends Operation> = Infer<(typeof RESPONSES)[Op]>;
export type Request = { [Op in Operation]: RequestOf<Op> }[Operation];
export type StepInput = ResponseOf<'resolve'>['input'] & {};

/** 요청 ID가 UUID가 아니면 받은 글을 돌려주지 않고 null로 둔다. */
const rejectedId = (v: unknown): v is string | null => v === null || text(v);
const rejection = object({ id: rejectedId, code }, { state, seq: ordinal });
export type Rejection = Infer<typeof rejection>;
export const isRejection: Guard<Rejection> = rejection;

export type ParsedRequest =
  | { ok: true; request: Request }
  | { ok: false; code: 'INVALID_REQUEST' | 'UNSUPPORTED_VERSION' };

/** 받은 요청의 형식만 검사한다. 권한과 상태 판정은 서버가 따로 한다. */
export function parseRequest(value: unknown): ParsedRequest {
  const { v, op } = (value ?? {}) as { v?: unknown; op?: unknown };
  if (typeof v === 'number' && v !== 1) return { ok: false, code: 'UNSUPPORTED_VERSION' };
  if (typeof op === 'string' && Object.hasOwn(REQUESTS, op)) {
    const guard: Guard<Request> = REQUESTS[op as Operation] as Guard<Request>;
    if (guard(value)) return { ok: true, request: value };
  }
  return { ok: false, code: 'INVALID_REQUEST' };
}

export function isResponse<Op extends Operation>(op: Op, value: unknown): value is ResponseOf<Op> {
  return RESPONSES[op](value);
}

const checkRecord = { command: text, exitCode: integer, version: text };
const evidence = object({
  runId: text,
  sessionRef: text,
  changesRef: text,
  baseVersion: text,
  reproduction: object(checkRecord),
  checkSetRef: text,
  version: text,
  checks: nonEmpty(list(object(checkRecord))),
});
/** 3.4절의 쓰기 단계 증거. Mac에만 두고 서버로 보내지 않는다. */
export type Evidence = Infer<typeof evidence>;
export const isEvidence: Guard<Evidence> = evidence;

const filled = (v: unknown): v is string => text(v) && v.trim() !== '';
const review = object({
  summary: filled,
  findings: list(object({ path: filled, line: either(ordinal, (v: unknown): v is null => v === null), blocking: bool, message: filled })),
});
/** 3.5절의 검토 의견. 모델의 말이며 실행기가 확인한 사실이 아니다. Mac에만 두고 서버로는 건수만 보낸다. */
export type Review = Infer<typeof review>;
export const isReview: Guard<Review> = review;

export type Clock = () => Date;

/** 기한, 선점, 승인은 시각에 도달한 순간 만료된다. */
export const isExpired = (until: string, now: Clock): boolean =>
  now().getTime() >= Date.parse(until);
