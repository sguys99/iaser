---
name: humanize-scan
description: 한글 글의 기계적인 표현을 여섯 가지 신호로 빠르게 점검하고 수정 예시를 보여 달라는 요청에 쓴다.
---

# 한글 문장 빠른 점검

[원본](../../../.claude/skills/humanize-scan/SKILL.md)의 여섯 신호와 계산법, 보존 규칙, 출력 기준을 따른다. `$ARGUMENTS`는 사용자가 준 본문이나 파일 경로다. 원본의 근거 자료는 `.claude/skills/humanize-korean/references/empirical-validation.md`에 있다.

파일을 쓰거나 별도 에이전트를 호출하지 않는다. 결과는 문체에 관한 관찰로 한정한다. 사용자가 전체 윤문을 원하면 저장소 버전은 `$iaser-skill humanize`로 이어갈 수 있다.
