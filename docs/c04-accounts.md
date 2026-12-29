# C04 계정 연결과 실측

확인일 2026-12-29 / 대상 이 Mac(Apple Silicon), Codex 1계정, Claude Code 2계정

실측은 아직 하지 않았다. 1장은 사용자가 따라 하는 순서, 2장은 시험표, 3장은 실측 뒤 채울 대조표다. 연습 모드와 모의 시험의 통과는 실측으로 세지 않는다.

## 1. 사용자 안내

**비밀번호, 인증 앱 코드, 로그인 주소와 토큰은 채팅에 붙이지 않는다.** 막히면 화면에 나온 한국어 안내 문장만 알려 준다.

모든 명령은 **터미널 앱**에서 실행한다. Claude Code의 `!` 입력은 키보드 입력을 넘겨주지 못해 `register`와 `login`이 질문 단계에서 사용법만 띄우고 끝난다. 이때 Claude Code 로그인 자체는 이미 됐을 수 있으므로 터미널 앱에서 `login`을 다시 실행한다.

- 디스크: 약 2GB. 전용 클라이언트가 약 740MB, 복제한 저장소와 의존성이 나머지다. 여유가 1GB보다 적으면 클라이언트를 받지 않는다.
- 내려받는 양: 약 310MB(Codex 146MB, Claude Code 161MB)와 의존성.
- 시간: 등록과 로그인은 30분쯤으로 추정한다. 실측 시간은 아직 모른다. 한 단계가 15분을 넘으면 도구가 멈춘다.

### 1.1 추가 사용 끄기

실측 전에 세 계정 모두 확인한다. 구독 한도를 넘어도 과금되지 않게 하려는 것이다.

1. Claude 두 계정: 각각 로그인한 브라우저에서 [Settings > Usage](https://claude.ai/settings/usage)를 열고 Usage credits(예전 이름 Extra usage)를 끈다. 근거는 [공식 도움말](https://support.claude.com/en/articles/12429409-using-extra-usage)이다.
2. Codex 계정: ChatGPT의 Settings > Usage에서 자동 충전(automatic reload)을 끄고 크레딧 잔액을 본다. **잔액이 있으면 한도를 넘었을 때 Codex가 자동으로 쓴다.** 잔액이 0이 아니면 시작하지 말고 알려 준다. 근거는 [공식 도움말](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt)이다.

### 1.2 실행기 복제본 만들기

macOS는 뒤에서 도는 프로그램이 `~/Desktop`을 읽는 것을 막을 수 있다. 실행기는 데스크톱 밖의 복제본에서 띄운다. 웹은 원래 폴더에서 띄운다.

```sh
node -v && pnpm -v
git clone --branch feat/step3 ~/Desktop/project/iaser ~/iaser
cd ~/iaser && pnpm install --frozen-lockfile
pnpm --silent measure --practice
```

- 첫 줄에 `v24` 이상과 `11.17.0`이 나온다. 터미널이 데스크톱 폴더 접근을 물으면 허용한다.
- 마지막 명령은 가짜 계정으로 실측 순서를 돌린다. `혼선 0건 … 보낸 실행 12건`이 나오면 준비가 끝난 것이다. 구독을 쓰지 않는다.
- `~/iaser`가 이미 있다고 나오면 `git -C ~/iaser pull` 뒤 셋째 줄부터 한다.

### 1.3 Mac 등록

웹을 띄우는 창과 실행기 창을 따로 쓴다. 첫째 창에서 웹을 띄우고 그대로 둔다.

```sh
cd ~/Desktop/project/iaser && pnpm --filter @iaser/web run dev
```

예전에 iaser에 로그인했던 브라우저로 `http://localhost:5173`을 열고 로그인한 뒤 연결 상태 화면에서 ‘Mac 등록’을 누른다. 코드를 넣는 칸이 나온다. 둘째 창에서 실행한다. 서버 주소와 공개 키는 웹이 쓰는 `apps/web/.env.local`에서 읽으므로 옮겨 적지 않아도 된다.

```sh
cd ~/iaser
( . ~/Desktop/project/iaser/apps/web/.env.local; pnpm --silent runner register "$VITE_SUPABASE_URL" "$VITE_SUPABASE_PUBLISHABLE_KEY" )
```

1. 터미널에 `등록 코드  ABCD-1234  (10분 동안 유효)` 모양이 나온다. 브라우저에 그 코드를 넣고 ‘코드 확인’, 기기 이름을 정하고 ‘등록하고 연결 확인’을 누른다.
2. 터미널의 `이메일:`, `비밀번호:`, `인증 앱 코드:`에 **iaser 계정**의 값을 넣는다. 비밀번호와 코드는 입력해도 화면에 보이지 않는다. Codex나 Claude의 비밀번호가 아니다.
3. `이 Mac을 등록했습니다`가 나오면 실행기를 띄운다.

```sh
pnpm --silent runner install
tail -5 ~/.iaser/runner.log
```

`실행기를 띄웠습니다`가 나온다. 로그가 비어 있거나 아직 없어도 정상이다. macOS가 백그라운드 항목이 추가됐다고 알리면 그대로 둔다.

### 1.4 계정 세 개 추가

계정을 추가하는 화면은 아직 없다(W03). [Supabase 대시보드](https://supabase.com/dashboard)에서 iaser 프로젝트의 SQL Editor에 아래를 붙여 넣고 실행한다. 두 번 실행해도 겹쳐 만들지 않는다.

```sql
with mac as (
  select d.id, d.user_id from public.devices d where d.kind = 'mac' and d.revoked_at is null
)
insert into public.accounts (user_id, device_id, provider, alias)
select mac.user_id, mac.id, made.provider, made.alias
from mac, (values ('codex', 'codex-a'), ('claude', 'claude-a'), ('claude', 'claude-b')) as made (provider, alias)
where (select count(*) from mac) = 1
  and not exists (select 1 from public.accounts a where a.device_id = mac.id and a.alias = made.alias and a.released_at is null)
returning provider, alias;
```

결과에 세 행이 나온다. 한 행도 없으면 Mac 등록이 끝나지 않았거나, 등록된 Mac이 둘 이상이거나, 이미 추가한 것이다. 1분 뒤에 아래를 실행해 세 별칭이 모두 `로그인 필요`인지 본다.

```sh
cd ~/iaser && pnpm --silent runner accounts
```

### 1.5 로그인

한 번에 하나씩 끝낸다. 처음 확인한 로그인은 나중에 바꿀 수 없으므로 **질문에 나온 이메일을 꼭 읽는다.**

```sh
pnpm --silent runner login codex-a
pnpm --silent runner login claude-a
pnpm --silent runner login claude-b
```

1. 처음에는 전용 클라이언트를 받는다는 안내가 나오고 잠시 기다린다.
2. 브라우저가 열린다. Claude 두 계정은 서로 다른 브라우저 프로필을 쓴다. 자동으로 열린 창이 다른 계정이면 승인하지 말고 닫는다. 터미널에 나온 주소를 그 계정으로 로그인한 프로필이나 새 시크릿 창에 붙여 넣는다.
3. 브라우저에 코드가 나오면 터미널의 `Paste code here if prompted`에 넣는다. 채팅에는 넣지 않는다.
4. `claude-a 계정을 …로 고정할까요?`가 나오면 이메일을 확인하고 맞을 때만 `y`를 누른다. 틀리면 Enter를 누르고 같은 명령을 다시 실행한다.
5. `claude-a: 연결됨`이 나오면 다음 계정으로 간다. 끝나면 `pnpm --silent runner accounts`에서 셋 다 `연결됨`인지 본다.

여기까지 마치면 알려 준다. 평소 쓰는 `codex`와 `claude`의 로그인은 그대로다.

### 1.6 실측

**구독 사용량을 쓴다.** 시작 화면에 계정 상태와 남은 실행 수가 나오고 `y`를 눌러야 시작한다.

```sh
cd ~/iaser && pnpm --silent measure
```

1·2회차가 끝나면 세 계정에 차례로 다시 로그인한다. 방법은 1.5와 같다. 그 뒤 실행기를 다시 띄우고 한 번 더 확인을 받아 3·4회차를 돌린다. 멈추려면 Ctrl+C를 한 번 누르고 기다린다. 같은 명령으로 이어 가며, 이미 보낸 실행은 다시 보내지 않는다. 결과는 `~/.iaser/c04/result.json`에 있다. 같은 폴더의 `state.json`은 넘기지 않는다.

### 1.7 막혔을 때

| 화면 | 할 일 |
|---|---|
| 웹이 5173 포트를 쓰고 있다고 함 | 웹을 이미 띄운 창이 있다. 그 창을 쓴다 |
| `서버에 연결하지 못했습니다`, `서버가 요청을 처리하지 못했습니다` | 네트워크를 보고, 대시보드에서 프로젝트가 일시 중지됐으면 켠다 |
| `이메일이나 비밀번호가 맞지 않습니다`, `인증 앱 코드가 맞지 않습니다` | `register`를 다시 실행해 새 등록 코드부터 한다 |
| `이미 등록한 Mac입니다` | 등록은 끝나 있다. `install`부터 한다. 해제하고 다시 등록하면 연결한 계정이 모두 해제된다 |
| `키체인에 접근하지 못했습니다` | 키체인 접근 앱에서 로그인 키체인의 잠금을 풀고 다시 한다 |
| `이 Mac에 그 계정이 없습니다` | 1분 기다린다. 그래도 같으면 `tail -20 ~/.iaser/runner.log`를 본다 |
| `공식 클라이언트를 받지 못했거나 …` | 네트워크와 디스크 여유를 보고 같은 명령을 다시 실행한다 |
| `다른 계정에 이미 연결한 로그인입니다` | Claude 두 계정의 브라우저가 섞였다. 새 시크릿 창에서 다시 한다 |
| `로그인한 계정을 확인하지 못함` | 멈추고 알려 준다. Codex라면 응답에 작업 공간 ID가 없는 경우일 수 있다 |
| 실행기 로그에 `EPERM`이나 `Operation not permitted` | 데스크톱 폴더에서 `install`한 것이다. `cd ~/iaser`에서 다시 `install`한다 |

되돌리기: `cd ~/iaser && pnpm --silent runner uninstall`은 실행기를 내리고 `~/Library/LaunchAgents/app.iaser.runner.plist`를 지운다. 등록까지 없애려면 웹의 연결 상태 화면에서 이 Mac을 ‘원격 해제’한다. `~/.iaser`의 계정 폴더와 공급자 로그인은 남는다.

## 2. 시험표

도구가 별칭을 `Codex A`, `Claude A`, `Claude B`로 바꿔 적는다. 순서는 공급자 안에서 별칭순이다. 실행마다 임의의 표식을 하나씩 준다. 쓰기는 예제 저장소의 중복 메시지 오류를 고치고 자기 표식을 파일에 적어야 하고, 읽기는 검토 요약에 자기 표식이 있어야 한다. 다른 계정의 답이 섞이면 표식이 맞지 않는다.

| 회차 | Codex A | Claude A | Claude B | 공급자 실행 | 기대 결과 |
|---|---|---|---|---:|---|
| 0. 시작 전 | 로그인 대조 | 로그인 대조 | 로그인 대조 | 0 | 셋 다 `connected`, 가린 주체가 서로 다름 |
| 1. 동시 실행 | 쓰기 | 쓰기 | 읽기(준비한 사본) | 3 | 쓰기는 필수 검사 통과, 읽기는 파일 변경 0건 |
| 2. 모드 교대 | 읽기(Claude A의 사본) | 읽기(Codex A의 사본) | 쓰기 | 3 | 위와 같음. 다른 공급자가 고친 사본을 검토 |
| 재인증 | 1번째 | 2번째 | 3번째 | 0 | 한 계정마다 나머지의 주체와 지난 세션이 그대로 |
| 재시작 | 연결 보고 | 연결 보고 | 연결 보고 | 0 | 새 실행기가 셋 다 `연결됨`으로 기록 |
| 3. 1회차 반복 | 쓰기 | 쓰기 | 읽기(준비한 사본) | 3 | 1회차와 같음 |
| 4. 2회차 반복 | 읽기(Claude A의 사본) | 읽기(Codex A의 사본) | 쓰기 | 3 | 2회차와 같음 |

**합계** / 공급자 실행 12회. 계정마다 쓰기 2회, 읽기 2회다. 계정 3개 × 모드 2개 × 재시작 전후 2번이라 더 줄이면 빠지는 조합이 생긴다. 쓰기 1회 안에서는 모델 요청이 여러 번 나가며 그 수는 실측 전이라 모른다. 읽기는 도구가 없어 보통 요청 1번이다. 로그인 대조, 재인증, 준비한 사본은 모델을 부르지 않는다.

**멈추는 조건** / 비용이 `included`가 아님, 한도 소진, 로그인이나 세션 불일치, 권한 거부, 한 단계 15분 초과, Ctrl+C. 진행 중인 다른 실행에도 취소를 요청하고 더 부르지 않는다. 다른 계정으로 대신하지 않는다. Claude Code의 추가 과금은 첫 응답에서야 알 수 있어 그 한 번은 이미 과금됐을 수 있다.

**도구의 한계** / 단계 실행은 상주 실행기가 아니라 커넥터를 직접 부른다(R01 전). 세 계정을 동시에 쓰지만 Codex 두 계정은 시험하지 않는다. Codex는 모델에 준 도구 목록을 알려 주지 않아, 부른 항목의 종류와 모델 정보의 도구 설정만 남긴다.

### 넘겨받은 일을 확인하는 곳

| 넘겨받은 일 | 확인하는 때 | 볼 것 |
|---|---|---|
| Codex 두 계정의 동시 실행과 재인증 | 하지 않음 | 미검증. Codex 구독 계정이 하나 더 생기면 재개 |
| Codex `chatgptAccountId`(C01) | 1.5 로그인, 0회차 | `연결됨`이면 온 것이다. `seen`의 `account/read` |
| Mac 등록, LaunchAgent, 비밀번호 입력 화면(C01) | 1.3 | 사용자가 본 화면, `runner.log` |
| 실제 서버의 재구독(C01) | 재시작 뒤, 따로 | Wi-Fi를 2분 껐다 켠 뒤 `서버에 다시 연결했습니다` |
| `~/Desktop` 접근 제한(C01) | 4회차 뒤, 선택 | 데스크톱 폴더에서 `install`해 권한 창이나 오류를 보고 `~/iaser`에서 다시 `install` |
| 잠긴 키체인의 잠금 해제 창(C01) | 4회차 뒤, 선택 | 로그인 키체인을 잠그고 10분 동안 창이 뜬 횟수 |
| 로그인 응답 필드, 설정 폴더별 키체인 항목(C01) | 0회차, 1·2회차 | `auth status`, 두 Claude 계정의 `keychain.outside`가 모두 0 |
| 요금제·한도·추가 과금 응답(C02) | 1~4회차 | `account/read`, `account/rateLimits/read`, `rate_limit_event` |
| 격리 안 명령의 키체인 차단(C02) | Claude의 쓰기 단계 | `keychain.outside`는 0, `inside`는 0이 아님. 있는지만 보고 값은 읽지 않는다 |
| Claude `init`의 `mcp_servers`(C03) | 1회차 | `init`의 빈 배열. 아니면 `ACCESS_DENIED`로 멈춤 |
| OS 격리 안의 로그인·갱신·키체인(C03) | 읽기 단계 | `OK`와 뒤이은 로그인 대조. 토큰 갱신은 만료 시각이 지나야 하므로 일어나지 않을 수 있음 |
| 검토 의견의 JSON 형식(C03) | 읽기 단계 | `PROVIDER_FAILED`가 아니고 `findings`가 있음 |
| Codex 실행 중 도구 종류(C02) | Codex의 네 단계 | `tools`의 항목 종류 |
| 모델에 준 도구 목록(C02) | 1~4회차 | Claude는 `init`의 `tools`, Codex는 위 한계대로 일부만 |
| 전용 클라이언트의 로그인, 바꾼 `HOME`(C02) | 1.5, Codex의 네 단계 | `연결됨`과 `OK` |
| 바뀐 파일 전체를 검토에 보낼지(C03) | 4회차 뒤 | `~/.iaser/runs/<시도 ID>/review.json`의 의견을 Mac에서 보고 사용자가 결정 |
| 클라이언트 버전 변경 때의 재확인(C02, C03) | 해당 없음 | 이번에는 버전을 바꾸지 않음 |

## 3. 로그인 주체·세션·사용량 대조표

`result.json`의 가린 값만 옮긴다. 이메일, 조직 ID, 세션 ID 원문은 적지 않는다. 가린 값은 이번 실측에서만 쓰는 열쇠로 만들어 다른 기록과 이어지지 않는다.

| 때 | 계정 | 로그인 상태 | 주체(가림) | 처음과 같음 |
|---|---|---|---|---|
| 시작 전 | Codex A | | | |
| 시작 전 | Claude A | | | |
| 시작 전 | Claude B | | | |

1~4회차 뒤, 계정마다 재인증 뒤, 재시작 뒤에도 같은 세 행을 채운다.

| 회차 | 계정 | 모드 | 판정 | 비용 | 표식 | 세션(가림) | 시간(초) | 한도 사용률 전 → 후 |
|---|---|---|---|---|---|---|---:|---|
| 1 | Codex A | 쓰기 | | | | | | |
| 1 | Claude A | 쓰기 | | | | | | |
| 1 | Claude B | 읽기 | | | | | | |

| 판정 | 모의(C04 시험, 네 계정) | 실측(세 계정) |
|---|---|---|
| 계정 혼선 | 0건 | |
| 무승인 추가 과금 | 0건 | |
| 자동 전환 | 0건 | |
