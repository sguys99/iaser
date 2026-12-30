# iaser 커넥터 계약

문서 v0.3 / 메시지 규격 `v=1` / 2026-12-18 / 두 공급자의 호출과 완료 판정

> 작업창을 다시 열면 마지막 메시지가 두 번 보이는 문제를 고쳐 줘. 병합은 보류해.

이 지시 한 번으로 개발 계정이 오류를 재현하고 작업 사본을 수정한다. 개발 계정은 Codex와 Claude Code 중 어느 쪽이든 될 수 있다. Mac 실행기가 최종 변경분이 필수 검사를 모두 통과했음을 확인하면 같은 창에 결과를 한 번만 표시한다. 추가 터미널 실행, 중간 복사, 지시 재입력은 각각 0회다.

**적용 범위**는 2026-12-18 사용자 결정에 따라 Codex와 Claude Code를 같은 코드 에이전트로 다룬다. 단계마다 공급자(`codex`, `claude`)와 모드(`write`, `readonly`)를 정하고, 이 문서는 그 한 단계의 접수부터 종결까지를 정의한다. 개발 단계 뒤 검토 단계로 넘기는 자동 인계는 이 규격 위에서 R02가 정의한다. 한 단계만 시험한 결과로 인계를 완료 처리하지 않는다. 구현 전 초안이므로 v0.1에서 바뀐 필드에도 메시지 규격 번호 1을 유지한다.

| 기준 문서 | 이번 단계에 적용할 내용 |
|---|---|
| `basic-plan.md` v0.5 2·3·6·7장 | 계정 분리, 공식 연결 경로, 단계별 선점, 승인과 중지 |
| `AGENTS.md`, `CLAUDE.md` | 저장소 개발 규칙. 에이전트 역할 구분 없음. 이 문서의 변경은 독립 검토 대상 |
| `tasks.md` 2026-12-18 | P01 호출과 결과, P02 예외와 복구. 서버 동기화는 지시문·상태·결과 요약으로 제한 |

아래 필드와 연산은 iaser 내부 규격 초안이다. 공급자 커넥터가 이를 각 공식 클라이언트의 호출 형식으로 변환한다. 대응은 1.1절을 따른다.

## 1. 누가 무엇을 확인하는가

| 주체 | 책임 | 허용 범위 |
|---|---|---|
| 웹·PWA·macOS·CLI | 같은 작업 ID로 지시, 조회, 승인, 취소 | 등록 기기와 로그인한 사용자의 권한 안에서만 요청. 결과 원문은 해당 Mac의 허용된 화면에서 확인. CLI 승인·거절은 `/dev/tty` 답 뒤 macOS 본인 확인(Touch ID, 없으면 로그인 암호)을 마쳐야 보낸다(`/dev/tty`만으로는 같은 Mac 에이전트의 의사 터미널 입력을 막지 못함, 2026-12-21 사용자 결정) |
| 서버 | 사용자·기기·계정·프로젝트 권한 검사, 배정, 승인 소비, 상태와 순번 확정 | 지시문, 최소 상태, 구조화한 결과 요약. 큐에는 단계 ID만 저장 |
| Mac 실행기 | 로그인 주체 대조, 작업 사본 격리, 호출 기록, 검사 실행과 결과 검증 | 계정별 프로세스와 설정 경로, 단계별 Git worktree 분리. 서버에 직접 연결하고 원격 셸은 열지 않음 |
| 공급자 커넥터 | 공식 클라이언트로 지시 전달, 진행·결과 조회, 취소 요청 | 단계의 모드가 허용한 작업 사본과 도구만 사용. 공식 클라이언트가 로그인 처리. 모델의 응답으로 권한이나 모드를 바꿀 수 없음 |

- 서버에는 코드, 경로 목록, 변경분, 첨부, 대화·응답 원문, 검사 명령·로그, 실제 세션 ID와 로그인 정보를 저장하거나 중계하지 않는다. DB, Storage, 큐, 실시간 알림, 오류 기록에 같은 기준을 적용한다.
- 서버로 전송하는 쪽에서 비밀값을 먼저 제거한다. 서버로 보내는 지시문에 파일이나 대화를 자동으로 붙이지 않는다. 실행기가 Mac에서 공급자에게 보낼 때 앞에 붙이는 저장소 지침(1.1절)은 서버로 보내지 않는다. 서버 관리자 키는 서버에만 둔다. 원문을 여는 로컬 연결은 등록된 세션과 허용한 출처로 제한한다. 감사 기록에는 주체, 대상, 시각, 결과만 남긴다.
- 폴더와 도구는 실행기가 실제 접근 시점에도 검사한다. 허용 경로 밖을 가리키는 링크는 차단한다. 신뢰하지 않는 코드는 컨테이너나 가상 머신 안에서 실행한다. 새 계정, 다른 실행 위치, 종량제 API로 자동 전환하지 않는다.

### 1.1 공급자 대응

| 항목 | Codex | Claude Code |
|---|---|---|
| 계정 분리 | 계정별 `CODEX_HOME`과 프로세스 | 계정별 `CLAUDE_CONFIG_DIR`과 프로세스 |
| 로그인 저장 | 기본값은 `CODEX_HOME`의 `auth.json`([공식 문서](https://learn.chatgpt.com/docs/auth)) | macOS 키체인. 항목은 `CLAUDE_CONFIG_DIR`마다 나뉨([공식 문서](https://code.claude.com/docs/en/authentication)) |
| 로그인 주체 조회 | App Server의 `account/read`. 이메일, `userId`, 작업 공간 ID | `claude auth status --json`. 이메일, `orgId` |
| 구독 로그인 | `type`이 `chatgpt`이고 `requiresOpenaiAuth`가 참 | `authMethod`가 `claude.ai`이고 `apiProvider`가 `firstParty` |
| 호출 경로 | App Server | 원본 CLI의 `claude -p` |
| Mac에서만 쓰는 실제 세션 ID | App Server가 돌려준 세션 식별값 | CLI 결과에 담긴 세션 식별값 |
| `write` | `thread/start`의 권한 프로필(`default_permissions`, `permissions`, 베타 기능). `:workspace`를 잇고 `:root`, `:slash_tmp`, `:tmpdir`을 거부한 뒤 필요한 폴더만 연다. `approvalPolicy: never` | `--restricted`, `--tools Bash,Edit,Read,Write`, `--permission-mode dontAsk`, `--permission-prompts none`과 `--settings`의 `sandbox`(`enabled`, `failIfUnavailable`, `allowUnsandboxedCommands: false`)·`permissions`(`blockReadsOutsideWorkingDirectories`, `blockWritesOutsideWorkingDirectories`) |
| 저장소 설정 무시 | `projects.<사본>.trust_level: untrusted`. 정하지 않으면 App Server가 사본을 스스로 신뢰해 `.codex/config.toml`의 MCP 서버를 격리 밖에서 띄운다 | `--restricted`(사용자·프로젝트 설정 제외), `--strict-mcp-config`, `disableAllHooks` |
| 명령의 네트워크 | 권한 프로필 기본값이 차단. `web_search: disabled` | `network.allowedDomains: []`, `strictAllowlist: true` |
| 격리 확인 | `thread/start` 응답의 `activePermissionProfile`, `sandbox`, `approvalPolicy`가 요청과 다르면 지시를 보내지 않음 | 격리를 켜지 못하면 클라이언트가 끝남. `init`의 도구·MCP·권한 모드·인증이 요청과 다르면 바로 끝냄 |
| 지시 전달 | `turn/start` | 표준 입력 |
| 비용과 한도 | `account/read`의 `planType`, 호출 앞뒤의 `account/rateLimits/read`(`ordinaryUsageAllowed`, `credits`)와 실행 중 `account/rateLimits/updated` | 실행 중 `rate_limit_event`의 `isUsingOverage`. 호출 전에는 알 수 없음 |
| `readonly` 공급자 설정 | `thread/start`의 `environments: []`(명령·패치·그림 도구에 실행 환경을 주지 않음), `features`의 `shell_tool`·`unified_exec`·`view_image`를 `false`, 권한 프로필은 `:read-only`를 잇고 `:root`, `:slash_tmp`, `:tmpdir`을 거부 | `--tools ""`(내장 도구 없음)와 `--settings`의 `permissions.deny: ["*"]`(MCP 포함). 나머지는 `write`와 같음 |
| `readonly` OS 격리 | App Server 전체를 `sandbox-exec`로 가둠 | CLI 전체를 `sandbox-exec`로 가둠. 키체인 폴더와 `security`만 더 엶 |
| `readonly` 확인 | `thread/start` 응답의 `sandbox`가 `readOnly`, `networkAccess: false`이고 `thread.environments`가 빈 배열이어야 보냄 | `init`의 도구 목록이 비어 있지 않으면 바로 끝냄 |
| 취소 확인 | `turn/interrupt` 뒤 `turn/completed`의 `interrupted` | `SIGINT` 뒤 프로세스 종료와 마지막 출력 |

- 두 공급자는 같은 요청·이벤트·결과·오류 코드를 쓴다. Mac은 실제 세션 ID와 무관하게 임의의 `sessionRef`를 만들고, 선택 계정·공급자·시도와 실제 세션의 대응을 로컬에만 저장한다. 서버에는 이 참조만 보낸다. 참조로 다른 계정이나 단계의 세션을 열 수 없다.
- 로그인 주체는 첫 공식 로그인 뒤 사용자가 확인하면 Mac에 고정하고 바꾸지 않는다. 실행기는 호출 직전에 공식 클라이언트에 다시 물어 고정한 값과 대조한다. 다르거나, 확인할 수 없거나, 구독 로그인이 아니면 호출하지 않는다. 이메일은 대소문자까지 같아야 하고, 작업 공간(조직) ID를 알려 주지 않는 로그인은 고정하지 않는다. 고정할 때 없던 값이 나중에 생겨도 확인할 수 없는 것으로 본다. 공식 클라이언트가 제대로 답하지 못했으면 1초 뒤 한 번만 다시 묻고, 그래도 실패하면 `unconfirmed`로 두고 이유를 정한 낱말로 로그에 남긴다. 로그아웃, 다른 주체, 구독 아님처럼 온전한 답은 바로 믿는다. 확인되지 않은 동안에는 실행하지 않는다. (R01) 등록부가 깨졌거나 계정 폴더가 링크로 바뀌었으면 서버에 `unconfirmed`로 보고한다. iaser는 자격 증명 파일과 공식 클라이언트의 키체인 항목을 읽지 않는다. (C01)
- 공식 클라이언트에는 허용 목록의 환경 변수와 그 계정의 설정 경로만 넘긴다. API 키나 다른 계정의 설정 경로를 물려주지 않는다. Claude Code에는 `ANTHROPIC_CONFIG_DIR`도 빈 경로로 지정한다. 구독 로그인이 만료됐을 때 Mac에 있는 [Anthropic 프로필](https://platform.claude.com/docs/en/manage-claude/wif-reference)로 과금되는 것을 막기 위해서다. (C01)
- 공식 클라이언트는 iaser 전용으로 따로 설치한 것만 쓴다(2026-12-29 사용자 결정). 사용자가 평소 쓰는 CLI(`PATH`)는 찾지도 바꾸지도 않는다. 격리를 확인한 버전, 내려받을 주소와 SHA-512는 `apps/runner/clients.json` 한 곳에 두고 CI도 같은 값과 같은 설치 코드를 쓴다. 로그인하거나 확인한 버전이 바뀐 뒤 처음 쓸 때 npm 저장소의 공식 배포본을 `~/.iaser/clients/<공급자>/<버전>`에 받는다. 해시가 맞고 다 푼 것만 그 이름으로 한 번에 옮기며, 설치 스크립트는 돌리지 않는다. 사용자가 부른 `login`과 `accounts`는 바로 받고 끝날 때까지 기다린다. 상주 실행기는 뒤에서 받으며 그동안 그 계정을 확인 실패로 두고 다른 계정을 처리한다. 공급자·버전마다 한 시간에 한 번만 시도하고, 받는 중에 죽었다가 다시 떠도 같다. 30초 동안 진행이 없으면 끊고, 여유 공간이 1GB보다 적으면 받지 않는다. 로그인, 주체 확인, 실행, 로그아웃이 모두 이 파일을 쓴다. 받지 못했거나, 해시가 다르거나, 전용 폴더가 링크이거나 다른 사용자가 바꿀 수 있거나, 실행 직전에 클라이언트가 밝힌 버전이 다르면 `NOT_SENT`로 거부하고 지난 버전이나 `PATH`의 것으로 대신하지 않는다. 자동 업데이트는 공식 설정(Codex `check_for_update_on_startup=false`, Claude Code `DISABLE_UPDATES=1`)으로 끈다. 명령은 이 폴더에 쓰지 못한다. 내려받는 양은 Codex 146MB, Claude Code 161MB이고 디스크는 약 395MB, 344MB를 쓴다. 지난 버전의 폴더는 지우지 않는다. 받지 못한 이유(공간 부족, 해시 불일치, 연결 실패 등)는 정한 낱말로 `<버전>.tried`와 로그에 남긴다. (R01) 배포본은 Apple Silicon용만 적었다. (C02)
- `write`의 옵션은 codex-cli 0.179.0과 Claude Code 2.1.358의 공식 문서([App Server](https://learn.chatgpt.com/docs/app-server), [headless](https://code.claude.com/docs/en/headless), [sandboxing](https://code.claude.com/docs/en/sandboxing), [settings](https://code.claude.com/docs/en/settings))와 실제 프로그램으로 확인했다. 임시 설정 폴더와 이 컴퓨터의 모의 API를 썼다. 실제 구독 계정의 평소 응답은 C04에서 확인했다. 한도를 넘었을 때의 응답은 `미검증`이다. 격리 안의 키체인 조회는 항목을 찾지 못했지만 원인과 다른 접근 방법은 `미검증`이다(R01). 확인하지 못한 공급자·모드 조합은 자동 실행하지 않는다. (C02)
- 작업 사본의 `.git`과, 연결된 worktree면 본 저장소의 `.git`은 읽기만 허용한다. 커밋·병합·훅·설정 변경이 모두 막힌다. 홈, 계정 폴더(실행 중인 계정 자신의 것도), 키체인 파일은 읽지 못한다. 시스템 폴더 가운데 Homebrew 서비스의 자료가 든 `/opt/homebrew/var`와 `/usr/local/var`도 막는다. Homebrew의 `etc`는 막으면 Homebrew의 git이 설정을 읽지 못해 멈추므로 읽기를 허용한다. 거기 둔 서비스 설정에 비밀번호가 있으면 명령이 읽을 수 있다(남은 위험). 실행마다 전용 임시 폴더를 만들고 끝나면 지운다. 실행기의 검사 명령은 macOS의 `sandbox-exec`로 같은 범위에 가두고 다른 프로세스의 정보와 터미널 장치도 열지 않으며, 없으면 실행하지 않는다. (C02)
- 실행기는 `runs/<시도 ID>` 폴더를 처음 만든 한 프로세스만 지시를 보낸다. 폴더가 있으면 다시 보내지 않고 `RESULT_UNKNOWN`으로 답한다. 끝난 뒤 자식 프로세스가 남아 있으면 완료나 취소로 판정하지 않는다. 확정된 실행 실패에 원인 코드가 없거나, 공급자가 정상 종료했지만 바꾼 것이 없으면 `PROVIDER_FAILED`다. 실행이 끝나면 남은 프로세스를 끝낸 뒤 완료·실패·취소와 상관없이 로그인을 다시 확인한다. `connected`가 아니거나 확인하지 못하면 비용을 `unknown`으로 두고, 공급자가 완료했더라도 실패로 끝낸다. 코드는 호출 전과 같이 로그아웃 `AUTH_EXPIRED`, 해제 `ACCESS_DENIED`, 나머지(다른 주체, 구독 아님, 확인 불가) `ACCOUNT_MISMATCH`다. 이미 실패했거나 중단을 확인한 취소의 판정은 바꾸지 않는다. 남은 프로세스를 확인하지 못했으면 남은 것으로 본다. 시작하기 전에 취소한 시도는 `NOT_SENT`로 거부하고 보내지 않는다. (C02)
- Codex의 프로세스 인수에는 지시문, 경로, 세션 ID가 없다. Claude Code의 격리 설정은 실행 범위 밖의 소유자 전용 임시 파일로 넘겨 허용 경로가 인수에 나오지 않는다. 세션 ID는 `--session-id`로만 받으므로 실행 중에 같은 Mac의 프로세스 목록에 보인다(남은 위험). 서버로는 보내지 않는다. (C02)
- 두 공급자 모두 저장소의 설정을 무시하면서 지침 문서도 읽지 않는다. 그래서 실행기가 실행 전에 사본 루트의 문서를 한 번 읽어 공급자에게 보낼 지시문 앞에 붙인다(2026-12-29 사용자 결정). Codex에는 `AGENTS.md`, Claude Code에는 `CLAUDE.md`(없으면 `AGENTS.md`)다. `CLAUDE.md`의 `@AGENTS.md` 한 줄만 루트 문서로 바꾸고 다른 `@경로`는 글로 둔다. 링크는 사본 안의 다른 `AGENTS.md`나 `CLAUDE.md`를 가리킬 때만 따라간다. 그 밖의 링크(사본 밖, `.git`, `.env` 등), 하드 링크, 일반 파일이 아닌 것은 없는 것으로 본다. 합쳐서 64KiB를 넘거나, 열 수 없거나, UTF-8이 아니면 자르지 않고 `NOT_SENT`로 멈춘다. 매번 새로 만든 표시로 문서와 사용자의 지시를 구분하며, 이 문서로 권한, 모드, 도구는 바뀌지 않는다. 내용은 서버, 실행 기록, 오류에 넣지 않는다. (C02)
- Codex App Server는 격리 밖에서 `git status`를 불러 저장소 설정의 `clean`·`process` 필터를 실행한다. 필터가 사본의 스크립트를 가리키면 격리를 벗어나므로 App Server에만 `GIT_DIR=/dev/null`을 준다. `HOME`도 계정의 설정 폴더로 바꾼다. 그대로 두면 지시문의 `$이름`이 사용자의 `~/.agents/skills`에 있는 스킬 본문을 불러와 공급자에게 보낸다. 실제 구독 로그인이 이 `HOME`에서도 유지되는지는 `미검증`이며 C04에서 확인한다. (C02)
- Codex가 모델에 주는 도구는 명령(`exec_command`, `write_stdin`), `apply_patch`, `view_image`, MCP 자원 조회(연결한 서버 없음), 시각 조회, 코드 모드(`exec`, `wait`)와 사용자에게 보내는 알림뿐이다. 코드 모드의 JavaScript에는 파일과 네트워크가 없다. `view_image`는 명령과 같은 읽기 범위를 지킨다. 하위 에이전트는 `features.multi_agent`만으로 꺼지지 않아 `agents.enabled: false`로 끈다. 시험이 두 공급자의 도구 목록을 고정한다. 도구는 서버가 주는 모델 정보에 따라 달라질 수 있어 실제 계정의 목록은 `미검증`이며 C04에서 확인한다. (C02)
- 재현 명령과 필수 검사의 로그는 하나가 끝날 때마다 `checks/<시도 ID>.json`에 소유자 전용으로 적는다. 실행기가 도중에 죽어도 그때까지의 기록이 남는다. 비밀값이 섞일 수 있어 Mac 밖으로 보내지 않는다. 다시 켠 실행기는 아래 ‘중단된 실행’대로 이어 간다. (C02, R01)
- **남은 위험** / codex-cli 0.179.0의 내장 격리에서는 명령이 같은 사용자의 다른 프로세스 인수와 환경 변수를 읽을 수 있고, 끄는 설정을 찾지 못했다. App Server 바깥에 `sandbox-exec`를 한 겹 더 씌우면 macOS가 안쪽 격리의 적용을 거부해(`sandbox_apply: Operation not permitted`) 모든 명령이 실패하므로 쓰지 않는다. 1차 버전에서는 받아들이고 연결 화면에서 안내한다(2026-12-29 사용자 결정). 명령의 네트워크는 막혀 있지만 읽은 값이 모델에 전달될 수 있다. Claude Code와 실행기의 검사 명령에서는 막힌다. (C02)
- Claude Code의 추가 과금은 호출 전에 알 수 없다. 첫 응답에서 `isUsingOverage`가 참이면 바로 멈추고 `EXTRA_COST`로 끝낸다. 그 한 번의 호출은 이미 과금됐을 수 있다. 추가 비용(`extra`)을 허용받은 실행만 이어 간다(R01). 계정의 과금 설정 `included`는 사용자가 공급자 쪽에서 추가 사용을 꺼 두었음을 확인한 값이다. 기본값은 `unknown`이라 승인 없이는 실행되지 않는다. (C02)
- **Codex의 비용 판정** / 포함 사용량이 남아 있어도 `credits`의 `hasCredits`나 `unlimited`가 참이면 실행하는 사이에 크레딧을 쓸 수 있으므로 `extra`다. 크레딧이 없고 `ordinaryUsageAllowed`가 거짓이거나 `spendControlReached`가 참이면 `QUOTA_EXHAUSTED`로 멈춘다. 크레딧이 없다고 알려 주지 않거나, `ordinaryUsageAllowed`를 모르거나, 사용량이 포함되는지 확인하지 못한 요금제면 `unknown`이다. 그런 요금제는 계정을 확인할 때도 로그로 알린다. 실행 중 `account/rateLimits/updated`에 크레딧이 보이면 `EXTRA_COST`, 한도 도달이 보이면 `QUOTA_EXHAUSTED`로 바로 끝낸다. `extra`를 허용받은 실행은 끝내지 않는다. 사용률로는 추정하지 않는다. 필드는 codex-cli 0.179.0이 만든 형식 정의로 확인했고 공식 문서에서는 설명을 찾지 못했다. C04에서 실측한 좌석은 두 값이 모두 거짓이라 막히지 않는다. 개인 요금제가 `credits`를 비워 보내는지는 `미검증`이며, 그러면 실행마다 승인이 필요하다. (R01)
- **허용하지 않은 도구** / Codex의 `item/started`가 정한 종류 밖이면 바로 끝내고 `ACCESS_DENIED`와 종류 이름만 남긴다. Claude Code가 권한이 없어 거부한 도구는 이름만 결과의 `denied`에 남기며 실행은 계속한다. 인수와 명령은 비밀값이 섞일 수 있어 어느 쪽도 남기지 않는다. (R01)
- **허용과 전송** / 실행기는 재현, 사본과 로그인 확인, 공급자 준비를 마친 뒤 전송을 기록하기 바로 전에 한 번 허용을 묻는다(`permit`). 여기서 선점, `dispatch`, 전송 직전 `lookup`을 마친다. 선점이 1분뿐이라 오래 걸리는 준비를 앞에 둔다. 서버는 `dispatching`에서 실행기의 `lookup`에 허용한 비용 조건(`cost`)을 싣는다. 승인을 썼으면 승인한 조건이고 아니면 `included`다. 예상이 `extra`나 `unknown`인데 이 값이 예상과 같지도 `extra`도 아니면 보내지 않는다. 선점하고 1분이 지났거나 허용 응답에 코드가 있어도 보내지 않는다. 보내지 않은 시도는 `runs/<시도 ID>/discarded.json`으로 버린다. 전송 기록과 같은 폴더를 다투므로 둘 가운데 하나만 남고, 이 기록이 5장의 폐기 증거다. (R01)
- **로그인과 해제** / 한 계정의 실행끼리는 함께 돌고, 실행과 로그인은 겹치지 않는다. 실행 중이면 로그인을 거부하고 로그인 중이면 `ACCOUNT_MISMATCH`로 실행하지 않는다. 해제하면 그 계정의 공급자 프로세스를 끝내고 대응표에서 실제 세션 ID를 지운 뒤 로그아웃한다. 끝난 것을 확인하지 못하면 해제가 끝나지 않은 것으로 둔다. (R01)
- **중단된 실행** / 실행기는 시작할 때 같은 등록부를 쓰던 끝난 실행기의 표식이 붙은 프로세스와 `temps/`에 적어 둔 임시 폴더만 치운다. 번호가 다른 프로세스에 다시 쓰였으면 건드리지 않는다. 공급자는 다시 부르지 않는다. 결과가 있는 쓰기는 `verify.json`의 버전이 그대로일 때 필수 검사를 처음부터 다시 돌려 판정하고, 견줄 기록이 없으면 `CHECK_MISSING`이다. 검토는 대조까지 마친 `review.json`이 있을 때만 그 판정을 쓰고 없으면 `CHECK_MISSING`이다. 보낸 기록만 있고 결과가 없거나, 사본에서 주인 모를 프로세스가 돌면 `RESULT_UNKNOWN`이다. (R01)
- **규격에 없는 오류** / 보내기 전이면 `NOT_SENT`, 보낸 뒤 디스크 부족 등으로 검사하거나 적지 못했으면 `CHECK_MISSING`, 공급자가 하위 `.git`이나 FIFO처럼 버전을 식별할 수 없는 것을 남겼으면 `PROVIDER_FAILED`다. 검사 중 취소는 검사를 끝낸 뒤 `CANCELLED`다. 결과를 내기 직전에 사본을 다시 대조하고 다르면 `VERSION_CHANGED`로 낸다. 검토도 같다. `WRITE_DETECTED`는 검토를 실행하는 사이에 바뀐 것만 뜻한다. (R01)
- **작업 폴더** / 실행기는 서버가 준 `scopeRef`를 이 Mac의 `folders.json`에서 찾은 폴더만 실행한다. 없거나, 깨졌거나, 링크로 바뀌었으면 `ACCESS_DENIED`다. 폴더는 `runner folder add <절대 경로> [도구 폴더…]`로 등록한다. 링크를 푼 Git 최상위 폴더만 받고 홈, 그 위, 데스크탑·문서 같은 기본 폴더와 `~/.iaser`는 거부한다. `scopeRef`는 임의 값이라 경로를 드러내지 않는다. 등록은 신뢰가 아니다. 신뢰는 브라우저가 `trust_folder`로 프로젝트와 `scopeRef`마다 정한다. (R01)
- **검사 목록과 기준 버전** / `checkSetRef`는 `runner checks add`로 이 Mac의 `check-sets.json`에 등록한 목록의 해시다. 없으면 `CHECK_MISSING`이고 기본 목록은 없다. 기준 커밋은 실행할 때의 `HEAD`이며, 사본의 버전이 `baseVersion`과 다르면 시작하지 않는다. 검토는 같은 폴더와 같은 목록으로 그 버전을 만든 이 Mac의 최근 쓰기 시도를 찾아 증거로 쓰고, 없으면 `CHECK_MISSING`이다. 단계 사이의 인계는 R02에서 만든다. (R01)
- **순환** / 실행기는 알림을 받으면 바로, 못 받아도 실행 중에는 15초, 쉴 때는 1분마다 `next_steps`와 진행 중인 시도의 `lookup`을 부른다. 계정과 작업 사본마다 한 번에 하나만 돌린다. 권한이 없는 단계는 5분 뒤에 다시 묻는다. 취소, 긴급 중지, 권한 철회와 시간 초과는 모두 `lookup`으로 알고 멈춘다. 서버에 닿지 못하면 실행을 계속하되 60분이나 기한이 지나면 스스로 멈춘다. `progress`는 공급자가 시작했을 때 한 번 보내며 `phase`는 쓰기 `edit`, 검토 `review`다. (R01)
- **보고의 보존** / 호출을 묻기 전에 `jobs/<시도 ID>.json`을 디스크에 쓰고, 쓰지 못하면 호출하지 않는다. 지시문은 적지 않는다. 결과와 오류는 이 파일에 적은 뒤 서버가 받을 때까지 같은 `eventId`와 내용으로 보낸다. 적지 못하면 메모리의 것으로 보내고, 그 사이에 죽으면 `runs/`의 기록으로 다시 판정한다. 다시 떠도 공급자를 부르지 않는다. 끝을 모르면 `TIMEOUT`으로 조회 대기에 넣고 구간마다 `RESULT_UNKNOWN`을 한 번 보고한다. 서버에서 끝난 것을 확인한 뒤 파일을 지우고 `runs/<시도 ID>/ended`를 남긴다. 이 파일이 깨지거나 사라졌으면 파일 이름이나 `ended`가 없는 `runs/`의 폴더에서 시도 ID를 얻어, 실행기를 띄울 때 `lookup`으로 선점 번호를 받아 되살린다. 공급자가 시작했을 때 적은 사본 `runs/<시도 ID>/job.json`의 선점 번호가 서버와 같으면 남은 결과로 평소처럼 판정한다. 사본이 없으면 실패하거나 멈춘 까닭만 보고하고, 마친 실행과 보낸 흔적이 없는 시도는 `RESULT_UNKNOWN`으로 둔다. (R01)
- `readonly`는 자료를 지시문에 담아 보내고 도구를 주지 않는다. 작업 사본과 `.git`은 공급자에게 열지 않으며 클라이언트는 빈 임시 폴더에서 돈다. 그래서 저장소의 설정, 훅, MCP, 스킬도 읽히지 않는다. 저장소의 지침 문서는 실행기가 붙이되, `write`와 달리 사본이 아니라 기준 커밋의 것을 쓴다. 개발 단계가 고친 지침이 검토를 조종하지 못하게 하려는 것이고, 고친 내용은 변경분으로 보인다. 공급자의 설정과 OS 격리를 겹쳐 쓰고, OS 격리를 걸 수 없으면 호출하지 않는다. 전후 해시 대조는 변경을 탐지하는 추가 검사다. (C03)
- `readonly`의 OS 격리는 쓰기를 임시 폴더, 자기 계정의 설정 폴더(`<폴더>.lock` 포함)와 Claude Code의 키체인 폴더(하위 폴더 제외)에만 열고, 전용 클라이언트와 `security`(Claude Code만) 말고는 프로그램을 띄우지 못하게 한다. 설정 폴더에서도 다음 실행을 바꾸는 이름(`auth.json`과 `.credentials.json`이 아닌 JSON, TOML, Markdown, `.env`, 스킬·규칙·훅·플러그인 등의 폴더)은 쓰지 못하고 폴더 자체도 옮기지 못한다. 쓰기 단계에서 Codex는 `config.toml`의 MCP 서버를 격리 밖에 띄우고 Claude Code는 `.claude.json`의 `env`에 적힌 주소로 요청을 보내기 때문이다. 홈, 다른 계정, 다른 실행, `/private/tmp`와 Homebrew 서비스의 자료는 읽지 못하고, 다른 프로세스에 신호를 보내지 못하며, 다른 앱을 여는 요청(`lsopen`)을 거부하도록 적었다. 이 줄을 넣어도 두 클라이언트는 정상으로 동작했지만, 앱을 여는 시도는 하지 않아 차단 효과는 확인하지 못했다. UDP와 유닉스 소켓은 DNS용 `mDNSResponder` 말고 모두 막는다. 임시 폴더에는 클라이언트의 임시 파일과 Claude Code의 설정 파일을 둔다. 명령을 돌리는 `write`에는 쓸 수 없다. macOS가 안쪽 격리의 적용을 거부하기 때문이다. (C03)
- **남은 위험** / 클라이언트가 스스로 모델 API를 부르고 로그인을 갱신하므로 OS 격리는 TCP, DNS와 자기 계정의 로그인·상태 파일 쓰기를 막지 못한다. 갱신한 로그인을 적지 못하면 그 계정의 로그인이 깨진다. 막은 이름은 고정한 버전에서 확인한 것이라 클라이언트를 바꾸면 다시 확인한다. 모델이 이것을 쓰지 못하는 것은 도구가 없어서다. Codex의 `apply_patch`는 끄는 설정이 없어 코드 모드의 목록에 남지만 실행 환경이 없어 거부된다. 이 격리 안에서 실제 구독 로그인으로 실행되는 것은 C04에서 확인했다. 토큰 갱신과 키체인 쓰기는 `미검증`이다(R01). (C03)
- `readonly`의 옵션은 [App Server](https://learn.chatgpt.com/docs/app-server), [Codex 설정](https://learn.chatgpt.com/docs/config-file/config-reference), [CLI](https://code.claude.com/docs/en/cli-reference)의 공식 문서와 고정한 버전의 도움말, 스키마와 실제 프로그램으로 확인했다. `:root`, `:slash_tmp`, `:tmpdir`은 Codex의 공식 [권한 문서](https://learn.chatgpt.com/docs/permissions)에 있다(2026-12-29 확인). `environments`는 App Server 문서에서 찾지 못했다. codex-cli 0.179.0이 만든 실험 스키마(`codex app-server generate-json-schema --experimental`)의 `ThreadStartParams` 설명(빈 배열이면 실행 환경을 주지 않음)과 실제 프로그램의 응답으로 확인했다. (C03)

## 2. 요청과 실행을 구분하는 키

| 필드 | 형식과 규칙 |
|---|---|
| `v`, `op`, `id` | 규격 번호 1, 연산 이름, 요청 ID. 같은 요청을 다시 보낼 때 세 값을 유지한다. 응답은 `id`를 그대로 돌려준다. |
| `projectId`, `windowId`, `taskId`, `stepId` | 프로젝트, 작업창, 사용자 지시 한 건, 실행 단계의 불투명한 문자열 ID. 서버가 소유 관계와 현재 권한을 대조한다. 같은 창의 다른 지시는 별도 작업으로 구분한다. |
| `inputVersion`, `attempt` | 1부터 시작하는 정수. 대기 중 지시 변경은 버전을 올리고 시도를 1로 초기화한다. 같은 입력으로 새 실행을 허용할 때만 시도를 올린다. |
| `runId` | 서버가 발급하는 시도 ID. 소유자·작업·단계·입력 버전·시도 조합에 유일 제약을 둔다. 이 조합이 실행 중복 방지 키다. |
| `provider`, `accountId`, `location`, `deviceId` | 공급자 `codex` 또는 `claude`, 선택 계정, 실행 위치 `mac`, 등록된 실행 기기. 실행 직전 선택한 계정과 실제 로그인 주체가 일치해야 한다. |
| `mode` | `write` 또는 `readonly`. 접수할 때 고정하며 바꾸려면 새 입력 버전으로 접수한다. 공급자와 무관하게 정한다. |
| `scopeRef`, `baseVersion`, `checkSetRef` | 허용한 파일·도구 범위, 시작 사본 버전, 필수 검사 목록의 고정 참조. `readonly`에서 `baseVersion`은 검토할 버전, `checkSetRef`는 그 버전이 통과한 검사 목록이다. 실제 목록은 Mac에서 해석한다. 하나라도 다르면 실행을 멈춘다. |
| `epoch`, `sessionRef` | 선점할 때마다 증가하는 번호, 공급자 세션을 가리키는 임의 참조. 세션 생성 후 한 번만 연결한다. 실제 세션과 실행의 대응표는 Mac에 둔다. |
| `eventId`, `seq` | 실행기가 붙인 시도별 이벤트 ID, 서버가 확정한 작업별 증가 순번. 같은 `runId`와 `eventId`에 같은 사건을 다시 보내면 새 요청 ID에도 기존 판정과 순번을 반환한다. 사건 내용이 다르면 `ID_CONFLICT`로 거부한다. |
| `deadline`, `leaseUntil`, `expiresAt` | 작업 기한, 선점 만료 시각, 승인 만료 시각. UTC 기준이며 서버 시각이 해당 시각에 도달하면 만료된다. 예시의 시각은 시험값이다. |

1. **접수** / 서버는 재전송에도 현재 접근 권한을 검사한다. 인증된 주체와 요청 ID가 같거나 `submit`의 실행 키가 같을 때, 내용이 다르면 `ID_CONFLICT`로 거부하고 같으면 기존 시도를 반환한다. `claim`·`dispatch`·`decide`·`cancel`의 재전송은 아래 문단을 따른다. 같은 단계에 활성 시도는 하나만 허용한다.
2. **선점** / 서버가 한 실행기에만 `epoch`와 선점 기한을 준다. 호출 전 선점이 만료되면 이전 번호를 무효화하고 다시 배정할 수 있다. 선점만으로 공급자를 호출할 수 없다.
3. **실행 직전** / 서버가 현재 버전, 선점, 권한, 기한, 한도, 취소와 중지를 다시 확인한다. 필요한 승인을 한 번 소비하고 호출 허용 상태를 한 트랜잭션에서 기록한다. 실행기는 유효한 선점에서 호출 허용을 확인한 뒤 `runId`별 호출 시작을 로컬에 영속 기록한다. 최초 기록에 성공한 한 프로세스만 전송한다. 중복 응답은 추가 호출을 허용하지 않는다.
4. **응답 유실** / 호출 허용 뒤에는 선점이 만료돼도 서버가 재배정하거나 호출을 다시 허용하지 않는다. 실행기 중에는 호출 허용 때 고정한 기기와 `epoch`의 실행기만 기존 실행을 조회하고 그 경과·결과를 보고할 수 있다. 서버는 다른 기기나 이전 번호의 보고를 거부한다. 실행기는 로컬 기록과 기존 세션을 먼저 조회한다. 실행 여부를 모르는 동안 새 호출은 0회다.

서버는 `v`가 1인 요청의 ID(`id`, `projectId`, `windowId`, `taskId`, `stepId`, `accountId`, `deviceId`, `runId`)를 UUID로만 받는다. 창·작업·단계 ID는 접수하는 기기가 만든다. `scopeRef`, `baseVersion`, `checkSetRef`는 영문·숫자와 `:` `_` `-`로 된 80자 이하이고, 지시문은 20,000자 이하다. 비밀값 형식이 남아 있으면 `INVALID_REQUEST`로 거부한다. `submit`은 지금 브라우저로 등록한 기기에서만 받고, CLI가 어떤 기기로 등록할지는 K01에서 정한다. 이 문서의 예시는 짧은 가상 ID를 쓴다. (B03) `approvalId`, `bindingRef`, `eventId`, `sessionRef`도 UUID로만 받는다. (B04)

상태를 바꾼 `claim`, `dispatch`, `decide`, `cancel`은 요청 ID를 시도와 연산에만 묶는다. 같은 ID를 다른 시도나 연산에 쓰면 `ID_CONFLICT`로 거부한다. 같은 시도와 연산이면 나머지 내용은 저장하지 않으므로 달라져도 충돌로 보지 않고 아래처럼 답한다. (B04)

- `claim`, `dispatch`, `cancel`은 새로 선점하거나 호출을 허용하거나 취소하지 않고 지금 상태를 알린다. `claim`은 그 요청이 받은 선점이 살아 있을 때만 같은 `epoch`를 답한다. 그사이 선점이 끝났거나 새로 선점했으면 새 번호를 알리지 않고 거부하므로 새 요청 ID로 다시 선점한다. (R01) 선점 번호가 지난 `dispatch`도 거부한다.
- `decide`는 요청 ID가 아니라 `approvalId`마다 첫 결정을 지킨다. 이미 결정한 승인이면 그 결정을 알린다. 승인했더라도 쓰기 전에 만료되거나 폐기됐으면 거부한다. 같은 시도에 새로 발급한 승인을 가리키면 새 결정으로 처리한다.
- `progress`, `result`, `error`, `cancelResult`는 요청 ID보다 `eventId`를 먼저 대조한다. 요청 ID를 뺀 내용이 처음과 같으면 그때의 판정과 순번을, 다르면 `ID_CONFLICT`를 답한다. 세션과 선점 번호는 그다음에 대조하며 다르면 `STALE_INPUT`이다. 다른 시도에 연결된 `sessionRef`는 `ID_CONFLICT`다. 이전 판정의 재전송도 오므로 실행기는 아는 순번보다 작은 응답으로 상태를 덮지 않는다. (R01)
- `confirmStopped`는 지금 상태를 알린다. `retry`는 직전 시도마다 새 시도 하나만 만들고, 요청 ID와 상관없이 이미 만든 시도를 알린다. (R01)

대기 중 수정은 같은 작업·단계에 `inputVersion`을 1 올린 `submit`으로 요청한다. 서버는 직전 버전과 호출 전 상태를 확인하고 이전 시도·승인·선점을 무효화한 뒤 새 버전을 한 번에 등록한다. 호출 허용 후에는 먼저 기존 실행의 종료를 확인한다. 순서에 맞지 않는 버전은 `STALE_INPUT`, 끝났는지 모르는 시도가 있으면 `RESULT_UNKNOWN`, 성공했거나 취소를 요청한 단계면 `ALREADY_FINISHED`로 거부한다. 기록을 지운 단계의 `submit`도 요청 ID, 버전, 기한과 상관없이 `ALREADY_FINISHED`로 거부하며 `state`와 `seq`는 붙이지 않는다. 이를 위해 지운 단계의 ID와 가장 늦은 기한만 그 기한까지 남긴다. (B03) 같은 버전의 지시, 공급자·계정, 모드, 실행 위치·기기, 허용 범위, 사본·검사 기준과 기한은 고정한다.

## 3. 정상 실행 예시

통신 예시는 요청과 응답을 한 쌍으로 묶었다. 3.4절의 로컬 증거는 전송 대상에서 제외한다. `request`와 `response`를 각각 전송한다. ID는 가상 값이다. 문자열, 정수, 불리언의 형식은 예시를 따른다. 순번은 1부터 시작하며 개수는 0 이상의 정수다. 따로 허용한 경우 외에는 필드를 생략하거나 `null`을 보낼 수 없다.

| 요청 주체 | 허용한 연산 |
|---|---|
| 인증한 사용자 | `submit`, `decide`, `cancel`, `confirmStopped`, `retry` |
| 등록한 실행기 | `resolve`, `claim`, `dispatch`, `progress`, `result`, `cancelResult`, `error` |
| 양쪽 모두 | 권한이 있는 작업의 `lookup` |

인증한 사용자의 요청은 지금 브라우저로 등록한 기기에서만 받는다. 실행기로 등록한 Mac은 승인·거절·취소를 할 수 없다. 이미 선점한 시도의 `claim`, 선점 번호가 지난 `dispatch`·`cancelResult`는 `STALE_INPUT`, 호출을 허용한 뒤의 `claim`·`dispatch`는 `RESULT_UNKNOWN`, 끝난 시도의 요청은 `ALREADY_FINISHED`로 거부한다. 선점 번호가 지난 `dispatch`는 같은 요청 ID로 다시 보내도 거부한다. (B04)

정의하지 않은 필드·형식·연산은 `INVALID_REQUEST`, 지원하지 않는 규격은 `UNSUPPORTED_VERSION`으로 거부한다. 거부 응답은 `id`와 `code`만 반환한다. 요청 ID가 UUID가 아니면 받은 글을 되돌려 주지 않고 `id`를 `null`로 둔다. 읽기 권한이 있는 기존 시도에 한해 `state`, `seq`를 함께 돌려줄 수 있다. 원시 오류 문구를 전송하지 않는다.

### 3.1 지시 접수

사용자는 지시문과 선택한 범위의 참조를 보낸다. 서버가 첫 시도 번호를 정한다. `queued`에서는 아직 공급자를 호출하지 않았다.

```json
{
  "request": {
    "v": 1, "op": "submit", "id": "q1", "projectId": "p1", "windowId": "w1",
    "taskId": "t1", "stepId": "s1", "inputVersion": 1,
    "provider": "codex", "mode": "write", "accountId": "a1", "location": "mac", "deviceId": "m1",
    "scopeRef": "scope1", "baseVersion": "b1", "checkSetRef": "checks1",
    "deadline": "2026-12-15T06:00:00Z",
    "instruction": "작업창을 다시 열면 마지막 메시지가 두 번 보이는 문제를 고쳐 줘. 병합은 보류해."
  },
  "response": {"id": "q1", "runId": "r1", "attempt": 1, "seq": 1, "state": "queued"}
}
```

### 3.2 선점과 호출 허용

등록된 Mac은 DB 함수 `next_steps`로 자기에게 지정된 단계 ID만 큐에서 받고, 그 `stepId`로 최신 시도와 입력을 조회한다. 단계 ID는 소유자 안에서 유일하다. 서버는 인증한 실행기의 등록 기기와 지정 기기가 같은지, 소유자·프로젝트·계정 권한이 유효한지 먼저 확인한다. 권한이 없으면 `ACCESS_DENIED`로 거부하고 입력과 상태를 노출하지 않는다. `resolve`는 순번을 올리거나 실행을 허용하지 않는다. 선점 가능한 최신 시도에만 아래 `input`을 포함한다.

```json
{
  "request": {"v": 1, "op": "resolve", "id": "q1r", "stepId": "s1", "deviceId": "m1"},
  "response": {
    "id": "q1r", "runId": "r1", "attempt": 1, "seq": 1, "state": "queued",
    "input": {
      "projectId": "p1", "windowId": "w1", "taskId": "t1", "stepId": "s1", "inputVersion": 1,
      "provider": "codex", "mode": "write", "accountId": "a1", "location": "mac", "deviceId": "m1",
      "scopeRef": "scope1", "baseVersion": "b1", "checkSetRef": "checks1",
      "deadline": "2026-12-15T06:00:00Z",
      "instruction": "작업창을 다시 열면 마지막 메시지가 두 번 보이는 문제를 고쳐 줘. 병합은 보류해."
    }
  }
}
```

`claim`은 여전히 최신이며 선점 가능한 `runId`에 한해 지정 실행기를 배정한다. `dispatch`는 그 실행기의 단일 호출을 허용한다. 예시는 구독 범위 내 작업이다.

```json
{
  "request": {"v": 1, "op": "claim", "id": "q2", "runId": "r1", "deviceId": "m1"},
  "response": {"id": "q2", "seq": 2, "state": "claimed", "epoch": 1, "leaseUntil": "2026-12-15T05:01:00Z"}
}
```

```json
{
  "request": {"v": 1, "op": "dispatch", "id": "q3", "runId": "r1", "epoch": 1, "cost": "included"},
  "response": {"id": "q3", "seq": 3, "state": "dispatching"}
}
```

### 3.3 진행 이벤트

실행기가 실제 실행을 확인하면 세션 참조를 고정한다. 접수증이나 링크만 받았다면 `dispatching`을 유지한다. 진행 단계는 `write`에서 `reproduce`, `edit`, `check`, `readonly`에서 `read`, `review`로 구분한다.

```json
{
  "request": {"v": 1, "op": "progress", "id": "q4", "runId": "r1", "epoch": 1,
              "eventId": "e1", "sessionRef": "cs1", "phase": "reproduce"},
  "response": {"id": "q4", "seq": 4, "state": "running"}
}
```

**두 모드의 공통 판정** / 서버는 등록된 실행기와 현재 시도·선점 번호, 고정된 계정·공급자·세션 참조를 대조한다. 결과는 `inputVersion`과 `checkSetRef`까지 일치해야 한다. 모드에 맞지 않는 진행 단계나 결과 형식은 거부한다. 진행 보고 없이 최종 결과가 오면 5절에 따라 세션을 먼저 연결한다. 실행기는 실제 최종 응답을 회수하고 해당 모드의 검사를 마쳐야 `verified=true`로 보고한다. 접수증, 세션 링크, 프로세스 종료만으로는 완료할 수 없다. 두 모드 모두 `merge`는 `held`로 고정한다.

### 3.4 쓰기 단계의 결과와 완료 판정

실행기는 수정 전 오류를 재현하고 수정 후 필수 검사를 직접 실행한다. 아래는 **Mac에만 남기는 증거**다. `changesRef`는 허용된 변경분을 가리킨다. 예시의 명령과 검사 목록은 B01에서 저장소에 맞게 정한다.

```json
{
  "runId": "r1", "sessionRef": "cs1", "changesRef": "local1", "baseVersion": "b1",
  "reproduction": {"command": "pnpm test reopen", "exitCode": 1, "version": "b1"},
  "checkSetRef": "checks1", "version": "h1",
  "checks": [
    {"command": "pnpm test reopen", "exitCode": 0, "version": "h1"},
    {"command": "pnpm run typecheck", "exitCode": 0, "version": "h1"}
  ]
}
```

- 커밋 전 버전은 기준 커밋과 변경분 해시로 식별한다. 변경·추가·삭제와 이번 작업의 미추적 파일을 포함한다. 경로순으로 상대 경로, 변경 종류, 모드, 내용 해시를 묶는다. 직렬화는 `기준 커밋\0` 뒤에 경로의 UTF-8 바이트순으로 `경로\0종류\0모드\0내용 SHA-256\0`을 이어 붙인 것이며, 버전은 그 SHA-256 앞에 `h:`를 붙인다. 종류는 `A`·`M`·`D`이고, 삭제의 모드는 `000000`, 내용 해시는 빈 문자열이다. 변경이 없으면 기준 커밋 해시를 그대로 쓴다. 줄 끝 변환과 필터를 적용하지 않은 실제 바이트를 기준 커밋과 대조한다. **기준 커밋에 들어 있는 `.gitignore`가 무시하는 미추적 파일만 제외**하므로, 작업 중 추가·변경한 `.gitignore`와 그 규칙이 새로 숨긴 파일은 버전에 들어간다. 최상위 `.git`의 내용은 버전에 들어가지 않는다. 작업 사본이 저장소의 최상위 폴더가 아니거나, 하위 저장소를 비롯해 최상위 밖에 `.git` 항목이 있거나, 읽을 수 없는 폴더·파일, 파일·링크·폴더가 아닌 항목(FIFO·소켓 등), UTF-8이 아닌 이름, `.gitignore`라는 이름의 폴더가 있으면 버전을 만들지 않고 멈춘다. 무시된 폴더 안의 미추적 파일은 확인하지 않는다. 다만 그 폴더에 추적 중인 `.gitignore`가 있으면 확인할 수 있다. 대신 공급자가 실행되는 동안 무시된 항목에서 바뀐 경로를 Mac의 변경 목록에 `ignored`로 따로 남긴다. 의존성을 바꿔 검사를 통과시켰는지는 실행기가 판정하지 않으므로 사람이 확인한다. 다른 이름과 이어진 하드 링크가 있으면 `ACCESS_DENIED`로 멈춘다. 무시된 폴더는 실행 전에 확인하고, 안에서 서로 이은 하드 링크만 허용한다. 커밋 후에는 작업 사본이 깨끗할 때만 해당 커밋으로 대체한다. `b1`과 `h1`은 버전의 축약 표기다.
- 실행기가 검사 전후와 결과 제출 직전에 버전을 대조한다. 실제 결과 회수, 동일 버전, 등록된 필수 검사 각각의 실행과 종료 코드 0을 확인해야 한다. 같은 검사를 두 번 실행해도 한 건으로 센다. 검사 누락, 건너뜀, 빈 목록, 모델의 통과 주장은 통과 근거에서 제외한다. 접수한 버전에서 바뀐 것이 없으면 검사가 모두 통과해도 `verified=false`다. 수정 전 재현 명령이 통과해도 기능 추가를 막지 않도록 계속하며, 증거의 `reproduction.exitCode`가 0이면 재현되지 않은 것이다.
- 서버는 공통 판정에 더해 `verified=true`, `version=checkedVersion`, `required=passed>0`, `failed=0`을 모두 확인한다. 형식은 맞지만 조건에 못 미친 결과는 `failed`로 끝내고 요약을 남긴다. 코드는 두 모드 모두 `WRITE_DETECTED`(`unchanged=false`), `VERSION_CHANGED`(버전 불일치), `CHECK_FAILED`(`failed>0`), `CHECK_MISSING`(통과 0건 또는 `required`와 다름), `PROVIDER_FAILED`(그 밖의 `verified=false`) 순서로 정한다. 고정한 입력 버전이나 검사 목록이 다르면 상태를 바꾸지 않고 `STALE_INPUT`으로 거부한다. (R01) `required`는 등록된 필수 검사 수와 같아야 한다. 실행기는 코드와 로그를 로컬에 두고 아래 요약만 보낸다.

```json
{
  "request": {"v": 1, "op": "result", "id": "q5", "runId": "r1", "epoch": 1,
              "eventId": "e2", "sessionRef": "cs1", "inputVersion": 1,
              "version": "h1", "checkedVersion": "h1", "checkSetRef": "checks1",
              "summary": {"verified": true, "changedFiles": 2, "required": 2,
                          "passed": 2, "failed": 0, "merge": "held"}},
  "response": {"id": "q5", "seq": 5, "state": "succeeded", "merge": "held"}
}
```

### 3.5 읽기 전용 단계의 결과

`readonly` 단계는 3.1~3.3절과 같은 순서로 접수·선점·실행한다. 예시는 3.4절의 `h1`을 다른 계정이 검토하는 별도 작업이다. 공급자는 개발 단계와 같아도 되고 달라도 된다.

```json
{
  "request": {
    "v": 1, "op": "submit", "id": "v1", "projectId": "p1", "windowId": "w1",
    "taskId": "t2", "stepId": "s2", "inputVersion": 1,
    "provider": "claude", "mode": "readonly", "accountId": "a2", "location": "mac", "deviceId": "m1",
    "scopeRef": "scope2", "baseVersion": "h1", "checkSetRef": "checks1",
    "deadline": "2026-12-15T06:00:00Z",
    "instruction": "메시지 중복 수정과 검사 결과를 검토해 줘."
  },
  "response": {"id": "v1", "runId": "r6", "attempt": 1, "seq": 1, "state": "queued"}
}
```

- 실행기는 호출 전에 `baseVersion`과 현재 사본을 대조한다. 해당 버전의 Mac 검사 기록으로 3.4절의 필수 검사 전체 통과를 확인한다. 기록이 없거나 버전이 다르면 호출하지 않는다.
- 실행기는 Mac에서 허용된 변경분과 검사 기록 양쪽의 비밀값을 제거한다. 정제한 두 자료가 모두 검사에 통과한 `baseVersion`에서 나온 것인지 확인할 수 없거나 비밀값을 제거할 수 없으면 인계와 호출을 중단한다.
- 변경분은 기준 커밋과 접수한 버전의 차이이며, 버전의 해시를 계산한 바로 그 바이트로 만든다. 비밀값은 앞뒤 전체 내용에서 먼저 지우고 합친 자료에서 한 번 더 지운다. 기준 커밋의 지침 문서(`@AGENTS.md`를 합친 뒤)와 사용자의 지시문에서도 지우고, 보내기 직전 전송문 전체에 남은 것이 있으면 `ACCESS_DENIED`로 멈춘다. `.env`나 개인 키처럼 형식만으로 다 지웠다고 볼 수 없는 파일이 바뀌었으면 `ACCESS_DENIED`로 멈춘다. 지우는 것은 값으로 확실히 볼 수 있는 모양(따옴표로 닫힌 값, 낱말을 기호 하나로 이은 값, `사용자:비밀번호@`)뿐이고, 뒤에 붙은 닫는 기호와 URL의 다음 질의 항목은 남긴다. 그 밖의 모양이 바뀌었거나(글 속의 개인 키, 값 뒤에 코드가 붙은 줄), 파일 이름이 비밀값의 형식이라 뒤의 자료까지 지워질 때도 같다. 검토하지 못한 코드가 가려진 채 통과하지 않게 하려는 것이다. 모드가 바뀌었으면 앞뒤 모드를 함께 알린다. 검사 로그는 줄마다 `| `를 붙여 자료의 다른 항목과 구분한다. 이미지(PNG, JPEG, GIF, WebP, AVIF, ICO, ICNS)와 글꼴(WOFF, WOFF2, TTF, OTF)은 바뀌기 전과 뒤가 모두 확장자와 첫머리까지 그 형식이고 실행 권한이 없을 때만 내용 없이 이름을 알리고 로컬 기록의 `omitted`에 남긴다. 글로 읽을 수 없는 그 밖의 파일이 바뀌었으면 `ACCESS_DENIED`로 멈춘다. 소스에 NUL이나 잘못된 바이트를 넣어 검토를 피하지 못하게 하려는 것이다. 자료가 512KiB를 넘으면 자르지 않고 `NOT_SENT`로 멈춘다. 검사 기록은 `baseVersion`에서 돌린 필수 검사의 명령, 종료 코드와 로그다. 개발 단계가 바꾼 무시된 항목(`changes.json`의 `ignored`)은 이름만 알려, 검사가 그 상태에서 돌았음을 검토자가 알게 한다. 마지막 검사를 적은 뒤에 무시된 항목이 바뀌었으면 `VERSION_CHANGED`로 멈춘다. (C03)
- `scope2`는 Mac에서 정제한 변경분(무시된 항목의 이름 포함)과 검사 기록만 읽을 수 있게 한다. 이전 대화, 세션, 승인과 쓰기 권한은 넘기지 않는다. 서버에는 검토 의견 원문을 제외한 아래 요약만 보낸다.

```json
{
  "request": {"v": 1, "op": "result", "id": "v5", "runId": "r6", "epoch": 1,
              "eventId": "e12", "sessionRef": "cs6", "inputVersion": 1,
              "version": "h1", "checkedVersion": "h1", "checkSetRef": "checks1",
              "summary": {"verified": true, "unchanged": true,
                          "findings": 2, "blocking": 0, "merge": "held"}},
  "response": {"id": "v5", "seq": 5, "state": "succeeded", "merge": "held"}
}
```

- 실행기는 호출 직전과 종료 후에 허용 범위의 파일 목록과 해시를 대조한다. 추가·삭제·변경이 있으면 `WRITE_DETECTED`로 실패 처리한다. 결과 제출 직전에 다시 대조해 다르면 `VERSION_CHANGED`다. 대조할 증거가 없으면 `unchanged=true`를 보낼 수 없다. 버전에 들지 않는 항목(`node_modules` 등)이 바뀐 것도 `WRITE_DETECTED`이며 경로는 Mac의 기록에만 남긴다.
- 검토 의견은 최종 응답 전체가 아래 형식의 JSON 객체일 때만 인정한다. 비었거나, 잘렸거나, 다른 글이나 필드가 섞였거나, 같은 키가 겹치거나, 변경 목록과 무시된 항목에 없는 파일을 가리키면 `PROVIDER_FAILED`이고 요약을 만들지 않는다. `line`은 정할 수 없으면 `null`이다. 실행기가 확인한 사실(`facts`)과 모델의 의견(`opinion`)은 Mac의 `runs/<시도 ID>/review.json`에 나눠 적고, 서버로는 의견의 건수만 보낸다. (C03)

```json
{"summary": "검토 요약", "findings": [{"path": "src/a.ts", "line": 3, "blocking": false, "message": "문제와 권장 수정"}]}
```

- 서버는 공통 판정에 더해 `verified=true`, `version=checkedVersion=baseVersion`, `unchanged=true`를 확인한다. `findings`와 `blocking`은 0 이상의 정수이며 `blocking≤findings`이다.
- `succeeded`는 검토를 마쳤다는 뜻이다. 차단 의견이 있으면 화면에 보완 필요를 표시하고, 수정은 새 `write` 단계로 다시 접수한다. 검토 의견으로 승인이나 병합 권한이 생기지 않는다.

## 4. 승인, 취소와 복구 예시

각 절은 서로 다른 시도를 다룬다. `seq`는 해당 작업에서 이어진다. 서버가 형식 오류나 중복으로 거부한 요청은 상태와 순번을 바꾸지 않는다.

### 4.1 비용 승인과 소비

실행 비용이 구독에 포함되면 `included`, 추가 과금이 예상되면 `extra`, 확인할 수 없으면 `unknown`이다. 서버는 계정 정책과 실행기의 확인 결과를 함께 검사한다. `extra`와 `unknown`은 건별 승인, 구독 한도 소진은 사용량 회복 대기다.

```json
{
  "request": {"v": 1, "op": "dispatch", "id": "a1q", "runId": "r2", "epoch": 1, "cost": "unknown"},
  "response": {"id": "a1q", "seq": 3, "state": "waiting", "code": "COST_UNKNOWN"}
}
```

```json
{
  "request": {"v": 1, "op": "lookup", "id": "a1u", "runId": "r2", "afterSeq": 2},
  "response": {"id": "a1u", "seq": 3, "state": "waiting", "code": "COST_UNKNOWN",
               "events": [{"seq": 3, "state": "waiting", "code": "COST_UNKNOWN"}],
               "pendingApproval": {"approvalId": "ap1", "bindingRef": "bind1", "action": "extra_cost", "accountId": "a1",
                                   "stepId": "s3", "inputVersion": 1, "scopeRef": "scope3",
                                   "cost": "unknown", "expiresAt": "2026-12-15T05:10:00Z"}}
}
```

서버는 승인 권한이 있는 사용자의 등록 브라우저에만 대기 중인 승인 정보(`pendingApproval`)를 돌려준다. `action`은 승인할 행위이고, 병합할 버전처럼 대상이 따로 있으면 `targetRef`를 더한다. 사용자는 해당 단계의 계정·대상·지시 버전·범위와 비용 조건을 확인한 뒤 결정한다. 필요한 내용을 확인할 수 없는 기기에서는 서버가 결정을 거부한다.

```json
{
  "request": {"v": 1, "op": "decide", "id": "a2q", "runId": "r2",
              "approvalId": "ap1", "bindingRef": "bind1", "decision": "approve"},
  "response": {"id": "a2q", "seq": 4, "state": "queued", "approval": "granted"}
}
```

- 계정의 과금 설정은 브라우저에서만 바꾸고 기본은 `unknown`이다. 실행기의 보고와 계정 설정이 모두 `included`일 때만 승인 없이 호출한다. 하나라도 `extra`면 `extra`, 나머지는 `unknown`으로 판정한다. 승인할 때와 판정이 달라지면 옛 승인을 폐기하고 새로 요청한다. (B04)
- `bindingRef`는 서버가 고정한 시도, 계정, 행위, 대상, 내용 버전, 허용 범위, 비용 조건과 만료 시각을 가리킨다. 원문이 필요한 승인은 해당 Mac에서 내용을 확인한 세션만 가능하다. 로컬 연결을 만들기 전까지 서버는 비용(`extra_cost`) 말고 다른 승인을 `ACCESS_DENIED`로 거부하고 거절만 받는다. AI 응답, 외부 문서, 디자인 선택은 승인 근거가 될 수 없다.
- 대기로 전환할 때 선점을 반납한다. 첫 유효 결정만 반영한다. 거절(`deny`)은 호출 없이 종료한다. 승인 후 실행기가 다시 선점하면 서버는 `claim` 응답에 유효한 `approvalId`를 추가한다. 실행기는 이를 새 `dispatch` 요청에 넣는다. 서버는 결정 시점과 호출 직전에 바인딩 전체와 만료를 다시 검사하고 호출 허용과 함께 승인을 한 번만 소비한다. 다른 기기에서 같은 승인을 제출하면 기존 결정만 표시한다. 승인한 브라우저를 쓰기 전에 해제하면 그 승인은 인정하지 않는다.
- 호출 전에 승인이 만료되면 서버가 `APPROVAL_EXPIRED`로 대기시키고 같은 조건의 새 승인을 요청한다. 답이 없으면 작업 기한까지 되풀이하되, 답하지 않아 바뀐 요청은 사람에게 다시 알리지 않는다. (B04)
- 만료·변경·사용된 승인으로는 실행할 수 없다. 외부 발송, 게시, 결제, 원본 삭제, 병합, 배포, 권한 확대는 행위마다 별도 승인 대상이다. 첫 검증의 작업 범위에는 이들 행위가 없다.

### 4.2 취소와 늦은 응답

호출 전에는 대기열과 선점을 무효화하고 즉시 취소한다. 호출 허용 후에는 신규 동작을 막고 실행기에 취소를 요청한다. 공급자가 취소 요청을 받았다는 사실만으로 취소를 확정하지 않는다.

```json
{
  "request": {"v": 1, "op": "cancel", "id": "c1", "runId": "r3", "inputVersion": 1},
  "response": {"id": "c1", "seq": 5, "state": "cancel_pending"}
}
```

시도 `r3`의 실제 작업이 먼저 끝났고 실행기가 결과를 확인해 순번 6에서 성공을 기록한 경우다. 뒤늦게 도착한 취소 응답으로 완료 기록을 바꾸지 않는다.

```json
{
  "request": {"v": 1, "op": "cancelResult", "id": "c2", "runId": "r3", "epoch": 1,
              "eventId": "e9", "sessionRef": "cs3", "outcome": "too_late"},
  "response": {"id": "c2", "seq": 6, "state": "succeeded", "code": "ALREADY_FINISHED"}
}
```

`stopped`는 실행 중단이 확인된 경우다. 이미 반영된 변경은 별도로 알린다. `too_late`만 도착하고 최종 결과가 없으면 기존 실행을 조회한다. 취소 확정 뒤 상충하는 결과는 자동 반영하지 않고 확인 대상으로 남긴다.

### 4.3 시간 초과, 조회와 새 시도

실행기는 원시 오류를 6절의 코드로 변환해 `error`로 보고한다. `CHECK_FAILED`, `CHECK_MISSING`, `PROVIDER_FAILED`, `VERSION_CHANGED`, `WRITE_DETECTED`는 실패로 종결한다. `PROVIDER_FAILED`는 공급자의 실행이 확정적으로 실패했거나 아무것도 바꾸지 않은 경우이며 자동으로 다시 시도하지 않는다. 실행이 끝났는지 모르는 `TIMEOUT`은 아래처럼 조회로 전환한다.

```json
{
  "request": {"v": 1, "op": "error", "id": "f1", "runId": "r4", "epoch": 1,
              "eventId": "e7", "sessionRef": "cs4", "code": "TIMEOUT"},
  "response": {"id": "f1", "seq": 5, "state": "reconciling", "code": "TIMEOUT", "next": "lookup"}
}
```

```json
{
  "request": {"v": 1, "op": "lookup", "id": "f2", "runId": "r4", "afterSeq": 4},
  "response": {"id": "f2", "seq": 5, "lookupSeq": 5, "epoch": 1, "state": "reconciling", "code": "RESULT_UNKNOWN",
               "events": [{"seq": 5, "state": "reconciling", "code": "TIMEOUT"}]}
}
```

1. 서버는 `afterSeq` 다음 기록부터 돌려준다. 처음에는 0을 보내며 새 기록이 없으면 `events`는 빈 배열이다. 클라이언트는 작업 ID와 순번으로 중복을 제거하고 누락 구간을 다시 읽는다. 조회 자체는 새 작업을 시작하지 않는다. `f2`는 실행기의 조회다. 서버는 `reconciling`과 `cancel_pending`에서 현재 조회 구간이 시작된 순번을 `lookupSeq`로 실행기에 알려 준다. 호출 뒤의 네 상태(`dispatching`, `running`, `reconciling`, `cancel_pending`)에서는 호출을 허용한 `epoch`도 지정된 Mac에만 싣는다. 브라우저의 응답에는 없다. (R01)
2. 실행기는 원래 계정과 세션의 상태를 조회한다. 세션 참조를 받기 전에 끊겼다면 로컬 호출 기록부터 확인한다. 실행 중이면 관찰을 계속하고 결과가 있으면 고정한 모드에 따라 3.4절(`write`) 또는 3.5절(`readonly`)을 적용한다. 결과를 확인할 수 없으면 실행기가 해당 `lookupSeq`를 붙여 `RESULT_UNKNOWN`을 보고한다. 서버는 조회 사실을 기록하며 상태가 같으면 화면용 순번을 유지한다. 조회 불가, 기록 없음, 시간 경과만으로 종료를 추정하지 않는다.
3. **결과를 끝내 확인할 수 없으면 자동 재실행을 금지한다.** 사용자는 새 요청 ID로 `lookup`을 보낸다. 서버는 현재 구간의 실행기 보고가 유효할 때만 사용자 응답에 `lookupSeq`를 포함한다. 실행 기기를 해제한 시도는 5장 ‘종료 확인’의 예외를 따른다. 새 이벤트가 없어도 이 값은 반환한다. 사용자는 공식 클라이언트에서 기존 실행이 끝났는지 확인하고 남은 변경과 과금 가능성을 살핀 뒤 해당 구간의 `lookupSeq`를 `confirmStopped`에 반드시 넣는다. 구간이 바뀌면 이전 확인에 새 번호를 붙여 재전송할 수 없다. 다시 조회하고 종료 여부를 새로 확인한다. 종료 확인만으로 새 시도가 시작되지는 않는다.

```json
{
  "request": {"v": 1, "op": "confirmStopped", "id": "f3", "runId": "r4", "inputVersion": 1, "lookupSeq": 5},
  "response": {"id": "f3", "seq": 6, "state": "closed_unknown", "code": "RESULT_UNKNOWN"}
}
```

```json
{
  "request": {"v": 1, "op": "retry", "id": "f4", "runId": "r4", "inputVersion": 1},
  "response": {"id": "f4", "seq": 7, "runId": "r5", "attempt": 2, "state": "queued"}
}
```

사용자는 원인이 해소된 `failed` 또는 종료를 확인한 `closed_unknown`에서만 `retry`를 요청할 수 있다. 서버가 직전 시도와 현재 입력을 대조하고 새 시도를 하나만 만든다. 이전 세션·승인·검사 결과는 재사용하지 않는다. 기한과 권한도 다시 검사한다. 기한이 지났으면 `TIMEOUT`, 실행한 뒤 `VERSION_CHANGED`나 `WRITE_DETECTED`로 끝났거나 새 버전이 있으면 `STALE_INPUT`으로 거부한다. (R01) 작업 사본이나 지시가 바뀌면 새 입력 버전으로 다시 접수한다.

## 5. 상태 전이와 판정 순서

| 현재 상태 | 확인한 사건 | 다음 상태와 동작 |
|---|---|---|
| 접수 전 | 서버가 유효한 지시 저장 | `queued` 접수. 휴대폰이 서버에 보내지 못한 지시는 기기에서 전송 대기로 표시 |
| `queued` | 실행 가능 / Mac 오프라인 | `claimed` / 상태 유지. 재연결한 Mac이 큐에서 받음 |
| `claimed` | 호출 조건 충족 / 승인 등 필요 / 호출 전 선점 만료 | `dispatching` / `waiting` / `queued` |
| `waiting` | 지정 Mac·인증·한도 재검사 시점 또는 유효한 승인 / 승인 거절 | `queued` 재검사 / `cancelled` 실행 없이 종료 |
| `queued`, `waiting`, `claimed` | 취소 / 유효한 수정 / 기한 만료·권한 철회·검사 증거 불일치 | `cancelled` / 이전 시도 `superseded`와 새 버전 `queued` / `failed` |
| `dispatching` | 접수증·링크만 도착 / 실제 시작 확인 | 기존 상태 유지 / `running` |
| `dispatching`, `running` | 연결 단절·시간 초과 / 취소 요청 | `reconciling` 기존 실행 조회 / `cancel_pending` 중단 확인 대기 |
| `reconciling` | 진행 확인 / 결과 불명 / 취소 요청 | `running` / 상태 유지 / `cancel_pending` |
| `cancel_pending` | 중단 확인 / 응답 없음 / 이미 끝났으나 결과 없음 | `cancelled` / 취소 미확인 유지·조회 / `reconciling` |
| `reconciling`, `cancel_pending` | 실행기 조회 후 사용자가 4.3절에 따라 종료 확인. 해제한 기기는 아래 예외 | `closed_unknown` 결과 미확인으로 종결 |
| 호출 허용 후 아직 종결되지 않은 시도 | 실제 최종 결과 또는 확정 실패 확인 | 3.4절(쓰기) 또는 3.5절(읽기 전용) 통과 시 `succeeded`, 검사 실패·누락, 읽기 전용 단계의 파일 변경 또는 확정된 실행 실패(`PROVIDER_FAILED` 등) 시 `failed` |
| `failed`, `closed_unknown` | 취소·중지가 없는 상태에서 사용자의 유효한 `retry` / 변경된 입력 제출 | 기존 판정 유지. 새 시도 / 새 버전을 각각 `queued`로 접수 |
| 모든 종결 상태 | 중복·지연 보고 또는 이전 시도 응답 | 기존 판정과 순번 유지. 새 시도나 현재 버전을 덮어쓰지 않음 |

**호출 전** / 선점한 실행기는 비용 조건을 4.1절의 `dispatch`로 알린다. 인증 만료와 검사 누락 등 실행기가 먼저 확인한 다른 차단 사유는 `runId`와 현재 `epoch`로 `error`를 보고한다. 서버는 6장의 사유에 따라 선점을 회수하고 대기시키거나 종료한다. `AUTH_EXPIRED`, `ACCOUNT_MISMATCH`, `QUOTA_EXHAUSTED`는 `waiting`, 나머지는 `failed`다. 비용 조건(`COST_UNKNOWN`, `EXTRA_COST`), 호출 뒤에만 있는 `TIMEOUT`, `CANCEL_UNCONFIRMED`, `RESULT_UNKNOWN`과 서버의 판정인 `ALREADY_FINISHED`, `APPROVAL_EXPIRED`, `ID_CONFLICT`는 `INVALID_REQUEST`로 거부한다. (R01) 만료되거나 조건이 달라진 승인은 폐기하고, 승인이 여전히 필요하면 새 `approvalId`로 결정을 받는다. 선점은 1분 동안 유효하다. 호출하지 않은 채 작업 기한이 지나면 `failed`와 `TIMEOUT`, 선점·호출·승인 시점에 권한이 없으면 `failed`와 `ACCESS_DENIED`로 끝낸다. (B04)

**대기 해제** / 지정한 Mac이 재연결하거나 인증·계정·한도 가운데 하나를 다시 확인하면 `requeue_waiting(계정, 코드)`를 부른다. 서버는 권한·기한·취소·중지와 계정 상태를 확인하고 그 계정에서 같은 코드로 대기 중인 시도만 `queued`로 돌린다. 권한이 없으면 `failed`와 `ACCESS_DENIED`로 끝내고, 중지 중이거나 계정이 정지됐거나 연결되지 않았으면 그대로 둔다. 승인 대기 건은 제외한다. 실행기는 로그인이면 공식 클라이언트의 주체가 고정한 값과 같을 때, 한도면 Codex의 한도 조회가 소진이 아니라고 답할 때만 부르고, 확인은 10분에 한 번이나 다시 로그인했을 때 한다. 확인 한 번으로 한 번만 돌린다. Claude의 한도는 호출 전에 알 수 없어 이 대기가 생기지 않는다. (R01) 지정 Mac은 큐에서 단계 ID를 받아 새 `epoch`로 선점하고 같은 계정의 로그인 주체와 한도를 대조한다. 다시 실패하면 호출 없이 `waiting`으로 돌아간다. 복구돼도 승인 등 호출 조건을 모두 다시 확인한다. 서버는 Mac의 연결 여부로 상태를 바꾸지 않는다. 오프라인이면 `queued`에 머물고, 선점한 뒤 끊기면 1분 뒤 `queued`로 돌아온다. (R01)

**전송 직전** / 실행기는 최초 전송을 기록하기 직전에 새 `lookup`으로 해당 시도가 여전히 `dispatching`인지 확인한다. 취소·중지·연결 단절·선점 만료가 발생하면 늦게 도착한 호출 허용 응답은 폐기하고 재연결해도 전송하지 않는다. 취소 요청 뒤에는 `cancel_pending`, 그 밖의 단절에는 `reconciling`에서 기존 실행만 조회한다.

**호출 허용 후** / `progress`, `result`, `cancelResult`, `error`는 2장에서 고정한 기기·시도·선점 번호를 대조한다. 호출 전을 포함해 세션이 아직 없을 때만 `error`와 `cancelResult`에서 `sessionRef`를 생략할 수 있다. 진행보다 결과가 먼저 오면 실행기가 세션 대응표를 먼저 대조한다. 선점 만료가 새 호출을 허용하지 않는다. 원래 실행기가 전송 전 폐기와 이후 전송 차단을 모두 입증하는 영속 기록을 확인한 경우에만 `error`로 `NOT_SENT`를 보고한다. 서버는 기기·시도·선점 번호가 일치하고 실행 증거가 없을 때만 미전송을 확정한다. 실행 증거는 `running` 기록이나 `sessionRef`다. 이때 취소 요청이 있으면 `cancelled`, 없으면 `failed`로 종결한다. 폐기 증거가 없으면 단순한 기록 부재나 시간 경과로 종결하지 않고 4.3절을 따른다. `TIMEOUT`과 `CANCEL_UNCONFIRMED`는 `dispatching`, `running`에서 `reconciling`으로 바꾸고 이미 조회 중이거나 취소를 기다리면 상태와 순번을 유지한다. 그 밖의 코드는 인증·계정·한도 문제라도 이미 호출했으므로 `failed`로 끝낸다. (R01)

**종료 확인** / 서버는 `reconciling` 또는 `cancel_pending`에 진입할 때마다 이전 조회 기록을 종료 근거에서 제외한다. 이 상태에서 진행이 확인되면 조회 근거를 다시 지우고 새 순번을 부여한다. 취소를 요청한 시도는 `reconciling`에서 진행이 확인돼도 `cancel_pending`이 된다. (R01) 실행기는 그 구간이 시작된 서버 순번을 확인한 뒤 원래 세션을 조회한다. 세션 생성 전이면 로컬 호출 기록부터 확인한다. 4.3절의 `f2` 조회와 `f3` 종료 확인 사이에는 아래 실행기 보고가 필요하다.

- 실행기의 `error` 중 `RESULT_UNKNOWN` 보고에는 `lookupSeq`가 필수다. 서버는 고정 기기·`runId`·`epoch`·현재 구간이 모두 일치하는 최신 조회만 인정한다. 예시에서는 `lookupSeq=5`다. 과거 구간의 지연 보고, 중복 `eventId`와 거부한 보고로 조회 기록을 갱신하지 않는다.
- 서버는 종결 시점에 현재 구간, 실행기의 최신 보고, 사용자의 `confirmStopped`에 담긴 `lookupSeq`가 모두 일치하는지 같은 트랜잭션에서 확인한다. 누락·불일치 또는 실행 중이라는 최신 증거가 있으면 상태와 순번을 바꾸지 않고 거부한다. 마지막 진행 이후 새 조회로 결과를 확인할 수 없고 사용자가 4.3절에 따라 공식 경로에서 종료를 확인한 경우에만 이전 진행 기록을 과거 이력으로 남기고 `closed_unknown`으로 종결한다. 화면 조회만으로는 종료할 수 없다.
- **실행 기기를 해제한 시도**는 그 기기가 더 보고할 수 없으므로 예외로 둔다(2026-12-28 사용자 결정). 호출 허용 때 고정한 기기가 해제됐고 시도가 `reconciling` 또는 `cancel_pending`이면, 서버는 실행기 보고가 없어도 등록된 브라우저의 `lookup`에 현재 구간의 `lookupSeq`를 돌려준다. 사용자가 공식 경로에서 종료를 확인하고 그 번호로 `confirmStopped`를 보내면 같은 구간일 때만 `closed_unknown`으로 종결한다. 마지막 보고가 진행 중이었어도 거부하지 않는다. 자동으로 닫지 않으며, 취소가 요청된 시도이므로 `retry`와 새 버전 접수는 거부한다. 다시 등록한 Mac은 새 기기라 이 시도를 이어받지 못한다. 로그아웃만 한 Mac은 브라우저에서 먼저 해제한 뒤 이 절차를 따른다.

**취소와 중지** / 취소와 호출 허용이 경합하면 서버가 먼저 확정한 전이를 따른다. 호출 후 기한·한도 초과, 긴급 중지, 계정 해제도 중단을 요청한다. 응답이 없어도 4.3절에 따른 조회와 사용자 종료 확인은 가능하다. 중단 증거 없이 `cancelled`를 표시하지 않는다. 실제 완료가 앞섰음이 확인되면 결과를 표시하되 취소 요청 뒤에는 조회 중이나 종결 후에도 자동 인계와 후속 실행을 차단한다. 긴급 중지와 계정 해제는 신규 호출과 인계도 차단한다. 계정 해제 시 대기 건과 세션을 무효화하고 재연결만으로 중지나 해제를 풀지 않는다.

**시간 초과와 기기 해제** / 호출을 허용한 지 60분이 지나거나 작업 기한이 지나면 서버가 `TIMEOUT`으로 취소를 한 번 요청한다. 등록된 Mac을 해제하면 그 Mac에 맡긴 시도는 호출 전이면 `failed`, 호출 뒤면 `cancel_pending`이 되고 코드는 `ACCESS_DENIED`다. (B04)

**긴급 중지** / 사용자 단위로 걸고 모든 작업창에 적용한다. 등록된 기기면 Mac도 걸 수 있지만 해제는 브라우저에서만 한다. 중지 중에는 새 지시와 새 버전의 `submit`, `claim`, `dispatch`를 `STOP_ACTIVE`로 거부하고, `next_steps`와 `resolve`는 단계와 입력을 주지 않는다. 호출 뒤의 시도는 `cancel_pending`과 `STOP_ACTIVE`로 바꾼다. 조회, 거절, 취소와 `cancelResult`는 계속 받는다. 비용 승인도 받지만 응답에 `STOP_ACTIVE`를 붙이고, 중지를 풀 때까지 선점할 수 없다. 해제하면 기다리던 시도는 이어지고 취소를 요청한 시도는 되살아나지 않는다. (B04)

**계정 정지, 확인 실패와 해제** / 서버는 계정마다 그 Mac이 보고한 연결 상태를 둔다. 상태가 `connected`가 아니거나 일시 정지한 계정에는 새 지시와 새 버전의 `submit`, `claim`, `dispatch`를 거부한다. `next_steps`로 단계를 주지 않고 `resolve`에 `input`을 넣지 않는다. 코드는 일시 정지 `ACCOUNT_PAUSED`, 로그인 필요 `AUTH_EXPIRED`, 나머지 `ACCOUNT_MISMATCH`다. 이 거부는 시도의 상태를 바꾸지 않으며 풀리면 같은 시도가 이어진다. 진행 중인 실행은 그대로 둔다. 해제한 계정은 권한이 없는 것으로 보고 `ACCESS_DENIED`로 거부한다. 호출 전 시도는 `failed`, 호출 뒤는 `cancel_pending`이 된다. 해제는 되돌릴 수 없고, 다시 쓰려면 새 계정으로 추가한다. 해제한 계정의 별칭은 과거 기록에 남고 기록이 모두 지워지면 계정도 지운다. 실행 중에 계정 권한이나 폴더를 거두면 그 권한이 필요한 진행 중인 시도도 `cancel_pending`과 `ACCESS_DENIED`로 바꾼다. (C01)

**저장소 신뢰** / 사용자가 브라우저에서 직접 ‘신뢰함’으로 등록한 저장소만 실행한다(2026-12-30 사용자 결정). 신뢰는 프로젝트, Mac, `scopeRef`를 묶어 정하고 셋이 모두 같을 때만 실행한다. 사용자는 `runner folder add`나 `folder list`가 보여 준 `scopeRef`를 브라우저에서 등록한다. 서버는 그 참조가 어느 폴더인지 모르고 경로도 받지 않는다. 기본은 신뢰하지 않음이며 참조가 없는 폴더는 어느 저장소도 신뢰하지 않는다. 신뢰하지 않은 저장소는 권한이 없는 것으로 보고 `submit`, `resolve`, `claim`, `dispatch`, `decide`의 승인과 `retry`를 `ACCESS_DENIED`로 거부하거나 끝낸다. 신뢰를 거두거나 폴더의 참조를 바꾸면 그 프로젝트와 Mac에서 앞선 참조로 접수한 시도만 호출 전이면 `failed`, 호출 뒤면 `cancel_pending`이 되고 코드는 `ACCESS_DENIED`다. 폴더를 지우면 호출 뒤의 시도에만 바로 취소를 요청하고 호출 전 시도는 선점할 때 끝난다. 다른 참조의 시도는 그대로 둔다. (R01)

| DB 함수 | 부를 수 있는 기기 | 하는 일 |
|---|---|---|
| `emergency_stop()` | 등록된 모든 기기 | 중지를 걸고 `stop_status()`의 결과를 돌려준다 |
| `release_stop()` | 브라우저 | 중지를 푼다 |
| `stop_status()` | 등록된 모든 기기 | 중지 시각 `stoppedAt`. 브라우저에는 `blocked`(호출 전 시도와 쓰지 않은 승인), `cancelRequested`(취소 미확인, 취소를 요청했지만 이미 끝났다고 해 결과를 조회하는 시도), `applied`(중지 전 24시간 안에 승인을 써서 실행한 외부 변경)도 준다. `applied`의 시도가 `succeeded`가 아니면 반영 여부를 모르는 것이다 |
| `set_billing(계정, 과금)` | 브라우저 | 계정의 과금 설정을 바꾼다 |
| `report_account(계정, 상태, 가린 식별자)` | 그 계정의 Mac | 연결 상태와 확인 시각을 적는다. 상태는 `connected`, `signed_out`, `mismatch`, `not_subscription`, `unconfirmed`이고 보고 전에는 `unchecked`다 |
| `pause_account(계정, 정지 여부)` | 브라우저 | 계정을 일시 정지하거나 다시 쓴다 |
| `release_account(계정)` | 브라우저 | 계정 연결을 해제한다 |
| `requeue_waiting(계정, 코드)` | 그 계정의 Mac | 그 코드로 대기 중인 시도를 `queued`로 돌리고 수를 답한다. 코드는 `AUTH_EXPIRED`, `ACCOUNT_MISMATCH`, `QUOTA_EXHAUSTED`만 받는다 |
| `trust_folder(폴더, scopeRef)` | 브라우저 | 그 폴더에서 신뢰할 참조를 정한다. `null`이면 거둔다. 상태는 `project_folders.scope_ref`에 있고 비어 있으면 신뢰하지 않음이다. 돌려주는 값은 없다. 형식이 다른 참조와, 같은 프로젝트와 Mac의 다른 폴더에 이미 등록한 참조는 DB 제약으로 거부한다 |

**새 시도** / 서버는 4.3절의 조건을 다시 확인하고 중지가 풀리지 않았거나 취소 요청이 기록된 단계에서 `retry`와 새 버전 접수를 거부한다. 입력이 달라졌으면 `retry`를 거부하고 새 버전을 요구한다. 종결 기록은 해당 버전에만 유효하다. 완료 후 파일이 달라지면 현재 사본에서 이전 통과 표시를 지운다. `succeeded`는 병합 권한을 부여하지 않는다.

## 6. P01·P02 판정 시험표

`codex`와 `claude` 각각에 같은 모의 사건과 고정 시계를 적용한다. T25~T28은 `readonly`, 나머지는 `write`다. T21만 T20에서 이어서 시험한다. 한 행에서 대안으로 나열한 사건은 같은 초기 조건에서 각각 확인한다.

- **호출 수**는 해당 행의 마지막 사건까지 공급자에 새 작업을 보낸 누적 횟수다. 조회·취소와 안내에 따른 후속 동작은 제외한다.
- **재시도**는 같은 입력의 새 시도(`retry`)를 뜻한다. ‘가능’은 사용자가 4.3절의 조건을 충족해 요청한 경우, ‘조건부’는 원인 해소도 필요한 경우다. ‘불가’여도 대기 사유가 해소되면 기존 시도를 이어갈 수 있다. ‘새 입력’은 버전을 올려 다시 접수해야 한다.

| ID | 입력 사건 또는 오류 코드 | 기대 상태 | 호출 수 | 재시도 | 사용자 안내와 재개 주체 |
|---|---|---|---:|---|---|
| T01 | 오류 재현 → 수정 → 동일 버전 필수 검사 2건 통과 → 결과 회수 | `succeeded` | 1 | 불가 | 파일 2개를 수정했습니다. 검사 2건 통과, 병합 보류. |
| T02 | 요청을 보낸 뒤 접수증 또는 세션 링크만 도착 | `dispatching` | 1 | 불가 | 실행기가 기존 요청의 시작 여부를 확인합니다. |
| T03 | 시작 후 단절 → 조회해도 결과 불명 `RESULT_UNKNOWN` | `reconciling` | 1 | 불가 | 결과를 확인할 수 없습니다. 기존 실행이 끝났는지 확인하세요. |
| T04 | 취소 요청 → 취소 전 완료 확인 → 늦은 취소 응답 `ALREADY_FINISHED` | `succeeded` | 1 | 불가 | 취소 전에 작업이 끝났습니다. 후속 실행은 차단했습니다. |
| T05 | 호출 전 인증 만료 `AUTH_EXPIRED` | `waiting` | 0 | 불가 | 같은 계정으로 다시 로그인하세요. 실행기가 로그인 주체를 대조합니다. |
| T06 | 호출 전 계정 불일치·확인 불가 `ACCOUNT_MISMATCH` | `waiting` | 0 | 불가 | 선택한 계정으로 로그인하세요. 실행기가 일치 여부를 확인합니다. |
| T07 | 구독 한도 소진 `QUOTA_EXHAUSTED` | `waiting` | 0 | 불가 | 구독 사용량이 회복되면 실행기가 다시 확인합니다. |
| T08 | 과금 불명 `COST_UNKNOWN` 또는 예상 추가 요금 `EXTRA_COST` | `waiting` | 0 | 불가 | 비용 조건을 확인하고 이번 실행을 승인하거나 거절하세요. |
| T09 | 승인 후 호출 직전 만료 시각 도달 → 재사용 시도 `APPROVAL_EXPIRED` | `waiting` | 0 | 불가 | 승인이 만료됐습니다. 현재 내용으로 다시 승인하세요. |
| T10 | 두 기기 동시 승인 → 선점·호출 요청 중복 → 실행 확인 | `running` | 1 | 불가 | 이미 처리한 승인입니다. 서버가 같은 실행을 표시합니다. |
| T11 | 필수 검사 실패 `CHECK_FAILED` 또는 누락 `CHECK_MISSING` | `failed` | 1 | 조건부 | Mac에서 검사 원인을 해결하세요. 사본을 수정하면 새 버전으로 접수하세요. |
| T12 | 검사 후 제출 전에 사본 변경 `VERSION_CHANGED` | `failed` | 1 | 새 입력 | 사본이 바뀌었습니다. 변경한 버전으로 검사를 요청하세요. |
| T13 | 호출 직전 권한 거부 `ACCESS_DENIED` | `failed` | 0 | 조건부 | 현재 계정과 범위의 권한을 확인한 뒤 다시 요청하세요. |
| T14 | 실행 중 시간 초과 `TIMEOUT` → 같은 지시 재전송·`retry`·새 버전 시도 | `reconciling` | 1 | 불가 | 실행기가 기존 세션을 조회합니다. 확인 전에는 다시 실행하지 않습니다. |
| T15 | 실행기 두 대 선점 경합 → 같은 진행 이벤트 두 번 수신 | `running` | 1 | 불가 | 실행 중입니다. 서버는 같은 순번을 한 번만 표시합니다. |
| T16 | 취소가 호출 허용보다 먼저 확정 → Mac 재연결 | `cancelled` | 0 | 불가 | 대기 중인 작업을 취소했습니다. 자동으로 다시 시작하지 않습니다. |
| T17 | 호출 허용·전송 직후 취소 → 응답 없음 `CANCEL_UNCONFIRMED` | `cancel_pending` | 1 | 불가 | 중단 여부를 확인하고 있습니다. 실행기가 기존 세션을 조회합니다. |
| T18 | 실행 중 취소 → 중단 확인 → 늦은 진행 이벤트 | `cancelled` | 1 | 불가 | 실행을 중단했습니다. 중단 전 변경분은 Mac에서 확인하세요. |
| T19 | 대기 지시 수정 → 이전 버전으로 승인·호출 시도 `STALE_INPUT` | `superseded` | 0 | 불가 | 이전 버전은 실행하지 않습니다. 최신 지시만 확인하세요. |
| T20 | 결과 미확인 → 실행기 조회 → 사용자가 기존 실행 종료 확인 | `closed_unknown` | 1 | 가능 | 결과를 확인하지 못한 채 종료했습니다. 필요하면 새 시도를 요청하세요. |
| T21 | T20 이후 새 시도 요청 두 번 → 재검사 후 한 번 시작 → 이전 결과 도착 | `running` | 2 | 불가 | 두 번째 시도가 실행 중입니다. 이전 결과는 새 시도에 반영하지 않습니다. |
| T22 | Mac 미연결 → A·B 접수 → A 취소·B 수정 → 두 번 재연결 후 B 완료 | `succeeded` | 1 | 불가 | B의 최신 지시만 완료했습니다. A와 B의 이전 버전은 실행하지 않았습니다. |
| T23 | 호출 허용 응답 유실로 전송 전 단절 → 선점 만료 → 조회로 미전송·폐기 확정 `NOT_SENT` | `failed` | 0 | 조건부 | 실행기가 전송 전에 호출을 폐기했습니다. 연결을 확인한 뒤 다시 요청하세요. |
| T24 | 검사 통과 → 결과 이벤트 재전송 → 작업창 두 번 복원 | `succeeded` | 1 | 불가 | 완료 결과와 마지막 메시지가 각각 한 번만 보입니다. |
| T25 | 검토 후 파일 추가·삭제·변경 감지 `WRITE_DETECTED` | `failed` | 1 | 새 입력 | 검토 중 파일이 바뀌었습니다. 격리 설정을 점검하고 새 버전을 검사하세요. |
| T26 | `readonly` 결과 회수 → 같은 버전·파일 불변 확인 | `succeeded` | 1 | 불가 | 검토를 마쳤습니다. 병합은 보류합니다. |
| T27 | `readonly` 실행 중 단절 → 기존 세션 조회 → T26과 같은 결과 회수 | `succeeded` | 1 | 불가 | 실행기가 기존 검토 결과를 확인했습니다. 병합은 보류합니다. |
| T28 | 검토 전 검사 증거 누락 `CHECK_MISSING` 또는 버전 불일치 `VERSION_CHANGED` | `failed` | 0 | 조건부 | 검토를 시작하지 않았습니다. 검토할 사본과 검사 기록을 맞추세요. 사본이 바뀌면 새 버전으로 접수하세요. |
| T29 | 전송 직후 단절 → 선점 만료 → 기존 세션 조회 → T01과 같은 결과 회수 | `succeeded` | 1 | 불가 | 실행기가 원래 작업의 결과를 확인했습니다. |
| T30 | 실행 중 단절 → 실행기 조회 없이 `confirmStopped` 제출 | `reconciling` | 1 | 불가 | 종료를 확인할 수 없습니다. 실행기가 기존 세션을 다시 조회합니다. |
| T31 | 취소 미확인 → 실행기 조회 → 사용자가 종료 확인 → `retry` 요청 | `closed_unknown` | 1 | 불가 | 종료만 확인했습니다. 취소한 작업은 다시 실행하지 않습니다. |
| T32 | 승인 후 비용이 불명에서 추가 요금으로 변경 → 기존 승인으로 호출 시도 | `waiting` | 0 | 불가 | 비용 조건이 바뀌었습니다. 새 조건으로 승인 여부를 결정하세요. |
| T33 | 검사 실패 → 입력 사본 변경 → 이전 시도로 `retry` 요청 | `failed` | 1 | 새 입력 | 검사한 사본이 아닙니다. 변경한 버전으로 다시 접수하세요. |
| T34 | 같은 이벤트 ID에 다른 진행 내용 재전송 `ID_CONFLICT` | `running` | 1 | 불가 | 충돌하는 진행 보고를 무시했습니다. 실행기가 원래 기록을 확인합니다. |
| T35 | 인증 만료·계정 불일치·한도 소진·오프라인 중 하나로 대기 → 지정 Mac 재검사 → 재실패 → 복구 후 실행 | `running` | 1 | 불가 | 지정한 Mac이 같은 계정으로 재검사를 통과해 작업을 시작했습니다. |
| T36 | 승인 대기 중 지정 Mac 재연결·재검사 | `waiting` | 0 | 불가 | 승인이 필요합니다. 비용 조건을 확인한 뒤 결정하세요. |
| T37 | 호출 허용 뒤 전송 전 취소 → 늦은 허용 응답 → 폐기 증거 없음 | `cancel_pending` | 0 | 불가 | 추가 전송을 막았습니다. 실행기가 기존 작업의 중단 여부를 확인합니다. |
| T38 | 단절 → 결과 불명 조회 → 진행 확인 → 재단절 → 이전 조회 재전송 → 사용자 종료 확인 시도 | `reconciling` | 1 | 불가 | 실행기가 마지막 진행 이후의 상태를 다시 조회해야 합니다. |
| T39 | T38과 같은 재단절 → 새 조회로 결과 불명 확인 → 사용자가 공식 경로에서 종료 확인 | `closed_unknown` | 1 | 가능 | 기존 실행의 종료를 확인했습니다. 필요하면 새 시도를 요청하세요. |
| T40 | 첫 구간의 종료 확인 지연 → 진행 확인 → 재단절 → 새 조회로 결과 불명 확인 → 이전 `confirmStopped` 첫 도착 → `retry` 요청 | `reconciling` | 1 | 불가 | 이전 확인은 만료됐습니다. 지금 실행이 끝났는지 다시 확인하세요. |
| T41 | 공급자의 실행이 원인 코드 없이 확정 실패하거나 바꾼 것 없이 끝남 `PROVIDER_FAILED` | `failed` | 1 | 가능 | 공급자가 작업을 마치지 못했습니다. Mac에서 실행 기록을 확인한 뒤 다시 요청하세요. |

T10은 승인 소비 1회, T15·T24·T34는 중복·충돌에 따른 순번 증가 0건을 확인한다. T19는 이전 시도의 상태를 표시하며 최신 버전은 `queued`다. T22는 A 0회, B 이전 버전 0회, 최신 버전 1회로 나눠 센다.

T23·T29는 모두 `reconciling`에서 다른 실행기의 선점과 이전 `epoch`의 보고를 거절한다. 호출 허용 때 고정한 기기와 `epoch`로만 로컬 기록과 기존 세션을 조회한다. T23의 폐기 기록이 없으면 조회 상태를 유지하고 추가 호출은 0회다.

T35에서 오프라인은 재검사 전 다시 연결이 끊긴 상황으로 시험한다. 재실패 시점에는 `waiting`, 호출 0회다. 오프라인만으로 기다리는 시도는 `queued`다. T37은 전송 전 폐기와 이후 차단을 실행기가 입증하면 `cancelled`로 종결하며 호출은 그대로 0회다. T38~T40에서는 두 번째 단절의 순번이 첫 번째보다 커야 한다. T40에서 첫 단절이 5, 진행이 6, 재단절이 7이면 실행기 보고와 서버는 7이다. 늦게 도착한 `f3`의 `lookupSeq=5`는 거부하고 순번 7을 유지한다.

## 7. 작업 기록과 다음 결정

### 0단계 / 연결 규격

| 문서 | 작성·검사 범위 | 독립 검토 |
|---|---|---|
| v0.1 · Codex | 호출부터 복구까지 요청·응답 13쌍, Mac 전용 증거 1건과 T01~T24 모의 대조 | 당시 미실시 |
| v0.2 · Claude Code | 공급자와 모드 분리, 읽기 전용 결과와 T25 추가. 문서 검사는 `task-records.md` DOC03에 기록 | `a913fd5` 검토에서 입력·승인 조회 경로 누락, 읽기 전용 복구와 선점 만료 후 보고 기준 불일치 확인 |
| v0.3 · Codex | P01 요청·응답 17쌍과 Mac 전용 증거 1건, P02 T01~T40의 상태·호출 수·재시도와 재개 주체 | 판정 근거와 조치는 [작업 기록의 P01](task-records.md#p01)·[P02](task-records.md#p02) 참조 |

- [ ] B01 이후 / 실제 구현으로 시험표를 두 공급자에 자동화. C01~C04에서 공급자별 2계정을 쓰기·읽기 전용으로 동시에 실행하고 한 계정 재인증과 실행기 재시작 뒤 혼선이 없는지 확인. 모의·실계정·실기기 증거는 `task-records.md`에 구분해 기록

### 1단계 / 제품 구현 전 디자인 확정

- [x] D01 / `DESIGN.md` 초안과 공통 장면 준비. A3 심볼, 소문자 `iaser`, Pretendard, 고정폭 코드 글꼴, 시트론 옐로우 유지
- [ ] D02 / 계정 관리, 웹, PWA, macOS, CLI를 포함한 S01~S08에서 대화 중심, 변경분과 검사 결과를 나란히 보는 분할형, 단계 중심 3안 비교. 각 안에 같은 계정, 파일 2개, 검사 결과, 병합 보류와 복구 사례 사용
- [ ] D02 / CLI는 확정 로고 표기(`▞ iaser`, 2026-12-19 A3안 대체)와 워드마크를 40·80·120열, 밝은 배경·어두운 배경·무색 환경에서 대조. 파이프·기계 출력의 로고와 ANSI 장식 제거, 일반 출력과 오류 분리
- [ ] D03 / 사용자가 범위별로 선택한 시안과 버전을 기록하고 `DESIGN.md` 확정 후 제품 구현. 이후 디자인 변경도 2~3안을 먼저 제시하고 선택한 안만 구현

로고와 상태 표시는 색을 꺼도 구별돼야 한다. 시안 검수에서는 `taste-skill`로 정렬과 정보 밀도, `hallmark`로 상태 전환과 핵심 조작, `impeccable`로 초점·대비·복구 동선을 확인한다. `pixelcore`를 사용할 수 있으면 작은 로고의 정렬을 확인한다. `anti-ai-slop` 기준으로 장식과 상투적인 문구를 덜어내고 계정, 실행 위치, 상태와 다음 동작을 글자로 보여 준다.

### 구현 전에 정할 값

| 작업 | 결정 사항 | 미결일 때의 처리 |
|---|---|---|
| B01(정함) | 필수 검사 목록의 등록 형식은 셸을 거치지 않는 인수 배열의 목록(예: `[["pnpm", "test", "reopen"]]`)이며 1건 이상. 버전 해시의 직렬화 방식은 3.4절 | 해당 없음 |
| B03(정함) | 보관 기간은 프로젝트별 30일·90일·1년, 기본 90일. 작업이 끝난 시각부터 세고 끝나지 않은 작업은 지우지 않음. 지운 단계의 ID와 기한만 기한까지 남김(2장) | 해당 없음 |
| B04(정함) | 승인은 요청한 때부터 병합 1시간, 나머지 30분. 실행 한 번은 60분을 넘으면 취소 요청. 추가 과금은 매번 승인하며 비용 한도는 없음. 답하지 않은 승인이 만료돼 서버가 새 요청으로 바꾼 것은 사람에게 다시 알리지 않고 처음 한 번만 알림. 승인했지만 쓰기 전에 만료돼 다시 답이 필요하면 알림. 내용 없는 `tasks_changed`는 화면을 새로 읽는 신호라 그대로 보냄. 중지 결과의 이미 반영된 외부 변경은 중지 전 24시간까지 표시 | 불명확한 비용은 승인 대기로 처리 |
| C01·R01·R03 | 프로젝트별 필수 검사의 실제 목록, 선점·조회 간격, 순환 호출 한도 | 예제 자료와 시험 시계로 검증하고 실제 자료에는 임의 기본값을 적용하지 않음 |
| L01 이후 | 클라우드 허용 계정, 프로젝트와 자료, 추가 연결 경로 | 이번 규격에서 실행 위치는 Mac으로 제한. 확인되지 않은 경로는 비활성 유지 |
