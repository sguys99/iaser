# iaser(이어서)

여러 Codex·Claude Code 계정에 지시하고, 수정·검사·검토를 한 작업창에서 이어 가는 도구다. 지금은 개발 기반(B01~B04), 계정 등록(C01), 쓰기 단계의 커넥터(C02), 읽기 전용 검토(C03), 서버의 지시를 받아 실행하고 보고하는 순환(R01)까지 있다. 지시하는 화면과 단계 사이의 자동 인계는 아직 없다. 범위와 진행 상황은 [기본계획서](docs/basic-plan.md)와 [작업계획서](docs/tasks.md)에 있다.

## 설치

Node.js 24 이상, pnpm 11.17.0, Git이 필요하다. 환경 변수나 API 키는 쓰지 않는다. 계정을 연결할 Mac은 Apple Silicon이어야 하고 여유 공간이 1.5GB쯤 필요하다. 공식 `codex`와 `claude`는 실행기가 확인한 버전을 `~/.iaser/clients`에 따로 받으므로 설치하지 않아도 된다.

```sh
pnpm install --frozen-lockfile
```

화면 시험을 돌리려면 브라우저를 한 번 받는다.

```sh
pnpm exec playwright install chromium
```

데스크톱 앱은 macOS에서만 확인했다. Xcode Command Line Tools(`xcode-select --install`)와 [rustup](https://rustup.rs)이 필요하고, `cargo`가 `PATH`에 있어야 한다. Rust 버전은 `apps/desktop/src-tauri/rust-toolchain.toml`에 고정돼 있어 첫 빌드 때 rustup이 받는다. 웹과 CLI만 쓸 때는 필요 없다.

## 실행과 검사

| 명령 | 하는 일 |
|---|---|
| `pnpm --silent iaser --help` | CLI 실행. 지금은 `--help`와 `--version`만 있다 |
| `pnpm --silent runner <명령>` | Mac 실행기. 명령은 [Mac 실행기](#mac-실행기)에 있다 |
| `pnpm --filter @iaser/web run dev` | 웹 개발 서버(`http://localhost:5173`). 서비스 워커는 빌드한 웹에만 있다 |
| `pnpm --filter @iaser/desktop run dev` | 데스크톱 앱 개발 실행. 웹 개발 서버를 함께 띄우므로 위 명령은 먼저 끈다 |
| `pnpm --filter @iaser/desktop run bundle:debug` | 웹을 빌드해 서명하지 않은 디버그 앱을 만든다. 결과는 `apps/desktop/src-tauri/target/debug/bundle/macos/iaser.app` |
| `pnpm run lint` | ESLint와 패키지 경계 검사 |
| `pnpm run typecheck` | 타입 검사 |
| `pnpm test` | 전체 시험 |
| `pnpm exec vitest run tests/B01.test.ts` | 작업 ID 하나의 시험 |
| `pnpm exec vitest run tests/B02.test.ts` | DB 권한과 Edge Function 시험. 이 기기에서는 이유를 표시하고 건너뛴다 |
| `pnpm exec vitest run tests/B03.test.ts` | 비밀값 제거와 작업 기록 시험. DB가 필요한 부분은 이 기기에서 건너뛴다 |
| `pnpm exec vitest run tests/B04.test.ts` | 승인, 비용 판정, 취소와 긴급 중지 시험. 이 기기에서는 건너뛴다 |
| `pnpm exec vitest run tests/C01.test.ts` | 계정 분리와 로그인 주체 대조 시험. 가짜 공식 클라이언트를 쓴다 |
| `pnpm exec vitest run tests/C01.runner.test.ts` | 상주 실행기의 단일 실행, 서버 장애와 복구, 종료, LaunchAgent 재설치 시험. 가짜 서버와 가짜 `launchctl`을 쓴다 |
| `pnpm exec vitest run tests/C01.db.test.ts` | 계정 상태·정지·해제와 상주 실행기 시험. 이 기기에서는 건너뛴다 |
| `pnpm exec vitest run tests/C02.test.ts` | 쓰기 단계의 전송 한 번, 취소, 완료 판정과 격리 시험. `PATH`에 있는 실제 `codex`·`claude`를 임시 설정 폴더와 모의 API로 돌리며 구독을 쓰지 않는다. macOS가 아니거나 `apps/runner/clients.json`에 적은 버전이 아니면 격리 시험은 건너뛴다. CI의 `macos` 작업이 해시로 고정한 공식 배포본으로 돌린다 |
| `pnpm exec vitest run tests/C02.clients.test.ts` | 전용 클라이언트의 내려받기와 설치 시험. 이 컴퓨터의 서버와 임시 폴더만 쓴다 |
| `pnpm exec vitest run tests/C03.test.ts` | 읽기 전용 검토의 자료, 의견 형식, 완료 판정과 두 겹의 격리 시험. 실제 클라이언트를 돌리는 조건은 C02와 같다 |
| `pnpm exec vitest run tests/C04.test.ts` | 네 계정의 동시 실행, 재인증, 재시작, 한도·비용 신호 뒤의 중단과 Ctrl+C 뒤의 정리 시험. 가짜 클라이언트를 쓰며 macOS가 아니면 대부분 건너뛴다 |
| `pnpm exec vitest run tests/R01.loop.test.ts` | 실행 순환의 전송 한 번, 단절, 재시작, 취소, 대기 해제 시험. 서버 대역과 가짜 클라이언트를 쓰며 macOS가 아니면 등록과 거부만 본다 |
| `pnpm exec vitest run tests/R01.fault.test.ts` | 연결 단절, 실행기의 강제 종료(SIGKILL), 두 실행기의 경합과 깨진 기록 시험. 전송 횟수를 가짜 공급자가 받은 지시로 센다. macOS에서만 돈다 |
| `pnpm --silent measure --practice` | C04 실측 도구의 연습. 가짜 계정으로 돈다. `--practice`를 빼면 **실제 구독 사용량을 쓴다**. 순서는 [C04 안내](docs/c04-accounts.md)에 있다 |
| `pnpm exec playwright test e2e/B01.spec.ts` | 작업 ID 하나의 화면 시험. 웹을 새로 빌드해 `http://localhost:4173`에 띄운다 |
| `pnpm run build` | 웹만 빌드. 실행기와 CLI는 Node가 `.ts`를 바로 실행하므로 빌드하지 않고, 데스크톱은 위 명령으로 따로 빌드한다 |

DB 시험(B02~B04, C01.db, R01.db, R01.loop.db, R01.fault.db)은 GitHub Actions의 `db` 작업이 임시 Supabase를 띄워 돌린다. 개발용 Mac에서는 Supabase와 Docker를 띄우지 않는다. CI에서 시험을 건너뛰면 실패한다.

## Mac 실행기

실행기는 Mac에서 iaser 서버로 먼저 접속하고 밖에서 들어오는 포트를 열지 않는다. 앱이나 브라우저를 닫아도 계속 돈다.

```sh
pnpm --silent runner register https://프로젝트.supabase.co sb_publishable_…  # 등록 코드를 브라우저에서 승인하고 여기서 로그인
pnpm --silent runner install                                                  # 로그인할 때마다 실행기를 자동으로 띄움
pnpm --silent runner login 코덱스-개발                                          # 공식 클라이언트로 로그인하거나 다시 로그인
pnpm --silent runner accounts                                                 # 계정마다 지금 로그인한 주체를 확인
pnpm --silent runner folder add /절대/경로                                       # Git 저장소를 작업 폴더로 등록하고 scopeRef를 받음
pnpm --silent runner folder list                                              # 등록한 폴더와 지금 버전(baseVersion)
pnpm --silent runner checks add '[["pnpm","test"]]'                           # 필수 검사 목록을 등록하고 checkSetRef를 받음
pnpm --silent runner uninstall                                                # 실행기를 멈추고 자동 실행을 끔
```

- 계정은 등록된 브라우저가 추가하고 정지·해제한다. 화면은 W03에서 만들고, 그 전에는 [C04 안내](docs/c04-accounts.md)의 SQL로 추가하고 해제한다. 추가한 계정은 실행기가 1분 안에 받는다.
- 계정마다 `~/.iaser/accounts/<계정 ID>/home`을 `CODEX_HOME`이나 `CLAUDE_CONFIG_DIR`로 쓴다. 기존 `~/.codex`와 `~/.claude`는 읽거나 바꾸지 않는다.
- `~/.iaser/accounts` 안의 폴더가 링크이거나 다른 사용자가 바꿀 수 있으면 그 계정은 실행하지 않는다.
- 처음 로그인할 때 확인한 주체를 고정한다. 다른 계정으로 다시 로그인하면 그 계정은 실행하지 않는다. 다른 계정을 쓰려면 해제하고 새로 추가한다.
- iaser 갱신 토큰은 로그인 키체인의 `app.iaser.runner` 항목에 둔다. 서버에는 `d•••@example.com`처럼 가린 식별자와 연결 상태만 보낸다.
- 등록한 폴더도 브라우저에서 그 `scopeRef`를 신뢰함으로 등록해야 실행한다. 신뢰는 프로젝트와 `scopeRef`마다 따로 정한다. 등록 화면은 W03에서 만든다. 폴더 경로와 검사 명령은 서버로 보내지 않는다. 검사 목록의 첫 번째는 고치기 전에 실패해야 하는 오류 재현 명령이다.
- 검사가 저장소 밖의 도구를 쓰면 `folder add` 뒤에 그 폴더의 절대 경로를 이어 적어 읽기만 허용한다.
- 해제하면 공식 클라이언트로 로그아웃한다. 대화 기록이 든 `home` 폴더는 지우지 않으므로 필요 없으면 직접 지운다.
- 공개 키를 바꿨으면 `uninstall`, 새 키로 `register`, `install` 순으로 실행한다. 등록이 살아 있으면 키만 바꾸고 계정과 로그인은 그대로 둔다.
- 등록이 끝난 Mac을 `register`로 다시 등록하면 이 Mac의 기존 계정이 모두 해제되고 공식 클라이언트에서 로그아웃된다. 계정이 남아 있으면 먼저 확인을 받는다.
- `install`은 그때의 Node 경로와 `PATH`를 적는다. `node_modules`가 든 경로는 뺀다. Node를 바꾸거나 저장소를 옮기면 다시 실행한다. 기록은 `~/.iaser/runner.log`에 있다.

### 등록을 확인하지 못할 때

`register`는 이 Mac에 기존 등록이 있으면 살아 있는지 먼저 서버에 묻는다. 답을 받지 못하면 아무것도 바꾸지 않고 멈춘다.

1. 네트워크와 `config.json`의 서버 주소, 넣은 공개 키를 확인하고 다시 실행한다. 일시 중지한 Supabase 프로젝트는 대시보드에서 먼저 켠다.
2. 예전 서버를 없애서 영영 답을 받을 수 없으면 `mv ~/.iaser/config.json ~/.iaser/config.json.old`로 옛 등록을 치우고 다시 `register`한다. 새 기기로 등록되며 이 Mac의 기존 계정은 모두 해제된다. 서버가 살아 있을 때는 쓰지 않는다.

## 웹을 Supabase에 연결하기

`apps/web/.env.example`을 `apps/web/.env.local`로 복사해 `VITE_SUPABASE_URL`(프로젝트 주소)과 `VITE_SUPABASE_PUBLISHABLE_KEY`(`sb_publishable_`로 시작하는 공개 키)를 채운다. `.env.local`은 Git에 올라가지 않는다. 두 값은 빌드 결과에 그대로 들어가므로 서버 관리자 키를 넣지 않는다. 회원가입은 막혀 있어 사용자는 Supabase 대시보드에서 만든다.

API 요청에서 난 DB 오류는 받은 글이 섞일 수 있어 Postgres 로그에 남기지 않는다. 조사할 때는 요청한 쪽이 받은 응답 본문(브라우저 개발자 도구의 네트워크 탭)에서 오류 코드를, 대시보드 Logs의 API Gateway 로그에서 요청 시각과 상태 코드를 본다.

## 로그인을 되찾을 때

웹에는 비밀번호 재설정 화면이 없고 대시보드의 복구 메일도 쓸 수 없다. 프로젝트 소유자가 Supabase 대시보드의 SQL Editor에서 직접 푼다. `사용자 ID`에는 Authentication > Users의 UID를 넣고, 블록마다 전체를 한 번에 실행한다.

| 상황 | 절차 |
|---|---|
| 비밀번호만 모르고 인증 앱은 쓸 수 있다 | 비밀번호만 잊었을 때 |
| 인증 앱이 든 휴대폰을 잃었지만 다른 인증 앱이 남아 있다 | 인증 앱이 든 기기를 잃었을 때 |
| 인증 앱을 모두 잃었거나 누가 지웠다 | 신뢰하는 인증 앱이 없을 때 |
| 남은 인증 앱마다 ‘새 기기를 등록할 수 없습니다’가 나온다. 그 앱을 추가한 브라우저를 해제하면 생긴다 | 신뢰하는 인증 앱이 없을 때 |

메일 계정을 남이 쓸 수 있다고 의심되면 메일 계정부터 되찾는다. 메일만으로도 로그인의 첫 단계를 통과할 수 있다.

### 비밀번호만 잊었을 때

결과에 새 비밀번호가 한 번만 나온다. 바로 비밀번호 관리자에 저장한다. 인증 앱, 등록한 기기와 열려 있는 로그인은 그대로다.

```sql
with made as materialized (
  select encode(extensions.gen_random_bytes(16), 'hex') as password
)
update auth.users
  set encrypted_password = extensions.crypt(made.password, extensions.gen_salt('bf', 10))
  from made
  where id = '사용자 ID'
  returning made.password as "새 비밀번호";
```

### 인증 앱이 든 기기를 잃었을 때

대시보드의 ‘Remove MFA factors’는 남은 인증 앱까지 모두 지우므로 쓰지 않는다.

1. 로그인된 브라우저의 연결 상태 화면에서 잃어버린 기기를 원격 해제한다. 목록에 없으면 넘어간다.
2. 아래로 인증 앱 목록을 본다. 잃어버린 것 말고 `trusted`가 참인 인증 앱이 없으면 여기서 멈추고 ‘신뢰하는 인증 앱이 없을 때’로 간다.

   ```sql
   select f.id, f.friendly_name, f.created_at, exists (
     select 1 from private.trusted_factors t left join public.devices d on d.id = t.approved_by
     where t.factor_id = f.id and d.revoked_at is null
   ) as trusted
   from auth.mfa_factors f
   where f.user_id = '사용자 ID' and f.status = 'verified'
   order by f.created_at;
   ```

3. 잃어버린 인증 앱 하나만 지운다. 이 앱으로 로그인해 둔 다른 기기는 그대로 쓸 수 있다.

   ```sql
   delete from auth.mfa_factors where id = '인증 앱 ID' and user_id = '사용자 ID';
   ```

4. ‘비밀번호만 잊었을 때’의 SQL로 비밀번호를 바꾼다.
5. 브라우저에서 로그아웃하고 새 비밀번호와 남은 인증 앱으로 로그인한다. 인증 앱이 하나뿐이면 예비 인증 앱을 등록하는 화면이 나온다. 앱이 두 개일 때는 이 화면이 나오지 않으므로 3번을 먼저 한다.
6. 연결 상태 화면을 다시 열어 모르는 기기를 모두 해제한다. 2번 목록에 모르는 인증 앱이 있으면 3번으로 지운다.

### 신뢰하는 인증 앱이 없을 때

모든 기기를 해제하고 처음부터 다시 시작한다. 자동 복구는 없다.

1. 아래를 실행하고 결과에 나온 새 비밀번호를 저장한다. 예전 비밀번호를 아는 사람이 먼저 등록하지 못하게 비밀번호도 함께 바꾼다.
2. 바로 새 비밀번호로 로그인해 인증 앱을 등록한다. 이 인증 앱이 다시 첫 인증 앱이 된다. 인증 앱 등록 대신 코드를 묻거나 등록이 거부되면 그사이 다른 로그인이 있었던 것이므로 1번부터 다시 한다.

```sql
begin;
with made as materialized (
  select encode(extensions.gen_random_bytes(16), 'hex') as password
)
update auth.users
  set encrypted_password = extensions.crypt(made.password, extensions.gen_salt('bf', 10))
  from made
  where id = '사용자 ID'
  returning made.password as "새 비밀번호";
delete from auth.one_time_tokens where user_id = '사용자 ID';
delete from auth.sessions where user_id = '사용자 ID';
delete from auth.mfa_factors where user_id = '사용자 ID';
update public.devices set revoked_at = now() where user_id = '사용자 ID' and revoked_at is null;
delete from private.trusted_factors where user_id = '사용자 ID';
commit;
```

## 작업할 저장소의 조건

- 하위 모듈이 든 저장소는 아직 실행하지 않는다. 버전을 만들지 못해 멈춘다.
- Git LFS 파일은 저장소에 적힌 포인터와 실제 내용이 달라 항상 바뀐 파일로 센다. 접수한 버전에도 같이 들어가므로 실행은 되지만 변경 파일 수가 실제보다 많다.
- 경로에 `*`, `?`, 괄호, `!`, `\`, 큰따옴표가 있으면 격리 규칙이 어긋날 수 있어 실행하지 않는다.

## 폴더 경계

| 폴더 | 내용 | 가져올 수 있는 것 |
|---|---|---|
| `packages/contract` | [커넥터 계약](docs/connector-contract.md)의 형식과 요청 검사, 보내기 전 비밀값 제거. 웹·Node·Deno 공용 | 없음 |
| `apps/runner` | Mac 실행기. 계정 등록부와 로그인 주체 대조, 서버 연결과 상주, 실행 순환, 커넥터 인터페이스, 작업 사본 버전, 필수 검사 실행 | `contract` |
| `apps/cli` | `iaser` 명령. 실행기와 별도 프로세스 | `contract` |
| `apps/web` | React 웹과 PWA. 색·글자 토큰, 로고, 아이콘은 `design/`의 원본을 그대로 쓴다. 글꼴은 npm 패키지에서 빌드에 넣어 외부 요청이 없다 | `contract`, `design/system/tokens.css`, `design/assets/logo` |
| `apps/desktop` | Tauri 2 macOS 앱. `apps/web`의 빌드 결과를 화면으로 쓴다. 실행기와 별도 프로세스이고 Tauri 권한은 비어 있다 | `apps/web/dist` |
| `supabase` | DB 구조와 접근 정책, 작업 기록과 보관, 승인과 긴급 중지, 계정 연결 상태와 해제, Mac 등록을 시작하는 Edge Function, 시험용 Supabase 설정. 로컬 경로는 저장하지 않는다 | 없음 |
| `packages/testkit` | 가짜 공급자, 고정 시계, 예제 복사, 네트워크 차단. 시험 전용 | `contract`, `runner` |
| `examples/duplicate-message` | 오류를 심어 둔 예제 저장소. 워크스페이스에 넣지 않는다 | 없음 |

## 예제로 오류 재현

작업창을 다시 열면 마지막 메시지가 두 번 보이는 오류다. 12건 중 1건이 실패하고 종료 코드는 1이다.

```sh
cd examples/duplicate-message
pnpm test reopen
```

`tests/B01.test.ts`는 예제를 임시 폴더 두 곳에 복사해 같은 기준 커밋과 오류가 나오는지, 수정하면 통과하는지, 외부 연결과 과금이 0건인지 확인한다.

## 라이선스

UNLICENSED. 저장소는 공개돼 있지만 사용·복제·배포를 허가하지 않는다.
