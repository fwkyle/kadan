# Autopilot 중 자동 머지 정책: 카단 설정과 온톨로지 폴더

## Why

저장소마다 "배포 브랜치가 무엇이고, Autopilot 중 자동 머지를 해도 되는가"를 카단이 알아야 켜진 모든 단계(Cruise 포함)의 머지 관문이 판정할 수 있다. 이 값의 원본은 카단 자체 설정이다. 그래서 카단을 내려받아 쓰는 누구나 같은 방식으로 쓴다. 저장소·계정·기기 같은 사실을 마크다운 문서로 적어 두는 사람은 그 문서를 카단의 고정 폴더 `$KADAN_HOME/ontology/`에 두면 빈 칸을 채운다(선택). 폴더 이름이 "카드"가 아니라 "온톨로지"인 이유는 나중에 다른 종류(account·device·rule) 문서도 이 폴더에서 읽게 하려는 것이다. 지금 판정에 쓰는 것은 `type: project`뿐이다.

## 카단 설정(원본)

저장소(GitHub `소유자/이름`, 소문자, 끝 `.git`·`/` 제거)마다 칸 네 개를 `$KADAN_HOME/autopilot-repo-policy.json`에 둔다. 칸은 따로 둘 수 있다.

| 칸 | 값 | 뜻 |
|---|---|---|
| `deployBranch` | 브랜치 이름 또는 `없음` | 이 브랜치로 가는 PR은 Autopilot 중 자동 머지 안 함. `없음`은 어떤 브랜치도 아니다 |
| `nightMerge` | `허용` · `금지` | `금지`면 이 저장소는 Autopilot 중 자동 머지 안 함. 비어 있으면 허용으로 본다 |
| `requiredChecks` | 검사 이름 목록(1~50개, 이름마다 1~200자) | 브랜치 보호를 켤 수 없는 저장소의 필수 검사 이름([등록 검사](#등록-검사-브랜치-보호를-켤-수-없는-저장소)). 카단 설정에만 두고 온톨로지 문서에서는 읽지 않는다. 자동 머지 허용·보류 판정에는 쓰지 않는다 |
| `mergeGate` | `strict` · `relaxed` | 필수 검사도 등록 검사도 없는 저장소를 머지 관문이 어떻게 볼지([관문 기준](#관문-기준-엄격완화)). 비어 있으면 `relaxed`다. 카단 설정에만 두고 온톨로지 문서에서는 읽지 않는다 |

```
kadan autopilot repo <소유자/이름> --deploy-branch <브랜치|없음> --auto-merge 허용|금지    # 둘 중 하나만 줘도 된다(옛 이름 --night-merge도 받음, 둘을 함께 주면 거절)
kadan autopilot repo <소유자/이름> --required-checks <검사 이름> [--required-checks <검사 이름>]…   # 등록 검사(이름마다 반복, 준 목록으로 통째로 바꿈)
kadan autopilot repo <소유자/이름> --merge-gate strict|relaxed                            # 관문 기준
kadan autopilot repo <소유자/이름> --clear deployBranch|nightMerge|requiredChecks|mergeGate   # 칸 하나 지우기
kadan autopilot repo list | show <소유자/이름>                                            # 읽기
```

## 온톨로지 폴더(선택, 폴더가 없으면 빈 것)

`$KADAN_HOME/ontology/`를 명령·요청 한 번에 한 번씩 훑는다. 없으면 빈 것으로 보고 오류로 치지 않는다. 자기 노트의 문서 폴더가 따로 있으면 링크로 연결한다.

```
ln -s ~/notes/projects "$KADAN_HOME/ontology/notes"   # 폴더 링크. 파일 링크도 된다
```

훑는 규칙:

- 하위 폴더와 링크(폴더·파일, 폴더 밖을 가리키는 것 포함)를 따라가며 `.md` 파일을 모은다. `.git`·`node_modules` 폴더는 건너뛴다.
- 같은 실제 폴더에는 두 번 들어가지 않고 같은 실제 파일은 한 번만 읽는다(순환 링크 방지).
- 상한은 깊이 8, 폴더 2,000개, 파일 5,000개다. 넘으면 읽기를 멈추고 "온톨로지 폴더 상한 초과"를 읽지 못함 1건으로 친다.
- 깨진 링크와 권한 오류도 읽지 못함이다.
- 문서는 `ontology/` 기준 상대 경로로만 보인다(절대 경로는 출력·API에 나오지 않는다).

문서 앞머리(`---` 사이)만 읽는다.

- `type: project`인 문서만 판정에 쓴다. 다른 type(account·device·rule…) 문서와 앞머리가 없는 일반 문서(README 등)는 읽고 무시한다.
- type 값은 소문자 낱말 하나이고, 따옴표는 짝이 맞을 때만 벗긴다(`project`·`"project"`). 닫지 않은 따옴표·대문자·공백이 낀 값은 읽지 못함이다. `$KADAN_HOME/ontology` 자체가 깨진 링크이거나 폴더가 아닌 것을 가리켜도 읽지 못함이다(아예 없을 때만 빈 상태).
- 앞머리는 있는데 `type` 칸이 없거나 형식이 틀리면(`type`이 두 번 나옴·`Project`·`project # 메모` 등) 읽지 못함이다. project 문서일 수 있기 때문이다. 닫는 `---`가 없는 앞머리도 읽지 못함이다.
- project 문서에서 읽는 칸은 넷이고 정확히 `키: 값` 형식이어야 한다. 형식이 틀리거나 같은 칸이 두 번 나오면 그 문서는 못 읽은 것이다.

```
---
type: project
remote: github.com/소유자/이름 (또는 https://github.com/소유자/이름[.git], ssh://git@github.com/소유자/이름.git, git@github.com:소유자/이름.git, 맨 소유자/이름. 첫 낱말만 읽는다. `없음`이면 연결 없음)
deploy_branch: main (낱말 하나, 뒤에는 괄호 설명만. 또는 {소유자/이름: 브랜치, …} 짝 목록)
night_merge: 금지 (허용 | 금지. 칸이 없으면 허용)
deploy: 자동 (자동 | 수동 | 없음. 첫 낱말만 읽는다. 칸이 없으면 허용. deploy_branch가 비어 있을 때만 쓰인다)
---
```

`remote:`에 `없음`이 아닌 값이 있는데 위 꼴로 읽히지 않으면(예: `https://gitlab.com/…`, `ssh://example.com/…`) 그 문서가 어느 저장소 것인지 모르므로 **읽지 못한 문서**로 센다: 거기에 `night_merge: 금지` 같은 값이 있어도 알 수 없으니, 카단 설정에 두 칸 값이 없는 모든 저장소는 `setup-needed`로 보류한다(detail에 못 읽은 문서의 `ontology/` 기준 상대 경로 최대 3개). 설정에 값이 있는 칸은 그대로 설정으로 판정한다.

설명은 괄호로 적는다. `#` 주석은 지원하지 않는다(`main # 설명`은 읽지 못한 것으로 본다).

문서 찾기: 먼저 `deploy_branch` 짝 목록에 그 저장소 키가 있는 문서, 없으면 `remote`가 그 키인 문서. 하나만 맞아야 한다(둘 이상이면 못 읽은 것).

`deploy_branch`가 짝 목록으로 **정상** 읽힌 문서(우산 문서)는 짝 목록 키가 먼저 저장소를 정하므로, `remote`가 자유 글이어도 못 읽은 문서로 세지 않는다. `remote`가 위 꼴의 정상 주소면 그 값도 계속 쓴다: 짝 목록에 키가 없는 저장소를 찾을 때 `remote`가 그 키인 문서로 잡히고, 그 문서의 `night_merge`도 적용된다. 이때 `deploy_branch`는 목록에 그 저장소가 없어 못 읽은 칸이다(카단 설정에 `deployBranch`가 없으면 `setup-needed`). 짝 목록이 깨졌거나 짝 목록이 아닌 문서의 `remote`가 위 꼴이 아니면 위 규칙대로 못 읽은 문서다.

## 합치기와 판정

칸마다 카단 설정 값이 있으면 그 값, 없으면 온톨로지 문서의 값, 둘 다 없으면 비어 있다. 판정(위에서부터 처음 맞는 것):

0. 읽지 못한 문서가 하나라도 있으면, 두 칸을 카단 설정으로 다 정하지 않은 저장소는 설정 필요(`setup-needed`)
1. 문서 쪽이 못 읽히는데 그 칸을 카단 설정이 채우지 않았으면 → 보류(`setup-needed`)
2. `nightMerge`가 `금지` → 보류(`night-merge-forbidden`)
3. `deployBranch`가 적혀 있고 대상 브랜치 == `deployBranch` → 보류(`deploy-branch`). `없음`이면 막을 브랜치가 없다(명시값 우선: 문서 `deploy: 자동`이어도 허용). `deployBranch`가 비어 있으면(설정·문서 모두 값 없음) 기본 허용이지만, 문서 `deploy:` 첫 낱말이 `자동`이면 기본 브랜치 `main`으로 가는 PR만 보류(`deploy-unset`, 자동 배포·배포 브랜치 미설정)한다. `deploy:`가 `수동`·`없음`이거나 칸·문서가 없으면 허용, 첫 낱말이 `자동|수동|없음`이 아니면 `setup-needed`다. 막을 브랜치가 있는데 대상 브랜치를 모르면 `setup-needed`
4. 그 밖 → Autopilot 중 자동 머지(`allowed`)

`kadan autopilot on [--level autopilot] --allow <소유자/이름> --quote "<kyle 원문>"`은 이번 켜짐 동안에 한해 2번(`night-merge-forbidden`)과 3번(`deploy-branch`·`deploy-unset`) 보류만 푼다. 0·1번(`setup-needed`)은 풀지 않는다. 정책 파일 자체는 바뀌지 않는다.

관문 입력 예시(필수 검사가 있는 저장소. 필수 검사 목록이 비면 `checkRuns`까지 넣는 [아래 예시](#등록-검사-브랜치-보호를-켤-수-없는-저장소)를 쓴다. 네 칸을 `jq`로 합쳐 stdin으로 넘긴다; 파일 목록은 이름을 바꾼 옛 경로까지 받으려고 REST를 쓴다):
`jq -n --argjson pr "$(gh pr view N --json url,number,state,isDraft,mergeable,mergeStateStatus,headRefOid,baseRefName,changedFiles)" --argjson files "$(gh api --paginate --slurp repos/<소유자>/<이름>/pulls/N/files)" --argjson requiredChecks "$(gh pr checks N --required --json name,state,bucket)" --argjson repo "$(gh repo view <소유자/이름> --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed)" '{pr:$pr,files:$files,requiredChecks:$requiredChecks,repo:$repo}' | kadan merge-gate <업무>`

## 관문 기준 (엄격·완화)

필수 검사도 등록 검사도 없는 저장소의 PR이 모두 거절되어 결정 요청에 쌓이는 일을 줄이려고, 엄격하게 볼 저장소만 지정한다(2026-12-23 kyle). 지정하지 않은 저장소는 완화(`relaxed`)다.

```
kadan autopilot repo <소유자/이름> --merge-gate strict     # 엄격: 필수·등록 검사가 없으면 거절
kadan autopilot repo <소유자/이름> --merge-gate relaxed    # 완화: 보이는 검사만 확인(비워 둔 것과 같다)
kadan autopilot repo <소유자/이름> --clear mergeGate
```

- **엄격(`strict`)**: 필수 검사와 등록 검사가 모두 없으면 "필수 검사 없음"으로 거절한다.
- **완화(`relaxed`)**: 필수 검사와 등록 검사가 모두 없으면 PR head의 `checkRuns`를 본다. 실패하거나 진행 중인 검사가 하나라도 있으면 거절한다. 실행된 검사가 없으면(0건이거나 모두 `skipped`·`neutral`) 검사 없이 통과하고, 관문 기록에 `관문 통과(검사 없이 통과)`와 `no-checks`를 남긴다.
- 필수 검사나 등록 검사가 있는 저장소는 두 기준의 판정이 같다.
- 완화여도 나머지 조건은 그대로다: PR 상태, 같은 커밋의 검수 pass, 열린 업무, 저장소 일치, 파일 개수, 금지 경로, 머지 방식, 저장소 정책 보류(`night-merge-forbidden`·`deploy-branch`·`deploy-unset`·`setup-needed`).
- 정책 파일이 손상됐거나(깨진 심볼릭 링크처럼 있는데 읽지 못하는 경우 포함) 값이 `strict`·`relaxed`가 아니거나 PR 주소에서 저장소를 읽지 못하면 엄격으로 본다.
- 역할 세션은 **Autopilot이 꺼져 있어도** `--quote "<kyle 원문>"`이 있어야 바꾸거나 지울 수 있다. 사람 셸은 원문 없이 쓴다.

## 등록 검사 (브랜치 보호를 켤 수 없는 저장소)

GitHub 무료 요금제의 비공개 저장소는 브랜치 보호를 켤 수 없어 필수 검사 목록이 늘 빈다. 특정 검사가 반드시 통과해야 하는 저장소는 어떤 검사가 통과해야 하는지 이름을 카단에 등록해 두면 관문이 그 이름으로 대신 판정한다(2026-12-21 kyle 승인).

```
kadan autopilot repo <소유자/이름> --required-checks test --required-checks "build (ubuntu, 22)"
kadan autopilot repo <소유자/이름> --clear requiredChecks
```

- 이름은 GitHub 검사 화면에 보이는 이름과 글자 그대로 같아야 한다. 쉼표로 나누지 않고 이름마다 `--required-checks`를 반복한다(매트릭스 이름에 쉼표가 들어간다). `--required-checks=값`처럼 등호로 붙인 꼴은 어느 옵션이든, 모르는 옵션과 함께 종료 코드 2로 거절한다.
- 역할 세션은 **Autopilot이 꺼져 있어도** `--quote "<kyle 원문>"`이 있어야 등록하거나 지울 수 있고, 원장 `autopilot-repo-policy` 사건에 원문과 쓴 역할이 남는다. 사람 셸은 원문 없이 쓴다.
- 빈 목록은 저장하지 않는다. 등록을 지우면 [관문 기준](#관문-기준-엄격완화)을 따른다: 완화 저장소는 검사가 없어도 통과할 수 있고, 엄격 저장소는 거절한다.

**기본 검사 이름은 `test`다.** 검사 이름을 따로 정하지 않은 저장소는 이 이름으로 등록한다.

1. 대상 저장소 PR의 head 커밋에 `test`라는 Check Run이 실제로 있는지 먼저 본다. 관문과 같은 `check-runs` 목록을 본다(첫 줄의 값 둘만 바꿔 붙여 쓴다). `gh pr checks`는 옛 커밋 상태(Commit Status)도 같은 이름으로 보여 줘 관문 판정과 어긋날 수 있으니 이 확인에 쓰지 않는다. 조회가 실패하면(권한·네트워크 오류) 검사가 없다고 보지 말고 다시 확인한다. 있으면 3으로 간다.

   ```bash
   repo="소유자/이름"; n="PR 번호"
   if head="$(gh pr view "$n" -R "$repo" --json headRefOid --jq .headRefOid)" &&
      names="$(gh api --paginate "repos/$repo/commits/$head/check-runs" --jq '.check_runs[].name')"; then
     grep -qx test <<<"$names" && echo "test 있음: 3으로" || echo "test 없음: 2로"
   else
     echo "조회 실패(권한·네트워크): 없음으로 보지 말고 다시 확인"
   fi
   ```

2. `test`가 없으면 [`docs/templates/private-repo-ci.yml`](templates/private-repo-ci.yml)로 검사를 만든다. 기본은 Node(`npm ci` + `npm test`)이고, 다른 언어는 틀 주석대로 언어 설정·설치·시험 실행 줄만 바꾸며 작업 이름 `test`는 그대로 둔다(matrix를 붙이면 이름이 바뀌어 어긋난다).
   - 대상 저장소에 `.github/workflows/ci.yml`이 없을 때만 그 경로로 그대로 복사해 PR로 넣는다.
   - 그 파일이 이미 있으면(이름이 다른 기존 CI) 덮어쓰지 않는다. 사용자 결정에 따라 기존 파일에 `test` 작업(이름 `test`, matrix 없음)을 더하거나, 틀을 다른 이름의 새 파일로 넣는다.
   - `.github/workflows/**`를 바꾸는 PR은 관문의 금지 경로라 거절된다. 거절 이유가 그것뿐이고 [확인 다섯](autopilot-levels.md#거절-이유가-금지-경로뿐일-때)이 맞으면 kyle 상시 위임에 따라 슈퍼감독이 직접 머지한다. 엄격 저장소에서 검사를 등록하기 전이라 `필수 검사 없음`이 함께 나오는 등 감독이 풀 수 없는 다른 거절이 섞이면 결정 요청으로 올린다. 머지 뒤 다음 PR에서 1의 확인을 다시 한다.
3. 등록한다: `kadan autopilot repo <소유자/이름> --required-checks test` (역할 세션은 `--quote "<kyle 원문>"`을 붙인다).

관문의 판정:

| 필수 검사(`requiredChecks`) | 등록 검사 | 관문 기준 | 판정 |
|---|---|---|---|
| 있음 | 무관 | 무관 | 필수 검사만 본다 |
| 비어 있음 | 있음 | 무관 | `checkRuns`에서 등록한 이름이 모두 `completed`·`success`일 때만 통과. 같은 이름이 여럿이면 모두 성공해야 한다. 누락·진행 중·`failure`·`skipped`·`neutral`은 거절 |
| 비어 있음 | 없음 | 엄격 | "필수 검사 없음"으로 거절 |
| 비어 있음 | 없음 | 완화(기본) | `checkRuns`에 실패·진행 중인 검사가 하나라도 있으면 거절. 모두 `success`·`skipped`·`neutral`이고 `success`가 있으면 통과. 0건이거나 `skipped`·`neutral`뿐이면 검사 없이 통과(`no-checks`로 기록). `checkRuns`를 안 넘기면 거절 |

**PR head에 묶는 방법:** `checkRuns`의 모든 항목은 `head_sha`가 PR의 `headRefOid`와 40자리 글자 그대로 같아야 한다. 받은 개수가 `total_count`와 다르거나, 페이지끼리 `total_count`가 다르거나, 같은 `id`가 겹치면 거절한다(일부만 받은 목록으로 통과하지 않게). 통과하면 관문이 내주는 머지 명령의 `--match-head-commit`이 같은 커밋으로 한 번 더 묶는다.

필수 검사가 빈 저장소(등록 검사가 있는 저장소와 완화 저장소)의 관문 입력(첫 줄의 값 셋만 바꿔 붙여 쓴다. 카단은 GitHub를 부르지 않는다):

```bash
repo="소유자/이름"; n="PR 번호"; work="저장소/업무ID"
pr="$(gh pr view "$n" -R "$repo" --json url,number,state,isDraft,mergeable,mergeStateStatus,headRefOid,baseRefName,changedFiles)"
head="$(jq -r .headRefOid <<<"$pr")"
files="$(gh api --paginate --slurp "repos/$repo/pulls/$n/files")"
# gh는 필수 검사가 없을 때도, 네트워크·인증 오류일 때도 종료 1과 빈 출력을 낸다. 오류 출력(err)을 따로 받아 "없음" 안내 한 줄일 때만 빈 목록으로 본다
none="^no (required )?checks reported on the '[^[:space:]]+' branch\$"
req="$(
  { err="$(gh pr checks "$n" -R "$repo" --required --json name,state,bucket 2>&1 >&3)"; code=$?; } 3>&1
  [ "$code" = 0 ] && exit 0
  [ "$code" = 1 ] && [[ "$err" =~ $none ]] && exit 10 # 10: 필수 검사 없음
  echo "필수 검사 조회 실패(관문을 부르지 않음, 종료 $code): $err" >&2; exit 1
)"; found=$?
[ "$found" = 10 ] && [ -z "$req" ] && { req='[]'; found=0; }
[ "$found" = 10 ] && echo "필수 검사 조회 실패(관문을 부르지 않음, 종료 1): 없음 안내와 출력이 함께 나옴" >&2
runs="$(gh api --paginate --slurp "repos/$repo/commits/$head/check-runs")"
merge="$(gh repo view "$repo" --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed)"
# 필수 검사가 목록(배열)이고 전체 입력이 만들어졌을 때만 관문을 부른다
[ "$found" = 0 ] && input="$(jq -n --argjson pr "$pr" --argjson files "$files" --argjson requiredChecks "$req" --argjson checkRuns "$runs" --argjson repo "$merge" \
  'if ($requiredChecks|type) != "array" then error("필수 검사가 목록이 아님") else {pr:$pr,files:$files,requiredChecks:$requiredChecks,checkRuns:$checkRuns,repo:$repo} end')" &&
  kadan merge-gate "$work" <<<"$input"
```

한계:

- GitHub REST `check-runs`(GitHub Actions 등)만 본다. 옛 방식의 커밋 상태(Commit Status)만 남기는 CI는 등록해도 "PR head에 없음"으로 거절된다. 완화 저장소에서는 커밋 상태가 `checkRuns`에 보이지 않지만, 실패·진행 중이면 `mergeStateStatus`가 `CLEAN`이 아니어서 PR 상태 조건에서 거절된다.
- 완화 저장소는 관문을 부른 순간에 보이는 검사만 안다. 새 커밋을 올린 직후 검사가 아직 만들어지지 않았으면 0건으로 읽는다. 검사가 반드시 끝나야 하는 저장소는 검사 이름을 등록하거나 엄격으로 지정한다.
- 검사는 이름으로만 구분한다. 어느 앱이 올린 검사인지는 보지 않는다.
- `gh pr checks --required`는 필수 검사가 없을 때와 네트워크·인증·권한 오류일 때 모두 출력이 비고 종료 코드가 0이 아니라서, 오류 출력(stderr)의 문구로만 구분된다(2026-12-31 gh 2.83.2에서 확인). 위 예시는 종료 코드가 1이고, 출력이 비어 있고, 오류 출력이 `no required checks reported on the '<브랜치>' branch`나 `no checks reported on the '<브랜치>' branch` 한 줄뿐일 때만 빈 목록으로 넘긴다. 그 밖의 실패는 오류를 보여 주고 관문을 부르지 않은 채 0이 아닌 코드로 끝난다. 조회가 성공했어도 필수 검사가 목록이 아니거나 다른 조회가 비어 전체 입력을 만들지 못하면 역시 부르지 않는다. gh가 이 문구를 바꾸면 필수 검사가 없는 저장소에서도 멈춘다.
- 그 문구는 "아직 올라온 필수 검사가 없다"는 뜻이기도 하다. 필수 검사가 걸린 저장소도 검사가 올라오기 전에는 같은 문구가 나와 빈 목록이 된다. 이때는 `mergeStateStatus`가 `BLOCKED`라 PR 상태 조건에서 거절된다.

예전 `kadan autopilot source`(외부 폴더 등록)는 없어졌다. 정책 파일에 남은 `cards` 칸은 읽지도 쓰지도 않고 지우지도 않는다.
