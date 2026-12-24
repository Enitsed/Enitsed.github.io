---
layout: post
title: "되돌렸던 기능을 고쳐서 다시 머지했는데 절반이 빠져 있다 — 머지 revert와 재머지"
date: 2026-12-25
tags: [git, devops, cicd, gitlab]
excerpt: "머지 커밋을 revert한 뒤 같은 브랜치를 고쳐서 다시 머지하면 수정분만 들어가고 원래 기능은 조용히 빠지는 이유. -m 1의 의미, 재현 스크립트, revert를 다시 revert하는 방법과 커밋을 새로 만드는 방법의 차이, 스쿼시 머지에서는 왜 안 생기는지, 재머지 전에 CI에서 잡아내는 스크립트까지."
---

배포 직후 문제가 보이면 가장 빠른 길은 머지를 되돌리는 것입니다. 웹 UI의 Revert 버튼 한 번이면 main이 머지 전 상태로 돌아갑니다.
문제는 그다음입니다. 기능 브랜치에서 버그를 고치고 다시 머지했는데, 리뷰 화면에는 수정 한 줄만 보이고 배포해보니 기능 자체가 없습니다.

충돌도 없었고 CI도 초록색이었습니다. git은 아무것도 잘못하지 않았습니다. 우리가 git에게 "이건 이미 들어갔다"고 알려준 셈이기 때문입니다.

## 재현부터

말로 설명하면 헷갈리니 실제로 만들어봅니다. 빈 디렉터리에서 그대로 돌아가는 스크립트입니다.

```bash
git init -q -b main demo && cd demo
printf 'base\n' > app.txt && git add . && git commit -qm "init"

# 기능 브랜치: 파일 두 개를 추가
git switch -qc feature
printf 'export const a = 1;\n' > a.ts && git add . && git commit -qm "A: a.ts 추가"
printf 'export const b = 2;\n' > b.ts && git add . && git commit -qm "B: b.ts 추가"

# main에도 다른 작업이 들어가 있고, 기능을 머지한다
git switch -q main
printf 'other\n' > other.txt && git add . && git commit -qm "other work"
git merge -q --no-ff feature -m "Merge feature"

# 배포했더니 문제가 있다 → 머지를 되돌린다
git revert -m 1 --no-edit HEAD

# 기능 브랜치에서 문제를 고친다
git switch -q feature
printf 'base\nuse-b=true\n' > app.txt && git commit -qam "fix: 설정 추가"

# 다시 머지
git switch -q main
git merge --no-ff feature -m "Merge feature again"
ls
```

마지막 `ls` 결과는 이렇습니다.

```text
app.txt
other.txt
```

`a.ts` 와 `b.ts` 가 없습니다. 머지는 충돌 없이 끝났고, 머지 커밋의 변경은 `app.txt` 한 줄뿐입니다.

```bash
git diff --stat HEAD~1 HEAD
#  app.txt | 1 +
#  1 file changed, 1 insertion(+)
```

## 왜 이렇게 되는가

### revert는 내용을 되돌리지, 이력을 지우지 않는다

`git revert` 는 지정한 커밋의 변경을 반대로 적용하는 **새 커밋**을 만듭니다. 원래 커밋은 이력에 그대로 남아 있습니다.
그래서 revert 이후에도 main의 조상에는 A와 B 커밋이 들어 있습니다.

```bash
git merge-base --is-ancestor feature~1 main && echo "B는 이미 main의 조상"
# B는 이미 main의 조상
```

### 머지는 "공통 조상 이후의 변경"만 본다

두 번째 머지에서 git은 main과 feature의 공통 조상(merge base)을 찾습니다. 첫 번째 머지로 B가 main에 들어갔으니, 공통 조상은 이제 **B**입니다.

git이 보는 그림은 이렇습니다.

- feature 쪽 변경: B 이후 → `fix` 커밋 하나
- main 쪽 변경: B 이후 → 머지 커밋, 그리고 A·B를 지우는 revert

양쪽 변경을 합치면 "A·B는 지워진 상태 + fix"가 됩니다. git 입장에서는 정확한 결과입니다.
**A와 B는 이미 한 번 머지됐고, 그 뒤에 main이 일부러 지웠다**는 게 이력이 말하는 사실이니까요.

`git log main..feature` 를 찍어보면 이게 그대로 보입니다. main에 없는 커밋으로 `fix` 하나만 나옵니다.
리뷰 화면이 수정분만 보여주는 것도 같은 계산 결과입니다.

> 수정 커밋이 기능 브랜치에서 추가한 파일을 건드리면 조용히 빠지는 대신 `CONFLICT (modify/delete)` 가 납니다. main에서는 지워졌고 feature에서는 고쳤으니까요.
> 재머지에서 이 충돌이 보이면 "왜 지워졌지?"를 먼저 의심해야 합니다. 습관처럼 feature 쪽을 고르면 그 파일만 살아나고 나머지는 여전히 빠집니다.

### `-m 1` 은 무엇을 고르는가

머지 커밋은 부모가 둘입니다. 어느 쪽을 기준으로 되돌릴지 정해줘야 해서, 머지를 revert할 때는 `-m` 이 필수입니다.

```bash
git cat-file -p <머지 커밋> | grep parent
# parent 0571d4f...   ← 1번: 머지할 때 서 있던 브랜치(main)
# parent 03f8f7d...   ← 2번: 머지해 들어온 브랜치(feature)
```

`-m 1` 은 "1번 부모를 본선으로 보고, 2번 쪽에서 들어온 변경을 없애라"는 뜻입니다. 기능을 되돌리는 경우는 거의 항상 이쪽입니다.
`-m 2` 를 주면 반대로 main 쪽 변경을 되돌리게 되니, 숫자를 헷갈리면 엉뚱한 작업이 사라집니다.

revert 커밋 메시지에도 이 정보가 남습니다.

```text
Revert "Merge feature"

This reverts commit c19cd05..., reversing
changes made to 0571d4f....
```

"reversing changes made to" 뒤의 해시가 본선으로 고른 부모입니다. 나중에 이 메시지를 파싱해 추적할 수 있다는 점이 아래에서 쓸모가 있습니다.

## 다시 넣는 방법

### 1) revert를 다시 revert한다

가장 직접적인 방법입니다. main에 있는 revert 커밋을 한 번 더 revert하면 A·B의 변경이 돌아옵니다. 그다음 수정을 머지합니다.

다만 main에서 바로 하면, 수정이 머지되기 전까지 main에 **고장 난 기능이 다시 들어간 상태**가 생깁니다.
그래서 main에서 새 브랜치를 따서 그 안에서 둘을 합친 뒤 한 번에 머지합니다.

```bash
git switch -c feature-reland main
git revert --no-edit <revert 커밋>   # A·B 복구
git merge --no-ff feature            # fix 합류
# 테스트 후 feature-reland를 main으로 MR
```

재현 저장소에서 돌려보면 `a.ts`, `b.ts`, 수정된 `app.txt` 가 모두 들어옵니다.

장점은 이력이 사실대로 남는다는 것입니다. "들어갔다 → 빠졌다 → 다시 들어왔다"가 커밋으로 보입니다.
단점은 `git blame` 이 A·B의 줄을 원래 커밋이 아니라 revert의 revert 커밋으로 가리킨다는 점입니다. 원래 작성 맥락을 보려면 한 번 더 따라가야 합니다.

### 2) 커밋을 새로 만든다

기능 브랜치의 커밋을 내용은 같고 해시만 다른 커밋으로 다시 쓰면, git은 그걸 처음 보는 변경으로 취급합니다.
`rebase` 에 `--no-ff`(`--force-rebase` 와 같은 옵션)를 주면 이미 그 자리에 있는 커밋도 건너뛰지 않고 새로 만듭니다.

```bash
# 첫 번째 머지 커밋의 두 부모로 원래 분기점을 찾는다
FORK=$(git merge-base "<머지 커밋>^1" "<머지 커밋>^2")

git switch feature
git rebase --no-ff "$FORK"
git log --oneline main..feature
# 2c0c8e4 fix: 설정 추가
# 004832c B: b.ts 추가
# 7f1d316 A: a.ts 추가
```

이제 `main..feature` 에 세 커밋이 모두 나오고, 머지하면 전부 들어갑니다.

이 방법은 기능 브랜치의 이력을 다시 쓰므로 원격에 강제 푸시가 필요합니다. 그 브랜치를 다른 사람도 쓰고 있다면 먼저 알려야 합니다.
그리고 이력상 A와 A'(새 해시)가 둘 다 main에 남습니다. 같은 변경이 두 번 보여서 나중에 읽는 사람이 헷갈릴 수 있습니다.

> 재현 스크립트처럼 커밋을 같은 초 안에 다시 만들면, 작성자·시각·부모·내용이 전부 같아서 **해시까지 같아지는** 경우가 있습니다. 그러면 새 커밋이 만들어지지 않은 것처럼 보입니다. 실제 작업에서는 거의 일어나지 않지만, 데모를 만들다 이걸 보면 놀라지 마세요.

### 3) 처음부터 이 상황을 만들지 않는다 — 앞으로 고치기

되돌림 자체를 피하는 방법도 있습니다. 머지를 revert하지 않고 main에서 바로 수정 커밋을 올리는 것(forward fix)입니다.
수정이 몇 분 안에 나올 만큼 작다면 이쪽이 이력도 단순하고 재머지 문제도 없습니다.

기능이 [피처 플래그](/blog/feature-flag-progressive-rollout/) 뒤에 있다면 더 좋습니다. 코드는 main에 둔 채 플래그만 끄면 되고, git 이력은 손대지 않습니다.

어느 쪽이 나은지는 상황에 따라 다릅니다.

| 방법 | 장애 시 복구 속도 | 이력 | 주의할 점 |
| --- | --- | --- | --- |
| 머지 revert → revert의 revert | 빠름 | 사실대로 남음 | 재머지 때 반드시 revert의 revert를 함께 |
| 머지 revert → 커밋 재작성 | 빠름 | 같은 변경이 두 번 | 강제 푸시, 브랜치 공유자 조율 |
| forward fix | 수정 작성 시간만큼 | 단순 | 수정이 오래 걸리면 장애도 길어짐 |
| 피처 플래그 끄기 | 가장 빠름 | 손대지 않음 | 플래그가 미리 있어야 함, 데이터 변경은 못 되돌림 |

장애 대응 중에는 복구 속도가 우선이니 revert가 맞는 선택인 경우가 많습니다. 다만 **revert를 누른 순간 재머지 절차도 같이 정해진다**는 걸 팀이 알고 있어야 합니다.

## 머지 방식에 따라 달라진다

이 문제는 기능 브랜치의 커밋이 main의 **조상으로 남는** 머지 방식에서만 생깁니다.

- **머지 커밋**(`--no-ff`): 위에서 본 그대로 생깁니다.
- **fast-forward**: 커밋이 main에 그대로 올라가므로 마찬가지입니다. 이 경우는 머지 커밋이 없어 커밋 범위를 revert하게 되고, 수정 없이 다시 머지하면 "Already up to date"가, 수정 커밋을 더하면 그것만 들어옵니다.
- **스쿼시 머지**: 기능 브랜치의 변경을 새 커밋 하나로 만들어 넣고, 원래 커밋은 main의 조상이 되지 않습니다.
- **리베이스 머지**: 커밋을 새 해시로 복사해 올리므로 역시 원래 커밋은 조상이 아닙니다.

스쿼시 머지에서 같은 시나리오를 돌려보면 결과가 다릅니다.

```bash
git switch -q main
git merge --squash feature && git commit -qm "feature (squash)"
git revert --no-edit HEAD

git switch -q feature
# ... 수정 커밋 ...
git switch -q main
git merge --squash feature && git commit -qm "feature again"
ls   # a.ts, b.ts, app.txt 모두 있음
```

공통 조상이 여전히 원래 분기점이라서, 기능 브랜치의 변경 전체가 다시 계산되어 들어갑니다.
GitHub나 GitLab에서 스쿼시 머지를 기본으로 쓰는 팀이라면 이 문제를 겪을 일이 적은 이유입니다.

대신 스쿼시 머지는 기능 브랜치 안의 개별 커밋을 main 이력에서 볼 수 없게 만들고, 같은 브랜치에서 계속 작업하다 다시 머지하면 이미 들어간 변경과 충돌이 나기 쉽습니다.
재머지 문제 하나 때문에 머지 방식을 바꿀 일은 아니지만, 머지 방식을 정할 때 같이 따져볼 항목입니다.

{% comment %} TODO: 팀에서 쓰는 머지 방식(머지 커밋/스쿼시)과, 장애 시 revert와 forward fix 중 어느 쪽을 기본으로 하는지 적어주세요 {% endcomment %}

## 재머지 전에 CI에서 잡기

이 문제가 무서운 건 **조용하다**는 점입니다. 충돌도 경고도 없이 리뷰를 통과합니다.
그래서 사람의 기억에 맡기지 말고, 머지 요청이 열렸을 때 검사하는 편이 낫습니다.

아이디어는 단순합니다. 대상 브랜치에서 머지 커밋을 되돌린 revert를 찾고, 되돌려진 머지의 2번 부모가 지금 머지하려는 브랜치의 조상이면 경고합니다.
그 revert가 이미 다시 revert됐다면 건너뜁니다.

```bash
#!/usr/bin/env bash
# 사용법: check-reverted-merge.sh <대상 브랜치> <머지할 브랜치>
set -euo pipefail
target=$1
branch=$2

git log "$target" --grep='^This reverts commit' --format='%H' | while read -r rev; do
  reverted=$(git log -1 --format=%B "$rev" \
    | sed -n 's/^This reverts commit \([0-9a-f]\{7,40\}\).*/\1/p' | head -1)
  [ -n "$reverted" ] || continue

  # 머지 커밋을 되돌린 경우만 본다 (두 번째 부모가 있어야 머지)
  p2=$(git rev-parse -q --verify "${reverted}^2") || continue

  # 그 되돌림이 이미 다시 되돌려졌다면 문제없다
  if git log "$target" --format='%H' --grep="^This reverts commit ${rev}" | grep -q .; then
    continue
  fi

  if git merge-base --is-ancestor "$p2" "$branch"; then
    echo "경고: '$branch' 에는 되돌려진 머지 ${reverted:0:8} 의 커밋이 들어 있습니다."
    echo "      되돌린 커밋: ${rev:0:8} — 다시 머지해도 그 변경은 돌아오지 않습니다."
  fi
done
```

재현 저장소에서 `check-reverted-merge.sh main feature` 를 돌리면 경고가 나오고, revert의 revert를 한 뒤에는 아무것도 출력하지 않습니다.

GitLab CI라면 머지 요청 파이프라인에서 돌리면 됩니다.

```yaml
check-reverted-merge:
  stage: test
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    GIT_DEPTH: 0   # 얕은 클론이면 조상 관계를 판단할 수 없다
  script:
    - git fetch origin "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
    - ./scripts/check-reverted-merge.sh "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" HEAD
```

이 스크립트에는 분명한 한계가 있습니다.

- revert 메시지의 `This reverts commit ...` 줄에 의존합니다. revert 커밋 메시지를 손으로 고쳐 그 줄을 지웠거나, revert 대신 손으로 되돌린 커밋은 찾지 못합니다.
- 대상 브랜치 전체 이력에서 revert를 찾으므로 저장소가 크면 느려질 수 있습니다. `--since` 로 기간을 제한하는 식으로 줄일 수 있습니다.
- 지금은 경고만 출력하고 성공으로 끝납니다. 파이프라인을 실패시키고 싶다면 경고를 출력할 때 플래그를 세우고 마지막에 `exit 1` 하도록 바꾸면 됩니다. 다만 위 구조처럼 파이프 뒤의 `while` 은 서브셸에서 돌기 때문에, 루프 안에서 바꾼 변수는 루프 밖에서 보이지 않는다는 점에 주의하세요.

> 얕은 클론(shallow clone)에서는 `git merge-base --is-ancestor` 가 조상을 찾지 못해 잘못된 답을 낼 수 있습니다. CI 러너의 기본 클론 깊이를 꼭 확인하세요. GitLab은 `GIT_DEPTH`, GitHub Actions의 `actions/checkout` 은 `fetch-depth` 로 조정합니다.

## 정리

- `git revert` 는 변경을 반대로 적용하는 새 커밋일 뿐이고, 되돌린 커밋은 여전히 이력에 있다.
- 그래서 되돌린 머지의 브랜치를 다시 머지하면 git은 공통 조상 이후의 변경, 즉 수정분만 가져온다. 충돌도 경고도 없다.
- 다시 넣으려면 revert를 다시 revert해서 함께 머지하거나, 기능 브랜치의 커밋을 새 해시로 다시 만든다.
- 스쿼시·리베이스 머지에서는 원래 커밋이 main의 조상이 되지 않아 이 문제가 거의 생기지 않는다.
- revert를 누르는 순간 재머지 절차도 정해진다. 사람의 기억 대신 머지 요청 파이프라인에서 검사한다.
