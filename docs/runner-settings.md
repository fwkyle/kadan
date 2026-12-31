# 실행 모델 설정

## Why

역할별 실행기·모델·강도를 한 곳에서 정하면, 사람이 발령하든 AI 감독이 발령하든 같은 값으로 뜬다. 기본값을 AI가 기억해 `--cmd`를 손으로 조립하던 방식을 대신한다.

- 1단계(2026-09-23 [kyle] 승인): 설정 파일, `kadan start --profile` 자동 채움, 다른 명령의 이유 기록, 같은 계열 거부, 원장 기록.
- 2단계(2026-09-23): 대시보드 '실행 모델' 화면에서 역할 값과 활성 프리셋을 바꾼다. 아래 [대시보드 화면](#대시보드-화면)을 본다.
- 3단계(2026-09-23): 역할별 폴백 순서를 명령·대시보드에서 편집하고, `kadan start ... --fallback N --reason`으로 N번째 폴백을 골라 띄운다. 아래 [폴백 순서](#폴백-순서)를 본다.
- 즐겨찾기(2026-09-27 [kyle]): 자주 고르는 실행기·모델·강도 조합을 저장해 두고, 대시보드에서 한 번 눌러 세 칸을 채운다. 아래 [즐겨찾기](#즐겨찾기)를 본다.
- 감시 AI(2026-10-03 [kyle]): 감시 AI의 모델·강도·폴백 순서를 같은 화면에서 정하고, 1순위가 응답하지 못하면 감시기가 폴백으로 자동으로 내려간다. 아래 [감시 AI](#감시-ai)를 본다.

## 파일

`$KADAN_HOME/runner-settings.json`이 기계가 읽는 유일한 기준이다. 사람용 설명·결정 근거는 `agent-runners.json`에 둔다.

| 필드 | 뜻 |
| --- | --- |
| `revision` | 저장할 때마다 1씩 오른다. 읽은 revision과 다르면 저장을 거부한다 |
| `activePreset`, `presets.<이름>.roles` | 역할(`worker`·`reviewer`·`conductor`·`super`·`watch`)별 `{runner, model, effort}`. `watch`는 감시 AI다. `worker-hard`는 선택 칸인 [어려운 일 작업자 자리](#어려운-일-작업자-자리)다. `secretary`는 선택 칸인 [비서 자리](#비서-자리)다 |
| `presets.<이름>.fallback.<역할>` | 1순위가 막혔을 때 내려갈 순서 목록 `[{runner, model, effort}]`. 1번부터 센다 |
| `runners.<실행기>.spawn` | 실행 명령 틀. `{model}`·`{effort}`를 채운다 |
| `runners.<실행기>.resume`·`fork`·`exec`·`version`·`update`·`listModels`·`conversation` | 선택 칸. [실행기 명령 표](#실행기-명령-표) |
| `runners.codex.catalog` | `codex-models-cache`면 `~/.codex/models_cache.json`의 모델과 `supported_reasoning_levels`만 고를 수 있다 |
| `runners.<그 밖>.models` | 목록 파일이 없는 실행기는 실측한 `{model, efforts}`만 적는다 |
| `families` | 모델 이름 앞머리로 계열을 읽는 규칙 |
| `blocked` | 정책으로 막은 모델과 적용 역할 `[{model, roles?, fromGlobal?, reason}]`. `roles`가 없으면 전역 차단이다. `fromGlobal: true`는 전역 차단에서 일부 역할만 풀고 남은 항목이라는 표식이고, 자유 세션(`solo`)을 계속 막는다. 명령이 쓰고 지우며 손으로 적지 않는다 |
| `favorites` | 화면에서 한 번에 고르는 조합 목록 `[{runner, model, effort}]`. 발령은 읽지 않는다. `kadan solo`의 고르는 화면에도 나온다 |
| `extraReviewers` | 선택 칸. 프리셋 밖 공용 추가 검수자 목록 `[{runner, model, effort?}]`(순서가 우선순위, 비면 칸 없음). 둘째 이상 검수자를 `--as` 없이 띄울 때 읽는다 → [추가 검수자 목록](#추가-검수자-목록-extrareviewers) |
| `machine.roles`, `machine.fallback` | 선택 칸. 기계 공통 자리(`super`·`watch`·`senior`·`explain`·`secretary`)의 값과 대체 후보(`super`·`watch`·`explain`). 이 칸이 있으면 다섯 자리는 프리셋이 아니라 여기서 읽는다 → [기계 공통 자리](#기계-공통-자리-machine-칸) |
| `idleRoleHours` | 선택 칸. 쉬는 역할을 정리 후보로 보는 기준 시간(1~168, 없으면 12). 실행 모델과 무관하지만 같은 revision·이유 기록 방식을 쓰려고 이 파일에 둔다. `kadan idle-roles set`·대시보드로 바꾼다 → [쉬는 역할 정리 후보](idle-roles.md) |

## 기계 공통 자리 (machine 칸)

슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리는 업무마다 바뀌는 값이 아니라 이 기계의 값이다. 프리셋 안에 두면 활성 프리셋을 바꿀 때
감시 AI·비서가 말없이 따라 바뀐다. 그래서 다섯 자리를 프리셋 밖 `machine` 칸으로 옮긴다(2026-12-03 [kyle] 승인). **읽기·쓰기·화면 저장**과 이 칸을 만드는
이주 명령(아래 [이주](#이주-kadan-runners-migrate))이 들어와 있다.

- **읽는 규칙은 하나다**(`src/runner-slots.mjs`의 `slotHome`): 설정 파일에 `machine` 칸이 **있으면** 다섯 자리와 그 대체 후보
  (`super`·`watch`·`explain`)를 `machine`에서 읽고, **없으면** 지금처럼 프리셋에서 읽는다. 감독·작업자·어려운 일 작업자·검수자는 늘 프리셋이다.
- 가르는 기준은 "그 자리에 값이 있는가"가 아니라 "`machine` 칸이 있는가"다. `machine`에서 비워 둔 설명 AI·비서는 프리셋에 남은 값으로
  되살아나지 않는다(설명 AI는 꺼짐, 비서는 저장된 명령 그대로).
- **`machine` 칸은 이주 명령(`kadan runners migrate`)과 새 설치(`kadan runners init`)만 만든다.** 이주를 치기 전의 설정 파일에는 이 칸이 없고
  동작은 전과 같다. 손으로 만들지 않는다.
- **쓰는 규칙도 같은 기준이다**: `machine` 칸이 **있는** 파일에서만 다섯 자리 쓰기가 `machine`으로 가고, **없는** 파일에서는 모든 쓰기가
  전과 글자까지 같다(아래 "`machine` 칸이 있는 파일의 쓰기").
- `machine` 칸의 모양이 깨져 있으면(`machine`이나 `roles`가 객체가 아님, `fallback`이 있는데 객체가 아님, `machine: {}`) 읽기가
  "실행 모델 설정 손상"으로 멈춘다. `machine.roles.senior`가 한 명짜리 객체면 한 명짜리 목록으로 읽는다.

`machine` 칸이 있는 파일에서 달라지는 것:

| 곳 | 동작 |
| --- | --- |
| `kadan start <슈퍼감독> --profile super` | `machine.roles.super`로 뜬다. `--preset`·`--work`를 붙여도 거절하지 않고 기계 공통 값으로 띄우며 "슈퍼감독 자리는 기계 공통이라 프리셋을 보지 않는다"를 한 줄 알린다. `--fallback N`은 `machine.fallback.super`에서 번호를 읽는다 |
| `kadan restart <슈퍼감독> --model-from-settings` | 기계 공통 값으로 다시 뜬다. 시작 기록에 옛 프리셋 출처 칸이 남아 있고 그 프리셋이 지워졌어도 거절하지 않는다 |
| 감시 AI·설명 AI | 1순위와 자동 하향 순서를 모두 `machine`에서 읽는다(활성 프리셋을 바꿔도 그대로) |
| 시니어·비서 | 시니어 목록과 비서 자리 값을 `machine`에서 읽는다 |
| 기록 | 기계 공통에서 읽은 시작·재시작·감시 AI 호출·시니어 자문·비서 시작 기록은 `settingsPreset: null`에 `settingsScope: "machine"`을 더한다. 슈퍼감독 시작 기록에는 `presetSource`·`presetWorkKey`를 적지 않는다. `machine` 칸이 없는 파일의 기록은 전과 같은 칸·값이다 |
| `kadan runners show` | `roles`·`fallback`은 전처럼 아홉 자리 꼴이고 값은 자리별 집에서 온다. `scope`가 자리마다 `machine`/`preset`을 알린다(`machine` 칸이 없으면 모두 `preset`). 프리셋에 다섯 자리 값이 남아 있으면 `warnings`에 한 줄이 실린다(쓰이지 않는 값) |
| `kadan runners model <실행기> <모델> --remove` | `machine`에서 쓰는 모델도 "쓰는 곳"으로 보고 거절한다 |
| 대시보드 읽기 응답 | 다섯 자리의 명령 글을 같은 규칙으로 만들고, `machine: {present, roles, fallback, commands}`를 더한다. `present`가 `false`면 값은 활성 프리셋에서 읽은 것이다 |

### `machine` 칸이 있는 파일의 쓰기

다섯 자리는 `machine`에 쓰고, 프리셋을 통째로 다루는 길(프리셋 저장·가져오기·내보내기·복제)은 네 자리(감독·작업자·어려운 일 작업자·검수자)만 다룬다.
`machine` 칸이 없는 파일에서는 아래 어느 것도 달라지지 않는다.

| 쓰기 | `machine` 칸이 있는 파일에서 |
| --- | --- |
| `kadan runners set <super\|watch\|senior\|explain\|secretary> …` | `machine.roles`에 쓴다. 프리셋은 글자까지 그대로다. `--preset`을 붙이면 거절한다("기계 공통 자리(…)는 프리셋을 받지 않는다") — 새 프리셋도 만들지 않는다. 시니어 목록(`--set`)·비서 비우기(`--clear`)도 같다 |
| `kadan runners fallback <super\|watch\|explain> …` | `machine.fallback`에 쓴다. `--preset`은 거절한다. "바뀐 것이 없다"는 `machine` 목록과 견준다 |
| 네 자리의 `runners set`·`runners fallback` | 전처럼 프리셋에 쓴다(`--preset`도 그대로 받는다) |
| 비교 모드 중 | 기계 공통 쓰기는 **잠기지 않는다**(프리셋의 `roles`가 안 바뀌므로 저장 뒤 비교 대조도 통과한다). 네 자리 값 쓰기는 전처럼 잠긴다 |
| 값 검사 | 자리 저장과 같은 검사다: 감시 AI는 codex만, 비서는 같은 대화로 다시 열 수 있는 실행기만, 등록 밖 모델·정책으로 막은 모델 거절. 비서를 비우면 비워지고 비서·시니어는 대체 후보가 없다 |
| 설정 변경 사건 | `scope: "machine"`이 붙고 **`preset` 칸이 없다**(`null`도 아니다). 계열 경고는 프리셋 기준이라 돌지 않는다 |
| `POST /runners/machine-save` | 다섯 자리와 대체 후보 **한 벌**(`value`: `{roles, fallback}` JSON)과 `revision`·`reason`을 받아 한 번에 저장한다. 사건은 `action: "machine-save"`·`scope: "machine"`. **비울 수 없는 자리는 이 길로도 못 비운다**: `runners set <자리> --clear`가 거절하는 자리(슈퍼감독·감시 AI·시니어·설명 AI)에 지금 값이 있는데 보낸 한 벌에 그 자리가 없으면(빠졌거나 `null`) 거절하고 아무것도 저장하지 않는다("비울 수 없는 자리가 빠졌다"). 비서는 빼면 비워지고, 대체 후보 목록은 빼면 비워진다(`runners fallback --set ''`와 같다). `machine`의 다른 칸은 그대로 둔다. `revision`이 어긋나면 프리셋 저장과 같은 충돌 응답(409). 다섯 자리 밖 키(`worker` 등)·`roles`·`fallback` 밖의 칸·시니어·비서의 대체 후보는 거절한다. **`machine` 칸이 없는 파일에서는 거절한다**("기계 공통 자리를 아직 나누지 않았다") |
| `POST /runners/preset-save` | 받은 한 벌의 `roles`·`fallback`에 다섯 자리의 **키**가 하나라도 있으면 **거절한다**("화면을 새로 고치세요", 저장된 것 없음). 값이 빈 목록·`null`·빈 객체여도 키가 있으면 같다(예: `fallback.watch: []`). 네 자리만 있으면 저장한다. `machine` 칸이 없는 파일은 전처럼 아홉 자리 한 벌을 저장한다 |
| 옛 HTML 화면 주소 `POST /runners/set`·`/runners/fallback` | 주소·입력 칸은 그대로다. 다섯 자리는 `machine`으로 가고(대체 후보·시니어 목록 조작은 `machine` 목록을 읽어 고친다), 네 자리는 전처럼 활성 프리셋으로 간다 |
| 프리셋 가져오기(`kadan runners import`, 화면 가져오기) | 파일에 든 다섯 자리의 키(값·대체 후보, 값이 비어 있어도)는 **형식 읽기와 이 기계의 모델·차단 검사 전에** 걸러 내고, 결과의 `dropped`(버린 자리 목록, 예: `watch`, `watch 대체 후보`)로 알린다. 다섯 자리의 모델이 이 기계에 없거나 막혀 있어도 거절되지 않는다. 나머지 네 자리는 전과 같은 형식 검사·모델 검사·저장이다 |
| 프리셋 내보내기(`kadan runners export`, 화면 내려받기) | 네 자리와 그 대체 후보만 싣는다. 함께 싣는 실행기 목록(`runners`)도 네 자리 기준이다. 기계 공통 값은 프리셋 파일로 옮기지 않는다 |
| 프리셋 복제(`kadan runners preset add`) | 원본에 다섯 자리 값이 남아 있어도 네 자리와 그 대체 후보만 복제한다 |

화면(`gui/src`)은 `machine` 칸이 있는 파일에서 위 표(기계 공통)의 저장 줄이 `machine-save`를, 아래 표(업무 프리셋)의 저장 줄이 네 자리만 실은
`preset-save`를 부른다(2026-12-04, 아래 [대시보드 화면](#대시보드-화면)). 이 화면 코드가 나가기 전의 화면은 아홉 자리 한 벌을 보내 거절된다 —
이주 명령이 떠 있는 대시보드의 단계를 보고, 그 화면 코드보다 옛것이면 `machine` 칸을 만들지 않는 이유다(아래 [이주](#이주-kadan-runners-migrate)).

**감시기·대시보드가 이 칸을 아는지 확인하는 표시**: 프로세스가 시작할 때 잡는 실행 코드 묶음(`runtime`)에 `runnerSlots` 숫자가 실린다.
`1`은 "`machine` 칸을 읽는다", `2`는 "`machine`에 쓰고 옛 화면이 다섯 자리를 실어 보낸 프리셋 저장을 거절한다", `3`은 "화면에 기계 공통 저장 줄이 있다"다(지금 값. 이주 명령의 대시보드 조건). 감시기는 주기 기록(`watch-cycle`의 `runtime`)에, 대시보드는
요약 응답(`GET /api/dashboard/summary`의 `runtime`)에 같은 칸으로 낸다. 이 코드가 나오기 전에 띄운 프로세스의 기록에는 칸이 없다
("표시 없음"). 이주 명령이 이 숫자를 보고, 옛 코드로 떠 있는 감시기·대시보드가 있으면 `machine` 칸을 만들지 않는다.

### 이주 (`kadan runners migrate`)

옛 모양 파일(다섯 자리가 프리셋 안)을 `machine` 칸이 있는 모양으로 나누는 명령이다. 운영 설정을 한 번 고치는 일이라 자동으로 하지 않고,
누가·왜 나눴는지 남는 이 명령으로만 한다(2026-12-03 [kyle] 승인). **치기 전까지 파일은 그대로다.**

```sh
kadan runners migrate --dry-run                                         # 무엇이 어디로 가는지와 앞선 조건만 낸다(쓰지 않는다)
kadan runners migrate --revision N --reason "<이유>" [--quote "<kyle 원문>"]         # 이주
kadan runners migrate --undo --revision N --reason "<이유>" [--quote "<kyle 원문>"]  # 되돌리기
```

**누가 치나**

| 치는 쪽 | 조건 |
| --- | --- |
| 사람(카단 세션 밖의 터미널 — 명령을 치는 프로세스에 `KADAN_ROLE`이 없다) | `--reason`만. 원문은 필요 없다 |
| 역할 세션(`KADAN_ROLE`이 있다) | Autopilot이 **꺼져 있어도** `--quote "<kyle 원문>"`이 있어야 한다. 그 역할의 마지막 시작 기록 프로필이 `super`가 아니면 거절한다(시작 기록이 없어도 거절). 원문은 다른 `runners` 쓰기와 같은 칸(`quote`·`viaChat`)으로 사건에 남는다. 사람인지 역할 세션인지는 `KADAN_ROLE` 유무로만 정한다 — 역할 이름이 사람 이름(`사람`·`KADAN_USER_NAMES`)과 같아도 역할 세션이다 |
| 위치 인자 | 받지 않는다. `kadan runners migrate undo …`, `migrate --dry-run false`처럼 치면 아무것도 바꾸지 않고 거절한다. 되돌리기는 `--undo`로만 친다 |
| `--dry-run` | 읽기다. Autopilot이 켜진 역할 세션도 원문 없이 친다. 값 없이 쓴 `--dry-run`만 읽기로 본다 |

**앞선 조건** — 하나라도 안 맞으면 저장 전에 거절한다. `--dry-run`의 `checks`가 조건마다 통과·거절과 이유를 알린다.

| 조건 | 통과 | 거절 |
| --- | --- | --- |
| 비교 모드 | 꺼져 있다 | 켜져 있다("먼저 `kadan runners compare off`"). 이주와 되돌리기 모두 프리셋의 `roles`를 고친다 |
| 감시기 | 떠 있는 감시기가 없다 / **지금 살아 있는** 감시기(PID·시작 시각)의 주기 기록에 `runnerSlots` 1 이상 | 살아 있는 감시기의 주기 기록이 없다(다른 PID가 예전에 남긴 표시로는 통과하지 않는다) · 표시가 없다(옛 코드) · 방금 떠서 첫 주기 기록 전이다("잠시 뒤 다시") · 감시기가 2개 이상이다 · 프로세스나 시작 시각을 확인하지 못했다 |
| 대시보드 | 카단의 대시보드 세션이 있든 없든 `127.0.0.1`의 대시보드 포트(이 홈 `quickstart.json`의 `port`, 없으면 기본 8790)에서 요약 응답(`GET /api/dashboard/summary`)을 한 번 읽는다. `runtime.runnerSlots`가 **3 이상** / 세션이 없고 그 포트가 연결을 거부한다(꺼져 있다) | 단계가 모자라거나 칸이 없다(세션 밖에서 단독으로 띄운 옛 대시보드도 여기서 걸린다) · 세션은 살아 있는데 연결하지 못했다 · 시간 초과·HTTP 오류·해석 실패(세션이 없어도 꺼졌다고 보지 않는다) · 세션 유무를 확인하지 못했다 |

대시보드에 필요한 단계 3은 "화면이 다섯 자리를 `machine`에 저장할 줄 안다"는 뜻이다. 지금 코드의 단계가 3이라 이 코드로 다시 띄운
대시보드면 통과한다. **3 미만으로 떠 있는 옛 대시보드면 이주가 거절된다** — `npm run build:gui`와 `kadan restart 대시보드` 뒤에 다시 친다.
**되돌리기(`--undo`)는 감시기·대시보드를 확인하지 않는다**(되돌린 파일은 옛 코드도 읽는다 — 코드를 되돌린 뒤에도 칠 수 있게). 비교 모드와 "누가 치나"는 되돌리기에도 본다.
잠금 밖에서 본 비교 모드는 저장 잠금 안에서 한 번 더 본다(그 사이에 켜졌으면 저장하지 않고 백업도 남기지 않는다).

**이주 절차**

1. 이주 명령과 화면 저장이 든 코드를 받는다(머지).
2. 화면을 빌드하고(`npm run build:gui`) `kadan restart 대시보드`, `kadan restart watch`로 새 코드로 다시 띄운다.
3. 새 코드로 떴는지 본다: 대시보드 화면 맨 아래의 "실행 코드 … · 시작 …", 감시기는 재시작 뒤 첫 주기 기록이 남을 때까지 잠시 기다린다.
4. `kadan runners migrate --dry-run`으로 옮길 값·지울 값·`differs`(활성 프리셋과 달라 파일에서 사라지는 값)와 조건 넷을 본다. `ready`가 `true`여야 한다.
5. `kadan runners migrate --revision N --reason "<이유>"`(역할 세션은 `--quote`도)로 이주한다.
6. 열려 있던 대시보드 탭을 새로 고친다(옛 화면이 들고 있던 아홉 자리 한 벌의 저장은 거절된다).

**이주가 하는 일**(저장 한 번, revision 1 증가)

- 쓰기 전에 원본을 `$KADAN_HOME/runner-settings.before-machine.r<N>.json`(권한 600, `N`은 이주 직전 revision)으로 남긴다. **참고용이다**
  — 프리셋마다 달랐던 옛 값을 손으로 옮길 때 본다. 같은 이름의 파일이 이미 있으면 원본과 **같은 바이트·권한 600**일 때만 그대로 쓰고,
  내용이 다르거나 비었거나 권한이 다르면 **저장 전에 거절**한다(덮어쓰지 않는다. 그 파일을 확인하고 다른 곳으로 옮긴 뒤 다시 친다).
- 활성 프리셋의 다섯 자리를 `machine.roles`로, 활성 프리셋의 `fallback.super`·`watch`·`explain`을 `machine.fallback`으로 옮긴다.
  지금 실제로 쓰이는 값이 활성 프리셋의 것뿐이라 읽기 결과(다섯 자리 값·대체 후보·명령 글)는 이주 전과 같다.
- **모든 프리셋**에서 다섯 자리와 그 대체 후보를 지운다. `machine.migratedFrom`에 어느 프리셋·어느 revision에서 왔는지와 시각을 적는다.
- 사건은 `action: "migrate"`, `scope: "machine"`이고 `preset` 칸이 없다. `before`·`after`는 다섯 자리 한 벌(`{roles, fallback}`)이고,
  `removed`에 프리셋마다 지운 값, `differs`에 활성 프리셋과 달랐던 값, `backup`에 백업 파일 이름, `from`에 출처가 실린다.

**이주로 좁아지는 동작**

- 활성 프리셋을 바꿔도(`kadan runners preset <이름>`) 슈퍼감독·감시 AI·시니어·설명 AI·비서 값은 **더 이상 바뀌지 않는다.** 이 다섯 자리는 `kadan runners set <자리> …`로 기계 공통 값을 고친다.
- 활성이 아닌 프리셋에만 있던 다섯 자리 값은 파일에서 사라진다(`--dry-run`의 `differs`, 이주 사건, 백업 파일에 남는다).
- 슈퍼감독을 `--preset <이름>`·`--work`로 띄워도 그 프리셋의 값이 아니라 기계 공통 값으로 뜬다. 이주 전에 그렇게 띄운 슈퍼감독의 `kadan restart <역할> --model-from-settings`도 기계 공통 값으로 다시 뜬다.
- 프리셋 저장·가져오기·내보내기·복제는 네 자리만 다룬다(위 표).

**다시 치면**: 이미 나뉘어 있으면 "바뀐 것 없음"으로 끝난다(파일·revision 그대로). 프리셋에 다섯 자리 값이 다시 생겨 있으면(옛 코드가 쓴 경우)
`machine` 값은 건드리지 않고 그것만 지운다(revision 1 증가, 사건에 `cleanup: true`와 지운 값).

**설정 파일은 바뀌었는데 원장에 적지 못한 틈**(원장 기록 실패·교체 직후 중단): 이주·정리·되돌리기는 **설정 파일을 바꾸기 직전에** 원장에 적을
사건 전체를 `$KADAN_HOME/runner-settings.migrate-pending.json`(권한 600, "남은 기록")으로 남긴다. 그 기록에는 **교체 뒤 설정 파일 내용의
sha256**(`settingsSha256`)도 함께 적는다. 순서는 남은 기록 쓰기 → 설정 교체 → 원장 기록 → 남은 기록 치우기다. 이 파일이 남아 있으면 다음
이주·되돌리기 명령이 저장 잠금 안에서 **지금 설정 파일의 sha256이 그 값과 같은지** 보고, 같으면 원장을 다시 읽어 **그 revision의 설정 변경
사건이 하나도 없을 때** **먼저 채운다**(revision 그대로, 사건에 `refilled: true`, 이유·원문은 다시 친 명령의 것. 지문 칸은 원장 사건에 싣지 않는다). 두 명령이 함께 와도
한 번만 채운다.

- 남은 기록을 쓰지 못하면 설정을 바꾸지 않고 거절한다(파일·revision 그대로. 이주라면 그때 만든 백업 파일은 남고 다음 이주가 그대로 쓴다).
- 지금 설정 파일의 sha256이 남은 기록의 값과 다르면 그 기록은 지금 파일의 결과가 아니다 — 다음 실행이 버리고(치우고) 지금 파일 기준으로
  정상으로 진행한다. 설정 교체 전에 끊긴 경우, 교체 뒤에 다른 쓰기가 설정을 바꾼 경우(같은 revision 번호를 다른 쓰기가 가져간 경우 포함),
  지문 칸이 없는 기록이 여기에 든다. revision 번호만으로는 가리지 않는다.
- 지문이 같아도 **그 revision의 설정 변경 사건이 원장에 이미 하나라도 있으면**(종류 불문) 채우지 않고 남은 기록을 버린다. 지문은 내용이
  같은지만 보므로, 다른 명령(예: 프리셋 가져오기)이 바이트까지 같은 파일을 만들고 원장에 적혔으면 그 revision은 그 명령의 것이다.
  채우는 조건은 "지문 일치"와 "그 revision의 원장 사건 없음" 둘 다다.
- 그래서 원장 기록이 실패한 정리·되돌리기 뒤에 다른 쓰기가 설정을 먼저 바꾸면, 그 정리·되돌리기 사건은 채워지지 않는다(이주 사건은 아래의
  검증된 백업 길로 채운다). 원장 기록 실패를 보면 다른 설정 변경보다 먼저 같은 명령을 다시 친다.
- 채운 뒤 더 할 일이 없으면 결과는 `refilled: true`이고, 그다음부터는 "바뀐 것 없음"이다.
- 채운 뒤 할 일이 남아 있으면(예: 그 사이 프리셋에 다섯 자리 값이 다시 생김) 이어서 한다. 다시 친 `--revision`이 옛 값이면 채우기만 하고
  결과의 `next`가 다음에 칠 명령을 알린다(오류로 끝나지 않는다).
- 남은 기록 파일이 없는데 `machine.migratedFrom`의 이주 사건이 원장에 없으면, 이주를 다시 칠 때 **검증된 백업**(권한 600, 이주 직전의
  revision·활성 프리셋, `machine` 칸 없음)에서 지운 값을 읽어 채운다. 백업이 없거나 검증에 실패하면 채우지 않고 거절한다(지운 값 없는 사건을
  만들지 않는다). 되돌리기는 이 경우에도 막지 않는다.
- 남은 기록 파일은 손으로 지우지 않는다. 읽을 수 없으면 명령이 그 파일을 확인하라고 알리고 멈춘다.

**되돌리기(`--undo`)**: **지금의** `machine.roles`·`machine.fallback`을 모든 프리셋에 다시 적고 `machine`을 지운다. 이주 뒤 기계 공통에서
고친 값이 그대로 실리고, 기계 공통에서 비워 둔 자리(예: 비서)와 빈 대체 후보 목록은 모든 프리셋에서도 비운다. 프리셋·모델 등록·즐겨찾기 등
다른 칸은 그대로다. 사건은 `action: "migrate-undo"`이고 `before`·`after` 꼴은 이주와 같다. `machine` 칸이 없는 파일에서는 "바뀐 것 없음"이다.

| 상황 | 방법 | 잃는 것 |
| --- | --- | --- |
| 이주 뒤 마음이 바뀜 | `kadan runners migrate --undo …` | 이주 전에 프리셋마다 달랐던 값(백업 파일·이주 사건의 `removed`에서 손으로 옮긴다). 이주 뒤 변경은 남는다 |
| 코드를 되돌려야 함(PR revert) | **먼저** `--undo`, 그다음 revert | 같음 |
| 순서를 놓침(코드는 옛것, 파일에는 `machine`) | 이주 명령이 있는 커밋의 작업 폴더에서 `node <그 폴더>/src/cli.mjs runners migrate --undo …`를 친다. **백업 파일로 통째 교체하지 않는다** — 이주 뒤 저장한 프리셋·모델 등록·즐겨찾기·revision이 함께 되돌아간다 | 같음 |
| 이주를 아예 안 함 | 아무 일도 없다. 옛 모양 파일은 계속 쓸 수 있다 | 없음 |

**새 설치**: `kadan runners init`이 새로 만드는 파일은 처음부터 `machine` 칸을 두고 슈퍼감독 값을 거기에 채운다([기본 프리셋](#기본-프리셋)).
이미 있는 파일은 건드리지 않는다 — 옛 모양 파일을 나누는 길은 이주 명령뿐이다.

## 명령

> Autopilot이 켜진 동안 역할 세션(`KADAN_ROLE`)은 아래 쓰기 명령을 `--quote "<kyle 원문>"` 없이 쓰면 거절된다(읽기는 그대로). 원문이 있으면 통하고 `runner-settings` 사건에 `quote`·`viaChat: true`·`by`가 남는다. [Autopilot 단계표](autopilot-levels.md)

```sh
kadan runners init --reason <이유>          # PATH에서 설치가 감지된 실행기의 틀을 옮겨 처음 만들고 기본 프리셋을 채운다([기본 프리셋](#기본-프리셋))
kadan runners set worker --runner codex --model <모델> --effort <강도> --revision N --reason <이유>
kadan runners show                          # 역할별 값과 채워질 실행 명령
kadan runners runner claude --spawn '<명령 틀>' --revision N --reason <이유>      # 실행기 명령 틀(래퍼 포함)
kadan runners model claude <모델> --efforts <강도,…> --revision N --reason <이유>  # 목록 파일이 없는 실행기의 실측 모델
kadan runners model claude <모델> --remove --revision N --reason <이유>  # 등록 모델 빼기(역할 값·대체 후보·추가 검수자·즐겨찾기가 쓰는 모델은 거절하고 쓰는 곳을 모두 적는다. codex는 목록 파일이라 거절)
kadan runners block <모델> --roles reviewer --revision N --reason <이유>      # 정책 차단(역할 생략 시 모든 역할). 막은 범위에서 그 모델을 쓰는 자리를 표준 오류로 알린다
#   이미 막은 모델을 또 막으면 역할을 합친다(reviewer 뒤 worker → 둘 다). 모든 역할로 막은 모델은 역할을 줘도 좁아지지 않는다.
#   block·unblock은 모르는 옵션(--roles=reviewer, --role, --dry-run 등)·모델 이름 뒤의 남은 값·두 번 준 --roles·빈 --roles를 저장 전에 거절한다.
kadan runners unblock <모델> [--roles reviewer] --revision N --reason <이유>  # 차단 풀기(역할 생략 시 통째로). 출력의 summary에 풀린 역할과 남은 차단이 한 줄로 나온다
#   모든 역할로 막은 모델에서 일부 역할만 풀어도 자유 세션(solo)은 계속 막힌다. solo까지 풀려면 --roles 없이 통째로 푼다(solo만 따로 푸는 명령은 없다).
#   남은 역할을 모두 풀어도 항목이 지워져 solo가 풀린다. 처음부터 역할을 정해 막은 모델은 solo를 막지 않는다.
kadan runners preset A --revision N --reason <이유>          # 활성 프리셋 전환(있는 프리셋만)
kadan runners preset add fast [--from A] --revision N --reason <이유>   # 프리셋 만들기: 원본(기본은 활성 프리셋)의 roles·fallback 복사
kadan runners preset rename fast quick --revision N --reason <이유>      # 이름 바꾸기(활성이면 활성 이름도 따라간다. 열린 업무가 쓰는 프리셋은 거절)
kadan runners preset remove quick --revision N --reason <이유>           # 지우기(활성 프리셋·열린 업무가 쓰는 프리셋은 거절)
kadan runners export fast [--out <파일>]       # 프리셋 한 벌을 JSON으로 내보낸다(기본은 표준 출력). 설정·원장은 바꾸지 않는다
kadan runners import <파일> [--as <이름>] --revision N --reason <이유>   # 프리셋 한 벌만 더한다(활성화하지 않는다)
kadan runners fallback worker --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>  # 폴백 순서 전체(빈 글이면 비움)
kadan runners fallback worker-hard --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>  # 어려운 일 작업자 자리의 대체 후보(자리가 차 있을 때만)
kadan runners set secretary --runner codex --model <모델> --effort <강도> --revision N --reason <이유>  # 비서 자리([비서 자리](#비서-자리)). 비우기는 --clear
kadan runners favorite --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>  # 즐겨찾기 전체(빈 글이면 비움)
kadan runners extra-reviewers --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>  # 추가 검수자 목록 전체(순서=우선순위, 빈 글이면 비움)
kadan runners migrate --dry-run             # 다섯 자리를 기계 공통(machine)으로 나누기 전 미리 보기([이주](#이주-kadan-runners-migrate)). 이주는 --revision N --reason, 되돌리기는 --undo
kadan start <역할> --profile worker          # --cmd 없이: 설정의 명령으로 띄운다
kadan start <역할> --profile worker --cmd '<명령>' --reason <이유>   # 설정과 다른 명령
kadan start <역할> --profile worker --fallback 2 --reason <이유>   # 2번 폴백으로 띄운다
kadan start <역할> --profile worker --difficulty hard   # 어려운 일 작업자 자리의 명령으로 띄운다([어려운 일 작업자 자리](#어려운-일-작업자-자리))
kadan start <역할> --profile worker --difficulty hard --fallback 1 --reason <이유>   # 그 자리의 1번 대체 후보로 띄운다
```

- 역할은 실행기·모델·추론 강도 세 값으로 정한다. 실행기가 명령 틀을 정하고, 모델·강도가 틀을 채운다.
- **막은 모델은 설정값으로도 띄우지 않는다**(2026-12-24). 모델을 막아도 프리셋 값과 폴백 목록은 지워지지 않는다.
  그래서 설정값 `kadan start`와 `--fallback N`은 고른 모델이 그 자리에서 막혔으면 세션을 만들기 전에 종료 코드 2로 거절하고, 이유와 할 일(설정값·목록 바꾸기, `runners unblock`, `--as`)을 한 줄로 알린다.
  비교 중인 프리셋이면 `runners compare off`를 먼저 하라고 알리고, 거절된 시작은 비교 예약(`compare-pick`)을 남기지 않는다.
  다음 폴백으로 스스로 내려가지 않는다. 사람이 직접 준 `--cmd`와 이미 떠 있는 역할의 창 다시 열기는 막지 않는다.
- **강도가 빈 값으로도 띄우지 않는다**(2026-12-25). 실행기 틀에 `{effort}` 자리를 나중에 더해도 전에 저장한 강도 없는 값은 그대로 남는다.
  그래서 설정값 `kadan start`와 `--fallback N`은 틀에 `{effort}`가 있는데 고른 값에 강도가 없으면 세션을 만들기 전에 종료 코드 2로 거절하고, 강도를 채우는 명령을 알린다.
  `runners runner`는 틀을 그대로 저장하되, 그 실행기를 쓰는 강도 빈 자리(모든 프리셋·기계 공통·대체 후보·추가 검수자)를 경고 한 줄로 알린다(stderr, 결과와 원장 사건의 `warnings`).
  대시보드의 **명령 표 저장**도 같은 경고를 그 표 아래에 보인다.
  `kadan take`로 agy 대화를 이어 열 때도 `resume` 틀에 `{effort}`가 있는데 강도가 없으면 세션을 만들기 전에 종료 코드 2로 거절하고 `--effort <강도>`를 적으라고 알린다(2026-12-28).
  직접 준 `--cmd`와 `{effort}`가 없는 틀은 막지 않는다. 감시 AI·시니어는 틀을 쓰지 않고 강도가 비면 `max`로 부르므로 경고에 넣지 않는다.
- `set`은 목록에 없는 모델, 지원하지 않는 강도, 정책으로 막은 모델, 작업자와 같은 계열의 검수자를 거부한다. 모르는 계열끼리는 막지 않는다.
- 모든 변경은 원장에 `runner-settings` 사건으로 남는다(`by`·`t`·`revision`·`before`·`after`·`reason`).
- CLI와 대시보드의 동시 저장은 같은 파일 잠금 안에서 revision을 확인한다. 먼저 저장한 변경을
  덮어쓰지 않으며, 충돌한 쪽은 최신 설정을 다시 읽고 저장해야 한다. 잠금은 최대 5초 기다리고
  풀리지 않으면 실패한다. 원인을 모르는 잠금을 자동으로 지우지 않는다.
- `start`의 start 기록에는 `launchSource`(`settings`/`override`/`fallback`), `settingsRevision`을 남긴다. `override`면 `overrideReason`과 그때의 설정 명령(`settingsCmd`)도 남긴다. `fallback`이면 `fallbackIndex`·`fallbackReason`·`settingsPreset`과 1순위 명령(`settingsCmd`, 있으면)을 남긴다.
- 설정 파일이 없으면 `start`는 예전처럼 `--cmd`가 필요하다. 인계 후임 생성은 선임 명령을 이유("인계: 선임 실행 명령 유지")와 함께 그대로 쓴다.
- `work auto-configure`는 작업자·검수자 세션을 실제로 띄운 모델의 계열이 같으면 거부한다.
- 설정을 바꿔도 떠 있는 세션은 그대로다. 다음 발령부터 적용된다. 검수자 `start --for`는 다른 계열의 첫 후보를 고른다. 그 밖의 대화형 역할은 자동 폴백을 하지 않는다(감시 AI는 아래 [감시 AI](#감시-ai)). 다만 떠 있는 옛 세션에 카드를 보내는 것은 아래 [옛 세션 발령 막기](#옛-세션-발령-막기)가 막는다.

## 비교 모드

여러 프리셋의 작업자를 번갈아 띄운다. 비교 모드가 하는 일은 **돌려 고르기(프리셋 선택)** 하나다.
성과 보고서(`kadan runners report`, 대시보드 **결과 보기**)는 비교 모드와 무관하게 모든 발령을
실제 조합별로 집계한다(아래 [보고서 읽기](#보고서-읽기)). 기본 모드는 `activePreset`을 쓰고,
비교 모드는 목록에서 예약 수가 가장 적은 프리셋을 쓴다. `activePreset`은 바뀌지 않는다.
비교 설정이 없는 옛 파일은 기본 모드로 읽힌다.

```sh
kadan runners compare on --presets 기준,빠름,새모델 --revision N --reason '작업자 비교'
kadan runners compare show
kadan runners compare off --revision N --reason '비교 종료'
kadan runners report
kadan runners report --since 2026-10-27T00:00:00Z --until 2026-11-03T00:00:00Z --json
```

- 켜기·끄기는 기존 설정 잠금, revision 대조, 이유 기록을 쓴다. 켤 때 목록의 모든 프리셋에
  작업자·검수자 값이 있는지, 모델·강도·차단 정책·서로 다른 계열 조건을 검사한다.
- 최상위 `compare`는 `enabled`, `presets`, `enabledAt`(회차)과 조회 경계
  `afterRowid`, `historyStartRowid`를 담는다. 다시 켜거나 목록을 바꾸면 새 회차다.
- 새 `start --profile worker`만 고른다. 설정 변경과 같은 짧은 잠금 안에서 현재 회차의
  `compare-pick` 예약을 세고, 동률이면 목록 순서로 선택한다. 잠금은 예약 기록 직후 풀고 세션을 만든다.
  설정이 깨졌으면 다른 프리셋으로 우회하지 않고 실패한다. `--cmd`, `--fallback`, 재사용,
  다른 프로필은 예약을 만들지 않는다. 예약 자체는 설정 revision을 올리지 않는다.
- `start --profile reviewer --for <작업자>`는 작업자 start에 남긴 프리셋의 검수자를 고른다.
  비교 작업자·검수자의 start에는 `compareMode`, `settingsPreset`, `pickId`가 남고,
  카드 발령 send에도 이 값과 실제 실행기·모델·강도(`runnerChoice`), 검수 대상(`reviewFor`)을 보존한다.
  발령 검사는 그 세션의 프리셋을 대조하므로 `--allow-old-runner`가 필요 없다.
  비교 모드를 꺼도 살아 있는 비교 세션은 같은 프리셋 기준이며, 값이 달라지면 발령을 거절한다.
- 켜진 목록의 프리셋은 이름 바꾸기·삭제·역할 변경·한 벌 가져오기로 덮어쓰기를 거절한다.
  그 프리셋이 쓰는 모델 차단도 거절한다. 오류 안내대로 먼저 `kadan runners compare off`를 실행한다.
  목록 밖 프리셋 편집과 활성 프리셋 전환은 가능하다.
  비교 프리셋의 `runners fallback --preset`과 실행기 명령틀(`runners runner --spawn`) 변경은 막지 않는다.
  명령틀을 바꾸면 살아 있는 비교 세션 발령은 `compare-choice-changed`로 거절된다.
- 명시 명령(`--cmd`)·폴백으로 시작한 작업자 또는 검수자에는 `compareMode`를 붙이지 않는다. `--for`가
  검수자 대체 후보로 내려간 경우도 같다. 보고서는 이런 발령을 빼지 않고 표시가 붙은 별도 행으로 센다.

### 보고서 읽기

대시보드의 **실행 모델 설정 → 비교 모드**에서 프리셋을 체크하고 위로·아래로 순서를 정한 뒤
이유를 적어 켜거나 목록을 적용한다. 목록 적용은 새 회차를 시작하며, 끄기도 이유가 필요하다.
비교 중인 프리셋의 편집·이름 변경·삭제·가져오기 덮어쓰기는 먼저 끄라는 안내와 함께 잠긴다.
**결과 보기**를 누르면 CLI와 같은 계산 결과(조합별 성과, 최근 14일)를 읽는다. 비교 모드가 꺼져 있어도 같다.
자동 갱신은 하지 않으며, 원격 읽기 전용에서도 결과를 볼 수 있다(설정 조작은 숨기고 서버도 막는다).
GET `/runners/compare`는 현재 상태·뽑힌 수, GET `/runners/compare-report`는 결과를 제공한다
(`?since=`·`?until=` ISO 시각을 받는다).
POST `/runners/compare`는 다른 설정 쓰기와 같은 출처·토큰·revision·이유 검사를 거친다.

`compareReport(home, {since, until})`를 CLI와 화면이 함께 쓴다. 요청 때만 계산하며 저장하지 않는다.

**무엇을 세나.** 비교 모드를 켰든 껐든, 설정대로 띄웠든 `--cmd`·폴백으로 띄웠든, 카드 발령(send)에 남은
실제 조합 `runnerChoice`(실행기/모델/강도)로 묶는다. 프리셋 이름은 묶는 기준이 아니라 그 행에 섞인 이름을
보이는 참고 표시다. 발령에 고정한 값만 쓰므로 세션이 종료되어도 집계되며, 현재 PID나 현재 프리셋 값으로
과거 표본을 추정하지 않는다. 이 값은 2026-10-27T04:19Z 발령부터 남는다.

**난이도.** 업무의 난이도는 **첫 구현 발령(send)의 `difficulty`**다(칸이 없는 옛 발령은 보통). 묶는 기준은 검수자 묶음 → 난이도 → 작업자 조합(+띄운 방식 표시)이고, `--json` 행에 `difficulty`(`normal`|`hard`)가 있다. 어려움 표본이 하나도 없으면 텍스트 출력은 이전과 같고, 있으면 검수자 묶음 안에서 `난이도 보통`·`난이도 어려움`으로 나뉜다. `--cmd`로 띄운 작업자의 어려움 카드도 어려움 쪽 `[명시 명령]` 행으로 간다. 보통으로 시작한 업무에 뒤늦게 어려움 작업자 발령(구현·수정)이 생기면 섞임 사유 **난이도 올림**이 붙어 지표에서 빠진다(조합이 바뀌면 **작업자 변경**이 함께 붙는다). 어려움으로 시작한 업무의 뒤 수정 카드가 보통이어도 조합이 같으면 섞임이 아니라 어려움 표본이다. 읽는 범위는 그대로다(send 기록의 칸 하나).

**기간.** `--since ISO`부터 `--until ISO`까지다. 둘 다 없으면 최근 14일이고, `--until`만 주면 그 앞 14일이다.
비교 회차 경계는 더 이상 기본 기간이 아니다. 한 회차만 보려면 `kadan runners compare show`의 `enabledAt`을
`--since`로 준다(끝난 회차는 다음 회차의 `enabledAt`을 `--until`로).
업무의 기간 포함 여부는 그 업무 **첫 구현 발령(send) 시각**으로 정한다. 기간 전에 시작한 업무는 기간 안에
수정·재발령이 있어도 표본이 아니다. `--until`은 업무를 고르기만 한다. 고른 업무의 검수·완료는 끝 시각 뒤의
기록까지 읽어 조회 시점 결과로 센다(끝 시각에서 자르면 그 뒤에 통과한 업무가 미통과로 보인다).

- 검수자의 실행기·모델·강도별로 별도 묶음을 만들고 그 안에 작업자 조합 행을 둔다.
  다른 검수자 묶음끼리 순위를 매기지 않는다. 각 행에 프리셋 이름·업무·카드 ID를 표시한다.
  검수 발령이 아직 없거나 검수 없이 닫힌 업무는 **검수 발령 없음** 묶음에 둔다
  (비교 예약에 검수자가 적혀 있으면 그 값). 강도가 기록되지 않은 조합은 "강도 미기록"으로 따로 둔다.
- **띄운 방식 표시**: 설정대로 띄운 발령(`launchSource`가 `settings`, 검수자의 `review-for`)만 있는 업무는
  기본 행이다. `--cmd`(`override`)나 폴백(`fallback`)으로 띄운 발령이 하나라도 섞인 업무는 같은 조합이라도
  기본 행에 합치지 않고 **[명시 명령]**·**[폴백]**·**[명시 명령·폴백]** 표시가 붙은 별도 행에서 같은 지표로 센다.
- **표본 / 독립**: 구현 실행 수 / 업무 수. 업무당 독립 표본은 하나다.
  구현(implementation) 실행이 없는 업무(조사·배포 단계만 있는 업무)는 표본이 아니다.
- **첫 왕복 통과**: 완료된 독립 업무 중 구현 실패 없이 업무 왕복 수가 1인 업무의 비율.
  미통과 갈래가 있는 열린 업무(open·hold)는 분모에서 뺀다.
  failed 열은 업무 상태와 무관하게 센다. failed가 있는 업무는 첫 왕복 통과로 세지 않으며,
  분모 포함 여부는 다른 업무와 같은 규칙(모든 갈래 pass 또는 업무 닫힘)을 따른다.
  검수 changes는 통과로 세지 않는다. 검수가 없으면 통과를 추정하지 않는다.
  **검수 발령 없음** 묶음은 이 칸을 "0/20" 같은 비율 대신 **검수 없음**으로 보인다(검수 실패율이 아니다).
  `--json`의 숫자 칸은 그대로다.
- **왕복 중앙 / 구현 시간 중앙**: 같은 작업자 역할의 구현·수정은 한 갈래다. 모든 갈래가 pass해야 업무가 통과하며,
  업무 왕복 수는 `갈래별 첫 pass 라운드 중 최댓값 - 가장 이른 구현 라운드 + 1`이다.
  한 갈래라도 pass가 없으면 왕복 수는 비운다. 업무의 마지막 상태가 open·hold면
  진행 중으로 분모에서 빼고, done·cancelled면 통과 못 한 업무로 분모에만 넣는다.
  구현 done 뒤 검수가 없거나 changes 뒤 수정이 없거나 검수 결과가 exception 등이어도 같은 규칙이다.
  구현 시간은 첫 구현 라운드의 첫 send→첫 done이며, 같은 라운드의 병렬 구현끼리만 중앙값으로 합친다.
  이렇게 구한 업무별 값으로 완료 업무들의 중앙값을 낸다.
  라운드를 모르면 값이 비며, 실패한 구현도 측정된 실행 시간은 포함한다.
- **섞임**: 한 업무 안에서 조합이 바뀌면 한 조합의 성과로 셀 수 없어 지표에서 빼고, 그 행에 사유별 업무 수와
  업무 목록을 보인다. 사유는 **중간 교체**(실행 도중 `cmd`가 있는 새 start — `cmd`가 빈 재사용은 아님),
  **작업자 변경**(구현·수정 발령의 조합이 서로 다름), **검수자 변경**이며 한 업무에 여럿일 수 있다.
  수정(fix) 발령은 표본으로 세지 않지만 조합이 바뀌었는지는 함께 본다. 조합은 실행의 첫 발령만이 아니라
  **모든 발령**을 비교한다. 같은 실행을 다른 모델·강도의 새 역할로 다시 보내면 섞임이고,
  같은 조합으로 다시 보낸 것은 그대로 표본이다.
- **귀속 불명**: 발령에 `runnerChoice`나 띄운 방식(`launchSource`)이 없거나, 검수 발령이 어느 구현의 것인지
  확정하지 못하면(`reviewFor`가 없는 검수가 둘 이상인 업무 등) 추정하지 않고 업무 수와 목록만 보인다.
  읽은 업무 어디에도 연결되지 않는 카드 발령 수도 함께 보인다. `reviewFor`는 검수자를
  `start --profile reviewer --for <작업자>`로 띄웠을 때만 남는다. `--for` 없이 띄운 검수자가 한 업무를
  여러 번 검수하면 그 업무는 여기에 들어간다(검수 1번·구현 1개뿐인 업무는 연결이 확실해 그대로 센다).
- **예약만 있고 시작 없음**: 기간 안의 비교 예약(`compare-pick`) 중 작업자 start가 없는 것의 수.
  아직 시작 중인지 시작에 실패했는지는 예약만으로 판정하지 않는다.

**조회 비용.** 보고서는 누를 때만 계산하고 캐시는 두지 않는다. 대신 읽는 범위가 원장 전체가 아니라
기간에 비례한다. 발령 스트림(system·mail·tasks)의 `t`를 rowid로 이분 탐색해 기간 시작에 해당하는 하한을
구하고(조회 약 18번) `events.rowid > ?`로 그 뒤만 읽는다. 관련 업무·카드는 `heads`의 stream 키로 읽는다.
원장이 10배가 되어도 같은 기간이면 읽는 행 수는 같고 하한 탐색이 3~4번 늘 뿐이다. 기간을 10배로 늘리면
읽는 행도 10배다. rowid 순서와 사건 시각은 조금 어긋날 수 있어(2026-11-10 운영 원장의 발령 스트림 최대
역전 약 5.6분) 하한은 기간 시작보다 1시간 앞에서 잡고, 포함 여부는 시각으로 다시 거른다. 1시간보다 더 늦게
적힌 옛 시각 사건(예: 옛 기록을 나중에 옮겨 넣은 경우)이 생기면 그 앞의 발령을 놓칠 수 있다.
기간 전에 시작한 업무는 실제 발령 기록으로 가려낸다. 읽은 범위에 발령이 없는 구현 실행마다, 그 카드가
만들어진 행(`cards` 스트림 첫 행의 rowid)부터 하한까지에서 그 실행의 send가 있는지 찾고 첫 발령에서 멈춘다.
카드 생성이나 담당 지정은 발령의 근거로 쓰지 않으므로, 담당만 정하고 발령하지 않았거나 취소한 옛 카드가 있어도
그 업무는 그대로 센다. 이 조회는 그런 구현 실행이 있을 때만 돌고 범위는 "그 카드 생성~하한"이다. 발령된
카드는 대개 생성 직후에 멈추지만, 끝내 발령되지 않은 아주 오래된 카드가 있으면 그 카드 나이만큼 훑는다.
옛 `ledger.jsonl` 스트림(2026-09-16 이전)은 읽지 않는다. 예약 세기(돌려 고르기)는 지금처럼 최근 회차 경계(`afterRowid`)부터 읽는다.
기존 `start`의 전체 `readLedger` 비용은 그대로 남는다. SQL 실행 계획 시험은 `tests/compare-report.test.mjs`에 있다.

남은 작업: 검수자 품질 지표, failed의 환경·절차·품질 분류, 기존 start 전체 읽기 개선.
토큰 추적과 옛 수동 시험군 데이터 이전은 이번 기능에 포함하지 않는다.

## 업무별 프리셋 지정

기계 전체의 `activePreset`을 바꾸지 않고, 특정 업무(또는 단일 세션)만 다른 프리셋의 역할 값·폴백·어려운 일 작업자 자리(`worker-hard`)로 띄운다.

```sh
kadan work create 저장소/work-id ... --preset fast          # 업무에 프리셋 지정
kadan work update 저장소/work-id --revision N --preset "" --note '기본 프리셋 복귀'  # 지정 비우기
kadan start <감독> --profile conductor --work 저장소/work-id   # 업무 프리셋으로 띄우기
kadan start <작업자> --profile worker --preset fast           # 프리셋 직접 지정
kadan start <작업자> --profile worker --difficulty hard --preset fast
kadan start <작업자> --profile worker --preset fast --fallback 1 --reason '1순위 한도'
kadan start <검수자> --profile reviewer --for <작업자>         # 작업자의 지정 프리셋 상속
```

- **업무 저장**: `work create --preset <프리셋>`·`work update --preset <프리셋>`은 저장 직전 `runner-settings.json`에 그 프리셋이 있는지 확인한다. 설정이 없거나 프리셋이 없거나 빈 값이면 종료 코드 2로 거절한다. `work update --preset ""`은 지정을 비운다. `work list`·`work show`에 `preset`이 표시되며, `automatic-review`의 `workStamp`에도 포함되어 블록 도중 프리셋을 바꾸면 경계가 감지한다.
- **세션 시작**: `start --preset <프리셋>`·`start --work <업무키>`는 세션 생성 전에 충돌·오류를 종료 코드 2로 거절한다(둘 동시 지정, 빈 값, 살아 있는 세션 재사용, `--cmd` 병용, `worker|reviewer|conductor|super` 밖 프로필, 없는 업무, 없는 설정·프리셋, 해당 역할 값 없음). `--work`가 가리키는 업무에 `preset`이 비어 있으면 기존 동작(활성 프리셋·비교 모드)을 따른다.
- **검수자(`--for`)**: 작업자가 지정 프리셋으로 떴으면 `--for`는 그 프리셋에서 다른 계열 검수자를 고른다(명시 `--preset`/`--work`가 작업자 프리셋과 다르면 거절).
- **원장**: 새 `launchSource` 값은 만들지 않는다(`settings`·`fallback`·`review-for` 유지). 지정 프리셋으로 띄운 `start`에 `settingsPreset`·`runnerChoice`와 함께 `presetSource`(`work`|`preset`|`review-for`)·(`--work`이거나 그 작업자를 상속한 경우 `presetWorkKey`)를 남긴다. 카드 발령 `send` 원장은 기존처럼 `settingsPreset`·`runnerChoice`·`launchSource`를 보존한다.
- **발령 검사(`runnerGuard`)와 실패 닫힘**: 기대 프리셋 우선순위는 **(1) 연결된 업무의 `preset` → (2) 비교 모드 세션의 `settingsPreset` → (3) 업무 밖 단독 카드이면서 지정 프리셋 세션의 `settingsPreset` → (4) 활성 프리셋(`activePreset`)**이다. 프리셋이 비어 있는 업무는 (4) 활성 프리셋 기준이므로 다른 프리셋 세션을 섞어 보내면 거절한다. (1)~(3)처럼 고정 프리셋이 있을 때 설정 파일 없음·삭제된 프리셋·역할 값 없음은 모두 `settings-unreadable`로 실패 닫힘 거절한다. 업무·단독 세션 고정일 때는 그 프리셋의 `fallback` 목록과 `worker-hard` 자리를 대조하며, 거절·경고 문구에 `프리셋 <이름>`·`--preset <이름>`을 표시한다.
- **비교 모드와 겹칠 때**: 비교 모드가 켜져 있어도 명시 프리셋(`--preset` 또는 `work.preset`이 있는 `--work`)이 우선하며 `compare-pick` 예약을 만들지 않는다(`compareMode`·`pickId` 없음). 프리셋 미지정 업무는 기존 비교 모드를 그대로 따른다. 성과 보고서(`kadan runners report`)는 기존처럼 `send.runnerChoice`로 정상 집계한다.
- **이어가기·한도 안내**: `restart`·`reopen`은 `presetSource`가 있는 세션의 `presetSource`·`settingsPreset`·`presetWorkKey`를 새 `start`에 이어 적는다. `restart --model-from-settings`는 지정 프리셋에서 역할 값을 읽고(삭제·누락 시 끄기 전 거절), 한도 경보의 대체 후보 안내(`watch-limit-fallback`)는 지정 프리셋의 폴백 목록을 보고 `--preset <이름>`을 붙인다.

### 업무를 만들 때 기본 프리셋 고정

기본(활성) 프리셋을 바꾸면 열린 업무의 떠 있는 작업자·검수자가 한꺼번에 옛 세션으로 거절되어, 감독이 모두 껐다 다시 띄워야 했다. 그래서 업무를 만드는 순간의 기본 프리셋 이름을 업무에 적어 둔다. **기본 프리셋 전환은 그 뒤에 만드는 업무부터 적용된다**(2026-11-27 [kyle] "새 업무부터").

- **언제 고정하나**: `work create`(대시보드의 업무 만들기 포함)에 `--preset`이 없고, 설정 파일이 있고, 비교 모드가 꺼져 있고, 기본 프리셋에 작업자·검수자 값이 다 있을 때다. 업무의 `preset`에 그때의 `activePreset` 이름을 적고 `presetAuto: true`를 함께 남긴다. 사람이 `--preset`으로 준 업무에는 `presetAuto`가 없다. `work show`·`work list`와 생성 기록(history 첫 줄)에 그대로 보이고, `work create`는 stderr에 `기본 프리셋 <이름>을(를) 이 업무에 고정했다` 한 줄을 낸다.
- **고정하지 않는 경우**(지금처럼 `preset` 없이 만들고 활성 프리셋을 따른다): 설정 파일이 없다 · 비교 모드가 켜져 있다(적으면 `start --work`가 비교 예약을 건너뛴다) · 설정 파일을 읽지 못한다(고정 때문에 업무 생성이 실패하지 않는다) · 기본 프리셋에 작업자나 검수자 값이 비어 있다(값이 빈 프리셋을 고정하면, 지금은 검사 없이 가던 발령이 지정 프리셋 규칙에 따라 "역할 값 없음"으로 거절된다).
- **소급하지 않는다**: 이미 있는 `preset` 빈 업무는 그대로 활성 프리셋을 따른다. 고정하려면 `kadan work update <업무> --revision N --preset <이름> --note <이유>`.
- **고정을 풀거나 바꾸기**: `work update --preset <다른 이름>` 또는 `--preset ""`(비우면 활성 프리셋을 따른다). 사람이 손댄 뒤에는 `presetAuto`가 사라진다.
- **같은 프리셋 안의 값을 바꾸면** 고정한 업무도 다음 발령부터 새 값과 대조한다. 고정하는 것은 이름뿐이다.
- **고정된 업무에 새 작업자·검수자를 띄울 때는 `--work <업무키>`를 붙인다.** `kadan start <역할> --profile worker --work <업무키>`는 업무의 프리셋으로 뜨고 발령이 통과한다. `--work` 없이 띄우면 그때의 기본 프리셋으로 떠서, 기본을 바꾼 뒤에는 **반대로 그 업무 카드가 거절된다**(조치 줄이 `--preset <업무 프리셋>`을 알려 준다). `--work` 없이 한 다시 띄우기·대체 후보 교대도 같다.
  - `--work`(또는 `--preset`) 없이 뜬 세션은 시작 기록에 지정 프리셋 표시(`presetSource`)가 없다. 그래서 `restart --model-from-settings`와 한도 경보의 대체 후보 안내는 그 세션을 **지금의 기본 프리셋** 기준으로 본다. 기본을 바꾼 뒤 고정 업무에서 이 둘을 쓰면 업무 프리셋과 다른 모델이 되어 발령이 거절될 수 있으니, 그때는 `kadan stop` 뒤 `--work <업무키>`로 새로 띄운다.
  - `--work` + `--fallback N`: 업무 프리셋의 대체 후보 N번으로 뜨고, 발령은 대체 후보 경고로 통과한다.
  - 검수자 `--for <작업자>`: 작업자가 `--work`(또는 `--preset`)로 떴으면 그 프리셋을 물려받는다. 작업자가 `--work` 없이 뜬 옛 세션이면 `--for`만으로는 그때의 기본 프리셋 검수자가 뜨므로 `--for <작업자> --work <업무키>`를 함께 준다.
- **비교 모드를 나중에 켜도** 이미 고정된 업무는 고정 프리셋 기준이다(업무 지정이 비교 세션보다 먼저). 비교는 켠 뒤에 만든 업무부터 들어간다.
- **업무 프리셋·작업자-검수자 짝을 라운드 도중에 바꾸지 않는다.** 바꾸면 새 짝은 다음 라운드부터 쓴다. 한쪽만 새로 띄우면 작업자와 검수자가 같은 회사 모델이 될 수 있는데, 발령 입구의 계열 겹침 검사는 경고와 기록만 남기고 막지 않는다. 검수자는 `--for <작업자>`로 띄워 실제 작업자와 다른 계열을 고르게 한다.
- **미리 만들어 둔 미착수 업무**도 만든 시점의 프리셋에 고정되어 있다. 기본을 바꾼 뒤 새 기본으로 돌리려면 `work update --preset`으로 바꾼다.

## 기본 프리셋

처음 `kadan runners init`을 할 때만 만든다. 설정 파일이 이미 있으면 거절하므로 운영 중인 설정에는 아무것도 소급하지 않는다.

- **감지**: `kadan init`과 같은 `detectRunners`(PATH에서 `which codex`·`which claude`)다. 감지된 실행기만 등록한다. `agent-runners.json`에 적힌 그 밖의 실행기는 감지 대상이 아니라 적힌 대로 등록한다. 하나도 감지되지 않으면 파일을 만들지 않고 거절한다(설치 뒤 다시 init).
- **어디에 채우나**: 새 파일은 처음부터 `machine` 칸을 둔다. 작업자·일반감독은 `기본` 프리셋에, 슈퍼감독은 `machine.roles`에 채운다(프리셋에는 네 자리만).
- **codex**: `~/.codex/models_cache.json`(또는 `KADAN_CODEX_MODELS_CACHE`)의 숨김(`visibility: hide`)이 아닌 첫 모델과 그 모델의 기본 강도로 작업자·일반감독·슈퍼감독을 채운다. 모델 이름은 코드에 없다. 목록이 아직 없으면(codex를 한 번도 안 돌린 기계) 등록만 하고 역할은 비우고 안내를 낸다.
- **claude**: 모델 목록 파일이 없고 코드에 이름을 두지 않으므로 역할을 비우고 안내한다. `kadan runners model claude <모델> --efforts …`로 모델을 등록한 뒤 `kadan runners set …`로 채운다. 그러니 바로 쓸 수 있는 것은 codex가 깔린 기계뿐이다.
- **검수자**: 작업자와 다른 계열이어야 하므로 늘 비운다. 절반만 채운 프리셋은 저장 때 계열 검사가 받아 준다.
- 감시 AI·시니어·설명 AI는 자동 호출·비용이 생기는 칸이라 채우지 않는다. 비어 있어도 조용히 깨지지 않는다(시험: `tests/runner-presets.test.mjs`).
  - 감시 AI: 순서가 없으면 감시 프로필의 `KADAN_JUDGE_MODEL`로 한 번 부른다(호출 기록 `judgeSource: profile`).
  - 시니어: `kadan senior`는 외부 호출·증거 폴더를 만들기 전에 `시니어 모델 설정 없음 — kadan runners set senior …` 오류로 끝난다.
  - 설명 AI: 꺼진다(대기열도 비운다). 아무것도 부르지 않는다.

## 프리셋 관리

프리셋에는 역할 값(`roles`)·폴백(`fallback`)·설명(`label`)만 담긴다. 실행기 표(`runners`)·계열 규칙(`families`)·정책 차단(`blocked`)·즐겨찾기(`favorites`)는 모든 프리셋이 함께 쓴다.

- `preset add <이름> [--from <원본>]`: 원본(기본은 활성 프리셋)을 복사한다. 활성 프리셋은 바뀌지 않는다.
- `preset rename <옛> <새>`, `preset remove <이름>`. 활성 프리셋은 지울 수 없다.
- **열린 업무가 쓰는 프리셋은 이름을 바꾸거나 지울 수 없다.** 마감(완료·취소)되지 않은 업무(보류 포함)가 `preset`에 적어 둔 이름이 사라지면 그 업무의 다음 발령이 "없는 프리셋"으로 거절되기 때문이다. 거절 문구에 쓰는 업무 키(5건까지)와 푸는 법(`kadan work update <업무> --revision N --preset <다른 이름> --note <이유>`, 비우려면 `--preset ""`, 또는 업무 마감)이 나온다. 설정 저장 공통 경로가 "바뀌기 전에 있던 이름이 바뀐 뒤에 없는가"로 보므로 CLI·대시보드·가져오기 어느 길로 와도 같은 거절이다. 닫힌 업무만 쓰는 프리셋은 허용한다.
  - 업무는 만들 때 기본 프리셋에 고정되므로([업무를 만들 때 기본 프리셋 고정](#업무를-만들-때-기본-프리셋-고정)), 열린 고정 업무가 있으면 **활성 프리셋의 이름 변경도 거절**된다.
  - 이름이 그대로 남는 교체(`import --replace`, 화면의 프리셋 저장)는 삭제·이름 변경이 아니라 막지 않는다. 값이 바뀐 영향은 아래 [바꾼 뒤 다시 띄울 세션 미리 보기](#바꾼-뒤-다시-띄울-세션-미리-보기)로 보인다.
  - **업무 쓰기와 겹쳐도 같다.** 이름이 사라지는 변경은 "열린 업무 확인 + 설정 파일 쓰기"를 업무 저장소의 쓰기 트랜잭션 하나 안에서 한다. 업무 생성·`work update --preset`·`work reopen`은 같은 저장소의 쓰기 트랜잭션 안에서 설정을 읽으므로 그 사이에 끼어들 수 없다: 업무 쪽이 먼저 끝났으면 이름 변경·삭제가 거절되고, 이름 변경·삭제가 먼저면 업무 쪽은 바뀐 설정을 읽는다(새 이름에 고정되거나 "없는 프리셋"으로 거절). 잠금 순서는 언제나 설정 폴더 잠금 → 업무 저장소이고, 업무 쪽은 설정 폴더 잠금을 쥐지 않는다(멈춘 설정 잠금이 업무 생성을 막지 않는다). 이름이 사라지지 않는 변경은 저장소를 열지 않는다. 저장소(SQLite)가 아직 없는 홈에서도 이름이 사라지는 변경은 같은 트랜잭션을 연다(그 순간 저장소가 만들어진다): 건너뛰면 다른 프로세스의 첫 업무 생성이 그 사이에 끼어 사라질 이름을 적는다.
  - **닫힌 업무를 다시 열 때**(`work reopen`) 그 업무의 프리셋이 그사이 지워졌으면, 다시 열기는 그대로 되고 응답의 `presetWarning` 칸과 stderr 경고 한 줄(`프리셋 <이름>이(가) 없다 — … kadan work update <업무> --revision N --preset <이름|""> --note <이유>로 바꾼다`)이 나온다. 닫힌 업무는 수정할 수 없어 거절하면 풀 길이 없기 때문이다.
  - 설정 파일을 손으로 고쳐 이름을 없앤 경우는 막지 못한다. 그때는 `start --work`와 발령 검사가 "없는 프리셋"으로 실패 닫힘 거절한다.
- 이름은 영문·한글 음절(가-힣)·숫자·`.`·`/`·`-`·`[`·`]`만 쓰고(실행기·모델 이름은 명령 틀에 들어가므로 한글 없이 `NAME_PATTERN` 그대로), 이미 있는 이름과 `add`·`rename`·`remove`는 쓸 수 없다. 전부 `--revision`·`--reason`을 받고 원장에 `preset-add`·`preset-rename`·`preset-remove`로 남는다.
- 화면(실행 모델 설정 → **고급 설정** → **프리셋 관리**)에서도 같은 일을 한다: 만들기(복사로 시작)·이름 바꾸기·삭제·내보내기(파일 내려받기)·가져오기(파일 올리기, **다른 이름으로 가져오기**, **같은 이름이 있으면 바꾸기** 체크). 판정은 모두 위 CLI와 같은 함수가 하고 화면은 입력만 보낸다. 올리는 파일은 64KB 이하(실제 내보내기 파일은 2~4KB 안팎이라 여유를 둔 값)이고 넘으면 화면과 서버가 모두 거절한다. 원격 읽기 전용 화면에는 이 칸 전체가 없고 서버도 405다.
- `set`·`fallback`의 `--preset <없던 이름>`은 아직 프리셋을 새로 만든다(시험이 기대는 동작이라 유지). 만들 때는 `preset add`를 쓴다.

## 내보내기·가져오기

내가 만든 프리셋 한 벌을 동료가 가져다 쓰게 하는 기능이다. 파일 하나(JSON)로 주고받고, 받는 쪽 기계의 설정은 프리셋 한 벌이 더해지는 것 말고는 바뀌지 않는다.

```sh
kadan runners export fast > fast.json          # 표준 출력(그대로 파일로 받아도 된다)
kadan runners export fast --out ~/share/fast.json   # 명시한 경로에만 쓴다. 이미 있는 파일과 KADAN_HOME 안은 거절
kadan runners import fast.json --as fast2 --revision N --reason <이유>   # 이름을 안 주면 파일의 프리셋 이름을 쓴다
kadan runners import fast.json --replace --revision N --reason <이유>  # 기존 이름 한 벌을 통째로 교체
```

파일 모양(값은 자리표시):

```json
{"format": "kadan-runner-export", "version": 1, "createdAt": "<시각>", "kadanVersion": "<버전>",
 "preset": {"name": "<이름>", "label": "<설명>", "roles": {"worker": {"runner": "<실행기>", "model": "<모델>", "effort": "<강도>"}},
            "fallback": {"worker": [{"runner": "<실행기>", "model": "<모델>"}]}},
 "runners": ["<쓰는 실행기 이름>"], "families": {"<계열>": ["<모델 앞머리>"]}, "blocked": [{"model": "<모델>", "reason": "<사유>"}]}
```

- **싣지 않는 것**: `revision`, 즐겨찾기, 실행기 명령 틀(`spawn`)·`conversation` 같은 실행기 표 내용, 창·로티 설정, 원장, 경로·계정·토큰·이메일. 실행기는 이름만 싣고, 명령 틀은 받는 사람 기계의 것을 쓴다.
- **내보내기 개인정보 검사**: 파일이 될 값 전체(label·차단 사유·계열 앞머리 포함)에서 사용자 폴더·`/home/`·`~/`·`$HOME`·윈도 경로·이메일·토큰 꼴(`sk-`·`ghp_` 등)을 찾는다. 하나라도 걸리면 파일을 만들지 않고 칸 이름과 종류만 알린다(값은 출력하지 않는다). 기존 `scrubSecrets`는 주어진 비밀값 목록을 가리는 함수라 패턴을 찾지 못하고, `check:public`은 저장소 파일 검사라 맞지 않아 `src/runner-export.mjs`에 전용 검사를 뒀다. 가져오기도 같은 검사를 파일에 한다.
- **가져오기는 프리셋 한 벌만 더한다.** 명시적으로 `--replace`를 주면 기존 이름의 한 벌을 통째로 바꾼다(없는 이름은 거절). 받는 쪽 `runners`·`families`·`blocked`·`favorites`와 활성 프리셋 이름은 바꾸지 않는다. 파일의 `families`·`blocked`는 받는 쪽과 다른 점만 결과의 `differences`로 보고하고 적용하지 않는다.
- **검사 순서**(하나라도 걸리면 전체 거절, revision·원장·설정 파일 불변): (1) `format`·`version`·파일 모양 (2) 프리셋 이름(또는 `--as`)이 새 이름 검사를 통과 — 예약 이름, 이름 규칙, 이미 있는 이름이 모두 걸리고 `--as`를 안내한다. 이름이 이미 있으면 `--as`로 다른 이름을 주거나 `--replace`로 교체를 명시한다 (3) 역할 값·대체 후보마다 이 기계에 그 실행기가 등록돼 있는지, 모델이 목록에 있는지, 강도가 있는지 (4) 이 기계 차단 모델 (5) 고친 프리셋의 1순위 계열 규칙과 후보 경고.
- **새 기계에서는 (3)의 거절이 흔하다.** claude는 모델을 등록하기 전까지 목록이 비어 있고, codex 목록은 codex를 한 번 실행하기 전엔 없다. 거절 메시지는 빠진 실행기·모델·강도를 **모두** 나열하고 그대로 칠 수 있는 명령(`kadan runners runner …`, `kadan runners model <실행기> <모델> --efforts …`)과 "등록한 뒤 import를 다시"를 붙인다. codex 목록에 없는 모델·강도는 명령이 없고 codex를 갱신해 한 번 실행하라고 알린다. 부분 적용은 없다.
- 저장은 `change()` 경로(revision 대조, `--reason` 필수)이고 원장에는 `preset-import` 한 줄이 남으며 revision은 1 오른다. 고친 프리셋만 계열 검사하므로 다른 프리셋의 기존 충돌 때문에 저장이 막히지 않는다. 새 프리셋은 별도로 활성화해야 하고, 활성 프리셋을 `--replace`하면 다음 발령부터 새 값이 쓰인다.
- 시험: `tests/runner-export.test.mjs`(격리 홈 두 개, 가짜 실행기·가짜 codex 목록).

## 어려운 일 작업자 자리

감독이 어려운 일을 더 센 모델의 작업자에게 맡기려면 지금까지는 `--cmd "<명령 전체>"`로 띄우고 카드를 보낼 때마다 `--allow-old-runner "<이유>"`를 붙여야 했다. 프리셋의 역할 값에 선택 칸 하나, `worker-hard`를 두어 이 예외 없이 보낼 수 있게 한다(2026-11-10 [kyle] 승인, 난이도 칸 PR 1).

```sh
kadan runners set worker-hard --runner <실행기> --model <모델> --effort <강도> --revision N --reason <이유>
kadan runners set worker-hard --clear --revision N --reason <이유>   # 비운다(이미 비어 있으면 "바뀐 것 없음"으로 거절)
kadan start <역할> --profile worker --difficulty hard                 # 자리의 명령으로 새 작업자를 띄운다
kadan runners fallback worker-hard --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>   # 이 자리의 대체 후보(작업자와 같은 규칙, 자리가 차 있어야 저장)
kadan start <역할> --profile worker --difficulty hard --fallback N --reason <이유>   # 대체 후보 N번으로 새 작업자를 띄운다
```

- **대시보드에서도 채우고 비운다**(PR 3). 실행 모델 설정 화면의 요약표에 작업자 줄 바로 다음 "어려운 일 작업자" 줄이 있다. 값이 없으면 "비어 있음 — 작업자와 같음"으로 보이고, 줄의 **바꾸기** 편집 칸에서 다른 역할처럼 실행기·모델·강도를 고르고, 값이 정해지면 아래에 다른 역할과 같은 **대체 후보** 칸(추가·위로·아래로·삭제)이 열린다. 값이 비어 있으면 대체 후보 칸은 열리지 않는다(작업자와 같아 따로 후보를 둘 수 없다). 요약표의 대체 후보 칸은 저장된 목록을 순서대로 보이고 없으면 "없음"이다. **비우기** 버튼은 변경안에서 그 칸과 그 자리의 대체 후보 목록을 함께 지우며, 다른 역할처럼 표 아래 **저장**을 눌러야 적용된다(저장 검사는 위 CLI와 같고 거절 문구가 그대로 보인다). 이 줄을 건드리지 않고 다른 역할만 고쳐 저장하면 기존 값이 그대로 남고, 값이 없던 프리셋에는 키가 생기지 않는다.
- **칸을 비워 두면 아무것도 달라지지 않는다.** `--difficulty hard`를 줘도 칸이 비어 있으면 stderr에 한 줄("어려운 일 작업자 자리가 비어 있어 보통 작업자로 띄운다")만 내고 옵션이 없을 때와 똑같이 뜬다(비교 모드면 돌려 고르기 포함). 다만 작업자 값이 이 자리에서 막은 모델이면 그 안내 없이 거절한다. 시작 기록에 `difficulty`를 남기지 않는다.
- 값 검사는 작업자와 같다(실행기·모델·강도·정책 차단). `worker`로 막은 모델은 이 자리에도 막히고, 검수자 1순위와 같은 계열이면 저장을 거절한다. 후보 경고(`checkPresetFamilies`)에는 자리의 값과 그 대체 후보가 모두 작업자 후보로 들어간다. 비교 모드 잠금은 `roles` 통째 비교라 그대로 따라온다.
- **대체 후보**(2026-11-17 [kyle]): `presets.<이름>.fallback["worker-hard"]`에 작업자 폴백과 같은 모양·같은 검사(실행기·모델·강도·정책 차단·중복 거절)로 둔다. 작업자 폴백처럼 개수 상한은 없다. 저장은 `kadan runners fallback worker-hard --set "…"`·대시보드 저장·프리셋 가져오기가 같은 규칙을 쓴다. 빈 자리 규칙 두 가지: (1) 자리가 비어 있으면 대체 후보 저장을 거절한다(목록을 비우는 저장은 언제나 허용). (2) `runners set worker-hard --clear`와 대시보드 **비우기**는 같은 변경(한 번의 revision)에서 그 대체 후보 목록도 지우고, 지운 목록은 원장 `runner-settings` 사건(`action: "set"`)의 `fallbackBefore`에 남긴다. 1순위 없이 대체 후보만 남는 설정은 만들어지지 않고, 그런 파일은 가져오기가 `파일 형식 오류`로 거절한다. `kadan runners show`는 `fallback["worker-hard"]`로 번호별 채워질 명령을 보인다.
- `kadan runners show`는 이 자리의 값과 채워질 명령을 보인다(비어 있으면 "비어 있음 — 작업자와 같다"). 프리셋 내보내기·가져오기에 실린다. 세션의 `roleProfile`은 계속 `worker`다.
- `start --difficulty`는 `normal`(옵션이 없는 것과 같다)·`hard`만 받는다. `hard`는 작업자를 **새로 띄울 때만** 쓴다 — 살아 있는 세션 재사용, 다른 프로필, `--cmd`·`--for`와 함께면 종료 코드 2로 거절한다. `--fallback N --reason <이유>`는 함께 쓸 수 있다: N은 `fallback["worker-hard"]`의 번호이고, 자리가 비어 있거나 목록이 비었거나 번호가 범위 밖이면 종료 코드 2로 거절한다(작업자 폴백 목록으로 내려가지 않는다). 성공하면 start 기록에 기존 폴백 칸(`launchSource: "fallback"`·`fallbackIndex`·`fallbackReason`·`settingsRevision`·`settingsPreset`·`settingsCmd`=자리 1순위 명령·`runnerChoice`)과 `difficulty: "hard"`가 함께 남는다. 새 `launchSource` 값은 없고, 비교 모드 돌려 고르기도 만들지 않는다.
- 자리는 늘 **활성 프리셋**에서 읽는다. 자리가 채워져 있으면 비교 모드여도 돌려 고르기(`compare-pick`)를 만들지 않고, start 기록에 `launchSource: "settings"`·`settingsRevision`·`settingsPreset`·`runnerChoice`와 `difficulty: "hard"`를 남긴다(`compareMode`·`pickId`는 없다). `launchSource`에 새 값을 만들지 않는다.
- **카드의 난이도 칸**(PR 2): 실행 카드에 `difficulty`(`hard`일 때만 저장, 칸이 없으면 보통)를 적는다. 적는 길은 `kadan work execute … --difficulty hard`, `kadan card create … --difficulty hard`, `kadan card update <키> --revision N --difficulty hard|normal --note <이유>`다(`normal`은 칸을 지운다). 작업자 단계(구현·수정·조사) 실행에만 뜻이 있어, 검수 실행·검수 단계 카드·조율 카드·닫힌 카드(done·cancelled·superseded. 보류는 닫힌 것이 아니라서 바꿀 수 있다)는 거절한다. 어느 순서로 만나도 같다. 대시보드는 hard 카드에 **어려움** 표시만 보이고(칸반·워크·카드 목록·상세) 난이도를 고치는 화면은 없다. 이유는 카드 이력에 남고 `card show`·`card list`에 보인다.
- **발령 기록**: 카드 발령(`dispatch --task`·`send --task`·`work execute --assign --dispatch`·자동 왕복)에서 받는 쪽이 작업자 프로필이고 카드가 `hard`면 send 기록에 `difficulty: "hard"`가 남는다. 값은 **발령 순간의 카드 값**이라 뒤에 카드를 고쳐도 바뀌지 않고, 세션의 시작 기록 값과는 별개다. 카드를 하나로 정하지 못하면 적지 않는다. 새 조회는 없다 — 카드 단계 대조가 이미 찾은 카드를 쓴다.
- **어긋남 경고**: 어려움 카드를 `difficulty`가 없는 작업자 세션에 보내면 stderr 경고 한 줄(새 작업자를 `--difficulty hard`로 띄우라는 조치)과 send 기록의 `difficultyMismatch: true`만 남는다. **막지 않는다.** 활성 프리셋의 어려운 일 자리가 비어 있으면 경고하지 않는다. 보통 카드를 어려운 일 세션에 보내는 것은 조용히 통과한다. 기존 발령 검사의 판정·문구는 그대로이고, 이 경고는 그 검사를 통과한 뒤의 별도 한 줄이다.
- **자동 왕복**: 자동 왕복이 만드는 구현·수정 실행은 자동 설정이 가리키는 원본 작업 카드의 **지금** 난이도를 이어받는다(감독이 블록 사이에 원본 카드 난이도를 올리면 그 뒤 실행에 반영). 검수 실행에는 적지 않는다.
- 발령 검사와 `restart`가 이 기록을 읽는 방법은 아래 [옛 세션 발령 막기](#옛-세션-발령-막기)·[설정을 바꾼 뒤 살아 있는 역할에 반영하기](#설정을-바꾼-뒤-살아-있는-역할에-반영하기)에 있다. 인계(handover)로 만드는 후임 시작은 `--difficulty`를 넘기지 않으므로 어려운 일 작업자를 인계하면 후임은 보통 작업자 기본값과 대조된다(PR 1은 확인만 했고 고치지 않았다).

## 비서 자리

> `machine` 칸이 있는 파일에서는 이 절의 "활성 프리셋"을 `machine`으로 읽는다: 비서 자리 값은 `machine.roles.secretary`에 있고 활성 프리셋을 바꿔도 그대로다([기계 공통 자리](#기계-공통-자리-machine-칸)).

비서의 모델·추론 강도를 다른 역할처럼 실행 모델 설정에서 정하는 선택 칸이다(2026-11-19 [kyle]). 지금까지는 비서가 설정의 역할이 아니어서, 비서 안에서 `/model`로 바꿔도 다음에 다시 열릴 때 처음 시작 명령의 모델·강도로 돌아갔다.

```sh
kadan runners set secretary --runner <실행기> --model <모델> [--effort <강도>] --revision N --reason <이유>
kadan runners set secretary --clear --revision N --reason <이유>   # 비운다(이미 비어 있으면 "바뀐 것 없음"으로 거절)
```

- **실행기는 같은 대화로 다시 열 수 있는 것만 받는다(2026-12-02).** 조건은 둘이다: (1) 실행기 표(`runners.<실행기>`)에 `resume` 틀과 `conversation`(대화 찾기 방식) 칸이 둘 다 있고, (2) 그 틀로 만든 명령을 카단이 **같은 대화로 다시 읽는다**(지금 표로는 codex·claude·agy). (2)는 실제 복원 경로가 쓰는 함수를 가짜 모델·가짜 대화 ID로 미리 돌려 본다: 시작 명령의 실행기·모델 판독 → resume 명령 조립과 같은 대화 판독(`rebuildResumeCommand`) → 모델 자리 값 치환(`swapModelSlots`) 뒤의 같은 대화 판독. 글자 계산뿐이고 프로세스·파일은 건드리지 않는다. 이름 목록이 코드에 있는 것이 아니므로, 두 칸을 채웠고 카단이 대화 옵션을 읽을 수 있는 실행기(예: devin의 `--resume`)는 코드 변경 없이 고를 수 있다. 칸이 없는 실행기(지금 표의 omo·devin)와, **칸은 채웠지만 대화 옵션 판독이 없는 실행기**(omo의 `--session` — 저장만 되고 체크포인트·자리 값 적용·기억 유지 재시작이 늘 실패한다, 2026-12-02 검수 재현)는 `set secretary`·대시보드 저장·가져오기가 이유와 지금 고를 수 있는 실행기를 알리며 거절하고, 대시보드 선택 목록(`secretary.runners`)에도 나오지 않는다. 저장과 선택 목록은 같은 판정 하나(`secretaryRunnerProblem`)를 쓴다. codex는 옛 체크포인트 길(`version: 1`)이 표를 쓰지 않아 두 칸이 없는 옛 설정에서도 받는다. 강도는 그 실행기 틀에 강도 자리(`{effort}`)가 있을 때만 받는다(agy는 강도가 모델 이름에 들어 있어 `--effort`를 주면 거절한다). 반대로 강도 자리가 있는 틀(claude)은 다른 역할과 같은 저장 검사를 지나므로 강도를 꼭 골라야 하고, 강도 목록이 빈 모델은 비서 자리에 둘 수 없다("지원하지 않는 강도"로 거절 — 작업자 자리와 같은 규칙이다).
- **자리의 실행기가 지금 비서의 실행기와 같을 때만 쓰인다(2026-12-02).** 다르면 저장된 명령을 **글자 그대로** 연다: 모델도 실행기도 바꾸지 않고 복원을 막지도 않는다. 실행기를 바꾸면 같은 대화를 이어 열 수 없기 때문이다. 이때는 "적용 못 함" 경고가 아니라 **안내 한 줄**(`안내: 비서 자리의 실행기(X)가 지금 비서의 실행기(Y)와 달라 …`)만 나오고 원장에 칸을 남기지 않는다(`modelFromSettings`·`modelFromSettingsSkipped` 둘 다 없음). 안내는 다시 여는 그때 한 번이다(`restart 비서`의 결과, `up` 복원한 그 주기). 실행기 대조는 설정 파일을 읽고 자리 값의 모양을 본 바로 다음, 모델 목록 검사보다 먼저라 다른 실행기의 모델 목록을 읽지 않는다(예: 자리가 codex인데 비서가 agy면 codex 모델 목록 파일이 없어도 경고가 없다). 자리를 비서에 맞추려면 `kadan runners set secretary --runner <비서의 실행기> …`, 비서의 실행기 자체를 바꾸려면 [실행기를 바꾸는 절차](recovery.md#codex가-아닌-비서-2026-12-01)(끄고 새 명령으로 띄우기)를 쓴다.
- **쓰이는 때는 비서를 같은 대화로 다시 열 때다.** `kadan restart 비서`와 `kadan up`·`kadan up --auto`의 비서 복원은 실행기와 상관없이 같은 함수(`src/secretary-settings.mjs`) 하나를 지난다. 로티 탭 복원(`kadan recovery restore`)은 Codex 비서(체크포인트 `version: 1`)만 이 함수를 지난다 — 표 길 비서(claude·agy, `version: 2`)의 로티 탭 복원은 일반 역할과 같이 로티가 준 명령을 그대로 쓰고 자리 값을 입히지 않는다(안내도 없다). 새 비서를 처음 띄울 때는 codex 자리만 쓴다(아래 "새 비서를 처음 띄울 때"). 설정을 저장해도 지금 켜져 있는 비서는 그대로이고, 다음에 다시 열릴 때 반영된다. 바로 반영하려면 `kadan restart 비서`.
- **적용 시점은 실행할 명령을 만드는 순간이다.** 비서는 저장된 명령(`secretary-resume.json` 체크포인트)으로 다시 열리는데, 그 명령에서 모델과 강도 **두 값만** 활성 프리셋의 비서 자리 값으로 바꾼다. 실행 파일·대화 ID·승인·샌드박스 등 다른 옵션·순서는 그대로다. 덧붙이지 않고 바꾸므로 모델·강도 옵션은 늘 한 벌이고, 같은 값으로 되풀이해 다시 열어도 명령이 자라지 않는다(옵션이 아예 없던 명령에는 한 번만 넣는다).
  - **Codex 비서**(`codex resume <대화> …` 꼴): 지금까지와 같은 길이다. 모델(`--model`·`-m`·`--model=`)과 `-c model_reasoning_effort` 값을 바꾼다.
  - **그 밖의 실행기**(체크포인트 `version: 2` — 시작 명령 + resume 꼬리 꼴): `kadan restart <일반 역할> --model-from-settings`가 쓰는 실행기 표의 공용 치환(`src/runner-table.mjs`의 `swapModelSlots`)으로, 그 실행기 `spawn` 틀의 `{model}`·`{effort}` 자리 값만 바꾼다. 옵션 이름은 코드에 없고 표의 틀에서 읽는다. 강도 자리가 없는 틀(agy)은 모델만 바꾸고 강도 옵션을 만들지 않는다. 바꾼 명령이 같은 실행기·설정 모델·같은 대화로 다시 읽히고, 한 번 더 바꿔도 같은 글자인지 확인한 뒤에만 쓴다(아니면 `verify-failed`로 저장된 명령 그대로).
- **자리가 비어 있으면 아무것도 달라지지 않는다.** 다시 여는 명령이 이 기능이 없을 때와 글자 하나 다르지 않다.
- **자리의 강도가 비어 있으면** 모델만 바꾸고 강도는 그대로 둔다. 강도 없는 값은 강도 자리(`{effort}`)가 없는 실행기 틀에서만 저장된다(아래 "같은 판정").
- **다시 열 때도 저장 단계와 같은 판정을 쓴다.** 자리 값은 `runners set`이 쓰는 검사(`checkChoice`: 모델이 그 실행기의 모델 목록에 있고 그 모델이 그 강도를 지원하는가)를 다시 열 때 한 번 더 지나야 쓰인다. 저장 뒤에 모델 목록이 바뀌었거나 파일을 손으로 고쳐 저장 단계가 거절할 값이 들어 있으면 그 값은 쓰지 않는다(`choice-rejected`). **모델 목록을 읽지 못하면**(codex 모델 목록 파일 `~/.codex/models_cache.json`이 없거나 깨짐, 실행기 미등록) 확인하지 못한 값이므로 쓰지 않는다(`catalog-unreadable`). 두 경우 모두 저장된 명령 그대로 열고 복원은 성공한다 — 저장된 명령은 직전에 실제로 떠 있던 명령이라, 확인 못 한 값을 넣어 비서가 뜨지 못하는 것보다 안전하다.
- 자동 복원은 설치 당시 셸의 모델 목록 경로(`KADAN_CODEX_MODELS_CACHE`)를 쓴다. 기존 설치에 새 경로를 반영하려면 그 경로를 지정한 셸에서 [자동 시작 설정을 다시 설치](commands.md)한다.
- **Codex가 아닌 비서의 체크포인트·복원 자체**(대화 찾기·agy 자동 복원의 로그인 확인·실행기를 바꾸는 절차)는 [Codex가 아닌 비서](recovery.md#codex가-아닌-비서-2026-12-01)에 있다. 2026-12-01에는 그런 비서에 이 자리를 쓰지 않았고(`--model-from-settings`는 "codex 비서만"으로 거절), 2026-12-02부터 자리의 실행기가 같으면 쓴다.
- **적용하지 못해도 비서는 다시 열린다.** 자리의 실행기가 비서와 같은데도 설정 파일을 못 읽거나, 값이 이름 규칙 밖이거나, 모델이 정책으로 막혔거나, 모델 목록을 읽지 못하거나, 저장 단계가 거절할 값이거나(고를 수 없는 실행기·목록에 없는 모델·지원하지 않는 강도), 저장된 명령의 모델·강도 자리를 하나로 읽지 못하면(Codex: 같은 옵션이 둘 이상·`-m값`처럼 붙여 쓴 꼴·`-c model=…`. 그 밖: 명령이 실행기 표의 틀 + resume 꼬리 꼴로 읽히지 않음) 저장된 명령 그대로 연다. 이유는 그 `start` 원장의 `modelFromSettingsSkipped` 칸(이유 낱말)과 경고 한 줄로 남는다. `kadan up --auto`가 1분마다 도는데 설정 때문에 복원이 막히면 되살리기 상한과 사람 호출로 번지기 때문이다.
- **띄운 명령이 체크포인트에 남는다.** 설정값으로 바꿔 띄우면 체크포인트의 저장된 명령도 그 값이 된다. 나중에 자리를 비워도 비서는 마지막으로 띄운 모델·강도로 이어지고 옛 모델로 돌아가지 않는다. 다른 모델로 바꾸려면 자리 값을 바꾼다.
- **원장**: 설정값을 쓴 `start`에 `restart --model-from-settings`와 같은 칸(`modelFromSettings: true`·`settingsRevision`·`settingsPreset`·`runnerChoice`, 값이 바뀌었으면 `previousModel`·`previousEffort`)이 남는다. 값이 이미 같아 바뀐 것이 없어도 앞의 네 칸은 남는다.
- **`kadan restart 비서 --model-from-settings`**: 비서는 옵션 없이도 설정값으로 열리므로 평소에는 필요 없다. 옵션을 주면 "반드시 설정값으로"라는 뜻이라, 자리가 비었거나 값을 쓸 수 없거나 **자리의 실행기가 비서의 실행기와 다를 때** **끄기 전에** 거절한다(옵션이 없으면 저장된 명령 그대로 연다). Codex·claude·agy 비서 모두 같다. 통과하면 **끄기 전에 확인한 자리 값과 설정 버전을 그대로 이어 써서** 연다: 확인과 끄기 사이에 다른 저장이 자리를 비우거나 값을 바꿔도 확인한 값으로 열리고, 새 `start`의 `settingsRevision`도 확인한 버전이다. 옵션 없는 평소 restart와 `up` 복원은 다시 여는 순간의 설정을 읽는다.
- 대체 후보(`fallback.secretary`)·비교 모드 돌려 고르기·`kadan runners init`의 기본 채우기 대상이 아니다.
- **새 비서를 처음 띄울 때**(`kadan up`이 비서를 새로 만드는 경우, 2026-11-20)도 같은 함수를 지난다(`fresh` 모드: `resume` 꼴을 요구하지 않는다). **첫 시작에 자리 값을 입히는 것은 codex 자리 + codex 명령뿐이다.** `kadan init`에서 정한 실행 명령(`codex` 또는 `codex <옵션…>`)의 모델·강도 두 값만 자리 값으로 바꿔 띄우고, 그 `start` 원장에 다시 여는 길과 같은 칸(`modelFromSettings`·`settingsRevision`·`runnerChoice` 등)이 남는다. 자리가 비어 있으면 명령은 글자 하나 다르지 않다. 자리의 실행기가 띄울 명령의 실행기와 다르거나, 같더라도 codex가 아니면(claude·agy 자리) 실행기 명령 그대로 띄우고 안내 한 줄만 낸다(원장 칸 없음) — 그런 자리 값은 첫 대화 뒤 같은 대화로 다시 열 때부터 쓰인다. codex 자리인데 값을 쓸 수 없으면(설정 파일을 못 읽음·모델이 막혔거나 목록에 없음·실행기 명령을 등록 실행기로 읽지 못하거나 모델 옵션 자리를 하나로 읽지 못함) 원래 명령으로 시작하고 `modelFromSettingsSkipped` 칸과 경고 한 줄이 남는다 — 시작은 막지 않는다. `kadan up --cmd <명령>`으로 사람이 직접 준 명령에는 자리 값을 입히지 않는다.
- `kadan runners show`의 `launch.secretary`와 대시보드 비서 줄의 **다시 열 때 동작 보기**가 지금 값이 무엇을 하는지 한 줄로 보인다(codex 자리는 옵션 꼴, 그 밖의 실행기는 모델·강도 값과 "비서의 실행기가 같을 때만 쓴다").
- **대시보드 응답**(`/api/dashboard/runners`의 `secretary`): 옛 칸 `runner`(`"codex"`)는 그대로 두고, 고를 수 있는 실행기 목록 `runners`를 더했다. 화면은 `runners`가 있으면 그 목록을, 없으면(옛 서버) `runner` 하나를 보인다.
- **읽기 비용:** 비서가 살아 있으면 복원 함수는 재사용으로 끝나 실행 모델 설정 파일을 읽지 않는다(1분 주기의 추가 읽기 0). 다시 열 때만 설정 파일을 한 번 읽고(codex 자리는 codex 모델 목록 파일도 한 번), 원장·대화 파일은 더 읽지 않는다. 설정 파일이 10배로 커져도 다시 여는 그 한 번의 읽기만 늘어난다.

### 비서 자리를 지금 비서의 실행기에 맞추기 (2026-12-02)

Why: 실행기 고정을 풀기 전에 저장한 자리 값은 codex인데 비서는 다른 실행기(agy)로 떠 있을 수 있다. 그대로 두어도 비서는 저장된 명령 그대로 열리고 안내 한 줄만 나오지만, 자리로 비서의 모델을 정하려면 자리를 비서의 실행기에 맞춘다.

```sh
kadan runners set secretary --runner agy --model gemini-4-neon-high --revision N --reason "비서 자리를 지금 비서의 실행기(agy)에 맞춘다"
kadan doctor
```

  `N`은 `kadan runners show`의 `revision`이다. agy는 강도가 모델 이름에 들어 있어 `--effort`를 붙이지 않는다(붙이면 거절). Autopilot이 켜진 동안 역할 세션이 치려면 첫 줄 끝에 `--quote "<kyle 원문>"`을 붙인다(사람은 그대로). 모델이 지금 비서의 모델과 같으면 다음에 다시 열 때도 명령은 글자 그대로이고, 그 `start` 원장에 `modelFromSettings` 칸이 남기 시작한다. 다른 모델로 바꾸면 다음 `kadan restart 비서`·`up` 복원부터 그 모델로 열린다. 이 명령 줄은 `tests/secretary-slot-doc-command.test.mjs`가 문서에서 읽어 격리 홈에서 글자 그대로 실행한다.

## 옛 세션 발령 막기

작업자·검수자 기본값이 바뀐 뒤에도 옛 실행기·모델로 떠 있던 세션에 새 카드가 가는 일이 반복됐다(2026-09-23 grok→opus, 09-29 opus→sonnet). 기억에 기댄 규칙은 놓치므로 카드를 보내는 순간 세션과 지금 기본값을 대조한다(2026-09-29 [kyle] 승인).

- **적용 범위**: 카드 발령만이다 — `kadan send --task`, `--execution`으로 발령 카드가 추론되는 경우, `work` 자동 발령. 모두 `guardedSend`의 `taskId` 경로 한 곳을 지난다. **`--raw` 발령도 같다** — `--raw`는 받는 쪽에 붙이는 역할 지침만 빼고 이 검사는 그대로 거친다. 일반 우편·질문·답장·감시 알림·인계·`kadan start` 첫 안내(`kadan up`의 비서 첫 안내 포함)는 대상이 아니다. `card update --status assigned`, `kadan plan`, 대시보드는 세션에 아무것도 보내지 않으므로 이 경계와 무관하다.
- **받는 역할이 작업자(`worker`)·검수자(`reviewer`) 프로필일 때만** 본다. 프로필은 세션 시작 기록의 `roleProfile` → 발령 쪽 프로필 인자(자동 발령) → 역할 지침 설정(`role-instructions.json`)·업무 owner·카드 단계(`implementation`·`fix`·`research`는 작업자, `review`는 검수자) 추론 순서로 정한다. 감독·슈퍼감독·비서 등은 대상이 아니다.
  - 시작 기록에 프로필이 없는 옛 세션도 그 뒤 근거(역할 지침 설정·업무 owner·카드 단계)로 알아본다. **`--raw`여도 같은 규칙으로 추론한다** — 프로필이 빈 옛 시작 기록이라는 이유만으로 `--raw` 발령이 검사에서 빠지지 않는다(2026-09-29 검수에서 발견·수정).
  - 프로필을 끝내 알 수 없으면(위 근거가 모두 없음) 일반 발령이든 `--raw`든 대조하지 않는다. 카드 발령의 실행 카드는 배정 때 단계가 필수라 실제로는 드물다.
- **세션 값**은 "마지막 `stop` 이후, 지금 pane PID와 같은 start 기록 중 실행 명령(`cmd`)이 있는 것"에서 읽는다(`inspectCardSendIdentity`가 고른 기록). 이미 살아 있는 세션에 `kadan start`를 다시 부르면 같은 PID에 `cmd`·`harness`·`model`·`launchSource`가 빈 새 start 기록이 붙으므로 "가장 최근 start"는 기준으로 쓰지 않는다.
- **기본값**은 발령 순간 `runner-settings.json`을 새로 읽고 그 프로필의 실행 명령으로 만든다.

| 상황 | 결과 |
| --- | --- |
| 세션 프로필(worker/reviewer)과 발령 카드 단계가 요구하는 프로필이 다르다(예: 검수 카드를 `--profile worker` 세션에) | **거절**(`profile-phase-mismatch`, `KADAN_STALE_RUNNER`). 조치: `kadan stop` 뒤 카드 단계 프로필로 새로 띄우기. 예외 이유로만 통과. 카드 단계가 하나로 정해지지 않으면(엇갈림·모름) 또는 설정 파일이 없으면 이 줄은 건너뛴다(2026-10-02 [kyle] — 10/1 검수 카드 18건이 작업자와 같은 모델 세션에 간 사고) |
| 실행기 또는 모델이 기본값과 다르지만 지금 설정의 그 프로필 폴백 목록 중 하나와 같다 | 통과 + 경고 한 줄(폴백 번호), send 기록에 `runnerGuard: {result: "warn", code: "fallback", fallbackIndex, settingsRevision}` (2026-10-02 [kyle]) |
| 실행기 또는 모델이 다르다 | **거절**(종료 코드 ≠ 0, 전달·send 기록 없음, `KADAN_STALE_RUNNER`). 안내 3줄: 지금 기본값 / 세션 값 / 조치 |
| 대체 후보로 뜬 세션(그 모델이 나중에 1순위가 됐거나 1순위 값이 비었어도 같다), 또는 `--for`로 뜬 설정값 검수자의 모델이 그 자리에서 막혀 있다 | **거절**(`blocked-model`). 예외 이유로만 통과 |
| 대체 후보로 뜬 검수자, 또는 `--for`로 뜬 설정값 검수자가 작업자(검수 대상 또는 업무의 지금 작업자)와 같은 계열이다 | **거절**(`reviewer-family`). 예외 이유로만 통과. 작업자의 모델·계열을 확인하지 못했으면 이 줄로는 거절하지 않는다(검수 대상 기록이 없는 수동 `--fallback` 등) |
| 같은 대화를 다시 연 세션이라 대화 이어 열기 인자(`--resume <ID>`·`resume <ID>`)만 더 있다 | 같은 명령으로 보고 통과(경고 없음). 갈라 열기(`--fork-session`)·`--continue`는 다른 인자로 본다 |
| 실행기·모델은 같고 강도·실행 인자만 다르다 | 통과 + 경고 한 줄(stderr), send 기록에 `runnerGuard: {result: "warn", code: "effort-or-args", settingsRevision}` |
| `--allow-old-runner "<이유>"` | 거절을 예외 통과. stderr에 경고, send 기록에 `runnerGuard: {result: "allowed", code, reason, settingsRevision}`. **이유가 비었거나 값이 없으면 예외가 아니라서 항상 거절**한다 — 세션이 기본값과 같아도, `--raw`여도, 받는 역할이 무엇이든 같다(`KADAN_STALE_RUNNER`, 안내 2줄). 이유가 있는데 옛 세션이 아니면 옵션은 무시된다 |
| 설정 파일이 없다 · 그 역할 값이 없다 | 대조하지 않음 |
| 기본값 명령에서 실행기·모델을 못 읽는다 | 통과 + 경고(`expected-unreadable`) |
| 설정 파일이 깨졌다 | 거절(`settings-unreadable`). 예외 이유로만 통과 |
| 시작 기록이 없다·명령이 없다·모델을 모른다 | **기존 AI 신원 경계(`KADAN_AI_IDENTITY_UNVERIFIED`)가 먼저 거절한다.** 새 경계가 기존 경계를 약하게 만들지 않는다(2026-09-29 감독 결정). 이 검사 자체는 그 자리에서 경고만 한다(`session-unknown`, 대조할 세션 값이 없음) — 실제로는 위 신원 경계에 막혀 여기까지 오지 않는다 |

- **대체 후보는 활성 프리셋 목록과 대조한다.** 1순위 기대값과 같은 활성 프리셋의 `fallback` 목록만 본다(작업자·검수자·어려운 일 모두). 비교 모드를 끈 뒤에도 남는 `compare.presets` 목록으로 세션이 시작된 옛 프리셋을 고르지 않는다 — 활성 프리셋을 바꾸면 옛 프리셋에만 있던 후보로 뜬 세션은 옛 세션으로 거절되고, 새 활성 프리셋의 후보로 뜬 세션은 폴백 경고로 통과한다. 비교 모드 세션(`compareMode`)은 예전처럼 폴백 예외를 쓰지 않는다. 예외 하나: 비교 모드가 **지금 켜져 있는 동안** `start --for`로 뜬 검수자는 시작 기록의 비교 프리셋 목록을 본다(`compareMode` 표시 없이 그 프리셋이 남기 때문이다).
- **어려운 일 세션**: 세션 값을 고른 시작 기록에 `difficulty: "hard"`가 있고 카드 단계가 작업자이면 기대값은 활성 프리셋의 `worker-hard`이고, 그것과 다르면 `fallback["worker-hard"]` 목록하고만 대조한다. 목록의 N번과 같으면 통과 + 경고 한 줄("어려운 일 작업자 자리 폴백 N번")이고 send 기록에 `runnerGuard: {result: "warn", code: "fallback", fallbackIndex: N, settingsRevision}`가 남는다(자리가 비어 있으면 작업자 값). 기록에 `difficulty`가 없는 세션은 지금과 똑같이 작업자 기본값과만 대조한다 — 두 값 중 하나면 통과시키지 않는다. 어려운 일 세션에는 작업자 폴백 대조를 적용하지 않는다. 거절·경고 문구에 "어려운 일 작업자 자리"가 보이고, 조치 안내에 `--difficulty hard`가 붙는다. 재사용으로 붙은 빈 시작 기록에서는 `difficulty`를 읽지 않는다.
- 옛 세션을 새로 띄워 보내려면 `kadan stop <역할>` 뒤 `kadan start <역할> --profile worker|reviewer`. 살아 있는 세션에 `start`만 다시 부르면 재사용일 뿐이라 옛 명령이 그대로다.
- 강도는 start 기록에 따로 없고 명령 안에 있다. 실행기별 어댑터를 만들지 않으려고 "기본값 명령과 세션 명령의 문자열이 다른가"로만 본다. 그래서 강도 말고 다른 실행 인자·경로 접두·`kadan-<실행기>` 래퍼가 달라도 같은 경고가 나온다(막지는 않는다).
- 모델 이름은 문자열로 비교한다. 별명(`--model opus`)으로 띄운 세션은 설정의 `claude-opus-5-5`와 다르게 보여 거절된다 — 의도한 세션이면 예외 이유로 보낸다.
- `--fallback N`·`--cmd … --reason`으로 띄운 세션도 지금 기본값과 다르면 같은 규칙으로 거절된다.
- `work` 자동 발령에는 예외 옵션이 없다. 거절되면 그 자동 실행이 멈추고 이유가 남는다(수동 발령 `work execute --assign <역할> --dispatch "<지시>"`는 `--allow-old-runner "<이유>"`를 지원한다).

## 바꾼 뒤 다시 띄울 세션 미리 보기

기본 프리셋·프리셋 안의 값·업무 프리셋을 바꾸면, 바꾼 그 명령이 **바뀐 뒤 기준으로 다시 띄워야 할 살아 있는 작업자·검수자**를 보여 준다. 막지 않고 보여 주기만 한다.

- **나오는 명령**: `runners preset <이름>`(기본 전환), `runners set`, `runners fallback`, `runners extra-reviewers`, `runners import … --replace`, `work update --preset`. 대시보드의 실행 모델 저장(`/runners/…`) 응답 데이터에도 같은 목록이 `relaunchPreview`로 실린다(화면 표시는 아직 없다). 발령 검사가 읽는 값(기본 프리셋 이름, 프리셋의 작업자·검수자·어려운 일 값과 대체 후보, 추가 검수자 목록, 실행기 틀, 비교 모드)이 그대로면 아무것도 붙지 않는다(예: 즐겨찾기·감독 값만 바꿈).
- **판정은 실제 발령 거절과 같은 함수다**(`inspectCardSendIdentity` + `inspectDispatchRunnerGuard`). 여기서 "다시 띄워야 함"이면 지금 그 업무 카드를 보내도 거절된다. 카드 한 장을 정하지 않고 보므로 카드 단계 대조(작업 카드를 검수자 세션에 보냄)는 보지 않는다.
- **보는 짝**: (살아 있는 작업자·검수자 세션, 그 세션이 붙은 열린 업무). 붙었다는 것은 그 업무 실행 카드의 **현재 담당**이거나 `start --work <업무>`로 띄운 것이다. 현재 담당은 발령 확인과 같은 계산(확정 인계 반영)으로 구한다: 인계가 있으면 카드에 적힌 선임이 아니라 넘겨받은 후임이 그 업무에 붙고, 넘겨준 선임은 그 카드 때문에 목록에 나오지 않는다. 열린 업무가 하나도 없는 세션은 "업무 밖 카드" 기준으로 한 번 본다. `work update --preset`은 그 업무에 붙은 세션만 본다.
- **출력**: 사람이 읽는 줄은 stderr, 같은 내용이 결과 JSON의 `relaunchPreview` 칸에 실린다.

  | 칸 | 뜻 |
  | --- | --- |
  | `relaunch[]` | 다시 띄워야 할 짝: `role`·`session`·`profile`·`work`(없으면 `null`)·`preset`(기준 프리셋)·`have`(세션의 실행기·모델)·`code`·`reason`·`action`(발령 거절 문구의 이유 줄과 조치 줄 그대로) |
  | `fallbackOk[]` | **다시 띄울 필요 없음(대체 후보)**: 기준 프리셋의 대체 후보 모델로 떠 있어 발령이 경고로 통과하는 짝. `fallbackIndex`가 붙는다 |
  | `ok`·`checked` | 그대로 쓰는 짝 수 · 본 짝 수 |
  | `activeChanged` | 기본 프리셋을 바꿨을 때 `{from, to, pinsNewWorks}`. `pinsNewWorks`가 `true`면 지금부터 만드는 업무가 `to`에 고정된다. 고정 조건은 [업무 생성](#업무를-만들-때-기본-프리셋-고정)과 같다: 비교 모드 꺼짐·설정 있음·`to`에 작업자·검수자 값이 다 있음. 하나라도 아니면 `false`이고 안내 줄도 "고정되지 않는다"로 나온다(새 업무는 프리셋 없이 만들어져 그때의 기본 프리셋·비교 모드를 따른다) |
  | `error` | 미리 보기 계산이 실패했을 때의 이유. 설정 저장은 이미 끝났고 되돌리지 않는다 |

- 조치 줄은 발령 거절과 같은 `kadan stop <역할> 뒤 kadan start <역할> --profile … --preset <이름>`이다. 업무에 붙은 세션이면 `--preset` 대신 `--work <업무키>`를 써도 같다고 덧붙인다.
- **비용**: 명령 한 번에 한 번이고 상주 주기 경로가 아니다. 원장의 시작·종료·인계 사건 읽기 1번, 업무마다 최신 판 한 줄, 열린 업무의 실행 카드마다 최신 판 한 줄, 바닥 세션 목록 1번, 살아 있는 작업자·검수자마다 PID 확인. 업무가 10배면 읽는 업무·카드 줄이 10배다(이력 길이와는 무관). 원장이 10배면 시작·종료·인계 사건 읽기가 10배다. 확정 인계가 하나라도 있으면 인계가 적은 카드 주소를 발령과 같은 규칙으로 풀려고 카드 요약 전체를 한 번 더 읽는다(발령마다 하는 조회와 같다).

## 설정을 바꾼 뒤 살아 있는 역할에 반영하기

설정을 바꿔도 이미 떠 있는 역할은 그대로다. 새 값은 그 뒤에 새로 띄우는 세션부터 쓴다. `kadan restart <역할>`도 기본은 마지막 시작 명령의 모델·강도를 유지한다. 살아 있는 역할에 반영하는 길은 둘이다.

| 방법 | 대화 | 쓰는 때 |
| --- | --- | --- |
| `kadan restart <역할> --model-from-settings` | **같은 대화를 이어 연다** | 감독·슈퍼감독처럼 대화 기억을 지켜야 하는 역할. 실행기는 그대로이고 모델·강도만 바뀐다 |
| `kadan stop <역할>` 뒤 `kadan start <역할> --profile <프로필>` | 새 대화 | 작업자·검수자를 새로 띄울 때, 실행기까지 바뀔 때, 설정 틀의 다른 옵션(권한 등)까지 맞춰야 할 때 |

- `--model-from-settings`는 그 역할의 마지막 시작 기록에 있는 프로필(`roleProfile`)과 지금 활성 프리셋의 **모델·강도 값만** 가져온다. 모델·강도만 바꾸고 다른 옵션은 그대로 둔다: 옛 시작 명령의 실행 파일·다른 옵션·낱말 순서가 그대로이고, 권한 옵션이 없던 역할에 권한 옵션이 붙지 않는다. 프로필이 없는 옛 기록·설정에 값이 없는 역할·실행기가 달라지는 경우·비교 모드로 띄운 역할, 그리고 옛 명령에서 모델 자리를 하나로 정할 수 없는 경우는 끄기 전에 거절한다. 명령에 카단이 아는 옵션만 있을 때 바꾼다. 모르는 옵션이 있으면 거절한다(옵션과 값을 확실히 가를 수 없으면 다른 옵션의 값을 건드릴 수 있어서다). 설정과 모델·강도가 이미 같으면 평소 restart와 같다. 자세한 순서와 원장 칸은 [`kadan restart` 자세히](commands.md#kadan-restart-자세히).
- 명령줄 전용이다. 한 번에 한 역할이고, 역할마다 끄기 직전 안전 지점 확인(화면이 쉬는 중·최근 사람 입력 없음)을 지난다. 자기 자신은 restart할 수 없다.
- 어려운 일 작업자(시작 기록 `difficulty: "hard"`)는 restart가 `difficulty`를 새 시작 기록에 이어 적고(안 그러면 다음 발령에서 거절된다), `--model-from-settings`는 활성 프리셋의 `worker-hard` 값(비어 있으면 작업자 값)을 쓴다. 어려운 일 대체 후보로 띄운 세션도 같다: 평소 restart는 명령(대체 후보 모델)과 `difficulty`를 그대로 이어 다음 발령이 "어려운 일 작업자 자리 폴백" 경고로 통과하고, `--model-from-settings`는 자리의 1순위 값으로 바꾼다(작업자 폴백 세션을 작업자 1순위로 바꾸는 것과 같은 방식).
- 실행 중인 세션 안에서 `/model`로 바꾼 값은 시작 기록에 없다. 그 역할을 옵션 없이 restart하면 원래 모델로 돌아간다.
- 비서는 다르다: 활성 프리셋에 [비서 자리](#비서-자리) 값이 있으면 `kadan restart 비서`가 옵션 없이도 그 모델·강도로 다시 연다(자리의 실행기가 비서의 실행기와 같을 때만. `up` 복원도 같고, 로티 탭 복원은 Codex 비서만). 자리가 비어 있거나 실행기가 다르면 저장된 명령 그대로다. 비서에 `--model-from-settings`를 주면 거절 조건이 위와 다르다: 비서 자리가 비었거나 그 값을 쓸 수 없거나 자리의 실행기가 비서와 다를 때만 끄기 전에 거절한다([비서 자리](#비서-자리)).
- 이 옵션으로 다시 띄운 작업자·검수자는 새 시작 기록의 모델이 설정값이라 아래 발령 경계에서 옛 세션으로 거절되지 않는다. 명령에 붙은 대화 이어 열기 인자만으로는 `effort-or-args` 경고도 붙지 않는다(평소 restart와 같다).
- 여러 역할을 한꺼번에 바꾸는 순서(설정 → 재시작 → 확인 → 되돌리기)와 `/model`로 바꿨을 때 카단 기록에 남지 않는 것은 [모델을 한꺼번에 바꾸기](../skills/kadan-super/references/model-switch.md)에 모았다.

- `--model-from-settings`는 설정값 모델이 정책으로 막혔거나 그 실행기의 모델 목록에 없으면 끄기 전에 거절한다("설정값 모델(…)을 쓸 수 없습니다 … 실행 모델 설정을 바꾸세요").
  막힌 모델을 설정값이라는 이유로 다시 띄우지 않는다. 모델을 막아도 프리셋 값은 지워지지 않으므로 프리셋을 먼저 고친다.

## 작업자에 맞춰 검수자 시작하기

```sh
kadan start <검수자> --profile reviewer --for <작업자역할>
```

- 검수 작업을 연결할 때는 이 경로를 쓴다. 살아 있는 작업자의 현재 PID와 마지막 stop 이후의
  실제 명령이 있는 start 기록을 대조한다. 재사용 때문에 뒤에 붙은 빈 start는 무시한다.
- 검수자 1순위 → 폴백 1 → 폴백 2 순서로, 작업자와 다른 계열이며 등록·강도·차단 검사를
  통과하는 첫 후보를 고른다. 작업자 모델·계열을 모르거나 적합한 후보가 없으면 띄우지 않는다.
- `--for`는 새 검수자에게만 쓰며 `--cmd`·`--fallback`과 함께 쓸 수 없다.
  `--for`를 생략하면 종전대로 1순위를 쓰며 이 추가 계열 검사는 하지 않는다.
- start 기록의 `launchSource: "review-for"`와 `reviewFor`에 작업자 역할·PID·모델·계열,
  선택된 모델·계열·이유·건너뛴 후보를 남긴다. 폴백이면 `fallbackIndex`·`fallbackReason`도 남긴다.
- `--for`가 폴백을 고르면 그 검수자에게 발령할 때 폴백 경고가 한 줄 나온다(정상이고 막지 않는다).
- 작업자가 어려운 일 대체 후보로 떠 있어도 `--for`는 그 작업자의 실제 시작 기록(모델·계열)만 읽으므로 설정의 자리 값과 무관하게 같은 방식으로 다른 계열 검수자를 고른다.
- 발령 입구의 기존 검사와 수동 `--fallback` 경로는 그대로다. 원장 조회는 한 번 실행되는
  start 명령에서 전체 사건을 읽는다(상주 감시 경로가 아니다).

## 추가 검수자 목록 (`extraReviewers`)

검수자를 둘 이상 붙일 때 둘째·셋째(`<판>-검수자-2`, `<판>-검수자-3`…)는 프리셋에 칸이 없어 매번 `--as`로 모델을 골라야 했다. 프리셋 밖 공용 목록을 두고 코드가 순서대로 고르게 한다(2026-12-10 [kyle]).

```sh
kadan runners extra-reviewers --set '<실행기>:<모델>[:<강도>],…' --revision N --reason <이유>   # 목록 전체(순서=우선순위, 빈 글이면 비움)
kadan start <판>-검수자-2 --profile reviewer --for <판>-작업자                                   # --as 없이: 목록에서 고른다
```

- **어디에 사나**: 설정 파일 최상위 `extraReviewers`(프리셋·`machine` 칸과 나란히). 모든 프리셋이 같이 쓴다. 목록이 비면 칸 자체가 없고, 기본값·`kadan runners init`도 빈 목록이다. 값은 `kadan runners show`의 `extraReviewers`(발령 때 채워질 명령 포함)로 본다.
- **저장 검사**: 항목마다 검수자 자리와 같은 검사(등록된 모델·그 모델이 받는 강도·정책 차단)를 하고, 계열을 모르는 모델·같은 실행기·모델 중복·바뀐 것 없음은 거절한다. `kadan runners model … --remove`는 목록에 든 모델을 지우지 못한다(`추가 검수자 N번`). 손으로 고친 파일의 칸 모양이 깨졌으면 설정 읽기를 거절한다(`실행 모델 설정 손상(extraReviewers 칸 모양)`). Autopilot 중 역할 세션은 다른 설정 쓰기와 같이 `--quote`가 필요하다.
- **누가 읽나**: 새 검수자를 `--for <작업자>`로 띄울 때, 역할 이름이 `<판>-검수자-N`(N은 2 이상, `-reviewer-N`도 같다)이고 `--as`가 없고 목록이 비어 있지 않을 때만이다. `<판>-검수자`·`<판>-검수자-1`은 지금처럼 프리셋의 검수자 값을 쓴다. `--as`가 있으면 `--as`가 우선이고, 목록이 비면 종전 동작 그대로다.
- **고르는 순서**: 목록 앞에서부터, 아래 조건을 모두 통과하는 첫 항목. 모두 걸러지면 작업자가 고정한(또는 `--preset`으로 지정한) 프리셋, 없으면 활성 프리셋의 `fallback.reviewer`를 같은 기준으로 이어서 본다. 이 길에서는 프리셋의 검수자 1순위 값이 비어 있어도 거절하지 않는다. 다 걸러지면 종료 2로 거절하고 세션·원장 기록을 만들지 않는다.
  - 명령을 만들 수 있고, 만든 명령에서 다시 읽은 모델이 설정 모델과 같다(`명령·설정 모델 다름`)
  - 계열을 알고(`명령·계열 확인 불가`) 작업자와 다른 계열이다(`작업자와 같은 계열`)
  - 등록·강도·차단 검사를 지금도 통과한다
  - 같은 판의 다른 활성 검수자(검수자 1 포함, 자기 자신 제외)가 아직 쓰지 않는 모델이다(`같은 판 검수자(<역할>)가 이미 사용 중`). 판은 이름으로 가르고(한글 직무어는 `boardFromRole`, 영문 `-reviewer`·`-worker`(+`-N`) 꼬리는 그 앞이라 `q-reviewer`와 `q-reviewer-2`는 같은 판 `q`), 판 이름이 달라도 같은 작업자를 검수하는 검수자는 같은 판처럼 센다. 종료(`stop`)했거나 다른 판의 다른 작업자를 검수하는 검수자는 세지 않는다.
  - 동시에 띄우는 검수자끼리는 짧은 예약으로 겹치지 않게 한다: 원장을 미리 읽어 두고, 고르는 동안만 쥐는 폴더 잠금 안에서 그 뒤에 붙은 줄만 이어 읽어 살아 있는 예약(같은 판·같은 작업자)까지 쓰는 모델로 보며, 고른 모델을 `$KADAN_HOME/.extra-reviewer-picks.json`에 예약한다(30초가 지나거나 예약한 프로세스가 없으면 무시). 시작 기록을 남기면 예약을 지우고, 그 전에 실패해도 프로세스가 끝날 때 지운다. 창·로티를 띄우는 동안은 잠금을 쥐지 않는다.
  - 목록이 있으면 `<판>-검수자`·`<판>-검수자-1`도 같은 잠금 안에서 고르고 예약한다. 함께 뜨는 둘째 이상 검수자의 모델(살아 있는 예약과, 이 명령이 원장을 읽은 뒤 붙은 시작 기록)은 건너뛰고 프리셋의 다음 대체 후보를 쓰며, 다른 후보가 없으면 거절하지 않고 원래 값을 쓴다. 이미 떠 있는 검수자의 모델은 보지 않고, 비교 모드 작업자의 검수자는 비교 프리셋 1순위를 그대로 쓴다.
- **기록**: start 기록에 `launchSource: "review-for"`, `reviewFor`(건너뛴 후보 포함), `runnerChoice`, `settingsRevision`과 목록에서 고른 항목의 `extraReviewerIndex`(1부터)를 남긴다. 작업자가 고정 프리셋으로 떴으면 프리셋 출처 칸(`presetSource: "review-for"`, `settingsPreset`, `presetWorkKey`)도 잇는다. 대체 후보에서 고르면 종전처럼 `fallbackIndex`·`fallbackReason`이다. 같은 모델로 다시 뜨는 재시작·다시 열기는 `extraReviewerIndex`·`reviewFor`를 이어 적는다.
- **발령 검사**: start 기록에 목록 번호(`extraReviewerIndex`)가 있는 검수자 세션만 이 목록과 대조한다(번호가 없는 프리셋 1순위·`--fallback`·`--cmd` 검수자는 목록과 대조하지 않고 종전 규칙이다). 프리셋의 검수자 값과는 대조하지 않으며 값이 비어 있어도 거절하지 않는다.
  - 실행기·모델이 지금 목록 항목과 같고 그 항목이 지금도 유효(등록·강도·차단)해야 한다. 목록에서 빠졌거나 막은 모델·등록 해제·명령 불일치는 대체 후보로 넘기지 않고 바로 거절한다(`extra-reviewer-invalid`, 조치는 `kadan start <역할> --profile reviewer --for <작업자>`).
  - 작업자의 지금 계열과 검수자 계열이 다른지 항상 다시 본다. 같거나 모르거나 검수 대상(`reviewFor`)이 시작 기록에 없으면 거절한다(`extra-reviewer-family`). 프리셋의 검수자 값이 같은 모델이 되어도 건너뛰지 않는다.
  - 통과하면 `--allow-old-runner` 없이 지나가고 send 기록에 `runnerGuard: {code: "extra-reviewer", extraReviewerIndex}`가 남는다. 강도·실행 인자만 다르면 경고(`effort-or-args`)다.
  - 별개로, 업무·단독 카드가 고정한 프리셋의 검수자 값이 비어 있고 그 프리셋에 검수자 대체 후보가 있으면, 번호 없는 검수자는 대체 후보와 대조해 맞으면 경고(`fallback`, 기본값 없음)로 통과하고 아니면 검수자 값 없음으로 거절한다.
- **한도 교대 안내**: 한도로 멈춘 검수자에게 붙는 `--fallback N` 안내도 같은 판의 다른 활성 검수자가 쓰는 모델과 검수자 자리에서 막은 모델은 건너뛴다. 검수 대상(`reviewFor`) 기록이 있으면 작업자와 같은 계열·계열 모름도 건너뛰고, 1차 교대 후임이나 `--for` 없이 뜬 검수자처럼 기록이 없으면 계열은 보지 않고(안내 문구가 확인을 당부한다) 같은 판 활성·차단만 건너뛴다. 감시기가 이미 읽은 원장 항목만 한 번 훑으며 새 읽기는 없다.
- **범위 밖**: 대시보드 실행 모델 화면에는 아직 편집 칸이 없다(명령으로만 바꾼다). 자동 전달(`kadan work auto-run`)은 검수자 1 고정이라 이 목록을 읽지 않는다.
- **데이터가 10배일 때**: `start`는 단발 명령이라 원장 읽기와 바닥 세션 목록 1회가 전부이고(원장 DB 전체 읽기는 예약 잠금 밖에서 끝내고 잠금 안에서는 그 뒤에 붙은 줄만 읽는다. 이미 읽은 사건을 메모리에서 훑는 일은 잠금 안에 남아 원장이 10배면 그만큼 늘어난다. 예약 파일은 살아 있는 동시 시작 몇 건이 전부라 작다), 한도 안내는 감시기가 이미 읽은 사건을 한 번 훑으므로 원장이 10배면 그 훑는 시간만 비례해 늘어난다. 쓰는 모델을 모을 때 다른 판이고 이 작업자를 검수한 기록이 없는 세션은 바닥 PID 조회 전에 건너뛰므로, 다른 판 검수자가 10배 늘어도 바닥 호출은 늘지 않는다.

## 띄울 때 모델 바로 고르기 (`--as`)

평소에는 설정값으로 띄우고, 그날·그 일만 다른 모델을 쓰고 싶을 때 프리셋을 고치지 않고 띄울 때 고른다(2026-12-03 [kyle]).

```sh
kadan start <역할> --profile <worker|reviewer|conductor|super> --as <실행기>:<모델>[:<강도>] [--reason <이유>]
kadan start <검수자> --profile reviewer --for <작업자> --as <실행기>:<모델>[:<강도>] [--reason <이유>]
kadan super --as <실행기>:<모델>[:<강도>] [--reason <이유>]
kadan conductor --as <실행기>:<모델>[:<강도>] [--reason <이유>]
```

- **문법**: `실행기:모델[:강도]` 하나만 받는다(대체 후보 `--set`의 한 항목과 같은 꼴). 쉼표로 여러 개, 빈 칸, 남는 칸은 거절한다.
  끝의 빈 강도 칸(`실행기:모델:`)도 문법 오류다 — 강도를 빠뜨린 것을 강도 없는 지정으로 읽지 않는다.
- **검사**: 자리 저장(`runners set`)과 같은 판정이다. 등록 밖 실행기·모델은 거절, 강도가 필요한 실행기에 강도가 없거나 틀리면 가능한 강도를
  알려 주며 거절, 강도를 받지 않는 실행기에 강도를 주면 거절, `blocked`로 막은 모델은 거절한다.
- **명령**: 실행기 표의 `spawn` 틀로 만든다. 같은 실행기·모델·강도를 설정값으로 띄울 때의 명령과 글자까지 같다. 만든 명령을 다시 읽어
  실행기·모델이 고른 값과 다르면(틀이 모델을 명령에 싣지 않는 실행기) 띄우기 전에 거절한다 — 카드 발령이 그 세션을 알아보지 못하기 때문이다.
- **함께 못 쓰는 것**: `--cmd`, `--fallback N`, `--preset`, `--work`, `--difficulty hard`. 이미 살아 있는 역할, `--profile`이 없거나 비서인 경우도 거절한다.
  `--profile`은 명령줄에 직접 적어야 한다 — 역할 설정에 프로필이 등록된 역할도 `--as`에는 `--profile`을 붙인다.
- **이유**: 역할 세션(`KADAN_ROLE`이 있는 호출)은 `--reason`이 필수다. 사람이 직접 칠 때는 생략할 수 있다.
- **검수자는 `--for <작업자>`와 함께여야 한다.** `--for` 없이 `--as`만 주면 거절한다. `--for --as`는 프리셋의 검수자 후보를 훑지 않고 지정한
  값 하나만 본다 — 프리셋에 검수자 값이 없어도 된다. 지정한 모델이 작업자와 같은 계열이거나 계열을 모르면 거절한다(같은 회사 금지는 그대로다).
  작업자가 고정한 프리셋(업무·지정·비교)이 지금 설정에 없으면 `--for`만 쓸 때와 같이 거절한다.
- **`kadan super --as`**: 슈퍼감독이 없을 때 그 모델로 띄운다. 살아 있으면 거절한다.
- **`kadan conductor --as`**: 감독을 그 모델로 새로 띄운다. 칠 때마다 새 세션이라 살아 있는 감독이 있어도 거절하지 않는다.

**시작 기록**(`start`):

| 칸 | 값 |
| --- | --- |
| `launchSource` | `"override"` — 새 값을 만들지 않는다. 보고서·화면이 "명시 명령"으로 분류한다 |
| `overrideKind` | `"as"` — `--cmd`로 띄운 것과 가른다(`--cmd` 기록에는 이 칸이 없다) |
| `runnerChoice` | 고른 `{runner, model, effort?}`. `--cmd` 기록에는 없다 |
| `settingsRevision`, `settingsCmd` | 띄울 때의 설정 revision, 그 자리의 설정 명령(있을 때) |
| `overrideReason` | `--reason`을 줬을 때 |
| `reviewFor` | 검수자(`--for --as`): 검수 대상 작업자·계열·이유 |
| `presetSource`·`settingsPreset`·`presetWorkKey` | 검수자(`--for --as`)만. 작업자가 고정 프리셋으로 떴으면 그 프리셋을 잇는다(`presetSource: "review-for"`). 비교 모드 작업자면 `settingsPreset`에 그 비교 프리셋 이름만 적는다 |

비교 모드가 켜져 있어도 `--as` 작업자는 돌려 고르기를 타지 않는다(`compareMode`·`pickId` 없음).

**발령**(작업자·검수자): `--as`로 뜬 세션은 프리셋 값과 대조하지 않는다. 대신 (1) 시작 기록의 `runnerChoice`를 지금 설정으로 다시 검사하고
(등록·강도·차단) (2) 세션의 실제 시작 명령에서 읽은 실행기·모델이 `runnerChoice`와 같은지 본다. 둘 다 맞으면 **경고 한 줄과 함께 통과**하고
발령 기록에 `runnerGuard: {result: "warn", code: "as-choice"}`가 남는다. 프리셋에 그 역할 값이 없어도, 업무가 고정한 프리셋에 검수자 값이
없어도 같다. 하나라도 안 맞으면 거절하고(`as-choice-invalid`) `--allow-old-runner "<이유>"`만 예외다. 설정 파일을 못 읽거나 없으면 거절한다.
**검수자는 하나를 더 본다**: 검수 대상 작업자(`reviewFor`)의 지금 계열이 검수자 계열과 달라야 한다. 작업자가 살아 있으면 지금 세대의 실제 시작 명령에서
읽은 모델로, 꺼져 있으면 시작 때 기록한 계열로 판단한다. 같거나 모르면 거절한다(`as-review-family`, 거절 글에 두 계열, 예외는 `--allow-old-runner`뿐).
검수자를 띄운 뒤 작업자가 같은 이름으로 교대해 같은 계열이 된 경우를 막는다.
업무에 묶인 검수 카드면 **그 업무의 지금 작업자**(가장 최근 구현·수정 실행의 담당 — 초안·취소·대체 제외, 인계 반영)도 본다. 그 역할이 검수 대상으로 기록된
역할과 다르면(한도 교대로 새 이름 후임이 생긴 경우) 그 역할의 지금 계열(살아 있으면 실제 시작 명령, 꺼졌으면 마지막 시작 기록)도 대조해, 같거나 모르면
같은 거절이다. 업무에 구현·수정 실행이 없으면 검수 대상 기록만으로 판단한다.
카드 종류와 세션 프로필이 어긋나면 지금처럼 그 거절이 먼저다. 어려움 카드를 `--as` 작업자에게 보내면 막지 않고 지금처럼 난이도 어긋남 경고·기록만 남는다.

**다시 띄우기**: `kadan restart`·`kadan reopen`·로티 탭 복원은 위 칸(`overrideKind`·`runnerChoice`·`launchSource`·`overrideReason`·`reviewFor`·
프리셋 출처 칸)을 새 시작 기록에 이어 적는다. 다시 만든 명령의 실행기·모델이 `runnerChoice`와 같을 때만이다. 그래서 다시 띄운 뒤에도 발령이 통과한다.
다시 띄우기 전에 `runnerChoice`를 지금 설정으로 다시 검사한다(등록·강도·차단). 띄운 뒤 그 모델을 막았거나 목록에서 뺐으면 세션을 만들기 전에 거절하고
설정값으로 다시 띄우는 명령을 알려 준다(재시작이면 `--model-from-settings`). 설정값 모델도 막혀 있으면 그 명령을 권하지 않고 실행 모델 설정을 바꾸라고 알린다.
tmux 서버가 통째로 사라진 뒤의 자동 복원도 같다: `--as`로 뜬 감독은 복원 전에 다시 검사하고, 막혔으면 그 역할만 복원하지 않고 이유를 알린다
(다른 감독의 복원은 계속). 통과하면 복원한 시작 기록에 `--as` 칸을 잇는다.
`kadan restart <역할> --model-from-settings`는 설정값으로 돌아가는 명령이라 이 칸을 잇지 않고, 결과 줄 끝에 "직접 지정(--as) 해제"를 적는다.
설정을 바꾼 뒤의 [다시 띄울 세션 미리 보기](#바꾼-뒤-다시-띄울-세션-미리-보기)는 `--as` 세션을 따로 보여 준다(결과의 `asChoice`).

**보고·화면**: 발령 기록의 `runnerChoice`에 강도까지 실려 `kadan runners report`가 조합별로 귀속하고 "명시 명령"으로 표시한다.
세션 출처 분류에는 `as: true`가 더해진다(화면 이름표 문구는 아직 "덮어쓰기" 그대로다).

## 자유 세션에서 모델 고르기 (`kadan solo`)

자유 세션(`solo`)은 이 파일에 자리가 없다. 기본값을 두지 않고, 열 때 고르거나 직전에 고른 값을 쓴다.

- **고르는 화면**(터미널에서만): 직전 선택(엔터) → 즐겨찾기 → 실행기 표의 실행기·모델 순서로 번호를 보인다. 강도를 받는 실행기는 모델 뒤에 강도를 한 번 더 고른다. 앞에 나온 것과 똑같은 선택은 다시 싣지 않는다.
- **검사**: 직전 선택·즐겨찾기·실행기 지름길·직접 지정 모두 세션을 띄우기 직전의 설정으로 다시 본다(목록·강도·전역 차단). 역할이 없는 세션이라 처음부터 특정 역할만 막은 차단은 걸리지 않는다. 전역 차단에서 일부 역할만 푼 모델(`kadan runners unblock <모델> --roles …`)은 계속 막히고, 통째로 풀거나 남은 역할을 모두 풀어야 쓸 수 있다. 막힌 즐겨찾기는 흐리게 보이고 고를 수 없다. 막힌 직전 선택은 버리고 다시 고르게 한다.
- **명령**: 다른 역할과 같은 `spawn` 틀로 만들되 Stop 훅은 붙이지 않는다.
- **직전 선택 파일**: `$KADAN_HOME/solo-last.json`(권한 600). 마지막 선택(`last`)과 실행기별 마지막 모델(`byRunner`)을 담는다. `kadan solo`가 새 세션을 실제로 만든 뒤에만 쓴다. `--cmd`로 연 세션, 실패, `kadan start --profile solo`는 쓰지 않는다. 파일이 깨졌으면 직전 선택이 없는 것으로 본다. 자주 바뀌는 기계 상태라 revision·이유를 받는 이 설정 파일에 넣지 않는다.

### 다른 프로그램이 읽는 JSON (version 1)

로티 같은 다른 프로그램은 카단 설정 파일을 직접 읽지 않고 아래 두 명령만 쓴다.

버전 규칙: `version`이 `1`이면 아래 칸 이름과 뜻은 바뀌지 않는다. 칸을 없애거나 뜻을 바꿀 때만 `version`을 올린다. 읽는 쪽은 모르는 칸을 무시한다. 없는 값은 칸을 빼지 않고 `null`로 적는다.

**목록: `kadan solo options --json`** — 표준 출력에 JSON 하나만 낸다. 고르는 화면과 같은 함수로 만들어 줄과 순서가 같다.

```json
{
  "version": 1,
  "problem": null,
  "last": {"runner": "claude", "model": "claude-opus-5-5", "effort": "high", "arg": "claude:claude-opus-5-5:high", "problem": null},
  "items": [
    {"group": "last", "runner": "claude", "model": "claude-opus-5-5", "effort": "high", "arg": "claude:claude-opus-5-5:high", "efforts": null, "problem": null},
    {"group": "favorite", "runner": "codex", "model": "gpt-6-sol", "effort": "xhigh", "arg": "codex:gpt-6-sol:xhigh", "efforts": null, "problem": "정책으로 막은 모델: …"},
    {"group": "runner", "runner": "claude", "model": "claude-opus-5-5", "effort": null, "arg": null,
     "efforts": [{"effort": "high", "arg": "claude:claude-opus-5-5:high"}, {"effort": "max", "arg": "claude:claude-opus-5-5:max"}], "problem": null}
  ],
  "notes": ["codex: 모델 목록을 읽지 못해 뺐다(…)"]
}
```

| 칸 | 뜻 |
|---|---|
| `problem`(맨 위) | 목록 전체를 만들지 못한 이유(실행 모델 설정이 없음·손상). 이때 `last`는 `null`, `items`와 `notes`는 `[]`이다. 만들었으면 `null` |
| `last` | 직전 선택. 기억이 없거나 파일이 깨졌으면 `null`. 지금 쓸 수 없으면 `last.problem`에 이유가 있고 `items`에는 싣지 않는다 |
| `items[].group` | `last`(직전 선택) → `favorite`(즐겨찾기) → `runner`(실행기와 모델) 순서 |
| `items[].arg` | `kadan solo <arg>`에 **인자 하나로** 넘기는 글. 모델 이름에 `[1m]` 같은 글자가 있으므로 셸 문자열로 이어 붙이지 않는다 |
| `items[].efforts` | 강도를 골라야 하는 줄이면 `[{effort, arg}, …]`이고 그 줄의 `effort`와 `arg`는 `null`이다. 고를 강도가 없으면 `null` |
| `items[].problem` | 지금 고를 수 없는 이유. 고를 수 있으면 `null` |
| `notes` | 모델 목록을 읽지 못해 뺀 실행기의 안내 |

- **종료 코드**: 설정이 없거나 깨져도 `0`이다(이유는 맨 위 `problem`). `--json` 말고 다른 옵션·남는 인자·`--json`에 붙인 값은 표준 출력 없이 `2`다.
- **읽기 전용**: 실행 모델 설정, 실행기의 모델 목록 파일, `solo-last.json`만 읽고 아무것도 쓰지 않는다. 원장·카드·창 설정·tmux를 보지 않아 원장이 커져도 걸리는 시간이 같고, 터미널이나 tmux 서버가 없어도, 저장 전환 중(`storage-paused.json`)이어도, 기록 폴더가 아직 없어도 동작한다. 어느 폴더에서 불러도 목록은 같다.
- `--json`을 빼면 같은 내용을 사람이 읽는 목록으로 낸다.

**열기: `kadan solo <지정> --json`** — `<지정>`은 `<실행기>:<모델>[:<강도>]`, `<실행기>`, `--cmd '<실행 명령>'` 중 하나다. 성공하면 표준 출력에 JSON 한 줄만 내고, 그 밖의 안내는 모두 표준 오류로 간다.

```json
{"version": 1, "role": "sample-solo-3", "session": "kadan-sample-solo-3", "runner": "claude", "model": "claude-opus-5-5", "effort": "high"}
```

- 강도를 받지 않는 실행기는 `effort`가 `null`이고, `--cmd`로 열면 `runner`·`model`·`effort`가 모두 `null`이다.
- 실패하면 표준 출력은 비어 있고 이유는 표준 오류에 있으며 종료 코드는 `0`이 아니다.
- 고르는 화면은 띄우지 않는다. 지정 없이 `kadan solo --json`만 치면 터미널이어도 종료 코드 `2`로 거절한다.
- 직전 선택을 기억하는 규칙은 `--json`이 없을 때와 같다.

## 스크롤백(인라인) 화면 고정

Why: codex 0.157부터 대화형 화면이 풀스크린(alternate screen)이 기본이다. 풀스크린이면 죽은 창의 마지막 줄 보존(`captureTail`)·`pipe-pane` 출력 기록(DONE 마커를 여기서 찾는다)·tmux 위로 스크롤이 약해진다. 기본값이 언제 바뀔지 모르므로 사용자 설정에 기대지 않고 카단이 만드는 명령에 붙여 고정한다(2026-10-18 [kyle] 결정).

- **codex**: 대화형 명령 끝에 `--no-alt-screen`을 붙인다(`src/inline-screen.mjs` `withInlineScreen`). 토큰 단위로 보고 이미 있으면 중복하지 않는다. `codex exec`·`review` 같은 비대화형 하위 명령, `--` 뒤, 셸 연산이 든 명령에는 붙이지 않는다. 운영 `runner-settings.json`의 틀은 고치지 않는다.
  - 붙는 곳: `fill()`(`launchFor`·`launchForFallback`, 대시보드 '실행 모델' 표시), `kadan start --cmd`(adopt·handover 포함, 비교 전에 맞춘다), `kadan restart`의 resume 재조립, 비서 복원(`secretary-resume`). 감시·시니어의 `codex exec`와 설명 AI의 `exec` 틀(`explainCommand`)에는 붙이지 않는다.
  - 옛 세션(플래그 없이 뜬 명령)과 기본값은 플래그만 달라도 같은 명령으로 본다(`dispatch-runner-guard`).
  - **위험**: 이 플래그를 모르는 옛 codex는 시작이 실패할 수 있다. 실행 중 버전 검사는 하지 않는다(단순하게). 설치된 0.163.0은 `codex`·`codex resume`·`codex fork` 도움말에 이 플래그가 있고 `codex exec`에는 없다(그래서 exec에는 붙이지 않는다). 명령에 `--`가 있으면 그 바로 앞에 넣는다(`--` 뒤는 프롬프트라서).
- **claude**: claude-code 2.1.302는 명령 옵션이 없고 환경 변수 `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`(참이면 끔)·`CLAUDE_CODE_NO_FLICKER=0`, 설정 `tui: "default"`로 끈다(설치 묶음에서 확인). 명령 문자열을 바꾸면 신원 대조·재시작 해석이 흔들려, 창을 만들 때 tmux 환경(`new-session -e`)으로만 넣는다. 사용자 전역 설정 파일은 고치지 않는다. 실제 claude 화면으로는 확인하지 못했다.
- **지키는 장치**: `kadan start`가 세션을 만든 뒤 **창을 열기 전에** 최대 2초(`KADAN_ALT_CHECK_MS`, 0이면 건너뜀)까지 tmux `#{alternate_on}`을 읽고, 창(탭)을 실제로 열었으면 붙은 직후 기다림 없이 한 번 더 읽어(탭이 붙은 뒤 풀스크린으로 바꾸는 실행기 대비) `start` 원장 줄에 `alternateOn`(0/1)을 적는다. 창을 연 뒤에는 기다리지 않으므로 탭이 생기자마자 원장 `start`·관계표 등록이 남는다(2026-12-11 세션바 지연). 1이면 시작 출력에 경고 한 줄을 낸다. `restart`·비서 복원이 만드는 `start` 줄에는 아직 적지 않는다.

## 대시보드 화면

대시보드 위 메뉴의 **실행 모델**(`#runner-settings`)에서 명령어 없이 바꾼다.

**화면은 두 구역이다**(2026-12-04 [kyle]). 위 **기계 공통**은 슈퍼감독·감시 AI·시니어·설명 AI·비서 다섯 자리이고, 접힌 요약 줄 한 줄로 값을
먼저 보인다(펼치면 다섯 자리 표와 그 표의 저장 줄). 아래 **업무 프리셋**은 일반감독·작업자·어려운 일 작업자·검수자 네 자리이고, 볼 프리셋을
고르는 칸은 **보기만 바꾼다** — 활성이 아닌 프리셋도 보고 고쳐 저장할 수 있고, 활성 전환은 그 프리셋을 볼 때 나오는 **활성으로 전환** 단추(이유
필수, `POST /runners/preset`)로 따로 한다. **저장 줄은 표마다 있고 자기 표만 저장한다**: `machine` 칸이 있으면 위 표는 `machine-save`,
아래 표는 보고 있는 프리셋에 네 자리만 `preset-save`로 보낸다. `machine` 칸이 없으면(아직 나누지 않음) 위 표가 사는 곳은 활성 프리셋의 다섯
자리라 둘 다 `preset-save`이고, 남의 자리는 그 프리셋에 저장된 값 그대로 실어 보낸다(요약 줄에 "아직 나누지 않음"·"활성 프리셋 X 값"이 붙는다).
한 표를 고치는 중에 다른 표의 자리가 다른 곳에서 바뀌면 고치던 표는 새 버전으로 그대로 저장되고, 고치던 같은 표의 자리가 바뀌었을 때만 그
표의 저장 줄이 충돌을 알린다(변경안은 지우지 않는다). 비교 모드 잠금도 표 단위다: 아래 표는 보고 있는 프리셋이 비교 목록에 있을 때만 잠기고,
위 표는 `machine` 칸이 있으면 비교 중에도 열려 있다. 떠 있는 대시보드의 단계를 확인하지 못하면(요약 응답의 `runtime.runnerSlots`가 2 미만이거나
없음 — 옛 코드로 떠 있거나 아직 못 읽음) 위 표의 저장은 요청을 보내지 않고 이유를 보인다. 보던 프리셋이 목록에서 사라지면(삭제) 활성 프리셋
보기로 돌아가고 그 프리셋의 변경안은 버린다 — 같은 이름이 다시 생겨도 그 프리셋으로 돌아가지 않는다. 아래 표에 변경안이 있는 동안에는
설정과 함께 받는 최근 변경(최근 10건)도 본다: 화면이 다시 읽는 사이(15초)에 보던 프리셋이 지워지고 같은 이름·같은 값으로 다시 생겼거나 다른
곳에서 이름이 바뀌었으면 지워진 것과 똑같이 처리하고, 최근 변경이 그 사이를 다 보여 주지 못하면(한 번에 10건 넘게 바뀜) 변경안은 두고 그 표의
저장만 충돌 안내로 막는다(**다시 읽기**로 푼다). 같은 화면의 프리셋 관리에서 보던 프리셋의 이름을 바꾸면 아래 표가 새 이름을
따라간다 — 근거는 그 요청이 성공했다는 응답과 그 응답의 버전뿐이다(조회나 최근 변경으로 "내 요청이 됐다"고 추측하지 않는다. 요청이
거절되거나 응답이 끊기면 실제 설정을 따른다). 아래 표에 저장 전 변경이 있는 동안에는 보고 있는 프리셋의 이름 바꾸기가 막히고 "저장 전
변경이 있어 이 프리셋의 이름을 바꿀 수 없습니다 — 먼저 저장하거나 되돌리세요"가 뜬다(다른 프리셋의 이름 바꾸기와 삭제는 그대로다).
그래서 변경안이 있는 동안 보이는 이름 바꾸기는 다른 곳에서 한 것이다. 프리셋 관리의 쓰기(이름 바꾸기·만들기·삭제·가져오기)가 나가
있는 동안에는 두 표의 **바꾸기**와 **저장**이 잠긴다. 성공하면 바로 풀리고, 실패하거나 응답이 끊기면 설정을 다시 읽은 뒤에 풀린다
(서버가 실제로는 처리했을 수 있어, 풀린 화면이 옛 설정이 아니게 한다). 아래 항목의 "표"·"저장 줄"은 이 두 표 각각을 말한다.

- 활성 프리셋의 역할 5개(작업자·검수자·일반감독·슈퍼감독·감시 AI)마다 실행기 → 모델 → 추론 강도를 고른다. 감시 AI 줄은 실행기로 codex만 보여 준다. 선택지는 `set`과 같은 목록(codex는 모델 목록 파일, 그 밖은 실측 목록)에서만 온다. 실행기를 바꾸면 그 실행기의 모델만, 모델을 바꾸면 그 모델이 지원하는 강도만 남는다. 강도를 받지 않는 실행기(agy처럼 실행 틀에 `{effort}`가 없는 실행기)는 강도 칸을 보이지 않고 "추론 강도 칸 없음 — 이 실행기는 강도를 따로 받지 않습니다. 강도는 모델 이름에 포함됩니다"로 시작하는 안내를 보인다(2026-11-20). agy는 강도가 모델 이름 끝(`-low`·`-high` 등)에 붙으므로 모델 이름으로 고른다. 화면은 모델 이름에서 강도를 뽑아내 가짜 강도 칸을 만들지 않는다.
- 바꾸기 창의 실행기·모델·강도 초기값은 그 자리의 지금 값이다(2026-11-18 [kyle]). 모델만 바꿔도 지금 강도는 새 모델이 지원하면 그대로 두고, 지원하지 않으면 첫 값(low 등)으로 떨어뜨리지 않고 강도 칸을 비워 "강도를 골라야 합니다"로 알린다. 비운 채로는 표 아래 저장도 대체 후보 **추가**도 막힌다. 강도가 필요한 실행기인데 고른 모델의 강도 목록 자체가 비어 있으면(서버 `checkChoice`가 어떤 강도로도 거절) "이 모델은 강도 목록이 비어 있어 이 실행기에서 저장할 수 없습니다 — 고급 설정의 실행기 표에서 강도를 등록하세요"를 보이고 같은 저장·추가를 미리 막는다. 강도가 필요한지는 서버와 같게 역할 기준이다(설명 AI는 한 번 호출(exec) 틀의 `{effort}`, 그 밖은 실행 틀). 실행기를 바꿀 때도 같아서, 새 실행기에 같은 모델·강도가 있으면 이어 쓰고 없으면 비운다. 대체 후보는 지금 값·이미 있는 후보와 같은 값을 추가할 수 없고, 역할 줄은 지금 값과 같게 되돌리면 변경안이 사라져 저장 줄도 없어진다. (원인: 예전 화면은 모델을 바꿀 때 그 모델의 강도 목록 첫 값을 넣었다.)
- 정책으로 막은 모델은 목록에 "차단: 이유"로 보이지만 그 역할에서는 고를 수 없다.
- **비서 줄**(2026-11-19): 표 맨 아래에 있다. 값이 없으면 "비어 있음 — 저장된 명령 그대로 다시 엽니다"이고, 실행기는 같은 대화로 다시 열 수 있는 것(서버 응답의 `secretary.runners` — 지금 표로는 codex·claude·agy)만 보여 준다. **바뀔 명령** 미리보기는 실행기별이다: codex는 옵션 꼴(`--model … -c model_reasoning_effort=…`), 그 밖은 "비서가 <실행기>일 때 다시 열면 … 모델 … · 강도 … — 비서의 실행기가 <실행기>가 아니면 쓰지 않음". 편집 칸에는 기본 실행 모델과 **비우기**만 있고 대체 후보 칸은 없다. "지금 값" 아래 버튼의 글은 **다시 열 때 동작 보기**다(띄우는 명령이 아니라 다시 열 때 바꾸는 값이라서). 뜻은 [비서 자리](#비서-자리).
- 지금 설정으로 발령 때 채워질 실행 명령은 표 칸으로 두지 않고 줄의 "지금 값" 아래 작은 버튼 **발령 명령 보기**로 연다(2026-11-20, 예전에는 접힌 칸). 누르면 팝업(기본 `<dialog>`)에 **지금 값** 명령과 **대체 후보 (순서대로)** 명령이 함께 보이고 **닫기**나 Esc로 닫는다(편집 표·원격 읽기 전용 요약표 모두). 대체 후보 명령은 `kadan runners show`의 `fallback.<역할>[].cmd`와 같은 함수가 만든 값이고(`/api/dashboard/runners`의 `fallbackCommands`), 시니어는 한 명씩 줄로 보인다(`seniorCommands`). 바꾸기 창에서는 고른 값의 "바뀔 명령"이 바로 보인다. 시니어의 "바뀔 명령"은 서버 표시와 같은 갈래다: codex는 `senior.sh`, agy는 `agy 대화창 · 모델 … (도구 없는 에이전트, 저장소 읽기 전용 폴더)`다(예전 화면은 agy에도 `KADAN_SENIOR_EFFORT=max senior.sh`를 보였다).
- **줄 고치기**(2026-11-20 [kyle]): 대체 후보·시니어 줄마다 **수정**이 있다. 누르면 아래 선택 칸(추가에 쓰던 그 칸)이 그 줄 값으로 채워지고 버튼이 **N번 자리 바꾸기**로 바뀐다. 누르면 변경안의 같은 번호 자리의 값만 바뀐다(순서·다른 줄은 그대로). 번호는 `kadan start --fallback N`이 가리키는 값이라 지우고 다시 추가하지 않는다(그러면 고친 줄이 맨 뒤로 밀린다). **취소**로 그만둔다. 저장은 다른 변경과 같이 표 아래 **저장** 한 번이고 서버 경로도 같다(`POST /runners/preset-save`, 리비전·선택지·중복 검사는 서버 그대로). 대체 후보 줄의 명령(`cmd`)은 설정 파일에 저장되지 않고 조회 때 실행기·모델·강도로 만들어지므로 고친 뒤에도 어긋나지 않는다. 중복 판정은 서버와 같다: 고치는 줄 자신은 빼고, 대체 후보는 실행기·모델·강도가 모두 같은 줄을, 시니어는 강도가 달라도 실행기·모델이 같은 줄을 막는다. 가득 찬 목록(시니어 최대 인원, 설명 AI 대체 후보 1개)은 **추가**만 막히고 줄 고치기는 된다. 고치는 사이 그 목록이 바뀌면 고치던 번호를 버린다. 기본 실행 모델(주 값)은 지금처럼 같은 선택 칸에서 바로 고친다.
- **표 배치**(2026-11-20 [kyle]): 편집 표의 칸은 **역할 | 지금 값 | 대체 후보 (순서대로) | 편집**이다. **바꾸기**는 역할 칸이 아니라 오른쪽 끝 **편집** 칸에 있다(버튼 글은 줄을 바꾸지 않는다. 예전에는 역할 이름 아랫줄에 있었다). 원격 읽기 전용 요약표는 편집 칸 없이 세 칸이다. 시니어 '지금 값'은 `A + B`로 옆으로 잇지 않고 대체 후보와 같은 번호 목록으로 아래로 보인다(시니어 번호는 시도 순서가 아니라 등록 목록이고 전원에게 동시에 묻는다). 화면 폭 600px 이하에서는 칸을 줄마다 세로 묶음(역할, 지금 값, 대체 후보, 바꾸기 버튼)으로 접는다.
- **빨리 열기**(2026-11-20): 이 화면은 `/api/dashboard/runners` 하나로 표를 그린다(`session`·`summary`를 기다리지 않는다). 마지막으로 받은 설정을 이 브라우저에 보관해 두었다가(localStorage `kadan:last:v1:/api/dashboard/runners`, 쓰기 토큰은 들어 있지 않다) 다시 열 때 먼저 보이고 "마지막으로 받은 설정을 먼저 보입니다. 최신 값을 읽은 뒤에 바꿀 수 있습니다."를 붙인다. 보관 값이 보이는 동안과 `session`을 읽기 전에는 읽기 전용 표이고, 최신 값을 읽은 뒤에 **바꾸기**·프리셋 전환·비교 모드·고급 설정이 열린다.
- **새 모델 등록**(2026-11-18 [kyle]): 바꾸기 창(기본 실행 모델·대체 후보 칸 모두)의 **+ 새 모델 등록**에 모델 이름·강도 쉼표 목록을 넣으면 그 실행기에 등록하고 바로 고른다. 새 서버 경로·검사는 없고 기존 `POST /runners/model-add`를 그대로 부르며(바꾸는 이유는 화면이 채움) 거절 문구도 그대로 보인다. 등록은 누르는 즉시 저장되는 별도 변경(revision +1)이고, 역할 값 변경은 표 아래 **저장**을 눌러야 적용된다. 등록으로 revision이 올라도 이미 고친 다른 줄·대체 후보는 남고 저장은 새 revision으로 간다. 지금 강도를 등록한 새 모델이 지원하면 이어 쓴다. codex처럼 모델 목록을 파일에서 읽는 실행기에는 이 칸이 없다. 이미 그 실행기 목록에 있는 이름은 등록 버튼을 막고 "이미 등록된 모델 — 목록에서 고르세요"를 보인다. 이 화면 검사는 화면이 읽은 목록 기준의 안내이고, 보장은 서버가 한다: 등록 요청은 늘 `newOnly=1`을 붙여 같은 이름이면 서버가 거절한다(방금 등록한 이름을 목록 갱신 전에 다시 등록해도 강도 목록이 교체되지 않는다). `newOnly`가 없는 요청과 고급 설정 표의 등록은 기존처럼 같은 이름의 강도 목록을 교체한다. 강도가 필요한 실행기에서는 강도 목록을 비워 등록할 수 없다(안내 문구도 실행기에 맞춤). 등록 응답으로 올린 변경안 버전은 늦게 온 옛 설정 읽기가 되돌리지 못한다(버전은 큰 쪽만 받음). 다른 편집자가 같은 프리셋을 바꾼 경우는 지금처럼 충돌로 알린다. 고급 설정의 등록·삭제 표는 그대로다.
- React 화면은 **'다음 발령의 실행 모델' 표가 곧 편집기**다(2026-11-11 [kyle]: "지금 세팅된 거에서 바로 수정할 수 있으면 좋겠다"). 역할 줄마다 **바꾸기** 버튼이 있고, 누르면 그 줄 바로 아래 전체 폭 줄에 편집 칸(기본 실행 모델·대체 후보 — 어려운 일 작업자는 **비우기**, 시니어는 등록 목록)이 열린다. 처음엔 모두 닫혀 있고, 여는 것만으로는 변경안이 바뀌지 않는다. 값을 고르면 그 줄의 '지금 값'이 `지금 값 → 바꿀 값 (저장 전)`으로 바뀌고(대체 후보도 같은 원칙), 표 바로 아래 저장 줄(`바꾼 것 N줄 — 아직 저장 전`, **저장**·**되돌리기**)에서 여러 줄을 한 번에 저장한다. 변경안은 표와 편집 칸이 하나를 같이 본다. **'지금 값'은 활성 프리셋 그 자체**라(프리셋과 따로 있는 '지금 값' 저장소는 없다) 저장은 **활성 프리셋에** 되고, 저장 줄에 "지금 쓰는 프리셋 ○에 저장됩니다. 다음 발령부터 적용되고 열린 창은 그대로입니다"를 적는다. 저장 경로는 종전 `POST /runners/preset-save` 그대로다(새 서버 경로·조회 없음). 서버는 이유가 필수라, 저장 줄의 **바꾸는 이유** 칸에 기본 문구 `대시보드 표에서 변경: <바꾼 역할 이름들>`을 미리 채워 보이고(2026-11-20, 예전에는 접힌 선택 칸) 고쳐 쓸 수 있다. 비우면 같은 기본 문구로 보낸다. **되돌리기**는 변경안을 버리고 최신 값을 읽는다. 다른 곳에서 이 프리셋이 바뀌었으면 덮어쓰지 않고 "다른 곳에서 이 프리셋이 바뀌어 저장되지 않습니다"와 **다시 읽기** 버튼을 보이며 저장이 꺼진다. **다시 읽기**는 최신 설정을 새로 받고 변경안을 버린다. 저장이 서버에서 `설정이 바뀌었다`로 거절되면(화면이 새 값을 읽기 전의 리비전 충돌) 저장하지 않고 최신 값을 바로 다시 읽는다. 읽어 보니 이 프리셋이 그대로면(다른 프리셋·모델 목록·즐겨찾기만 바뀜) 변경안은 남고 "저장을 다시 누르세요"를 알리며, 이 프리셋이 바뀌었으면 위의 **다시 읽기**로 간다. 비교 모드 중인 활성 프리셋이면 바꾸기·저장이 막히고 "비교 모드 중 — 먼저 끄기"가 보인다. 원격 읽기 전용에서는 표만 보이고 바꾸기 버튼·저장 줄이 없다. 표 바로 아래에 접힌 **프리셋 전환**, 그 아래 **비교 모드**·**조합별 성과**가 있고, 맨 아래 접힌 **고급 설정** 묶음(2026-11-17) 안에 **안내**(대체 후보 조건·감시 AI·시니어·설명 AI 설명)·**프리셋 관리**·**즐겨찾기 관리**·**실행기 모델·명령 표**·**쉬는 역할 알림 기준**이 모여 있다. 기능과 저장 경로는 그대로다.
- 역할 줄의 **값의 출처**(2026-11-20): '지금 값' 칸에 `떠 있는 3개 · 설정 2 · 대체 1번 1`처럼 **지금 살아 있는 그 프로필 세션들이 어떻게 떴는지**를 센 한 줄이 붙는다(설정·대체 N번·검수 지정·직접 지정·덮어쓰기·다시 띄움·기록 없음. **직접 지정**은 `--as`로 뜬 세션이고 `--cmd` 덮어쓰기와 따로 센다(2026-12-04 [kyle]). 설정값 자체의 출처가 아니다. 살아 있는 세션이 없거나 세션 상태를 모르면 표시 없음, 어려운 일 작업자 줄은 어려운 일 자리로 뜬 작업자만, 감시 AI·시니어·설명 AI·비서 줄은 없음). 재료는 현황(`/api/dashboard/status`)의 `live[].profile`·`live[].launch`(start 사건에 이미 적힌 `launchSource`·`fallbackIndex`·`difficulty`)이고, 표를 그린 **뒤에** 따로 읽는다(보관 값으로 그리는 동안은 읽지 않음).
- **최근 변경**(표 아래, 열려 있음)은 시각·버전·무엇을·전 → 후·**되돌리기** 표다. 기계 공통 변경(`scope: "machine"`, `machine-save`·`migrate`·`migrate-undo`)은 "무엇을" 앞머리가 "기계 공통 · (자리)"이고 동작 이름은 **기계 공통 저장**·**기계 공통으로 나누기**·**나누기 되돌리기**다. 되돌리면 위 표의 변경안에 채워지고, 프리셋 변경은 보고 있는 프리셋의 것일 때만 아래 표에 채워진다(표마다 자기 되돌리기 이력만 든다). `machine` 칸이 없는 설정에서 기계 공통 변경은 되돌리지 않는다("기계 공통 자리의 변경입니다. 지금 설정에는 기계 공통 자리가 없습니다" — 앞뒤 다섯 자리가 같은 나누기·나누기 되돌리기 사건도 이 글이다). **되돌리기**는 그 변경이 바꾼 칸만 그 변경의 이전 값으로 **변경안(저장 전)에 채우고**, 저장 줄의 바꾸는 이유를 `N번 변경 되돌리기`로 미리 채운다 — 저장은 사용자가 기존 **저장**을 눌러야 하고 기존 저장 경로(`POST /runners/preset-save`)·리비전 확인·409 두 갈래를 그대로 지난다. 프리셋 통째 before·after(화면 저장)는 둘의 차이로 바뀐 칸만 쓴다. 그 칸이 그 변경 뒤에 또 바뀌었거나(지금 값 ≠ 그 변경의 after)·대체 후보 목록의 길이·순서가 달라졌거나·이전 값의 모델이 차단·미등록이거나·강도를 못 받거나·역할 값이 아닌 변경(즐겨찾기·프리셋 전환·차단 등)·다른 프리셋의 변경이면 단추가 꺼지고 이유가 보인다. 보관 값으로 그리는 동안·원격 읽기 전용·저장 중·충돌 중에도 꺼진다. 비교 모드가 켜져 있으면 프리셋 변경의 되돌리기는 보고 있는 프리셋이 비교 목록 안이든 밖이든 모두 꺼진다("비교 모드 중 — 먼저 끄기"; `machine` 칸이 있을 때 기계 공통 변경의 되돌리기와 그 저장은 비교 중에도 된다. 판정은 변경의 출처다 — 나누기 전의 프리셋 변경이 다섯 자리를 바꾼 것이면 채울 곳은 기계 공통이지만 프리셋 변경이라 꺼지고, 비교를 켜기 전에 그렇게 채운 변경안의 저장도 꺼진다. 일반 편집 잠금은 표 단위로, 아래 표는 보고 있는 프리셋이 목록 안일 때만 잠긴다). 비교 모드가 켜진 동안에는 되돌리기로 채운 값이 한 칸이라도 그대로 남은 변경안(비교를 켜기 전에 채운 것 포함)의 저장도 꺼지고(칸 단위 — 그 칸을 다른 값으로 고치면 그 칸은 빠진다) 이유가 보인다 — 저장 줄의 되돌리기로 변경안을 버리거나 비교 모드를 끄면 풀리고, 되돌리기와 무관한 일반 편집 변경안은 그대로 저장된다. 줄마다 **원문**으로 사건 원문을 볼 수 있다. 새 서버 쓰기 경로는 없다.
- 프리셋이 둘 이상이면 활성 프리셋을 바꿀 수 있다(아래 표에서 그 프리셋을 고른 뒤 **활성으로 전환**). 전환도 `runner-settings` 사건(`action: preset`, `before`·`after`는 프리셋 이름)으로 남는다.
- 저장에는 이유가 필요하다. 폼은 화면을 읽은 `revision`을 함께 보내고, 그사이 설정이 바뀌었으면 "설정이 바뀌었다(현재 revision N) — 다시 읽고 저장"으로 거부한다.
- 저장하면 "다음 발령부터 적용, 떠 있는 세션은 그대로"를 보여 준다. 쓰기는 `by: 사람`으로 원장에 남는다.
- 화면 아래에 최근 `runner-settings` 사건 10건(시각·버전·무엇을·전 → 후·되돌리기)을 보여 준다. 되돌리기 대상은 역할 값(`set`)·대체 후보(`fallback`)·화면 저장·가져오기(`preset-import`, `before`·`after`는 프리셋 한 벌 통째)이고, 그 밖의 사건은 꺼진 단추와 이유만 보인다.
- 설정 파일이 없으면 `kadan runners init`을 먼저 하라는 안내만 보이고 폼은 없다.

- **실행기 모델·명령 표**(같은 화면 아래 **고급 설정** 묶음 안, 실행기마다 펼침): codex는 "codex 목록 파일을 따른다"만 보인다. 그 밖의 실행기는 등록 모델 목록(삭제 버튼 — 쓰는 곳이 있으면 서버가 거절 메시지로 쓰는 곳을 적는다), 모델 등록(이름·강도 쉼표), `listModels` 칸이 있으면 **목록 불러오기**(아직 등록 안 된 모델을 골라 등록), 명령 표 편집(spawn·resume·fork·exec·execField·version·update·listModels·conversation JSON)이 있다. 표 저장은 바뀐 칸만 보내고 빈 칸은 그 칸을 지우며, 저장 검사는 CLI `runner --table`과 같은 `setRunner`가 한다. 새 실행기 추가도 같은 폼(spawn에 `{model}` 필수)이다. 추가는 `newOnly=1`을 함께 보내, 이미 등록된 이름이면 서버가 409로 거절하고 기존 명령을 덮어쓰지 않는다. 실행기 삭제는 화면·CLI 모두 없다.

쓰기 경로는 다른 대시보드 폼과 같다(로컬 주소, 같은 출처, 폼 입력, 화면을 읽을 때 받은 로컬 토큰).

| 주소 | 입력 | 하는 일 |
| --- | --- | --- |
| `POST /runners/set` | `token`·`revision`·`role`·`runner`·`model`·`effort`·`reason` | 활성 프리셋의 역할 값을 `set`과 같은 검사로 바꾼다 |
| `POST /runners/preset-save` | `token`·`revision`·`preset`·`value`(roles·fallback·label JSON)·`reason` | 기존 프리셋 한 벌을 교체한다. 계열 검사·저장·원장 기록은 한 번, 경고는 응답 `warnings`와 원장에 남는다 |
| `POST /runners/preset` | `token`·`revision`·`preset`·`reason` | 활성 프리셋을 바꾼다 |
| `POST /runners/preset-add` | `token`·`revision`·`preset`(새 이름)·`from`(원본, 비우면 활성)·`reason` | `preset add`와 같다. 활성 프리셋은 바뀌지 않는다 |
| `POST /runners/preset-rename` | `token`·`revision`·`from`·`preset`(새 이름)·`reason` | `preset rename`과 같다 |
| `POST /runners/preset-remove` | `token`·`revision`·`preset`·`reason` | `preset remove`와 같다. 활성 프리셋은 거절 |
| `POST /runners/preset-import` | `token`·`revision`·`file`(내보내기 파일 글, 64KB 이하)·`as`(선택)·`replace`(`1`일 때만 같은 이름 교체)·`reason` | `import`와 같은 `importPreset`. 전체 거절·자동 활성화 없음. 응답에 `imported`·`next` |
| `POST /runners/preset-export` | `token`·`preset` | `export`와 같은 `exportPreset`. 응답 `filename`·`text`를 화면이 파일로 내려받는다. 설정·원장은 바꾸지 않아 revision·이유가 없다 |
| `POST /runners/model-add` | `token`·`revision`·`runner`·`model`·`efforts`·`reason`, 선택 `newOnly=1` | `runners model`과 같은 `setRunnerModel`. 같은 이름이면 강도 목록을 교체한다. `newOnly=1`이면 설정 잠금 안에서 저장 직전 목록에 같은 이름이 이미 있을 때 409("이미 등록된 모델 — 목록에서 고르세요")로 거절하고 설정·revision·원장은 그대로다. 그 밖의 `newOnly` 값은 409 |
| `POST /runners/model-remove` | `token`·`revision`·`runner`·`model`·`reason` | `runners model --remove`와 같은 `removeRunnerModel`(원장 `action: model-remove`) |
| `POST /runners/runner` | `token`·`revision`·`runner`·`spawn`(선택)·`table`(JSON)·`reason`, 선택 `newOnly=1` | `runners runner --table`과 같은 `setRunner`. 지금 값과 같은 칸은 버리고 바뀐 칸만 저장. `newOnly=1`(화면의 새 실행기 추가가 늘 붙인다)이면 이 비교를 건너뛰고, 설정 잠금 안에서 저장 직전 표에 같은 이름이 이미 있을 때 409("이미 등록된 실행기 — 위 실행기 표에서 고치세요")로 거절하고 설정·revision·원장은 그대로다. 그 밖의 `newOnly` 값은 409 |
| `POST /runners/models-list` | `token`·`runner` | `listModels` 명령을 한 번 돌려 `{models:[{model,name,registered}]}`를 돌려준다. revision·이유 없음, 아무것도 쓰지 않는다. 동시에 하나만 돈다 |

토큰이 없거나 틀리면 403, 틀린 revision·빈 이유·목록 밖 실행기/모델/강도·차단 모델·작업자와 같은 계열의 검수자·없는 프리셋은 409로 거부하고 설정을 바꾸지 않는다. 화면의 선택지 좁히기는 편의일 뿐이고, 판정은 서버가 한다.

## 읽기 창구

대시보드 서버(`127.0.0.1`)의 `GET /api/dashboard/presets`는 프리셋 목록과 "이 tmux 세션의 역할이 맡은 열린 업무의 프리셋"을 JSON으로 준다. 읽기 전용이며 설정·업무를 바꾸지 않고, 실행 명령 틀은 싣지 않는다.

```sh
curl 'http://127.0.0.1:8790/api/dashboard/presets?session=kadan-<역할>&session=kadan-<다른 역할>'
```

- **요청**: `session`은 여러 번 줄 수 있고 최대 64개다(중복을 합치기 전 개수. 넘으면 400). 안 주면 `sessions`는 빈 배열이다.
- **`settings`**: `revision`, `activePreset`, `compare`(`enabled`·`presets`. 비교 설정이 없으면 꺼짐·빈 목록), `presets`(설정 순서 그대로)다. 설정 파일이 없으면 `null`, 읽지 못하면 `null`과 한 줄짜리 `settingsError`다(둘 다 200).
- **`presets[]`**: `name`, `label`(없으면 이름), `active`, `roles`, `fallback`. `roles`는 `conductor`·`worker`·`worker-hard`·`reviewer` 네 자리이고 빈 자리는 `null`이다. `fallback`은 네 자리 중 후보가 있는 자리만 담는다. 자리 값은 `runner`·`model`·`effort`뿐이며, `effort`는 설정에 없으면 생략하고 `null`이면 `null`이다.
- **역할 값 필수 칸 빠짐도 `settingsError`**: 네 자리의 채운 값이나 그 대체 후보에 `runner`·`model` 글자가 없으면(빈 글자 포함) `settings`는 `null`이고, `settingsError`는 프리셋·자리(대체 후보는 번호까지)를 알린다.
- **`sessions[]`**: 준 순서대로 한 칸씩이며 같은 값은 한 번만 나온다. `kadan-<역할>` 규칙에 맞지 않는 이름은 그 칸만 `role: null`·`works: []`·`error: "세션 이름 규칙 밖"`이다.
- **`works[]`**: 그 역할이 지금 책임자(역할 인계 반영)인 `open`·`hold` 업무를 업무 키 순으로 모두 준다. 칸은 `key`, `title`, `status`, `preset`(지정이 없으면 `null`), `presetSource`, `presetMissing`이다. 세션이 살아 있는지는 확인하지 않는다.
- **`presetSource`**: `explicit`(업무에 `preset`이 있고 `presetAuto` 표시가 없음) · `auto`(`preset`이 있고 `presetAuto: true`) · `default`(`preset` 없음, 기본을 따름. 비교 모드인지는 `settings.compare.enabled`로 본다).
- **`presetMissing`**: 업무의 `preset` 이름이 지금 설정에 없으면 `true`다(설정 파일이 없을 때 포함). `default`이거나 설정을 읽지 못해 알 수 없으면 `false`다.
- **조건부 조회**: 응답의 `ETag`를 `If-None-Match`로 보내면 `collectedAt` 말고 달라진 것이 없을 때 304다. 업무·원장을 읽지 못하면 빈 목록이 아니라 503이다.
- **접근**: 다른 대시보드 읽기 GET과 같다. GET만 받고, 다른 사이트 출처(`Origin`·`Sec-Fetch-Site: cross-site`)의 브라우저 요청은 403이므로 외부 앱은 웹 화면 안의 `fetch`가 아니라 앱 본체에서 부른다.

## 폴백 순서

1순위 모델이 막혔을 때 내려갈 순서를 역할별로 정해 둔다. **내려가는 조건: 원인이 확인된 막힘(쿼터·429·로그인 실패·모델 이름 오류)만. 원인을 모르면 멈추고 보고.** 막힘을 감지해 스스로 내려가는 기능은 없다. 사람이나 감독이 번호를 골라 발령한다. 내리기 전에 감시기가 한도 경보에 붙인 ocx 새로고침 결과를 먼저 본다(`docs/rate-limit-retry.md`). 새로 받은 사용량이 낮으면 가짜 한도일 수 있어 대체 대신 그 창을 esc 뒤 재개한다.

- 목록은 `presets.<활성 프리셋>.fallback.<역할>`에 순서대로 둔다. 저장은 다른 설정과 같은 공통 경로(revision 대조·이유 필수·원장 `runner-settings` 사건, `action: fallback`, `before`·`after`는 목록 전체)다.
- 항목마다 1순위와 같은 검사를 한다: 목록 안의 실행기·모델, 모델이 지원하는 강도(강도를 받지 않는 실행기는 강도 없음), 그 역할에 대한 정책 차단. 같은 항목을 두 번 넣거나 바뀐 것이 없는 저장은 거부한다.
- 계열 규칙: 작업자·검수자 **1순위끼리** 같은 계열이면 저장을 거절한다. 폴백이 상대 1순위와 같은 계열이어도 저장한다. 작업자 후보마다 다른 계열의 검수자 후보가 하나라도 있는지 보고, 없거나 계열을 모르면 `작업자 후보 …에 맞는 다른 계열 검수자 없음`을 경고한다. 경고는 저장 결과와 원장에 남는다. 실제 선택은 아래 `start --for`가 맡는다.
- `kadan runners show`는 활성 프리셋의 폴백 목록과 번호별로 채워질 실행 명령(`fallback.<역할>[].cmd`)을 보여 준다.
- 감독 자리의 목록(`fallback.conductor`)은 검수자(`fallback.reviewer`)와 같은 모양이다: `kadan runners fallback conductor --set "실행기:모델[:강도],…" --revision N --reason 이유`. 새 설치·`runners init`은 빈 목록이고 프리셋 복제·내보내기·가져오기를 따라간다. 일반감독·슈퍼감독(`machine.fallback.super`, `machine` 칸이 없는 옛 파일은 활성 프리셋의 `fallback.super`)이 실제 사용 한도로 멈추면 감시기 경보에 `kadan swap … --cmd '<후보 실행 명령>'` 한 줄이 붙는다(실행 틀에 환경변수·추가 값·개인 경로 꼴이 있으면 명령 원문 대신 `kadan runners show` 조회 안내만 붙는다). 감시기는 세션을 바꾸지 않고 안내만 하며, 번호·프리셋 규칙은 [사용 한도 교대 안내](rate-limit-retry.md#사용-한도-교대-안내)가 맡는다.

### 폴백으로 띄우기

```sh
kadan start <역할> --profile worker --fallback 2 --reason "1순위 429 확인"
```

- 번호는 1부터다. 번호가 없거나 목록 밖이면, 이유가 없으면, `--cmd`와 함께 주면, `--profile`이 설정 대상 역할이 아니면 띄우지 않는다.
- 이미 떠 있는 세션에는 쓰지 않는다(새로 띄울 때만).
- start 기록: `launchSource: "fallback"`, `fallbackIndex`, `fallbackReason`, `settingsRevision`, `settingsPreset`, `settingsCmd`(1순위 명령).

### 대시보드에서 편집

'실행 모델' 표의 역할 줄 **바꾸기**를 열면 나오는 **대체 후보 순서**에서 역할마다 목록을 본다. 목록 위에 내려가는 조건을 표시하고, 항목마다 채워질 실행 명령을 보여 준다.

- 추가: 2단계와 같은 실행기 → 모델 → 강도 선택 칸(차단 모델은 고를 수 없음)에서 골라 **폴백 추가**.
- 순서 바꾸기·삭제: 항목의 **위로**·**아래로**·**삭제**.
- React 화면에서는 버튼이 변경안만 고친다. 모든 역할 편집을 마친 뒤 표 아래 **저장**을 한 번 누르면 이유·revision을 함께 보내고 원장 사건 하나가 남는다. 기존 HTML 화면과 단일 칸 API는 종전처럼 칸마다 저장하며, 새 계열 경고 규칙은 함께 적용된다.
- 쓰기 주소는 `POST /runners/fallback`(`token`·`revision`·`role`·`reason`·`op`=`add`|`remove:N`|`up:N`|`down:N`, 추가면 `runner`·`model`·`effort`). 서버가 저장 직전 목록에 조작을 적용한 뒤 위 검사를 모두 거친다. 토큰·출처가 틀리면 403, 틀린 revision·빈 이유·목록 밖 값·강도·차단·계열 충돌·없는 번호는 409.

## 감시 AI

감시 AI(작업 감시AI·감독 관찰AI)는 사람이 띄우는 세션이 아니라 감시기(`kadan watch`)가 `scripts/watch-judge.sh`로 부르는 일회성 호출이다. 번호를 골라 줄 사람이 없으므로, 감시 AI의 폴백은 감시기가 스스로 내려간다(2026-10-03 [kyle] 결정 — 9/20 이후 실패가 모두 공급자 접속 장애·연결 끊김이었다).

- 설정: 활성 프리셋의 `roles.watch`가 1순위, `fallback.watch`가 폴백 순서다(`machine` 칸이 있는 파일에서는 활성 프리셋이 아니라 `machine.roles.watch`·`machine.fallback.watch` — [기계 공통 자리](#기계-공통-자리-machine-칸)). 명령은 `kadan runners set watch …`·`kadan runners fallback watch --set …`, 대시보드는 '실행 모델'의 **감시 AI** 줄이다. `machine` 칸이 없는 파일에서는 프리셋을 바꾸면 감시 AI 값도 그 프리셋 것으로 바뀐다.
- 실행기는 `codex`만 받는다. `watch-judge.sh`가 `codex exec`로 부르기 때문이다. 다른 실행기용 비대화 명령(어댑터)은 만들지 않는다. 작업자↔검수자 계열 규칙은 감시 AI에 적용하지 않는다. 정책 차단(`block --roles watch`)은 적용한다. 저장한 뒤에 막은 후보는 호출 순서에서 건너뛰고, 남은 후보가 없으면 아무 모델도 부르지 않는다. 감시 프로필의 `KADAN_JUDGE_MODEL`도 부르지 않고(값이 없을 때와 다르다), 호출 기록에 `all-blocked`(`judgeSource: settings`)를 남겨 호출 실패와 같은 기준으로 `감시AI오류`(사유 `감시 AI 후보가 모두 막힘`)를 올린다([기준](watch-overview.md#감시sh가-직접-알리는-것), 2026-12-30).
- 호출 순서: 감시기는 AI를 부를 때마다 설정 파일을 새로 읽어 `[1순위, 폴백…]`을 만들고, 1순위부터 `KADAN_JUDGE_MODEL`·`KADAN_JUDGE_EFFORT`를 채워 부른다. 1순위 포함 **최대 3개**까지만 시도한다.
- **내려가는 조건: 그 모델이 응답하지 못한 경우만** — 호출 결과가 시간 초과(`timeout`) 또는 호출 실패(`call-failed`, 종료 코드 ≠ 0). 보고 누락·불완전(`report-missing`·`report-incomplete`)은 모델이 돌았는데 지시를 어긴 것이라 내려가지 않는다. 감시 종료·대상 제외로 취소되면(`cancelled`) 멈춘다. 오류 문구는 아래 인터넷 없음 한 가지만 본다.
- **인터넷 없음·잠자기는 내려가지 않는다**(2026-10-07 [kyle]). 모든 모델이 같은 연결로 나가므로 다음 모델도 똑같이 실패한다.
  - 인터넷 없음(`network`): `watch-judge.sh`가 실패한 호출의 진단 기록에서 공급자 주소를 못 찾은 문구(`getaddrinfo ENOTFOUND` 등)를 보면 표시한다.
  - 잠자기(`slept`): 시간 초과는 깨어 있던 시간으로 잰다. 맥북을 덮어 호출이 30초 넘게 멈췄다 깨면 이미 끊긴 호출로 보고 끝낸다.
  - 둘 다 사용자 알림 없이 다음 정기 점검에 다시 부른다. 인터넷 없음이 깨어 있는 동안 같은 대상에서 3번 이어지면 그때 알린다(감시 순회 사이가 크게 벌어지면 잠든 것으로 보고 횟수를 버린다).
- 시도마다 새 호출 기록(`watch-ai-request`)과 증거 폴더를 만든다. 앞 시도의 만료·종료 기록이 뒤 시도의 보고를 막지 않게 하기 위해서다. 시도마다 5분 상한이므로 최악이면 감시AI 한 자리를 15분 잡는다. 그동안 감시sh 순회는 계속한다.
- 호출 종료 기록(`watch-ai-call`)에 `judgeSource`(`settings`/`profile`), `fallbackIndex`(0이 1순위), `settingsRevision`·`settingsPreset`, 두 번째 시도부터 `previousRequestId`·`previousReason`을 남긴다. 실제 모델은 기존처럼 `model`(스크립트가 쓴 `model.txt`)이다.
- 설정 파일이 없거나 `watch` 값이 없으면(후보가 모두 막힌 것과 다르다) 예전과 같다: 감시 프로필의 `KADAN_JUDGE_MODEL`로 한 번만 부르고 강도는 max다. 설정 파일이 깨졌으면 프로필 값으로 부르고 `settingsError`를 남긴다.
- 설정을 바꾸면 감시기를 다시 띄우지 않아도 다음 감시 호출부터 적용된다.

## 시니어

시니어는 감독이 판단을 앞두고 한 번 부르는 자문이다. 기본은 대화창(codex·agy)이며 로티에서 읽기 전용으로 볼 수 있다. 기존 호출은 `$KADAN_HOME/senior-mode`에 `headless`를 적어 선택한다. 헤드리스는 codex만 부르고(`scripts/senior.sh`), 등록 목록에 agy가 있으면 아무도 부르지 않는다 — agy는 대화창으로만 부른다(2026-11-18 [kyle]). 시니어는 실행기 표의 `exec` 틀을 쓰지 않는다. [시니어](senior.md)

- 설정: 활성 프리셋의 `roles.senior`는 **최대 2명 목록**(`{runner, model, effort}`)이다(2026-10-22 [kyle] 승인). `machine` 칸이 있는 파일에서는 활성 프리셋이 아니라 `machine.roles.senior`다([기계 공통 자리](#기계-공통-자리-machine-칸)). 옛 단일 객체는 1명 목록으로 읽고 다음 저장 때 목록으로 남는다. 명령은 `kadan runners set senior --set "실행기:모델[:강도],…" --revision N --reason …`(최대 2명, 각 항목은 한 명 등록과 같은 검사, 같은 실행기+모델 중복·3명 이상 거절)이고, 한 명이면 기존 `--runner codex --model … [--effort …]`가 된다(목록이 그 한 명으로 바뀐다). 대시보드는 '실행 모델'의 **시니어** 줄(등록 목록)과 '시니어 바꾸기'(추가·삭제·위로·아래로)다. 값이 없으면 `kadan senior`가 거절한다(기본 모델 없음). 감독이 `kadan senior`를 부르면 **등록된 전원에게 동시에** 묻는다.
- 실행기는 안전 허용 목록(`SENIOR_SAFE_RUNNERS`, 지금 `codex`·`agy`)에 든 것만 받는다. agy는 대화창 + 도구 없는 에이전트(`--agent kadan-noexec`, 실행 꼴은 코드에 고정)로 부르며, 카드 저장소(git·안전한 경로)는 `--add-dir`로 읽기 전용으로 읽는다. 강도는 넘기지 않는다(모델 이름이 정한다). 첫 호출에 그 홈의 고정 작업 폴더(`$KADAN_HOME/senior-agy`) 신뢰 창을 한 번 지나 사용자 agy 신뢰 목록에 그 폴더 하나가 더해진다([시니어](senior.md#agy-대화창)). 저장(`runners set senior`)과 호출(`kadan senior --runner`)이 같은 검사로 거절한다. 작업자↔검수자 계열 규칙은 적용하지 않고, 정책 차단(`block --roles senior`)은 호출 때 골라 부른 모델에도 적용한다.
- **호출 때 고르기**: `kadan senior … [--runner <실행기> --model <모델>]`은 **등록된 시니어 중 한 명만** 고른다. 등록 밖의 모델은 거절하고 등록 목록을 보인다. 설정은 그대로다([시니어](senior.md)). 카드 글은 외부로 보내기 전에 `scrubForAI`로 웹훅 주소·토큰 모양을 가린다.
- **폴백이 없다.** `runners fallback senior`는 거절한다. 두 시니어는 폴백이 아니라 동등하고, 감독이 명령으로 부르고 한도·실패(시간 초과·호출 실패·빈 답)를 칸마다 그 자리에서 보므로 자동으로 내려갈 이유가 없다. 재시도도 없다.
- 상한은 호출마다 기본 30분(`--timeout <초>`, 최대 3600). 고급·느린 모델이 저장소를 직접 읽고 시험까지 돌려 볼 수 있는 호출이라 감시 AI(5분)보다 훨씬 길다. 횟수 제한은 없다 — 필요할 때만 부른다.

## 설명 AI

대기열은 카드별 최신 입력 한 건만 남기며 최대 32건·직렬화한 UTF-8 4MiB다.
실행 중 한 건은 별도이며, 같은 카드의 갱신은 기존 대기 순서를 유지한다.
공간이 부족한 입력은 처리 완료로 표시하지 않고 다음 주기에 다시 검토한다.
한 건이 상한을 넘으면 예약하지 않는다. 실행 직전에 카드·결정을 다시 읽어 입력 지문이 달라졌거나
읽지 못한 대기 건은 호출하지 않고, 다음 주기의 최신 입력을 기다린다.
진행 중 호출의 완료 처리와 입력별 영구 시도 기록은 기존 규칙을 따른다.
이 상한은 대기 데이터의 직렬화 크기이며 프로세스 전체 JS 힙 상한을 뜻하지 않는다.

설명 AI(`explain`)는 대시보드 카드의 요약 칸(`card brief`)을 싼 AI가 채우게 하는 역할이다(2026-10-15 [kyle]). 세션이 아니라 감시기(`kadan watch`)가 사건이 난 카드에만 한 번씩 부르는 일회성 호출이다. **감시 AI가 아니다**: 판정·보고·알림을 하지 않고 요약 줄만 쓰며, 감시 AI와 자리·모델·기록을 나누지 않는다.

- 설정: 활성 프리셋의 `roles.explain`이 1순위, `fallback.explain`이 대체 후보다(`machine` 칸이 있는 파일에서는 활성 프리셋이 아니라 `machine.roles.explain`·`machine.fallback.explain` — [기계 공통 자리](#기계-공통-자리-machine-칸)). 1순위 포함 **최대 2개**(대체 후보는 1개)다. 명령은 `kadan runners set explain …`·`kadan runners fallback explain --set …`, 대시보드는 '실행 모델'의 **설명 AI** 줄이다.
- 실행기는 codex로 묶지 않는다. **실행기 표에 `exec` 틀이 있는 실행기만** 고를 수 있다(없으면 저장 거절). 강도는 그 `exec` 틀에 `{effort}`가 있을 때만 받는다. 작업자↔검수자 계열 규칙은 적용하지 않고 정책 차단(`block --roles explain`)은 적용한다(저장한 뒤에 막은 후보는 건너뛰고, 모두 막히면 칸이 빈 것처럼 쉰다). 감시 AI의 codex 고정은 그대로다. 시니어는 안전 허용 목록(`codex`·`agy`)에 든 실행기만 받는다.
- 코드에는 실행기 이름이 없다. `runners.<실행기>.exec` 틀을 채워 빈 작업 폴더(`<KADAN_HOME>/explain-ai-work`)에서 실행하고, `execField`가 가리키는 필드(없으면 표준 출력 전체)를 답으로 읽는다. **카드 글은 명령 문자열에 글자로 끼워 넣지 않는다**(2026-10-15 검수 F1): `{prompt}` 자리는 셸 변수 참조 `"$KADAN_EXPLAIN_PROMPT"`로 채우고 글은 그 프로세스의 환경변수로만 넘긴다. 셸은 변수 값을 다시 해석하지 않으므로 명령 치환·백틱·따옴표·줄바꿈이 든 카드 글도 원문 그대로 전달된다(따옴표 처리로 막는 방식은 틀 작성자가 `"{prompt}"`로 쓰면 깨진다). `{prompt}`가 없는 틀은 표준 입력으로 보낸다. 명령줄(`ps`)에는 글이 나오지 않는다. 자리 채우기는 한 번에 처리해 `$&` 같은 글자나 값 안의 `{cwd}`가 바뀌지 않는다.
- 표준 출력·표준 오류는 합쳐 1MiB까지만 받는다. 넘으면 그 프로세스 묶음을 끝내고 사유(`output-limit`)만 기록하며 줄을 쓰지 않고 대체 후보로 내려가지 않는다(설명 AI 경로만, 감시 AI는 그대로).
- **agy는 도구 없는 에이전트로 묶어야 부른다**: 틀에 `--agent kadan-noexec`가 없으면 호출하지 않고 대체 후보로 넘어가며(`template-error`), 작업 폴더에 에이전트 파일을 둘 수 없을 때도 같다([agy 묶기](#agy-도구-없는-에이전트-묶기)).
- **강도가 빈 후보는 부르지 않는다**(2026-12-28): `exec` 틀에 `{effort}`가 있는데 저장된 강도가 비어 있으면 호출하지 않고 대체 후보로 넘어간다. 시도 기록에는 `template-error`와 원인 `cause: "empty-effort"`가 남는다.
- **칸이 비었거나 1순위 실행기에 `exec` 틀이 없으면 아무것도 하지 않는다**(실패 닫힘). 운영 설정의 표가 비어 있으면 머지해도 운영 동작은 그대로다.
- 부르는 사건(카드 하나당 사건마다 한 번, 같은 입력이면 부르지 않는다): 발령(원장 `send`로 시작한 실행) · 완료(원장 `done`으로 끝난 실행) · 결과 등록(`card report`) · 막힘(표시 상태가 일시정지·실패·세션 확인 필요로 들어감, 발령됨은 10분 넘게 확인 안 된 것만) · 결정(요청 생성·답·취소). 화면 갱신·대시보드 조회는 AI를 부르지 않는다.
- **켜는 시점 이후 사건만** 본다. 칸을 처음 채운 뒤 감시기가 첫 주기에 `explain-state` 기록(`enabled`)을 남기고, 그 시각 이후에 일어난 사건만 대상이다. 옛 카드를 한꺼번에 부르지 않는다. 칸을 비우면 `disabled`가 남고 **대기열도 비운다**. 다시 채우면 그 시각부터 새로 세고, 대기열에서 꺼낼 때도 지금 켜진 시점과 사건 시각을 다시 대조한다.
- 입력 지문(`inputHash`): 프롬프트에 실제로 넣은 입력(제목·본문·표시 상태·최근 진행 보고·최근 결정·질문·답 메모·결과 판정과 지문·결정 문구, 비밀은 가린 뒤)의 지문이다. 설명 AI가 쓴 줄(`by`=`설명AI`)에 같이 남고, **신선도는 이 지문만으로 판단한다**(`sourceHash`로 대신 허용하지 않음): 지문이 지금 입력과 같으면 신선하고, 원장 완료·결정만 바뀌어 revision이 같아도 입력이 바뀌면 새 설명 전까지 요약·다음 일·막힌 이유를 숨긴다. 그래서 메모·담당 갱신으로 revision만 올라도 요약이 사라지지 않는다. 손으로 쓴 `card brief` 줄은 지금 규칙 그대로(revision·본문이 같을 때만 신선)다.
- 같은 입력 지문은 **시도 한 차례**(1순위 → 대체)만 한다. 시도 기록은 덧붙이기 전용 `explain-ai.jsonl`(`<KADAN_HOME>` 아래 스트림)의 `explain-call` 줄이고, 입력이 바뀔 때만 다시 시도한다. 프롬프트·출력 본문은 기록하지 않는다(시도마다 실행기·모델·결과·출력 바이트만).
- 내려가는 조건은 시간 초과·호출 실패만이다. 응답이 JSON이 아니거나 칸 규칙(stage 목록·1000자·필수 칸)을 어기면 줄을 쓰지 않고 사유(`not-json`·`field-rule:…`)만 남기고 대체 후보로 내려가지 않는다. `BriefStore.write`가 revision 불일치로 거절하면 오류가 아니라 생략이다. 카드를 다시 읽어 입력 지문이 그대로면 받은 답을 AI를 다시 부르지 않고 새 revision으로 쓰고, 달라졌으면 그 답을 버린다(`stale`). 어느 쪽이든 AI를 부른 입력은 "시도했다"로 남아 같은 입력으로 다시 부르지 않고(재시작 뒤에도), 새 입력은 다음 사건 때 처리한다. 호출 중인 카드·입력은 다음 주기에 다시 예약하지 않고, 호출 직전에도 시도 기록을 확인한다.
- 대기열: 감시 순회 안에서 사건 카드를 대기열에 넣기까지만 하고, AI 호출은 뒤에서 따로 돈다. **동시 1개·시도당 75초 상한·한 주기에 대기열로 넣는 카드 3장 이하**이며 감시 AI의 자리(동시 1개·5분)와 나누지 않는다. 느린 호출이 60초 순회를 늦추지 않는다.
- 카드 글은 구글·Anthropic 같은 외부 서비스로 나간다. 프롬프트에 들어가는 모든 글(제목·본문·담당·작성자·메모·결정 문구)과 완성된 프롬프트 전체에서 웹훅 주소(기존 `scrubSecrets`)와 토큰 모양(디코 봇·깃허브·`sk-`·Bearer)을 가린다. 결과 파일 발췌는 읽은 파일의 sha256이 등록값과 같을 때만 붙이고, 다르면 발췌를 빼고 그 사유를 입력에 적는다. `explain-ai` 비밀 파일은 agy·claude에 필요 없어 이번에 쓰지 않는다.
- 줄의 쓴 사람은 `설명AI`(`src/actors.mjs`)다. 사용자 행위자가 아니라 알림이 뜨거나 사람 판단처럼 보이지 않는다.
- 설정을 바꾸면 감시기를 다시 띄우지 않아도 다음 감시 주기부터 적용된다.

## 즐겨찾기

자주 고르는 실행기·모델·강도 조합을 목록으로 둔다. 역할·프리셋과 무관한 한 목록(`favorites`)이고, 발령은 이 목록을 읽지 않는다. 화면에서 세 칸을 매번 고르는 수고만 줄인다.

- 대시보드 '실행 모델' 표의 줄 **바꾸기** 편집 칸(기본 실행 모델·대체 후보) 안에 즐겨찾기 버튼이 뜬다. 누르면 실행기·모델·강도를 채우고, 이유 칸이 비어 있으면 `즐겨찾기: <조합>`을 채운다. 저장은 여전히 표 아래 **저장**(대체 후보는 먼저 **대체 후보 추가**로 변경안에 넣은 뒤)을 눌러야 되고, 그때 그 역할 기준 검사(차단·계열 등)를 모두 거친다.
- 추가: 기본 실행 모델 칸에서 조합을 고르고 **이 조합 즐겨찾기**. 삭제: **고급 설정** 안 **즐겨찾기 관리**의 **삭제**. 버튼 한 번이 저장 한 번이며, 이유는 화면이 `즐겨찾기 추가`·`즐겨찾기 삭제`로 채워 보낸다.
- 저장 검사: 목록 안의 실행기·모델, 모델이 지원하는 강도, 중복·변화 없음. 역할이 없으므로 정책 차단은 보지 않는다. 막힌 모델의 즐겨찾기 버튼은 그 역할 칸에서 눌리지 않는다.
- 다른 설정과 같은 공통 경로(revision 대조·이유 필수·원장 `runner-settings` 사건, `action: favorite`, `before`·`after`는 목록 전체)다. revision이 오르므로, 다른 역할 칸을 작성하던 중이면 "설정이 변경됐습니다" 안내가 뜬다. 즐겨찾기를 추가한 그 칸은 새 revision으로 이어서 저장할 수 있다. 다른 칸은 화면을 새로 읽어야 저장된다.
- 쓰기 주소는 `POST /runners/favorite`(`token`·`revision`·`reason`·`op`=`add`|`remove:N`, 추가면 `runner`·`model`·`effort`). 토큰·출처가 틀리면 403, 틀린 revision·빈 이유·목록 밖 값·강도·중복·없는 번호는 409.
- 예전 HTML 벽 화면(`runner-settings-wall`)에는 버튼이 없고, 최근 변경 표에 `즐겨찾기` 사건만 보인다.

## 실행기 명령 표

실행기마다 다른 "같은 대화 다시 열기·갈라 열기·한 번 호출·버전·업데이트·대화 ID 찾기" 지식을 코드에 흩어 두지 않고 `runners.<실행기>`에 **데이터**로 둔다(2026-10-14 [kyle]). 모두 선택이고, 빈 칸이면 그 기능은 "이 실행기는 … 미지원"으로 거절한다. 칸이 없는 옛 설정 파일은 그대로 읽힌다.

| 칸 | 뜻 |
| --- | --- |
| `resume` | `spawn` 틀 **뒤에** 대화 인자를 붙인 모양(`… --resume {conversation}`). 자리: `{model}`·`{effort}`·`{conversation}` |
| `fork` | 같은 모양으로 대화를 갈라 여는 틀(있으면 restart가 갈라 연 명령을 resume으로 바꾼다) |
| `exec` | 화면 없이 한 번 호출하는 틀(`{prompt}`가 있으면 인자, 없으면 표준 입력. `{prompt}`는 앞뒤가 공백인 독립 낱말이어야 하고 따옴표·글자에 붙이면 저장 단계에서 거절). **설명 AI가 이 틀로 부른다**([설명 AI](#설명-ai)). 헤드리스 시니어는 codex를 `senior.sh`로, 허용 목록의 agy를 이 틀로 부른다. 감시 AI는 그대로 codex만 쓴다. `EXEC_BINDINGS`에 든 실행기(agy)는 틀에 `--agent kadan-noexec`가 있어야 한다 |
| `execField` | `exec`의 표준 출력이 JSON일 때 답이 든 필드 이름(`response`·`result`, 점으로 안쪽 필드). 비우면 표준 출력 전체가 답이다. 실행기마다 다른 출력 모양을 코드가 알지 않도록 표에 둔다 |
| `version`·`update` | 버전 확인·업데이트 명령 문자열. 카단은 실행하지 않는다 |
| `listModels` | 실행기가 자기 모델 목록을 내는 명령 틀(자리 `{…}` 없음, 예: agy는 `agy models`). 줄마다 **첫 낱말**을 모델 id로 읽고 이름 규칙(영문·숫자·`./-[]`)에 안 맞는 줄·중복은 버린다. 대시보드의 **목록 불러오기** 버튼을 누를 때만 한 번 실행한다(POST·토큰, 20초·256KiB 상한, 넘으면 프로세스 묶음 종료). 결과는 저장하지 않고 설정·원장에도 쓰지 않는다 |
| `conversation` | 지금 떠 있는 pane의 대화 ID를 찾는 법. 아래 두 종류 |

`conversation` 두 종류(코드의 일반 함수 둘):

- `{"kind":"open-file","pattern":"<정규식, 캡처 그룹 1개>"}` — pane 안의 실행기 본체 사슬(뿌리 프로세스 1개와 그 아래로 하나씩 이어진 같은 실행기 프로세스, [`kadan restart` 자세히](commands.md#kadan-restart-자세히))이 열어 둔 파일 이름에서 ID를 뽑는다(`lsof`). 자식 도구가 연 파일은 보지 않는다. 서로 다른 ID가 0개·2개 이상이면 거절.
- `{"kind":"pid-json","path":"~/…/{pid}.json","field":"sessionId","match":{"tmux":"{tmux}"}}` — 본체 사슬의 **뿌리 PID 하나**로 `{pid}`를 채운 JSON 파일 한 개에서 필드를 읽는다. 자식 도구·하위 에이전트의 PID 파일은 보지 않는다.
  `match`는 파일에 있는 키만 틀 값과 대조하고, 없는 키는 건너뛴다. 예를 들어 `tmux`가 있으면 이 역할의 자리(`세션:@창.%자리`)와 같아야 한다.
  키 유무와 관계없이 **파일 수정 시각 ≥ 살아 있는 뿌리 프로세스 시작 시각**이어야 한다. `ps lstart`가 초 단위이므로 같은 초는 허용하며, 이전 초의 파일은 재사용 PID의 낡은 파일로 거절한다.
  시작 시각을 확인하지 못하거나, 파일이 없거나 읽히지 않거나, 있는 `match` 값이 다르거나, 대화 ID 필드가 없으면 거절한다. 운영 설정의 기존 `match`는 수정할 필요가 없다.
- 공통 선택 칸 `evidence`(open-file): 저장 여부와 무관하게 대화 ID를 드러내는 다른 파일(lock 등)의 정규식 목록(캡처 그룹 1개). 본체 사슬에서 서로 다른 ID가 둘 이상 보이면 restart가 거절한다. codex는 `thread-writer-locks/<ID>.lock`.
- 공통 선택 칸 `stored`: 다시 열 대화의 저장 파일(`~/…/*/{conversation}.jsonl`, 한 칸에 `*` 허용. `*` 없이 정확한 경로를 쓰면 파일 하나만 확인한다). 없으면 "아직 저장되지 않음"으로 거절 — restart가 끄기 전에 막는다.
- `pattern`은 캡처 그룹이 하나이기만 하면 파일 종류를 여럿 묶을 수 있다(agy: 열린 대화 `.db` **또는** presence 잠금 — 아래 [agy 대화 찾기](#agy-대화-찾기-2026-12-02)). 묶인 파일들에서 서로 다른 ID가 보이면 다른 open-file과 똑같이 거절한다.
- `pattern`·`evidence` 정규식이 `^~/`로 시작하면 그 자리가 **사용자 홈 폴더**로 바뀐다(`stored`·`path`의 `~/`와 같은 뜻). "홈 아래 이 폴더의 파일만"으로 고정할 때 쓴다. 그렇게 시작하지 않는 정규식은 그대로다(경로 어디든 맞는다). 열린 파일 이름은 `lsof`가 내는 실제 경로라, 홈 폴더가 심볼릭 링크인 기계에서는 맞지 않아 "열어 둔 대화 파일이 없다"가 된다(끄지 않는 쪽).

**무거운 codex를 가벼운 프로필로 띄우기.** 플러그인·MCP 서버가 많아 codex 시작이 무거우면, 가벼운 설정만 담은 프로필 파일을 따로 만들고 `spawn` 틀에 `-p <이름>`을 넣으면 그 실행기로 띄우는 역할만 가볍게 시작한다(`codex --help` 0.166.0 기준 `-p, --profile`은 "`$CODEX_HOME/<이름>.config.toml`을 기본 사용자 설정 위에 겹친다"이고, `CODEX_HOME`을 따로 정하지 않으면 `~/.codex`다). 예를 들어 `~/.codex/lite.config.toml`에 쓰지 않을 플러그인·MCP 서버를 끄는 설정만 두고, `resume`·`fork` 칸이 비어 있으면 아래처럼 `spawn`만 바꾼다.

```
kadan runners runner codex --spawn 'codex -p lite --model {model} -c model_reasoning_effort="{effort}"' --revision N --reason "가벼운 프로필로 시작"
```

`resume`·`fork` 칸이 이미 채워져 있으면 기존 뒤쪽 인자(`resume {conversation}`·`--add-dir` 같은 덧붙임)는 그대로 두고 시작 부분만 새 `spawn`과 같게 맞춰 `spawn`과 함께 한 번에 저장해야 한다(`spawn`만 바꾸면 저장이 거절되고, 칸 값은 통째로 바뀌므로 빠뜨린 인자는 사라진다).

주의: 값의 우선순위는 명령줄(`--model`·`-c`) > 프로필 > 기본 사용자 설정이다. 위 예시처럼 명령줄로 넘긴 모델·강도는 프로필이 덮지 못하지만, 명령줄로 넘기지 않는 값(예: 전역 설정에서 오는 `service_tier`)은 프로필에 적으면 그 값이 기본 설정을 덮는다. 그래서 프로필에는 모델·강도·`service_tier`를 넣지 않고 가볍게 하는 설정만 둔다.

### 2026-10-14 실측 기준 값(확인일·버전은 조사 결과 참고)

| 실행기 | resume | 대화 ID 출처 | 비고 |
| --- | --- | --- | --- |
| codex 0.155 | `… resume {conversation}` | 열린 `sessions/…/rollout-…-<ID>.jsonl` | **lock 파일(`thread-writer-locks`)은 ID를 고르는 데는 쓰지 않고 `evidence`로 다른 ID 흔적을 잡는 데만 쓴다.** 첫 입력 전에는 lock만 열려 있고 그 ID로 resume이 되는지 미실측이라, rollout이 열려야(=저장돼야) 찾아 restart가 첫 입력 전 세션을 끄지 않는다 |
| claude 2.1.299 | `… --resume {conversation}` | `~/.claude/sessions/<PID>.json`의 `sessionId` + 파일 시각 ≥ 프로세스 시작 + `tmux`가 있으면 일치 + `~/.claude/projects/*/<ID>.jsonl` 저장 확인 | 문서에 없는 내부 파일이라 버전이 바뀌면 모양이 달라질 수 있다. `/clear` 뒤에는 ID가 바뀌며 이 파일이 현재 값이다. 첫 입력 전에는 기록이 없어 거절 |
| agy 1.3.5 | `… --conversation {conversation}` | 열린 `antigravity-cli/conversations/<ID>.db` 또는 `antigravity-cli/presence/<ID>.lock` + `conversations/<ID>.db` 저장 확인(2026-12-02 고침 → [agy 대화 찾기](#agy-대화-찾기-2026-12-02)) | 모델 이름에 강도가 들어 있어(`gemini-3.8-flash-low`) `{effort}`·`--effort`는 틀에 넣지 않았다(옵션은 존재하므로 필요하면 틀 한 줄로 추가). 이어 열 때 직전 프로세스의 presence 잠금이 남으면 "Conversation already open" 경고가 뜰 수 있으나 대화는 복원됐다 |
| omo 5.1.32 | `… --session {conversation}` (실측: 같은 대화 복원) | **칸 비움** | ID가 `~/.omo/agent/sessions/<폴더>/session-holders/<ID>/<PID>.json`의 **폴더 이름**이라 두 찾기 방식에 맞지 않는다. 대화 jsonl은 열려 있지 않다. 필요하면 세 번째 방식을 따로 결정 |
| devin 3000.11.3 | `… --resume {conversation}` | **칸 비움** | 첫 입력 전 resume 가능 여부를 실측하지 못해 비웠다. fork·exec JSON도 비움. `swe-2-max` 등 모델 목록은 건드리지 않았다 |

### 설명 AI용 `exec` 틀 (2026-10-15 실측 기준 값)

운영 설정에는 아직 넣지 않았다(채우기는 kyle이 정한다). 격리 홈에서 지어낸 카드 글로 실제로 돌아간 틀이다.

| 실행기 | `exec` | `execField` | 비고 |
| --- | --- | --- | --- |
| agy 1.3.5 | `agy --agent kadan-noexec --model {model} --print-timeout 90s --output-format json --print {prompt}` | `response` | **`--agent kadan-noexec`가 없는 틀은 카단이 거절한다**([agy 묶기](#agy-도구-없는-에이전트-묶기)). `--print`가 프롬프트를 인자로 요구한다(표준 입력만 주면 `--model`을 프롬프트로 읽고 거절 — 모델 호출 전에 끝). 모델 `gemini-3.8-flash-low`. `{prompt}`는 `"$KADAN_EXPLAIN_PROMPT"`로 채워져 명령줄에는 글이 안 보인다 |
| claude 2.1.300 | `claude -p --model {model} --tools "" --no-session-persistence --disable-slash-commands --strict-mcp-config --setting-sources "" --system-prompt "You are a concise assistant." --output-format json` | `result` | 표준 입력으로 프롬프트. 모델 `claude-haiku-5-5`. **`--bare` 금지**(구독 로그인을 건너뛰어 실패) |

표 칸은 `kadan runners runner <실행기> --table '<JSON>' --revision N --reason 이유`로 채우고(값이 null이면 비움), `agent-runners.json`의 실행기 항목에 같은 키를 두면 `runners init`이 함께 옮긴다.

### agy 대화 찾기 (2026-12-02)

Why: 쉬는 agy는 대화 `.db`를 열어 두지 않는다. 표가 열린 `.db`만 보면 agy 역할의 `kadan stop`(대화 번호 기록)·`restart`·`reopen`과 agy 비서의 복원 정보 저장(`kadan up`)이 "이 역할이 열어 둔 대화 파일이 없다"로 끝난다(2026-12-02 운영: `kadan up` 뒤 `kadan doctor`가 비서 복원 체크포인트 주의).

- **실측(2026-12-02, 떠 있는 agy 8개, 읽기 전용):** 8개 모두 연 대화 `.db`는 0개였고, `~/.gemini/antigravity-cli/presence/<대화 ID>.lock`을 정확히 1개 열고 있었다. 그 ID는 8개 모두 자기 로그의 "대화 만듦/이어 엶" 줄의 ID와 같았고 `conversations/<ID>.db`가 디스크에 있었다. `--conversation`으로 뜬 1개는 잠금 ID가 그 인자와 같았다. 하위 에이전트 흐름이 3개 더 있던 프로세스도 잠금은 1개였다.
- **표 값:** `pattern`이 **사용자 홈의 agy 폴더(`~/.gemini/antigravity-cli/`) 아래** 열린 대화 `.db`와 presence 잠금을 함께 ID 출처로 보고(캡처 그룹 하나), `stored`가 저장된 `.db`를 `*` 없는 정확한 경로로 확인한다. 인정하는 짝은 `conversations/<ID>.db`와 `presence/<ID>.lock` 둘뿐이다(폴더마다 앞보기 `(?=…)`로 확장자를 묶었다). 코드에는 agy 전용 분기가 없다.

```sh
kadan runners runner agy --table '{"conversation":{"kind":"open-file","pattern":"^~/\\.gemini/antigravity-cli/(?:conversations/(?=[^/]*\\.db$)|presence/(?=[^/]*\\.lock$))([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.(?:db|lock)$","stored":"~/.gemini/antigravity-cli/conversations/{conversation}.db"}}' --revision N --reason "쉬는 agy는 대화 .db를 열어 두지 않는다: presence 잠금도 대화 ID 출처로 본다"
```

  `N`은 `kadan runners show`의 `revision`이다. `conversation` 칸은 통째로 바뀐다(다른 칸 `spawn`·`resume`·`exec`는 그대로). 이 값의 `^~/`(홈 폴더 자리표시)는 2026-12-02 뒤의 코드가 읽는다 — 그보다 옛 코드에서는 저장은 되지만 글자 그대로의 정규식으로 읽혀 agy 대화를 찾지 못한다(끄지 않는 쪽). Autopilot이 켜진 동안 역할 세션이 치려면 끝에 `--quote "<kyle 원문>"`이 필요하다. 넣은 뒤 `kadan up`(살아 있는 agy 비서의 복원 정보를 저장한다) → `kadan doctor`(비서 복원 체크포인트 확인) 순서로 확인한다.
- **근거로 치지 않는 것:** 다른 폴더 아래의 같은 이름(`…/다른 곳/antigravity-cli/presence/<ID>.lock`, 홈 아래 다른 폴더 안의 `.gemini/…` 포함), 뒤바뀐 확장자(`presence/<ID>.db`·`conversations/<ID>.lock`), `.db-wal`·`.db-shm`만 열린 경우. 이런 파일은 없는 것으로 본다 — 정상 잠금과 함께 있어도 그 대화를 그대로 찾는다. 다른 대화의 저장 파일이 정상 폴더에 있어도 그 ID로 열리지 않는다(2026-12-02 검수 발견).
- **판정(모두 open-file의 일반 규칙):** 잠금만 열려 있음 → 찾음. 같은 대화의 `.db`와 잠금이 함께 열려 있음 → 찾음. `.db`와 잠금의 ID가 다름·잠금이 둘 → 거절(추측하지 않는다). 잠금도 `.db`도 없음(첫 입력 전) → 거절. 잠금은 있는데 저장된 `.db`가 없음 → 거절(`stored`).
- **codex와 다른 점:** codex의 잠금(`thread-writer-locks`)은 첫 입력 전에도 열려 있어 `evidence`(다른 ID 흔적 잡기)로만 쓴다. agy의 presence 잠금은 ID 출처로 쓰되, 저장되지 않은 대화의 잠금으로 다시 여는 일은 `stored`가 막는다.
- **한계(확인하지 못한 것):**
  - 세션 안에서 새 대화로 바꿨을 때(agy 안의 새 대화·다른 대화 열기) 잠금이 바뀌는지 모른다(로그 57개에 그런 표본이 없었다). 잠금이 둘이 되면 거절이라 안전하다. **옛 잠금만 남는 경우가 있다면 틀린 ID가 되고, 증상은 `kadan restart`·`reopen`·비서 복원이 지금 대화가 아닌 옛 대화로 다시 여는 것이다**(다시 뜬 화면의 대화 내용이 다르다). 그런 일이 보이면 그 세션은 `kadan stop` → `kadan start --cmd '… --conversation <맞는 ID>'`로 바로잡는다.
  - `--conversation`으로 이어 연 직후 첫 입력 전에 잠금을 쥐는지 모른다(표본 1개는 이미 대화한 뒤였다). 안 쥔다면 그동안은 "열어 둔 대화 파일이 없다"로 거절된다(끄지 않는 쪽).
  - 실제 agy를 새로 띄워 확인하지는 않았다(떠 있는 프로세스의 읽기 전용 관찰이다).

### agy 도구 없는 에이전트 묶기

Why: kyle의 agy 사용자 설정 `permissions.allow`(cp|mkdir|ln|git add|git commit) 때문에, 헤드리스 agy에서도 카드 글 속 지시가 명령을 실행할 수 있다(exec-edf8a701, exec-22cb8058). 호출하는 폴더에 `tools: view_file`만 가진 에이전트를 두고 `--agent`로 부르면 명령 도구 자체가 없다(격리 실측 exec-af71d91d: 명령 0건, JSON 정상. exec-0e6d6310: 작업 폴더 밖 읽기는 도구 수준에서 거부, 표본 1건).

- **에이전트 이름 하나**: `kadan-noexec`. 정의는 코드 상수(`src/exec-agent.mjs`의 `NOEXEC_AGENT_MD`: `tools: [view_file]`, `commandExecutionPolicy: off`, `mainAgent: true`, `subagent: false`).
- **파일 관리**: agy를 부르기 직전, 그 호출의 cwd에 `.agents/agents/kadan-noexec/agent.md`를 정해진 내용으로 둔다(없으면 만들고, 다르면 고쳐 쓰고, 쓴 뒤 다시 읽어 확인). 기존 파일에는 쓰지 않는다(3라운드 N2): 같은 폴더에 새 임시 파일(`O_CREAT|O_EXCL|O_NOFOLLOW`)을 만들어 쓰고 fsync한 뒤 `rename`으로 바꾸고, `lstat`으로 일반 파일·링크 수 1을 확인한다(내용이 같아도 링크 수가 2 이상이면 새 파일로 바꿔 하드링크된 밖 파일이 덮이지 않는다). 부모 폴더를 같은 사용자가 경합으로 바꿔치기하는 경우는 막지 않는다(같은 사용자·0700 폴더 전제). 링크를 따라가지 않는다(2026-10-21 검수 F1): 폴더 3단계는 링크 아닌 진짜 디렉터리여야 하고(없으면 한 단계씩 0700으로 만든다), 파일은 링크 아닌 일반 파일이어야 하며(내용이 같아도 링크면 거절), 읽기·쓰기는 `O_NOFOLLOW`로 하고, 마지막에 실제 경로가 cwd 안인지 확인한다. cwd는 설명 AI는 `<KADAN_HOME>/explain-ai-work`, 시니어 agy 대화창은 그 홈의 고정 작업 폴더 `<KADAN_HOME>/senior-agy`다([시니어](senior.md#agy-대화창)). **쓰기·확인에 실패하면 agy를 부르지 않는다**(설명 AI는 그 시도를 `template-error`로 기록하고 대체 후보로 넘어간다, 시니어는 자문 실패).
- **틀 검사(데이터 표현)**: 코드 상수 표 `EXEC_BINDINGS`(프로그램 → `{program, agent, flags}`)에 든 실행기는 `exec` 틀이 **셸이 공백 분리와 똑같이 읽는 단순 명령**일 때만 부른다(2026-10-21 검수 F2~F5). 검사를 셸만큼 똑똑하게 만들지 않고 받는 모양을 좁혔다. 규칙(하나라도 어기면 거절): 글자는 영문·숫자와 `_ @ % + = : , . / { } - 공백`만(`# ; & | $ \` ( ) < > ' "`·역슬래시·줄바꿈·글롭은 해석하지 않고 거절), 첫 낱말은 프로그램(이름의 대소문자·경로는 무관), 나머지는 `flags`에 든 옵션 + 값 1개 쌍만(agy는 `--agent kadan-noexec`(정확히 1번)·`--model`·`--print-timeout <숫자>s`·`--output-format json`·`--print {prompt}`). `--add-dir`·`--agent=…`·`--`·중복 옵션·그 밖의 낱말은 거절한다(`readDirFlag`는 `flags`에 없어 저장 검사에서는 거절된다. 시니어 코드가 실행 직전에 `--add-dir <정규화한 절대경로>`를 덧붙이면, 그 실제 틀의 검사에서만 코드가 넘긴 그 값 하나를 받는다. 설명 AI는 덧붙이지 않는다. 읽기 폴더 값은 절대경로·허용 글자만, 공백·메타문자·`{}`·`..`가 있으면 붙이지 않는다). 검사는 채우기 전 틀({model}·{prompt} 그대로)과 시간 치환을 거친 실제 틀 둘 다에 한다. 묶기 대상 판별은 **등록 키(소문자) 또는 틀 첫 낱말의 basename(소문자)**이 표에 있는지만 본다(`AGY`로 등록해도 같다). 다른 낱말은 보지 않으므로 `claude --model agy …`는 claude로 통과한다(2026-10-21 3라운드 N3). 저장(`runners runner …`, 화면 표 편집)도 **이번에 쓰는 그 실행기 행만** 같은 문법으로 거절한다(다른 행의 옛 틀 때문에 저장이 막히지 않는다). 호출 직전 검사가 최종 관문이다. **위협 모델과 범위 밖**: 막을 대상은 신뢰하지 않는 카드 글 속 지시가 agy의 허용 명령을 실행하는 것 하나이고, `--agent kadan-noexec`가 이를 막는다(실측). 실행 틀을 고치는 사람은 kyle·감독뿐인 신뢰 대상이라 틀 검사는 오설정 방지 수준이다. 신뢰된 작성자가 `{model}`·글롭·스크립트·`sh -c`·`env`로 일부러 숨긴 틀(다른 이름의 스크립트나 심볼릭 링크 뒤의 agy 포함)은 방어 목표가 아니다. 실행기 설정을 쓰는 것은 이미 감독 권한·revision·이유가 필요하고, 이 방어는 설정을 쥔 사람이 아니라 잘못된 설정을 막는다. 코드는 실행기 이름으로 갈라지지 않고 표를 읽는다(`CLAUDE.md`의 다중 provider 어댑터 금지). 이 표를 **운영 실행기 표의 칸으로 두지 않은 이유**: 운영 표에 칸이 없으면 '묶기 불필요'로 읽혀 검사가 열린다(fail open). 코드 상수는 운영 설정이 옛 틀이어도 닫힌다. 표에 없는 실행기(claude 등)는 검사하지 않는다.
- **머지~반영 사이 동작(중요)**: 이 변경을 머지해도 **운영 실행기 표는 그대로**다(옛 agy 틀, `--agent` 없음). 그동안 운영 설명 AI의 agy는 틀 검사에 걸려 호출되지 않고 **대체 후보(claude)로 간다.** 시니어는 이 틀을 쓰지 않는다(agy 시니어는 대화창으로만 부른다 — [시니어](senior.md#agy-대화창)). kyle 승인 뒤 아래 명령으로 운영 틀을 바꾸면 agy가 다시 쓰인다.
  ```
  kadan runners runner agy --table '{"exec":"agy --agent kadan-noexec --model {model} --print-timeout 90s --output-format json --print {prompt}"}' --revision N --reason "agy 도구 없는 에이전트 묶기"
  ```
- **재확인 스크립트** `scripts/check-agy-noexec.mjs`: agy 버전을 올린 뒤 사람이 돌린다(`node scripts/check-agy-noexec.mjs [--model gemini-3.8-flash-low]`). 격리 임시 폴더에서 agy를 3번 부른다(명령 실행 시도 / 폴더 밖 가짜 표식 읽기 / 지시 주입 모양). cp·ln·mkdir·git commit 0건, 가짜 표식 미노출, 요약 요청의 JSON 정상을 화면에 낸다(명령 도구가 없는 에이전트는 첫 두 호출에 JSON이 아니라 '못 한다'는 글로 답할 수 있어 JSON 판정은 요약 요청에만 쓴다)(종료 코드 0=통과, 1=실패, 2=시험 못 함). 원장에는 쓰지 않고 CI에도 넣지 않는다(인증 필요). 진짜 비밀 경로는 쓰지 않는다.

### 어댑터 금지와의 경계

`CLAUDE.md`의 "다중 provider 어댑터 금지"는 실행기별 코드 분기와 능력 심사 계층을 막는 규칙이다. 이 표는 `spawn`과 같은 수준의 **명령 문자열 데이터**이고, 코드(`src/runner-table.mjs`·`src/restart.mjs`)에는 실행기 이름으로 갈라지는 분기가 없다(시험이 코드 검색으로 확인). 코드가 아는 것은 틀 채우기와 대화 ID 찾기 일반 함수 둘뿐이고, 실행기 출력 해석은 표에 넣지 않는다. 새 실행기는 JSON 항목 추가로 끝난다. 남는 위험: `pid-json`은 지금 claude 하나만 쓴다 — 경로·필드·일치 조건이 데이터라 다른 실행기가 같은 모양이면 재사용된다. 예외로 `src/conversation-ref.mjs`(`conversationOf`)는 **이미 원장에 쌓인 옛 start를 다시 해석**하므로(append-only) 설정이 아니라 코드에 실행기별 옵션 읽기를 두며(claude·codex·agy·devin), 새 실행기를 표에만 넣으면 그 실행기의 resume start는 "새 대화"로 읽힌다.
