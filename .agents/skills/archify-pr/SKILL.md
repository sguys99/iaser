---
name: archify-pr
description: Git 변경분, 브랜치, PR 또는 MR의 영향을 시각화해 달라는 요청에서 변경 전후의 구조와 동작을 비교한다.
---

# Archify PR

[원본](../../../.claude/skills/archify-pr/SKILL.md)의 변경 분석과 도식화 절차를 따른다. 참조 파일은 원본 폴더에서 찾는다.

저장소 루트에서 다음 명령에 원본의 인자를 붙인다. 동봉된 코어를 지정해 전역 설치와 섞이지 않게 한다.

```sh
ARCHIFY_UPDATE_CHECK_DISABLED=1 ARCHIFY_BIN="$PWD/.claude/skills/archify/bin/archify.mjs" node .claude/skills/archify-pr/bin/archify-pr.mjs
```

`pr validate` 전에 매니페스트의 `baseRef`와 `headRef`가 비교하려는 저장소에서 실제 커밋으로 해석되는지 확인한다. 예제의 `feat/ledger`는 예시 브랜치다.

로컬 비교본 작성과 게시를 분리한다. PR 본문 변경, 댓글, 첨부 업로드는 계정·대상·내용별 게시 승인을 확인한 뒤에만 실행한다.
