# iaser(이어서)

여러 Codex·Claude Code 계정에 지시하고, 수정·검사·검토를 한 작업창에서 이어 가는 도구다. 지금은 개발 기반(B01)만 있고 실제 계정에는 연결하지 않는다. 범위와 진행 상황은 [기본계획서](docs/basic-plan.md)와 [작업계획서](docs/tasks.md)에 있다.

## 설치

Node.js 24 이상, pnpm 11.17.0, Git이 필요하다. 환경 변수나 API 키는 쓰지 않는다.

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
| `pnpm --filter @iaser/web run dev` | 웹 개발 서버(`http://localhost:5173`). 서비스 워커는 빌드한 웹에만 있다 |
| `pnpm --filter @iaser/desktop run dev` | 데스크톱 앱 개발 실행. 웹 개발 서버를 함께 띄우므로 위 명령은 먼저 끈다 |
| `pnpm --filter @iaser/desktop run bundle:debug` | 웹을 빌드해 서명하지 않은 디버그 앱을 만든다. 결과는 `apps/desktop/src-tauri/target/debug/bundle/macos/iaser.app` |
| `pnpm run lint` | ESLint와 패키지 경계 검사 |
| `pnpm run typecheck` | 타입 검사 |
| `pnpm test` | 전체 시험 |
| `pnpm exec vitest run tests/B01.test.ts` | 작업 ID 하나의 시험 |
| `pnpm exec vitest run tests/B02.test.ts` | DB 권한과 Edge Function 시험. 이 기기에서는 이유를 표시하고 건너뛴다 |
| `pnpm exec playwright test e2e/B01.spec.ts` | 작업 ID 하나의 화면 시험. 웹을 새로 빌드해 `http://localhost:4173`에 띄운다 |
| `pnpm run build` | 웹만 빌드. 실행기와 CLI는 Node가 `.ts`를 바로 실행하므로 빌드하지 않고, 데스크톱은 위 명령으로 따로 빌드한다 |

DB 권한 시험은 GitHub Actions의 `db` 작업이 임시 Supabase를 띄워 돌린다. 개발용 Mac에서는 Supabase와 Docker를 띄우지 않는다. CI에서 시험을 건너뛰면 실패한다.

## 웹을 Supabase에 연결하기

`apps/web/.env.example`을 `apps/web/.env.local`로 복사해 `VITE_SUPABASE_URL`(프로젝트 주소)과 `VITE_SUPABASE_PUBLISHABLE_KEY`(`sb_publishable_`로 시작하는 공개 키)를 채운다. `.env.local`은 Git에 올라가지 않는다. 두 값은 빌드 결과에 그대로 들어가므로 서버 관리자 키를 넣지 않는다. 회원가입은 막혀 있어 사용자는 Supabase 대시보드에서 만든다.

## 인증 앱을 모두 잃었을 때

신뢰한 인증 앱을 모두 잃거나 누가 지우면 새 기기를 등록할 수 없다. 자동 복구는 없다. 프로젝트 소유자가 Supabase 대시보드에서 직접 푼다.

1. Authentication에서 비밀번호를 새로 정한다. 비밀번호를 아는 사람이 먼저 등록하는 일을 막는다.
2. SQL Editor에서 사용자 ID를 넣어 아래를 한 번에 실행한다. 모든 기기가 해제된다.
3. 바로 새로 로그인해 인증 앱을 등록한다. 이때 등록한 인증 앱이 다시 첫 인증 앱이 된다.

```sql
delete from auth.sessions where user_id = '사용자 ID';
delete from auth.mfa_factors where user_id = '사용자 ID';
update public.devices set revoked_at = now() where user_id = '사용자 ID' and revoked_at is null;
delete from private.trusted_factors where user_id = '사용자 ID';
```

## 폴더 경계

| 폴더 | 내용 | 가져올 수 있는 것 |
|---|---|---|
| `packages/contract` | [커넥터 계약](docs/connector-contract.md)의 형식과 요청 검사. 웹·Node·Deno 공용 | 없음 |
| `apps/runner` | Mac 실행기. 커넥터 인터페이스, 작업 사본 버전, 필수 검사 실행 | `contract` |
| `apps/cli` | `iaser` 명령. 실행기와 별도 프로세스 | `contract` |
| `apps/web` | React 웹과 PWA. 색·글자 토큰, 로고, 아이콘은 `design/`의 원본을 그대로 쓴다. 글꼴은 npm 패키지에서 빌드에 넣어 외부 요청이 없다 | `contract`, `design/system/tokens.css`, `design/assets/logo` |
| `apps/desktop` | Tauri 2 macOS 앱. `apps/web`의 빌드 결과를 화면으로 쓴다. 실행기와 별도 프로세스이고 Tauri 권한은 비어 있다 | `apps/web/dist` |
| `supabase` | DB 구조와 접근 정책, Mac 등록을 시작하는 Edge Function, 시험용 Supabase 설정. 로컬 경로는 저장하지 않는다 | 없음 |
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
