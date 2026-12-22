# iaser(이어서)

여러 Codex·Claude Code 계정에 지시하고, 수정·검사·검토를 한 작업창에서 이어 가는 도구다. 지금은 개발 기반(B01)만 있고 실제 계정에는 연결하지 않는다. 범위와 진행 상황은 [기본계획서](docs/basic-plan.md)와 [작업계획서](docs/tasks.md)에 있다.

## 설치

Node.js 24 이상, pnpm 11.17.0, Git이 필요하다. 환경 변수나 API 키는 쓰지 않는다.

```sh
pnpm install --frozen-lockfile
```

## 실행과 검사

| 명령 | 하는 일 |
|---|---|
| `pnpm --silent iaser --help` | CLI 실행. 지금은 `--help`와 `--version`만 있다 |
| `pnpm run lint` | ESLint와 패키지 경계 검사 |
| `pnpm run typecheck` | 타입 검사 |
| `pnpm test` | 전체 시험 |
| `pnpm exec vitest run tests/B01.test.ts` | 작업 ID 하나의 시험 |
| `pnpm run build` | `build` 스크립트가 있는 패키지만 빌드. 실행기와 CLI는 Node가 `.ts`를 바로 실행하므로 빌드하지 않는다 |

## 폴더 경계

| 폴더 | 내용 | 가져올 수 있는 것 |
|---|---|---|
| `packages/contract` | [커넥터 계약](docs/connector-contract.md)의 형식과 요청 검사. 웹·Node·Deno 공용 | 없음 |
| `apps/runner` | Mac 실행기. 커넥터 인터페이스, 작업 사본 버전, 필수 검사 실행 | `contract` |
| `apps/cli` | `iaser` 명령. 실행기와 별도 프로세스 | `contract` |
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

비공개(UNLICENSED). 사용·복제·배포를 허가하지 않는다.
