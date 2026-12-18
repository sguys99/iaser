# design/

시안과 디자인 기준 자료. 제품 코드가 아니다. 기준 문서는 저장소 루트의 `DESIGN.md`(초안 v0.1)다.

| 폴더 | 내용 |
|---|---|
| `reference/` | 사용자가 고른 사이트와 앱 화면을 잰 참고 자료, 이전 Apple 분석 |
| `system/` | `tokens.css`(색·글꼴·크기 토큰), `ui.css`(시안용 공통 기반), `specimen.html`(토큰 견본) |
| `assets/logo/` | A3 로고 재구성본. 사용자 확인 전 확정 자산 아님 |
| `fixtures/` | 모든 시안이 함께 쓰는 예시 자료(`scenario.md`, `scenario.js`) |
| `tools/` | 렌더링 검사 도구 `shoot.cjs` |
| `options/` | D02에서 만들 범위별 A·B·C 시안(아직 없음) |

## 시안 만들기

1. HTML에서 `system/tokens.css`, `system/ui.css`를 차례로 불러오고 `<html lang="ko">`를 둔다.
2. 자료는 `fixtures/scenario.js`의 `window.IASER_SCENARIO`만 쓴다. 숫자와 문구를 새로 지어내지 않는다.
3. 색과 글꼴은 토큰 변수로만 쓴다. 의도한 가로 스크롤 영역에는 `data-scroll`을 붙인다.

## 렌더링 검사

playwright-core를 저장소에 설치하지 않고 `NODE_PATH`로 찾는다. 캡처는 저장소 밖에 둔다.

```sh
NODE_PATH=<playwright-core가 있는 node_modules> node design/tools/shoot.cjs design/system/specimen.html --widths 1440,390 --out <저장소 밖 폴더>
NODE_PATH=<같은 경로> node design/tools/shoot.cjs design/system/specimen.html --widths 1440,390 --out <저장소 밖 폴더> --dark
```

폭마다 ‘문제 없음’이 나와야 한다. 페이지 가로 넘침, 화면 밖으로 나간 요소, 말줄임 없이 잘린 글자를 보고한다(`data-scroll` 안은 제외).
