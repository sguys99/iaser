# design/

시안과 디자인 기준 자료. 제품 코드가 아니다. 기준 문서는 저장소 루트의 `DESIGN.md`다.

| 폴더 | 내용 |
|---|---|
| `reference/` | 사용자가 고른 사이트와 앱 화면을 잰 참고 자료, 이전 Apple 분석 |
| `system/` | `tokens.css`(색·글꼴·크기 토큰), `ui.css`(시안용 공통 기반), `specimen.html`(토큰 견본) |
| `assets/logo/` | 확정 로고(이음 타일, 2026-12-19)와 내보내기 파일. 반려한 안은 기록으로만 둔다 |
| `fixtures/` | 모든 시안이 함께 쓰는 예시 자료(`scenario.md`, `scenario.js`) |
| `tools/` | 렌더링 검사 `shoot.cjs`, CLI 미리보기 열 폭 검사 `check-cols.py` |
| `options/` | D02 범위별 A·B·C 시안. `index.html`로 나란히 비교, 공통 규칙은 `options/README.md` |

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

CLI 미리보기(`options/S08`)는 열 폭도 검사한다. 한글·전각은 2칸, 모호 폭 문자는 1칸과 2칸 두 가지로 센다.

```sh
python3 design/tools/check-cols.py design/options/S08/A.html design/options/S08/B.html design/options/S08/C.html
```

‘N열 초과(A=1): 0’, ‘모호 폭 문자 뒤에 열 정렬이 오는 줄: 0’, ‘기계 판독 출력의 장식·ANSI: 0’이어야 한다.
