# D02 시안 비교

`index.html`을 브라우저로 열면 범위(S01~S08)마다 A·B·C 세 안이 나란히 보인다. 각 열은 실제 폭 화면을 줄여 보이고, 열 제목의 링크로 원래 크기를 연다. 비교 근거와 동작 수는 범위별 `Sxx/README.md`에 있다.

- A 대화 중심, B 분할 검토, C 단계 중심
- 예시 자료: `../fixtures/scenario.md`(v0.2, 맨 아래 ‘하루 시간선’이 기준)
- 로고: `../system/logo.js` 한 곳에서 바뀐다

## 범위 공통 규칙

2026-12-21 D03에서 `DESIGN.md`로 옮겼다: 1~3은 ‘공통 동작 규칙’, 4·6·8은 ‘계정·실행 위치·모드 표기’, 5는 ‘상태 표기’, 7은 ‘접근성’.

## 범위 README 쓰는 법

- D02 기준 동작 수 세 가지(변경 파일 찾기, 검토 계정 확인, 대기 취소)를 적는다. 해당 없으면 ‘해당 없음’이라고 적는다.
- ‘예시 자료 밖 값’ 절을 둔다.
- 검증 결과에 눈으로 확인한 상태와 폭을 따로 적는다. `shoot.cjs`는 `[data-scroll]` 안과 겹침을 보지 못한다.

## 원본과 검사 도구

- 각 범위의 `A.html`·`B.html`·`C.html`이 원본이다. 작업 중 쓴 생성기와 캡처는 그 세션의 임시 폴더(README에 적힌 `scratchpad/...`)에만 있었고 저장소에 없다. 생성기로 다시 만들지 않고 HTML을 직접 고친다.
- 다시 돌릴 수 있는 검사는 `design/tools/`에 둔다. 모두 저장소 루트에서 실행하고, 브라우저 검사는 `NODE_PATH`로 playwright-core를 찾고 설치된 Chrome(`channel: 'chrome'`)을 쓴다. 모두 위반이 있어도 종료 코드 0이라 출력으로 판정한다. 범위 README의 `behave.cjs`·`check.mjs`·`noanchor.cjs`·`segcheck`는 각각 `s04-behave.cjs`·`s04-check.mjs`·`s04-noanchor.cjs`·`seg-overflow.cjs`의 작업 당시 이름이다.
  - `shoot.cjs`: 폭별 전체 캡처, 가로 넘침·잘림
  - `check-cols.py`: S08 터미널 열 폭
  - `seg-overflow.cjs`: 분할 단추 `.seg` 칸 넘침
  - `s03-bottom.cjs`: S03 바닥 연결 사슬 넘침(`. 600 1300 4 [light]`)
  - `s04-check.mjs`: S04 승인 판 행·단추 순서, 중복 id, aria 참조
  - `s04-behave.cjs`: S04 B 한쪽 보기 전환, 의견 자리(1101~1300), 입력 상자, 알림 위치(`[dark|light]`)
  - `s04-noanchor.cjs`: 앵커 미지원 브라우저에서 S04 B 알림 겹침(`[dark|light]`)
