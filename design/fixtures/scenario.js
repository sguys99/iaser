// iaser 시안 공통 예시 자료 v0.1 (D01). 모든 A·B·C 시안은 이 자료만 쓴다. 읽기용 설명은 scenario.md.
// 실제 개인정보 없음. 로그인 식별자는 가렸다. 시각은 모두 2026-12-18 한국 시각(+09:00).
window.IASER_SCENARIO = {
  meta: { version: 'v0.1', date: '2026-12-18', timezone: 'Asia/Seoul' },

  project: { id: 'p1', name: 'iaser', path: '~/work/iaser', baseBranch: 'main', baseCommit: 'a41c9e2' },
  window: { id: 'w1', title: '메시지 중복 수정' },

  devices: [
    { id: 'm1', kind: 'mac', name: '작업용 Mac', label: '이 Mac', state: 'online', stateLabel: '연결됨', runner: '실행기 0.1.0', lastSeenAt: '2026-12-18T14:32:10+09:00' },
    { id: 'ph1', kind: 'phone', name: '휴대폰', label: '휴대폰(PWA)', state: 'online', stateLabel: '연결됨', lastSeenAt: '2026-12-18T14:31:48+09:00' },
  ],

  accounts: [
    {
      id: 'a1', alias: '코덱스-개발', provider: 'codex', providerLabel: 'Codex', login: 'd•••@example.com',
      mode: 'write', modeLabel: '쓰기', location: 'mac', locationLabel: '이 Mac', deviceId: 'm1',
      billing: 'included', billingLabel: '구독 포함', handoff: '자동 인계 가능', connection: '연결됨',
      configEnv: 'CODEX_HOME', configPath: '~/.iaser/accounts/a1/codex', lastCheckedAt: '2026-12-18T13:58:02+09:00',
      tools: ['파일 읽기', '작업 사본 수정', '테스트 실행'], folders: ['~/work/iaser'],
    },
    {
      id: 'a2', alias: '클로드-검토', provider: 'claude', providerLabel: 'Claude Code', login: 'r•••@example.com',
      mode: 'readonly', modeLabel: '읽기 전용', location: 'mac', locationLabel: '이 Mac', deviceId: 'm1',
      billing: 'included', billingLabel: '구독 포함', handoff: '자동 인계 가능', connection: '연결됨',
      configEnv: 'CLAUDE_CONFIG_DIR', configPath: '~/.iaser/accounts/a2/claude', lastCheckedAt: '2026-12-18T13:58:40+09:00',
      tools: ['변경분 읽기', '검사 기록 읽기'], folders: ['~/work/iaser (읽기 전용)'],
    },
  ],

  // 잘림 시험용. 모든 시안이 같은 자리에서 이 값으로 한 번씩 확인한다.
  longNames: {
    accounts: [
      { alias: '코덱스-개발-결제모듈-리팩터링-야간작업용', providerLabel: 'Codex', modeLabel: '쓰기', locationLabel: '이 Mac', billingLabel: '구독 포함' },
      { alias: '클로드-검토-보안점검-외부감사대응-장기보관용', providerLabel: 'Claude Code', modeLabel: '읽기 전용', locationLabel: '이 Mac', billingLabel: '추가 과금 확인 필요' },
    ],
    filePath: 'apps/web/src/features/workspace/conversation/restore/__tests__/restoreMessagesAfterReopenWithCachedTail.test.ts',
    projectName: '사내-결제-정산-백오피스-모노레포-2026',
  },

  instruction: {
    text: '@코덱스-개발 작업창을 다시 열면 마지막 메시지가 두 번 보이는 문제를 고쳐 줘. 테스트를 통과하면 @클로드-검토에 변경분을 넘겨줘. 병합은 보류해.',
    submittedAt: '2026-12-18T14:02:11+09:00', from: '웹', inputVersion: 1, inputHash: 'i:3b9ec41a',
    location: '이 Mac', billing: '구독 포함', stopConditions: ['테스트가 실패하면 그 단계에서 정지', '병합은 별도 승인까지 보류'],
  },

  task: {
    id: 'T-1842',
    steps: [
      { id: 'T-1842-1', name: '수정', accountId: 'a1', mode: 'write', state: 'succeeded', stateLabel: '완료', runId: 'r-1842-1-1', attempt: 1, startedAt: '2026-12-18T14:02:15+09:00', endedAt: '2026-12-18T14:10:05+09:00' },
      { id: 'T-1842-2', name: '검토', accountId: 'a2', mode: 'readonly', state: 'queued', stateLabel: '검토 대기', runId: 'r-1842-2-1', attempt: 1, baseVersion: 'h:7f3d2c1', queuedAt: '2026-12-18T14:10:09+09:00' },
    ],
  },

  bug: {
    title: '작업창을 다시 열면 마지막 메시지가 두 번 보임',
    reproduction: { command: 'pnpm test reopen', exitCode: 1, version: 'a41c9e2', failedTest: '다시 열어도 마지막 메시지를 한 번만 보여 준다', at: '2026-12-18T14:03:02+09:00' },
  },

  changes: {
    base: 'a41c9e2', version: 'h:7f3d2c1', added: 22, removed: 2,
    files: [
      { path: 'apps/web/src/features/conversation/restoreMessages.ts', added: 4, removed: 2 },
      { path: 'apps/web/src/features/conversation/restoreMessages.test.ts', added: 18, removed: 0 },
    ],
    diff: {
      path: 'apps/web/src/features/conversation/restoreMessages.ts',
      lines: [
        { k: 'ctx', a: 12, b: 12, t: 'export function restoreMessages(cached: Message[], fetched: Message[]): Message[] {' },
        { k: 'del', a: 13, b: null, t: '  const merged = [...cached, ...fetched];' },
        { k: 'del', a: 14, b: null, t: '  return merged.sort((a, b) => a.seq - b.seq);' },
        { k: 'add', a: null, b: 13, t: '  // 다시 열 때 캐시의 마지막 메시지와 서버 응답이 겹친다. 순번마다 한 번만 남긴다.' },
        { k: 'add', a: null, b: 14, t: '  const bySeq = new Map<number, Message>();' },
        { k: 'add', a: null, b: 15, t: '  for (const m of [...cached, ...fetched]) bySeq.set(m.seq, m);' },
        { k: 'add', a: null, b: 16, t: '  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);' },
        { k: 'ctx', a: 15, b: 17, t: '}' },
      ],
    },
  },

  checks: {
    setRef: 'checks1', version: 'h:7f3d2c1', summary: '검사 2건 통과', finishedAt: '2026-12-18T14:09:52+09:00',
    items: [
      { command: 'pnpm test reopen', exitCode: 0, passed: 12, failed: 0, durationMs: 3840 },
      { command: 'pnpm run typecheck', exitCode: 0, durationMs: 6210 },
    ],
  },

  handoff: {
    from: 'a1', to: 'a2', fromAlias: '코덱스-개발', toAlias: '클로드-검토', files: 2, stateLabel: '검토 대기', at: '2026-12-18T14:10:07+09:00',
    package: {
      taskId: 'T-1842', source: '코덱스-개발, 단계 T-1842-1', version: 'h:7f3d2c1', checks: '검사 2건 통과(pnpm test reopen, pnpm run typecheck)',
      summary: '복원할 때 캐시와 서버 응답을 순번 기준으로 합쳐 같은 메시지를 한 번만 남긴다.', next: '클로드-검토, 읽기 전용',
      excluded: ['전체 대화', '기존 세션', '쓰기 권한', '이전 승인'],
    },
  },

  review: {
    pending: { stepId: 'T-1842-2', stateLabel: '검토 대기', at: '2026-12-18T14:10:09+09:00' },
    finished: {
      stepId: 'T-1842-2', state: 'succeeded', stateLabel: '검토 완료', at: '2026-12-18T14:13:40+09:00', unchanged: true,
      conclusion: '수정 방향이 맞습니다. 병합을 막을 문제는 없습니다.', findings: 2, blocking: 0, unresolved: 2,
      comments: [
        { file: 'restoreMessages.ts', line: 15, blocking: false, text: '같은 순번에 내용이 다른 메시지가 오면 서버 응답이 남는다는 점을 주석에 적어 두면 좋겠습니다.' },
        { file: 'restoreMessages.test.ts', line: 21, blocking: false, text: '순번이 비어 있는 경우(40 다음 42)도 시험에 넣어 주세요.' },
      ],
    },
  },

  merge: {
    state: 'held', stateLabel: '병합 보류', reason: '별도 승인 전까지 보류',
    approval: { id: 'ap-1842-m', action: '병합', target: 'main', version: 'h:7f3d2c1', accountAlias: '코덱스-개발', files: 2, expiresAt: '2026-12-18T15:10:00+09:00', stateLabel: '승인 필요' },
  },

  failures: {
    testFailed: {
      stepId: 'T-1839-1', accountAlias: '코덱스-개발', state: 'failed', stateLabel: '검사 실패', code: 'CHECK_FAILED', at: '2026-12-18T11:26:44+09:00',
      command: 'pnpm test reopen', exitCode: 1, passed: 11, failed: 1, durationMs: 3910, failedTest: '다시 열어도 마지막 메시지를 한 번만 보여 준다',
      logTail: ['FAIL  restoreMessages.test.ts > 다시 열어도 마지막 메시지를 한 번만 보여 준다', 'AssertionError: expected [ …(3) ] to have a length of 2 but got 3', 'Tests  1 failed | 11 passed (12)'],
      message: 'Mac에서 검사 원인을 해결하세요. 사본을 수정하면 새 버전으로 접수하세요.',
    },
    authExpired: { accountId: 'a2', accountAlias: '클로드-검토', state: 'waiting', stateLabel: '인증 만료', code: 'AUTH_EXPIRED', at: '2026-12-18T14:47:20+09:00', message: '같은 계정으로 다시 로그인하세요. 실행기가 로그인 주체를 대조합니다.' },
    macDisconnected: { deviceId: 'm1', stateLabel: '연결 끊김', since: '2026-12-18T14:41:05+09:00', waitingSteps: ['T-1842-2'], message: 'Mac에서 실행기가 켜져 있는지 확인하세요. 다시 연결되면 대기 중인 작업을 재검사합니다.' },
    cancelPending: { stepId: 'T-1845-1', accountAlias: '코덱스-개발', state: 'cancel_pending', stateLabel: '취소 미확인', code: 'CANCEL_UNCONFIRMED', at: '2026-12-18T15:02:30+09:00', message: '중단 여부를 확인하고 있습니다. 실행기가 기존 세션을 조회합니다.' },
    costUnknown: { stepId: 'T-1846-1', accountAlias: '코덱스-개발', state: 'waiting', stateLabel: '비용 확인 필요', code: 'COST_UNKNOWN', at: '2026-12-18T15:20:12+09:00', message: '비용 조건을 확인하고 이번 실행을 승인하거나 거절하세요.' },
  },

  // M01: Mac이 꺼진 상태에서 휴대폰으로 2건 접수, 1건 취소
  mobile: {
    case: 'M01', macState: 'offline', macStateLabel: 'Mac 꺼짐', location: '이 Mac(연결되면 실행)', billing: '구독 포함',
    items: [
      { taskId: 'T-1850', text: '메시지 중복 수정의 검토 의견 2건을 반영해 줘.', accountAlias: '코덱스-개발', state: 'waiting', stateLabel: 'Mac 연결 대기', inputVersion: 2, submittedAt: '2026-12-18T19:12:40+09:00', editedAt: '2026-12-18T19:15:02+09:00' },
      { taskId: 'T-1851', text: '작업창 복원 로그를 정리해 줘.', accountAlias: '코덱스-개발', state: 'cancelled', stateLabel: '취소됨', inputVersion: 1, submittedAt: '2026-12-18T19:13:55+09:00', cancelledAt: '2026-12-18T19:16:20+09:00' },
    ],
  },

  // S02 비서별 지원 범위. 코드 에이전트 두 계정은 자동 인계 가능.
  assistants: [
    { name: '닷츠', support: '미검증', note: '이벤트 구독과 결과 제출 시험 전' },
    { name: '뮤즈', support: '승인 필요', note: '본인 메일로 보낼 때마다 승인' },
    { name: 'Claude Duet', support: '미검증', note: '듀엣에서 시작한 작업 수신 시험 전, 직접 호출 보류' },
    { name: '피클', support: '수동 처리', note: '공식 앱에서 처리할 요청문만 준비' },
  ],

  timeline: [
    { at: '2026-12-18T14:02:11+09:00', text: '지시 접수', state: 'queued' },
    { at: '2026-12-18T14:02:13+09:00', text: '이 Mac이 실행 준비', state: 'claimed' },
    { at: '2026-12-18T14:02:15+09:00', text: '코덱스-개발 실행 시작', state: 'running' },
    { at: '2026-12-18T14:03:02+09:00', text: '오류 재현: pnpm test reopen 실패', state: 'running' },
    { at: '2026-12-18T14:09:52+09:00', text: '검사 2건 통과', state: 'running' },
    { at: '2026-12-18T14:10:05+09:00', text: '수정 완료, 병합 보류', state: 'succeeded' },
    { at: '2026-12-18T14:10:07+09:00', text: '코덱스-개발 → 클로드-검토 인계', state: 'queued' },
    { at: '2026-12-18T14:13:40+09:00', text: '검토 완료, 의견 2건(차단 0건)', state: 'succeeded' },
  ],
};
