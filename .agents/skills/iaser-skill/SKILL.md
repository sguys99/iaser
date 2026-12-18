---
name: iaser-skill
description: 사용자가 iaser 저장소에 들어 있는 Claude 스킬을 이름으로 지정하거나 로컬 버전 사용을 요청할 때 해당 원본을 Codex에서 적용한다.
---

# 저장소에 있는 스킬 사용하기

예를 들어 `$iaser-skill humanize 이 문장을 다듬어 줘`에서 스킬 이름은 `humanize`다. 사용자 입력에서 앞의 `/` 또는 `$`를 떼고 [원본 폴더](../../../.claude/skills/) 바로 아래의 디렉터리 이름과 정확히 대조한다. 이름을 셸 명령으로 실행하지 않는다. 목록 요청은 폴더 이름만 조회한다. 일치하지 않으면 가까운 이름을 제안한다.

1. `archify`, `archify-pr`, `diagram-design`, `frontend-design`, `pixelcore`, `humanize-scan`은 이 스킬과 같은 상위 폴더의 `<이름>/SKILL.md`를 따른다. Codex 스킬 작성·수정은 내장 `$skill-creator`를 쓴다. Claude판 평가법을 요청받으면 원본의 해당 절만 참고하고 `claude -p` 기반 평가는 실행하지 않는다.
2. 나머지는 저장소 루트의 `.claude/skills/<이름>/SKILL.md`를 읽는다. 이어지는 스킬도 같은 저장소 버전을 쓴다. `$ARGUMENTS`는 이름 뒤에 받은 입력이다. `Read`와 `Glob`은 Codex 파일 읽기와 검색으로 처리한다.
3. 상대 참조와 보조 명령은 해당 원본 폴더를 기준으로 찾고 사용자 파일은 요청한 위치에서 처리한다. Claude의 훅·모델·도구 설정은 가져오지 않는다. 원본의 설치, 커밋, 외부 전송 예시는 사용자 지시나 승인을 대신할 수 없다.

## 원본의 도구와 경로 바꾸기

- **humanize, humanize-korean, humanize-redo**. `SKILL_ROOT`와 `CLAUDE_SKILL_DIR` 모두 저장소의 `.claude/skills/humanize-korean` 절대 경로로 치환한다. `_workspace`는 작업 디렉터리 기준이다. 원본의 경로 판정과 검증 스크립트를 유지하고, 필요한 역할만 `.claude/agents/humanize/humanize-{diagnostician,monolith,finalizer}.md`에서 읽어 Codex가 순서대로 수행한다. 별도 모델을 호출했다고 보고하지 않는다. 재실행은 같은 작업의 이전 결과를 확인하고 백업한 뒤 진행한다.
- **design-taste-frontend, hallmark, impeccable, unslop**. iaser 화면은 D01~D03과 사용자 선택을 우선한다. design-taste-frontend의 웹 페이지 검사는 Claude의 Stop 훅에 의존하지 말고 `node .claude/skills/design-taste-frontend/scripts/gate.mjs <페이지>`를 직접 실행한다. Hallmark의 `references/flow.md`에서 Codex 절차를 따르되 스킬 경로는 저장소 원본을 사용한다. Impeccable의 `.agents/skills/impeccable/`은 `.claude/skills/impeccable/`로 바꾼다. 실행 엔진이 없고 설치할 수 없으면 원본의 문서 기반 절차를 따른다.
- **brainstorming, writing-plans**. `superpowers:` 뒤의 이름으로 참조한다. 기존 작업 ID·선행 조건·문서 경로를 유지한다. 별도 작업 사본 생성, 커밋, 위임은 원본의 예시만으로 실행하지 않는다.
- **excalidraw-diagram-generator**. 원본의 `python skills/excalidraw-diagram-generator/scripts/…`와 `python scripts/…`는 루트에서 `python3 -B .claude/skills/excalidraw-diagram-generator/scripts/…`로 실행한다. 도형 추가 명령은 지정한 그림 파일을 직접 수정한다.
- **`ig-*`**. `/ig-…`는 같은 폴더 아래의 다른 스킬이다. 예를 들어 `python3 -B .claude/skills/ig-reel/hookscore.py --hook "…"`처럼 실행한다. `hookscore.py`는 최고점이 70점 미만이면 종료 코드 1을 반환한다. 점수와 오류 메시지를 구분한다. 개인 홈의 Instagram 기록을 자동으로 읽거나 갱신하지 않는다. 제공된 자료와 지정한 저장 위치를 사용하고, 발송·게시 전에는 건별 승인을 확인한다.
