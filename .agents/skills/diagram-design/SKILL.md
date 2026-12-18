---
name: diagram-design
description: 보고서용 SVG·HTML 다이어그램과 차트를 설계하거나 Mermaid, draw.io, Excalidraw, PlantUML 도식을 가져와 편집할 때 쓴다.
---

# Diagram Design

[원본](../../../.claude/skills/diagram-design/SKILL.md)의 스타일 선택, 유형별 템플릿과 검수 절차를 따른다. 스타일·참조·스크립트는 모두 `.claude/skills/diagram-design/` 아래에 있다. 프로젝트 스타일을 정할 때 원본 패키지의 기본값을 덮어쓰지 않는다.

저장소 루트에서 아래 두 검사에 실제 산출물 경로를 넘긴다. 자동 검사와 렌더링 확인 결과를 구분한다.

```sh
python3 -B .claude/skills/diagram-design/scripts/self_check.py "$file"
python3 -B .claude/skills/diagram-design/scripts/verify_geometry.py "$file"
```
