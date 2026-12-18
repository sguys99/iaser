---
name: archify
description: 저장소 코드와 실행 흐름을 추적해 탐색 가능한 HTML 구조도·시퀀스·ERD를 만들거나 모듈 의존성을 분석할 때 쓴다. 변경 전후 비교는 archify-pr로 다룬다.
---

# Archify

[원본](../../../.claude/skills/archify/SKILL.md)에서 요청에 맞는 유형과 검증 절차를 따른다. 참조 파일은 원본 폴더 기준으로 찾는다. 입력과 출력은 작업 디렉터리 기준이다.

- 저장소 루트에서 `ARCHIFY_UPDATE_CHECK_DISABLED=1 node .claude/skills/archify/bin/archify.mjs` 뒤에 원본의 하위 명령을 붙인다. 검증 명령은 `validate <유형> <입력.json> --json` 순서다. 다른 디렉터리에서 실행하면 CLI 경로만 절대 경로로 바꾼다.
- iaser의 계획과 실제 구현을 구분한다. 코드 근거가 없는 연결은 계획으로 표시한다.
- 요청한 산출물과 검증 결과만 전달한다. 브라우저 검사가 빠졌으면 미검증으로 남긴다.
