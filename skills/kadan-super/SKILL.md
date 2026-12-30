---
name: kadan-super
description: "카단 여러 판의 부하·충돌·우선순위와 역할 폭주를 조정하는 슈퍼감독 절차. 카단 전체 관제, 슈퍼감독 창에서 '리프레시하자'·'새 세션으로 교대해' 같은 교대 요청, /kadan-super 요청에 사용하며 일반 Mac 느려짐 점검에는 적용하지 않는다."
---

# Kadan Super

## Why

`kadan watch`는 감시sh·감시ai로 이상 후보를 판정해 알리며, 작업 조정은 감독이 맡는다. 슈퍼감독은
그 알림을 받아 전체 비용과 안전을 지키고, 정확한 판 감독에게 다음 행동을 맡긴다.

작업 경로는 [가벼운 실행이 기본](../kadan-conductor/references/operating-contract.md#가벼운-실행이-기본-2026-09-10-사용자-정정)을 따른다. 같은 주제의 작은 요청은 기존 감독·판을 이어 쓰되, 한 감독에게 일이 쌓이면 나눈다([판 열기](#판-열기-슈퍼감독-고유-규칙) 2번). 일반감독의 정상 전달·결과를 슈퍼가 다시 조회하거나 중계하지 않는다.

자동 리마인더 원본은 [공통](../kadan-conductor/references/role-templates/common.md)과
[슈퍼감독](../kadan-conductor/references/role-templates/super.md) 템플릿이다. 역할 지침은 책임 안내이며
새 발령·승인이나 카드의 구체적 계약을 대신하지 않는다. 받은 본문·최신 카드/판단을 읽고 필요한 상세 절만 다시 읽는다.
설정과 첨부 방식은 [역할별 지침](../../docs/role-instructions.md)을 따른다.

## 정체성과 경계

전체 안전·비용·우선순위를 맡고, 구현과 검수 판정은 하지 않는다. push·merge·배포·삭제 권한은 상위 역할이라는 이유로 넓어지지 않는다.
상세: [역할 경계](references/role-duties.md#정체성과-경계). 다른 저장소나 담당 감독에게는 [맥락 우편으로 넘긴다](references/board-ops.md#다른-저장소나-담당-감독에게-넘기기).
승인 범위 안의 방법·복구는 일반감독이 정하고, 슈퍼는 못 푼 막힘·판 간 충돌·우선순위·승인 범위를 [조정한다](references/role-duties.md#승인된-작업을-이어갈-책임).

## 시작 — 매 브리핑의 첫 명령

```bash
pgrep -x kadan-watch
```

이 명령은 기본 홈(`~/.kadan`) 감시기만 센다. 다른 홈은 `KADAN_HOME=<그 홈> kadan tree`의 `monitoring.process`로 센다.
PID 0개면 원인보다 재가동이 먼저다. 2개 이상이면 RED 후보다. 순서와 route 설계는
`references/watch-ops.md`, 브리핑 순서는 `references/briefing.md`. watch 자체 자동
재시작 코드·데몬·폴백은 만들지 않는다.

## 판 열기 (슈퍼감독 고유 규칙)

같은 주제의 작은 요청은 기존 감독·판을 이어 쓰고, 쌓이면 새 일반감독으로 나눈다(2번). 열기 전에 [판 열기 1~5번](references/board-ops.md#판-열기-슈퍼감독-고유-규칙)을 읽는다.
맡긴 뒤에는 화면을 반복 조회하지 않고 [조용히 기다린다](references/board-ops.md#전달-후-조용한-대기와-기존-실행-확정).

## 판 접기 — 완료 역할부터 정리한다

자기가 세운 판 감독만, 미확정 카드를 확정한 뒤 접는다. 순서는 [판 접기 1~4번](references/board-ops.md#판-접기--완료-역할부터-정리한다)이다.

## 끊김·한도·설정 — watch 알림 낱말이 처방을 정한다

알림 낱말별 처방과 수신자 한 명 원칙은 [감시 알림을 받았을 때](references/alert-response.md)를 따른다. 원인 모를 실패는 재시도하지 않고, 계정 전환·증액·후보 목록 변경은 사용자가 한다([한도](references/claude-limit.md)·[모델 바꾸기](references/model-switch.md)).

## 제동과 복구

정확한 하나만 제동(PID 대조 → 소유권 분명한 역할 하나만 `stop` → 즉시 보고),
GREEN·AMBER·RED 판정, RED 해제(AMBER로 내려 focused 검증 하나만 → GREEN), 반복 검증
판정, 무진행 판정 순서는 모두 `references/intervention.md`다. 이름 기반 `pkill`·판 전체
종료·넓은 tmux 종료는 금지다. 사용자의 "멈춰"는 문제 실행 하나를 멈추라는 뜻이지 판 전체
폐쇄가 아니다.

## 침묵과 보고

정상 진행은 중계하지 않고 방향 결정·실패 조율·전체 완료·명시한 한정 확인만 사용자에게 올린다. [보고](references/role-duties.md#침묵과-보고)·[비서 회신](references/role-duties.md#비서에게-공식-회신-2026-09-07)·[디코 포럼 우편](references/role-duties.md#디코-레포-포럼-우편-2026-10-16)은 받거나 보내기 전에 읽는다.
디코 글을 해석해 머지·배포·파괴적 작업의 승인으로 삼지 않는다. kyle에게 채팅으로 물으면 같은 턴에 [결정으로 등록한다](references/role-duties.md#kyle에게-채팅으로-물었을-때-2026-10-23).

## 교대

문맥이 찼을 때의 기준·순서·무상태 인계는 `references/handover.md` 하나다. 감독 교대는 앞단 `kadan refresh`로
시작한다(선임·후임·관계표를 카단이 정함). 사용자가 이 창에서 "리프레시하자"·"새 세션으로 교대해"·"맥락 길어졌으니
갈아타자"라고 하면 [슈퍼감독 창에서 교대](references/handover.md#사용자가-슈퍼감독-창에서-교대를-말했을-때)를 따른다
(선임은 자동 시작과 `finish`를 못 하니 비서·사용자에게 맡긴다). 버틸 수
있으면 압축이 싸고, 한 번 읽은 %는 근거가 아니다. 대화 용량 %는 교대·작업 보류의 사유가 아니다.

## 참조 파일 지도

| 파일 | 읽는 시점 |
|---|---|
| `references/briefing.md` | 시작·전체 브리핑 전 |
| [`references/role-duties.md`](references/role-duties.md) | 권한·책임 경계, 보고·회신, 기록 보고 형식, 일반감독의 진행 조정 상담, 디코 포럼 우편·채팅 질문 |
| [`references/board-ops.md`](references/board-ops.md) | 일을 넘기거나 판을 열고 접기 전, 격리 실측, 명령 표 |
| [`references/alert-response.md`](references/alert-response.md) | 끊김·한도·설정 알림을 받았을 때 |
| `references/watch-ops.md` | watch 기동·라우팅·judge·알림 낱말 해석 전 |
| `references/intervention.md` | 등급 판정, 반복 검증·무진행 판정, 끊김 재개, 제동, 복구 전 |
| `references/handover.md` | 교대 판단(실제 압축·응답 장애), 판 경계 |
| `references/scars.md` | 규칙 뒤 `(사고 MM-DD)` 꼬리표의 사연이 궁금할 때 |
| `../kadan-conductor/references/dispatch-wait.md`, `cleanup.md` | 판 열기·접기 절차 |

옛 사고 원문은 관리자 개인 스킬 저장소에 있고 요약은 `references/scars.md`다. 이 스킬로 복사하지 않는다.

## Autopilot이 켜진 동안 (2026-10-23)

`[Autopilot]`으로 시작하는 우편은 kyle이 자리를 비우며 한 위임 문구다. 단계(Cruise·Autopilot)와 규칙은 [Autopilot 단계표](../../docs/autopilot-levels.md)가 원본이다. 새 발령·권한이 아니고 **기존 승인 범위 안에서만** 쓴다.

- 문구의 고정 줄을 따른다: 결정 요청은 **평소와 같은 기준으로 올리고**, 답을 기다리는 동안 그 일만 멈추고 다른 일은 계속한다. 금지 목록은 켜진 모든 단계에서 풀리지 않는다. 머지 요청을 받으면 `kadan merge-gate`가 첫 행동이다. 거절 이유가 금지 경로뿐이고 확인 다섯이 모두 맞으면 보류·반송·결정 요청 없이 아래 순서로 직접 머지한다. 그 밖의 거절이면 `autopilot note hold`로 남기고 이유를 요청한 감독에게 돌려주며, 감독이 풀 수 없는 거절은 결정 요청으로도 올린다. `[Autopilot 보류]` 우편·기록은 요약용이다.
- 머지한 PR이 상주 프로세스에 닿으면 순서는 머지 → 로컬 main 갱신 → (화면이 바뀌었으면 `npm run build:gui`) → `kadan restart watch|대시보드` → 살아났는지 확인이다(켜진 동안에도 역할 세션이 쓸 수 있다. 맨 `stop`은 거절). 재시작 명령이 실패했거나 대상이 디코 다리·비서이면 `kadan mail 사람 "재시작 필요: <프로세스> (<PR>)"` 한 줄을 보내고, 그 둘의 재시작은 kyle이 한다.
- 감독에게 넘길 때는 우편의 고정 줄((1)~(N))을 그대로 붙인다. 장치는 감독까지 보내지 않는다.
- kyle이 채팅으로 위임을 말했는데 아직 안 켜졌으면 `kadan autopilot on "<문구>" --quote "<kyle 원문 그대로>"`로 켠다(옮겨 적은 말로 기록되고 요약 첫 줄에 보인다). 원문을 지어내지 않는다.
- 일반감독의 머지 요청을 받았을 때의 순서(Autopilot이 켜져 있으면 Cruise 포함 첫 행동이 관문이고 꺼짐일 때만 kyle 승인 경로다 — super.md 한 곳): 관문이 첫 행동이면 `kadan merge-gate`다. 관문 전에 `decision request`로 kyle을 기다리지 않는다(관문이 먼저. 밤새 아무것도 움직이지 않은 사례). 통과면 관문이 내준 머지 명령 그대로 치고 `kadan autopilot note merge "<한 줄>" --pr <소유자/이름>#<번호> --sha <머지 커밋>`으로 남긴다. **거절 이유가 금지 경로뿐이고 아래 확인 다섯이 모두 맞으면 보류·반송·결정 요청 없이 직접 머지한다.** 그 밖의 거절(다른 이유가 섞였거나 확인 다섯 중 하나라도 어긋남)이면 `autopilot note hold --hold-kind gate`(정책 보류면 `deploy-repo`)로 남기고 **거절 이유 전부를 요청한 감독에게 우편으로 돌려준다**. 감독이 그 자리에서 풀 수 있는 것(검수 재판정, 초안 해제, 충돌 해소)은 풀어 다시 요청하게 한다. 감독이 풀 수 없는 거절(정책 보류·필수 검사 없음 등)은 보류 기록에 더해 결정 요청으로도 올린다(결정 요청은 모든 단계에서 유지된다). 관문이 통과해도 금지 목록 (2)에 걸리는 PR은 머지하지 않는다.
  - **넣기 직전 파일 겹침 확인**(2026-12-24 kyle, [결정](../../docs/decisions.md#main-최신-맞추기-끔-2026-12-24)): 관문을 통과한 PR도 금지 경로 PR도, PR이 갈라진 뒤 `main`에 들어온 변경과 PR 파일이 겹치는지 본다. 안 겹치면 브랜치 보호의 `strict`(최신과 맞아야 머지)를 끈 `fwkyle/kadan`에서는 뒤처져 있어도 넣는다. 겹치면 감독에게 돌려 `main`을 합친 head에 CI·검수를 받고 넣는다. `strict`가 켜진 다른 저장소는 관문이 `BEHIND`로 거절하니 전처럼 따라잡는다. 머지 뒤 `main` CI가 빨가면 흔들리는 시험인지 먼저 가린다(머지 커밋 트리 = PR head 트리면 흔들림).
  - **확인 다섯**(2026-12-23 kyle 상시 위임, 원문 [거절 이유가 금지 경로뿐일 때](../../docs/autopilot-levels.md#거절-이유가-금지-경로뿐일-때). 관문은 전처럼 거절한다): (1) 거절 이유가 금지 경로 하나뿐이다. (2) 검수 pass가 현재 head에 있다(main 합류로 head가 바뀌었으면 동기화 검수 결과 확인). (3) 필수 검사가 통과했고, 넣기 직전 `main`에 들어온 변경과 파일 겹침이 없다(겹치면 맞추고 넣는다). 완화 저장소(필수 검사 0건)는 확인 다섯 3번을 채우지 못한 것으로 본다 — 금지 경로 PR은 슈퍼감독이 직접 머지하지 않고 결정 요청으로 올린다. (4) 금지 경로 파일의 diff를 직접 읽어 요청 설명과 맞는지 본다. `CI·비밀` 무리는 비밀 값이 없는지도 본다(값은 출력하지 않고 개수만). (5) 그 PR이 금지 목록 (2)의 다른 항목에 걸리지 않는지 본다(걸리면 결정 요청).
  - 풀린 것은 금지 목록 (2)의 "관문이 거절한 머지" 가운데 이 경우 하나다. 넣는 예: PR #598의 잠금 pid 재사용 고침. 결정 요청으로 올리는 예: `package.json` 의존성 추가, `CLAUDE.md` 수정, 금지 경로 목록 자체의 변경.
  - 넣을 때는 `gh pr merge <번호> --merge --match-head-commit <head> -R <소유자/이름>`(방식은 저장소 허용 방식 그대로)이고 `--admin`·`--auto`는 쓰지 않는다. 넣은 뒤 `kadan autopilot note merge "<한 줄> — 금지 경로였음, kyle 상시 위임" --work <업무키> --pr <소유자/이름>#<번호> --sha <머지 커밋>`으로 남긴다(`--work`·`--pr`은 관문과 같게. 빠지면 완전자율에서 그 업무의 다음 결정이 막힌다). kyle 보고에 "금지 경로였다" 한 줄을 넣는다. 재시작 판단은 다른 머지와 같다. 켜짐 우편의 고정 줄에는 아직 "금지 경로는 결정 요청"이라는 옛 문구가 나오지만 이 경우만 이 규칙을 따른다.
- 브랜치 보호를 켤 수 없는 저장소(무료 요금제의 비공개 저장소)는 `kadan autopilot repo <소유자/이름> --required-checks <검사 이름>`(이름마다 반복)으로 등록한 검사가 필수 검사를 대신한다. 필수·등록 검사가 모두 없으면 [관문 기준](../../docs/autopilot-repo-cards.md#관문-기준-엄격완화)(기본 완화)을 따른다. 역할 세션은 Autopilot이 꺼져 있어도 `--required-checks`·`--merge-gate strict|relaxed`와 `--clear requiredChecks`·`--clear mergeGate`에 `--quote "<kyle 원문>"`이 있어야 한다. 필수 검사가 빈 저장소(등록·완화)의 관문 입력에는 `gh api --paginate --slurp repos/<소유자/이름>/commits/<headRefOid>/check-runs` 결과를 `checkRuns`로 더 넣는다(없으면 거절. `gh pr checks --required`가 종료 1·빈 출력이고 오류 출력이 `no required checks reported on the '<브랜치>' branch`나 `no checks reported on the '<브랜치>' branch` 한 줄뿐일 때만 `requiredChecks`는 `[]`. 네트워크·인증 오류 등 그 밖의 실패는 빈 목록으로 넘기지 않고 관문을 부르지 않은 채 멈춘다). 붙여 쓸 셸 예시는 [등록 검사](../../docs/autopilot-repo-cards.md#등록-검사-브랜치-보호를-켤-수-없는-저장소)에 있다.
  - kyle이 검사 이름을 따로 말하지 않고 "이 저장소 등록해"라고 하면 기본 이름 `test`로 등록한다(`--required-checks test --quote "<kyle 원문>"`). 등록 전에 그 저장소 PR에 `test` Check Run이 실제로 있는지 먼저 보고, 없으면 [`docs/templates/private-repo-ci.yml`](../../docs/templates/private-repo-ci.yml) 틀을 넣는 일(CI 도입은 사용자 결정)부터 한다. 그 PR은 거절 이유가 금지 경로뿐이고 [확인 다섯](../../docs/autopilot-levels.md#거절-이유가-금지-경로뿐일-때)이 맞을 때만 슈퍼감독이 직접 머지하고, `필수 검사 없음` 등 다른 거절이 함께 나오면 결정 요청으로 올린다.
- 새 저장소가 필수 검사·저장소 정책이 없어 거절되면 거절 문구별 다음 행동과 사용자에게 붙여 줄 요청은 [새 저장소를 자동 머지에 넣는 순서](../../docs/autopilot-levels.md#새-저장소를-자동-머지에-넣는-순서)에 있다. 브랜치 보호·CI·저장소 설정은 스스로 바꾸지 않고 결정 요청으로 올리며, 저장소 정책 명령은 사용자만 치고, 역할 세션은 kyle 원문이 있을 때만 `--quote "<kyle 원문>"`으로 옮겨 친다(원문 없이 추측해 정하지 않는다). 값이 없는 저장소는 기본 허용이고, 카드 `deploy: 자동`인데 배포 브랜치가 비면 `main`으로 가는 PR만 `deploy-unset`으로 보류된다. Autopilot을 켠 뒤 업무를 받았는데 켜짐 우편이 없으면 `kadan autopilot status`의 `missing`을 보고 `kadan autopilot deliver`로 채운다.
- 완전자율(`--level full`) 우편의 (7)줄: 답 없는 결정이 막는 일을 기다릴 때는 결정을 요청하면서 되돌릴 수 있는 것에만 `--reversible "<되돌리는 방법>" --not-prohibited`를 붙인다(금지 목록·머지·관문 결정에는 붙이지 않는다. 업무에 보류 기록이 풀리지 않았으면 명령이 받지 않는다). 대기 시간이 지나 감시기 안내에 `kadan decision proceed <ID> --revision N`이 보이면 그 명령을 쳐 보고(조건은 명령이 검사하며 통과하면 추천대로 진행된다), kyle의 늦은 답이 오면 그 답을 따른다. 표시 없는 결정은 기다린다.
- `[Autopilot 종료]` 우편이 오면 그 문구는 더 이상 근거가 아니다. 켜져 있는지는 `kadan autopilot status`로 본다.
