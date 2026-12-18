---
name: pixelcore
description: 픽셀 아트와 픽셀 UI를 만들거나 작은 심볼의 픽셀 정렬을 검토할 때 쓴다.
---

# Pixelcore

[원본](../../../.claude/skills/pixelcore/SKILL.md)의 `${CLAUDE_SKILL_DIR}`과 `$S`는 원본 폴더를 뜻한다. 저장소 루트에서 실행할 때마다 경로를 지정한다.

```sh
S="$PWD/.claude/skills/pixelcore"
node "$S/scripts/ref.mjs" --route ui
```

요청한 작업 종류에 맞춰 `ui`를 바꾼다. 기존 CLI 심볼 검수만 요청받으면 원본의 UI 관련 기준과 K01의 실제 터미널 출력으로 정렬을 확인한다. 새 장면 제작용 프로젝트나 서버를 띄울 필요가 없다. 그래픽 도구를 실행하지 못하면 실제로 확인한 범위만 보고한다.
