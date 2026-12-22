# B01 오픈소스 비교

확인일 2026-12-22 / 대상 Happy, HAPI, Paperclip / 참고할 설계와 도입하지 않을 설계

**결론**  세 프로젝트 모두 코드는 도입하지 않고 설계만 참고한다. Happy는 일회용 키 기반 기기 연결과 재연결 간격, HAPI는 PWA 갱신과 이어받기 판정, Paperclip은 승인 바인딩과 실행 직전 재검사를 본다. 세 곳 모두 원격 명령 실행, 원문 저장이나 공급자 인증 정보 이동 가운데 하나 이상이 iaser 규격과 충돌한다.

**확인 방법**  아래 커밋의 파일을 GitHub에서 읽었다. 설치하거나 실행하지 않았으므로 동작 설명은 코드와 문서를 읽은 결과다. 판단과 추정은 따로 표시한다. 기준은 `basic-plan.md` 5~7장, `connector-contract.md` 1·2·4장, `tasks.md` ‘확정한 사항과 미결 사항’이다.

## 1. 버전, 라이선스와 유지 비용

| 항목 | [Happy](https://github.com/slopus/happy) | [HAPI](https://github.com/tiann/hapi) | [Paperclip](https://github.com/paperclipai/paperclip) |
|---|---|---|---|
| 확인한 커밋 | `cd77815764ce6231f81a3db369f24e1856eb9430` | `183ce6a39f298df691f8258cfda13eee47084e1d` | `f9a3c8b571578334c3f9e38f917b7c9a037a22b5` |
| 라이선스(`LICENSE` 원문) | MIT | AGPL-3.0. `cli/NOTICE`에 Happy CLI에서 파생한 MIT 코드 고지 | MIT |
| 최근 30일 / 90일 커밋 | 1,233 / 3,826 | 256 / 699 | 2,156 / 6,034 |
| 최근 90일 릴리스 | 3건(시험판 2건 포함). GitHub 릴리스 기준 | 31건(시험판 1건 포함) | 9건 |
| 열린 이슈 / PR | 697 / 451 | 224 / 167 | 4,483 / 2,492 |
| 직접 의존성(개발용 제외) | CLI 36, 서버 36 | 웹 46, CLI 20, 허브 11 | 서버 78, 화면 53 |
| 스택과 iaser와의 차이 | pnpm, Fastify, Prisma, Socket.IO. 자체 중계 서버와 Swift·Kotlin 앱 | Bun, Hono, SQLite, React·Vite. Bun 전용 API와 자체 허브 | pnpm, Express, Drizzle, React. 자체 서버와 회사·직원 모델 |

커밋은 기본 브랜치에서 2026-11-22, 2026-09-23 이후를 센 값이다. **판단**  변경이 잦아 일부만 떼어 와도 원본의 보안 수정을 직접 따라가야 한다. Supabase와 맞지 않는 서버 코드는 옮기는 비용이 새로 쓰는 비용보다 크다고 본다.

### 라이선스 의무

| 대상 | 원문에서 확인한 의무 | iaser 적용 |
|---|---|---|
| MIT(Happy, Paperclip) | 사본이나 상당 부분에 저작권 표시와 허가문 포함 | 지금은 복사한 코드가 없어 의무 없음. 나중에 복사하면 출처 커밋과 고지 파일을 함께 추가 |
| AGPL-3.0(HAPI) 13조 | 프로그램을 **수정**해 네트워크로 제공하면 원격 사용자 모두에게 수정본의 전체 대응 소스를 무상 제공 | 배포 파일을 주지 않는 웹 서비스에도 적용. HAPI 코드를 고쳐 쓰면 소스 공개 의무가 생김 |
| AGPL-3.0(HAPI) 4~6조 | 사본을 전달하면 같은 라이선스와 대응 소스 제공 | 추정: 브라우저로 내려가는 PWA 코드, DMG, CLI 배포도 전달에 해당할 수 있음 |

추정: HAPI 코드를 공통 규격이나 웹에 섞으면 공개 범위가 연결된 iaser 코드까지 넓어질 수 있다. 정확한 범위는 법률 검토 사항이다. HAPI의 코드, 문구, 아이콘, 시험 자료를 복사하지 않는다. M01은 이 문서의 요구사항과 웹 표준 문서만 보고 새로 작성한다.

## 2. Happy / 기기 연결

| 구조 | 확인한 사실 | 근거 파일 |
|---|---|---|
| 페어링 | CLI가 일회용 키 쌍을 만들고 공개키를 QR로 표시. 로그인된 기기가 승인하고 CLI는 1초마다 조회 | `packages/happy-cli/src/ui/auth.ts` |
| 키 교환 | 승인 기기가 CLI 공개키로 응답을 암호화. 새 휴대폰 연결에는 계정의 마스터 비밀값을 봉인해 전달 | 같은 파일, `packages/happy-android/crypto/src/main/kotlin/com/slopus/happy/crypto/AuthCrypto.kt` |
| 연결 요청 | 요청 테이블에 만료 필드 없음. 승인 뒤에는 공개키만 보내도 서비스 토큰 반환 | `packages/happy-server/prisma/schema.prisma`, `packages/happy-server/sources/app/api/routes/authRoutes.ts` |
| 새 연결 방식 | QR의 증명값과 별도 교환 비밀값 분리, 만료, 승인 전 컴퓨터·계정·서버 표시 | `docs/desktop-pairing.md`(문서만 확인) |
| 재연결 | 실행기는 3초 간격 재시도와 20초 생존 신호. 오프라인 세션은 5~60초로 간격을 늘리고 401이면 중단 | `packages/happy-cli/src/api/apiMachine.ts`, `packages/happy-cli/src/utils/serverConnectionErrors.ts` |
| 중계 서버 | 암호화된 대화와 상태를 Postgres에 보관하고 기기 간 호출 전달. 사용자별 순번 부여 | `docs/encryption.md`, `docs/protocol.md`, `packages/happy-server/sources/app/api/socket/rpcHandler.ts` |

| 참고할 점 | 쓸 작업 |
|---|---|
| 기기마다 키 쌍 생성, 개인키는 기기 밖으로 내보내지 않음. 승인 화면에 기기명·계정 표시 | B02 |
| 연결 코드에 만료와 1회 사용 적용, QR 값만으로 토큰을 받을 수 없게 교환 비밀값 분리 | B02 |
| 재시도 간격 증가와 무작위 지연, 인증 거부 시 재시도 중단. 생존 신호와 저장할 이벤트 구분 | C01, R01, M02 |

| 충돌하는 점 | iaser 기준 |
|---|---|
| 실행기가 원격 `bash`, 파일 읽기·쓰기 호출을 등록(`packages/happy-cli/src/modules/common/registerCommonHandlers.ts`) | 원격 셸 금지. 계약에 정한 연산만 허용 |
| `happy connect`가 Claude·Codex·Gemini OAuth 토큰을 서버에 등록(`packages/happy-cli/src/commands/connect.ts`) | 공급자 토큰 수집·중계 금지 |
| 대화 본문을 암호화해 서버에 저장 | 암호화 여부와 관계없이 원문 저장·중계 금지 |
| 기기 삭제 경로가 기기와 접근 키만 지우고 발급된 토큰은 폐기하지 않음(`packages/happy-server/sources/app/api/routes/machinesRoutes.ts`) | 해제 즉시 조회·수정·구독 거부(B02 시험) |

**채택 판단**  코드 미도입, 연결 절차만 참고. 로그인은 Supabase Auth가 맡고 기기 키는 등록 확인에만 쓴다. 마스터 비밀값 공유와 종단 간 암호화 중계는 도입하지 않는다.

## 3. HAPI / PWA 전환

| 구조 | 확인한 사실 | 근거 파일 |
|---|---|---|
| 설치 | `vite-plugin-pwa`와 직접 작성한 서비스 워커. Android는 설치 이벤트, iOS Safari는 별도 안내 | `web/vite.config.ts`, `web/src/hooks/usePWAInstall.ts` |
| 갱신 | 새 버전이 있어도 사용자가 누를 때 다시 불러옴. 1시간마다, 화면 복귀 때 확인 | `web/src/hooks/usePwaUpdate.ts` |
| 캐시 | 화면 파일은 미리 저장. 세션·기기 조회는 네트워크 우선, 실패 시 5~10분 이내 응답 사용 | `web/src/sw.ts` |
| 오프라인 | 저장된 목록만 표시하고 오프라인 동작은 대기열에 넣지 않음 | `docs/guide/pwa.md` |
| 재연결 | 마지막 이벤트 ID를 보내면 `ok`(누락분 전송) 또는 `gap`(전체 재조회) 반환. 최근 256건 보관, 숨은 탭은 복귀 시 연결 | `hub/src/sse/sseManager.ts`, `web/src/hooks/useSSE.ts` |
| 알림 | 화면이 보이면 화면 안 알림, 아니면 웹 푸시. 410 응답을 받은 구독 삭제 | `hub/src/push/pushNotificationChannel.ts`, `hub/src/push/pushService.ts` |

| 참고할 점 | 쓸 작업 |
|---|---|
| 작성 중인 지시를 잃지 않도록 갱신 시점을 사용자가 선택 | M01 |
| iOS는 홈 화면에 추가한 뒤에만 알림 요청. 설치 안내를 플랫폼별로 분리 | M01 |
| 누락이 없음을 증명할 수 없으면 전체 재조회. 이벤트를 처리한 뒤에만 마지막 순번 갱신 | R01, M02 |
| 짧은 끊김은 4초 유예 뒤 표시. 휴대폰 오프라인과 Mac 꺼짐은 별도 문구로 구분 | M01 |

| 충돌하는 점 | iaser 기준 |
|---|---|
| 허브가 사용자 장비에서 돌아 그 장비가 꺼지면 접수 불가(구조에서 추정) | Mac이 꺼져 있어도 서버가 접수·수정·취소 처리 |
| 접근 토큰 하나를 여러 기기에서 공용(`docs/guide/pwa.md`) | 기기별 등록과 해제 |
| 승인 요청에 만료·내용 버전이 없고 세션 전체 허용과 권한 모드 변경 가능(`hub/src/web/routes/permissions.ts`) | 건별 승인, 1회 소비, 권한 확대는 별도 승인 |
| 원격 `bash` 호출 등록(`cli/src/modules/common/handlers/bash.ts`) | 원격 셸 금지 |

**채택 판단**  코드 미도입, 사용성 비교 기준으로만 사용. 캐시한 상태로는 승인 버튼을 열지 않고 마지막 확인 시각을 표시한다. 푸시에는 작업 ID와 일반 문구만 넣고 내용은 앱에서 권한 확인 후 조회한다(제안, M01에서 확정).

## 4. Paperclip / 승인 구조

| 구조 | 확인한 사실 | 근거 파일 |
|---|---|---|
| 승인 객체 | 채용·전략용 일반 승인과 도구 실행 승인이 별도 테이블. 일반 승인에는 만료·해시 필드 없음 | `packages/db/src/schema/approvals.ts`, `packages/db/src/schema/tool_access.ts` |
| 바인딩 | 도구 승인은 인자 해시, 서명한 인자, 계정·도구·목적지 사본을 저장하고 실행 전에 현재 값과 대조 | `server/src/services/tool-approval-target.ts`, `server/src/services/tool-gateway.ts` |
| 만료 | 기본 만료 없음. 기한을 명시한 건만 만료되며 25시간 뒤 승인도 정상 사례 | `server/src/services/tool-gateway.ts`, `doc/plans/2026-11-09-durable-tool-approvals.md` |
| 소비 시점 | `approved → executing` 조건부 갱신으로 한 호출만 선점. 대조 후 시작을 기록하고 호출. 호출 전 실패는 승인 상태로 복귀 가능 | `server/src/services/tool-approval-execution.ts`, `server/src/services/tool-gateway.ts` |
| 결과 불명 | 10분 넘게 실행 중이면 `tool_execution_outcome_unknown`을 붙여 실패 처리. 재시도 전 공급자 확인 안내 | `server/src/services/tool-review-interruption.ts` |
| 실행기 어댑터 | `execute`, `testEnvironment`, 세션 변환기로 구성. 결과에 과금 방식, 오류 분류, 중단 근거 포함 | `packages/adapter-utils/src/types.ts` |

| 참고할 점 | 쓸 작업 |
|---|---|
| 승인 대상의 정규화 해시와 계정·목적지 사본 저장. 달라지면 바뀐 항목을 알려 주고 재승인 | B04, W03 |
| 상태 조건을 건 갱신으로 동시 승인 중 하나만 성공. 나머지에는 기존 결과 반환 | B04, K03 |
| 실행기 결과에 과금 방식(`unknown` 포함), 세션 참조, 중단 근거를 필수 항목으로 둠 | B01 가짜 공급자, C01~C03 |
| 호출 전 환경 점검을 실행과 분리 | C01 |

| 충돌하는 점 | iaser 기준 |
|---|---|
| 기본 만료 없음 | 모든 승인에 `expiresAt` 필수. 결정과 호출 직전에 모두 검사 |
| 선점과 시작 기록이 다른 트랜잭션이고 선점을 되돌릴 수 있음 | 승인 소비와 호출 허용을 한 트랜잭션에서 확정. 소비한 승인은 복구하지 않음 |
| 결과 불명을 실패로 종결 | `reconciling` 유지. 사용자 종료 확인 전 재시도 금지 |
| Codex `auth.json`을 원격 샌드박스에 업로드, 임의 셸 어댑터 제공(`docs/adapters/overview.md`) | 인증 정보는 Mac에만 보관. 셸 어댑터 없음 |

**채택 판단**  코드 미도입, 바인딩과 조건부 소비만 참고. 승인 상태는 PostgreSQL 함수 한 곳에서 바꾸고 어댑터는 계약의 연산과 두 공급자에 필요한 만큼만 둔다.

## 5. 확인하지 못한 것

| 항목 | 남은 확인 |
|---|---|
| 실제 동작 | 세 프로젝트 모두 미실행. 재연결 성공률, 배터리, iOS 푸시 수신은 M01·M02 실기기에서 측정 |
| Happy 새 연결 방식 | 데스크톱 코드는 별도 저장소. 만료 시간과 교환 비밀값의 서버 구현 미확인 |
| Happy 토큰 폐기 | 기기 삭제 경로와 인증 모듈만 확인. 다른 폐기 경로가 있는지는 미확인 |
| 라이선스 세부 | 간접 의존성의 라이선스와 취약점, AGPL의 결합·전달 범위 해석. 코드를 도입할 때만 재개 |
