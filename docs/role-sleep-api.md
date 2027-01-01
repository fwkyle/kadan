# 역할 재우기·깨우기 — 바깥 화면과의 약속

## Why

역할을 "끄되 같은 대화로 다시 열 수 있게" 재우고 깨우는 일을 바깥 화면(로티의 잠든 역할 서랍과 재우기·깨우기 단추)에서
하려면, 카단이 내주는 값의 모양과 거절 이유의 낱말을 미리 알아야 한다. 이 문서는 그 약속이다.

- 결합은 한쪽이다: **바깥 화면이 카단을 부른다.** 카단은 바깥 화면을 알지 못하고 부르지 않는다.
- 읽기는 대시보드 GET 하나(`/api/dashboard/sleeping`), 쓰기는 CLI `--json` 하나(`kadan sleep`·`kadan wake`)다. POST 창구는 없다.
- 낱말(결과·거절·실패 코드와 이유)은 [7절](#7-거절실패-코드와-이유-낱말--전체-표) 한곳에 모은다.
  [명령 문서](commands.md)는 낱말을 다시 늘어놓지 않고 이 문서를 가리킨다.

## 1. 공통 약속

- **이 기계에서만 쓴다.** 읽기 창구는 이 기계에서 온 요청만 받고, 쓰기는 이 기계의 `kadan` 명령이다.
- **재우면 로티 탭은 사라진다.** `kadan sleep`은 `kadan stop`과 같은 탭 정리를 한다(세션을 끈 뒤 그 역할의 탭을 닫고 목록에서
  지운다). 잠든 역할은 탭 목록에 남지 않으므로 "잠재움" 표시는 [2절](#2-잠재움-목록--get-apidashboardsleeping)의 목록으로 그린다.
  깨우면 카단이 기계 창 설정대로 **새 탭**을 연다.
- **읽기 오류는 한 줄 글자, 쓰기 결과는 JSON이다.** GET의 오류는 상태 코드로만 가른다(본문 글자는 바뀔 수 있다).
  재우기·깨우기 결과는 JSON이고 기계가 읽는 `code`로 가른다 — 거절 이유를 화면에 보여야 하기 때문이다.
- **`null`은 "모름"이다. 0도 `false`도 아니다.** 수가 `null`이면 0으로 그리지 않는다.
- **시각**은 UTC ISO 8601 글자(`2026-12-03T02:40:13.000Z`)다. "몇 분 전" 같은 글자는 주지 않는다 — 받는 쪽이 시각으로 계산한다.
- **사람용 문장은 약속이 아니다.** `message`와 stderr 줄, `--json` 없는 출력의 글자는 바뀔 수 있다.

## 2. 잠재움 목록 — `GET /api/dashboard/sleeping`

지금 잠든 역할 전부를 준다. 잠든 역할이란 그 역할 세션의 마지막 수명 기록(`start`·`stop`)이 잠재움(`stop` + `sleep: true`)인
역할이다. 원장이 기준이다 — 세션이 실제로 떠 있는지는 이 판정에 넣지 않는다([10절](#10-알려-둘-차이)).

### 접근

[오늘 패널 창구](today-panel-api.md)와 같은 대시보드 서버·같은 포트(`127.0.0.1`, 예시 `8790`)의 GET이다.

```sh
curl 'http://127.0.0.1:8790/api/dashboard/sleeping'
```

- **이 기계에서 온 요청만 받는다.** 원격 접속 기능을 켠 서버에서 인증을 통과한 원격 요청도 거절한다(403).
- GET만 받는다. 다른 사이트 출처(`Origin`·`Sec-Fetch-Site: cross-site`)의 브라우저 요청은 거절하므로,
  외부 앱은 웹 화면 안의 `fetch`가 아니라 앱 본체에서 부른다.
- 쿼리는 `fresh` 하나만 본다. 다른 키는 무시한다(400이 없다). 범위를 거르는 쿼리는 없다 — 잠든 역할 전부를 준다.

### 조건부 조회 (ETag / 304)

- 200 응답은 `ETag: W/"<64자리 16진수>"`, `Cache-Control: private, no-cache`,
  `Content-Type: application/json; charset=utf-8`, `X-Content-Type-Options: nosniff`를 싣는다.
- 받은 `ETag`를 `If-None-Match`로 보내면, 맨 위 `collectedAt` 말고 달라진 것이 없을 때 본문 없는 304다(헤더는 200과 같다).
  `If-None-Match`는 `W/`를 뺀 값, 쉼표로 이은 여러 값, `*`도 받는다.
- `fresh`(값 없이 `?fresh`)를 붙이면 `If-None-Match`가 있어도 304를 내지 않고 200이다. 오류 응답에는 영향이 없다.
- 본문에는 "지금"에 따라 변하는 값이 없다. 잠든 지 얼마인지는 `sleptAt`으로 받는 쪽이 계산한다.
  그래서 아무 일도 없으면 몇 시간이 지나도 304다.
- ETag가 바뀌는 때: 역할이 잠들거나 깨어남, 잠든 역할 앞 우편·질문 수가 바뀜, 깨울 수 있는지의 판정이 바뀜(대화 파일·작업 폴더·
  실행 모델 설정·모델 목록), 관계표나 하위 세션의 수가 바뀜,
  `stale` 칸이 생기거나 사라짐.

### 오류

오류 본문은 JSON이 아니라 사람이 읽는 한 줄 글자다. **분기는 상태 코드로만 한다.**

| 상태 | 언제 | 본문 예 |
| --- | --- | --- |
| 403 | 이 기계 밖에서 온 요청(인증된 원격 접속 포함) | `이 창구는 이 기계에서만 조회할 수 있습니다` |
| 403 | 다른 사이트 출처의 브라우저 요청 | `다른 사이트에서 조회할 수 없습니다` |
| 405 | GET이 아님(`Allow: GET`) | `조회만 지원합니다` |
| 503 | 원장을 읽지 못함(손상된 줄이 있는 경우 포함 — 아래), 또는 대시보드에 저장소가 없음 | `저장소 확인 불가: …` |

- 원장을 읽지 못했을 때 **빈 목록을 주지 않는다**(503). 받는 쪽은 직전 값을 그대로 두고 "못 읽음"을 보인다.
- 손상된 줄은 다른 원장 조회와 같은 판정 하나다: 읽히지 않은 줄과, 옛 원장 영역의 종류(`kind`) 없는 줄. 하나라도 있으면
  일부 기록이 빠진 목록을 주지 않고 503이다(`kadan sleep --list`는 종료 코드 1·`internal`).
- 다른 프로세스가 조회 캐시를 쓰는 중이어도 기다리지 않고 앞 목록으로 답한다(200, 필요하면 `stale`). 앞 목록이 없는 첫
  조회는 약 0.7초까지 다시 해 보고 503이다. 그동안 원장 파일이 바뀌거나 되돌려졌거나, 손상된 줄이 붙었거나, 직전 조회
  뒤 한 번에 5,000행 넘게(카드·업무 기록 포함) 붙었으면 앞 목록으로 덮지 않고 503이다.
- 세션 목록(tmux)은 약 1.5초까지만 기다린다(첫 조회의 재시도와 시간을 같이 쓴다). 넘으면 200이고 `children.live`가
  `null`이다(하위가 있는 역할만). 잠든 역할이 없으면 세션 목록을 부르지 않는다.
- 400은 없다. 쿼리 값을 검사하지 않는다.
- 원장 말고 다른 것(실행 모델 설정·관계표·세션 목록·우편 상태·파일)을 못 읽으면 503이 아니라 **200이고 그 칸만 `null`** 이다
  (아래 "모를 때").

### 응답 칸

맨 위:

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `collectedAt` | 시각 | 이 응답을 만든 시각. ETag 계산에서 빠진다 |
| `sleeping` | 배열 | 잠든 역할 전부. 상한이 없다(없으면 `[]`) |
| `stale` | `true` (있을 때만) | 조금 앞의 목록이다. 다른 프로세스가 조회 캐시를 쓰는 동안 우편·수명 기록이 붙었다는 뜻이고, 쓰기가 끝난 다음 조회에서 사라진다. 평소에는 칸 자체가 없다 |

`sleeping[]`의 항목(칸 20개 — 값을 모를 때도 칸은 늘 있다):

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `role` | 글자 | 역할 이름 |
| `session` | 글자 | 세션 이름(`kadan-<역할>`) |
| `profile` | 글자 \| `null` | 역할 프로필(`worker`·`reviewer`·`conductor` 등). 시작 기록에 없으면 `null` |
| `parent` | 글자 \| `null` | 관계표의 직속 상위. 맨 위 역할은 `@user`. 관계표에 없거나 관계표를 못 읽으면 `null` |
| `sleptAt` | 시각 \| `null` | 잠든 시각(잠재움 기록의 시각). 기록에 시각이 없으면 `null` |
| `sleptBy` | 글자 | 재운 쪽(역할 이름 또는 `사람`). 기록에 없으면 `모름` |
| `runner` | 글자 \| `null` | 시작 때의 실행기(`claude`·`codex` 등). 시작 명령에서 읽지 못하면 `null` |
| `model` | 글자 \| `null` | 시작 때의 모델. 읽지 못하면 `null` |
| `cwd` | 글자 \| `null` | 시작 때의 작업 폴더. 시작 기록을 찾지 못하면 `null` |
| `repoRoot` | 글자 \| `null` | 작업 폴더가 속한 git 저장소 꼭대기(worktree면 주 저장소 쪽). git 저장소가 아니면 `null` |
| `hasConversation` | 참·거짓 | 잠재움 기록에 다시 열 대화 번호가 있는가. 번호 자체는 싣지 않는다 |
| `wakeable` | `true` \| `false` \| `null` | 지금 깨울 수 있는가. `null`은 "확인 필요"(아래) |
| `storedChecked` | 참·거짓 | 대화 저장 파일이 있는지 이번 조회에서 실제로 확인했는가. 확인할 수단이 없는 실행기와 확인이 오류로 끝난 때는 `false` |
| `wakeBlock` | 객체 \| `null` | `wakeable`이 `true`가 아닐 때의 이유 `{code, message, forceable, details}`. `true`면 `null` |
| `forced` | 글자 배열 | 재울 때 `--force`로 넘긴 거절 코드(없으면 `[]`) |
| `children` | 객체 | 관계표에서 이 역할 아래의 모든 역할(직속이 아닌 것 포함) 수 `{total, live, sleeping}`. 각 수는 수 \| `null` |
| `unreadMail` | 수 \| `null` | 이 역할 앞으로 보관된 채 아직 읽지 않은 우편 수 |
| `waitingQuestions` | 수 \| `null` | 이 역할이 답해야 하는 열린 질문 수(답을 요청한 발령은 세지 않는다) |
| `heldWorks` | 배열 | 재울 때 보류로 돌린 업무 `[{key, revision, waiting?, waitUntil?}]`(없으면 `[]`). 깨우면 그 업무만 다시 연다. 뒤의 두 칸은 [아래](#heldworks의-대기-칸) |
| `leftoverTab` | 객체 \| `null` | 재울 때 탭 정리가 끝나지 않았으면 `{rottieTerminalId, closed, removed, error, message}`. 끝났거나 탭이 없었으면 `null` |

### `heldWorks`의 대기 칸

업무를 보류하면 그 업무에 적혀 있던 대기 값이 지워진다. 그래서 보류하는 순간 **유효하던 값만** 항목에 함께 싣고, 다시 열 때 되살린다.
값이 없던 업무와 옛 기록에는 칸 자체가 없다(`null`이 아니다).

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `waiting` | 객체 | 기다리는 것 `{kind, label}`. `kind`는 `merge`·`deploy`·`verify`·`external`([뜻](business-work.md#기다리는-것---waiting)) |
| `waitUntil` | 시각 | 대기 시각([뜻](business-work.md#대기-시각---wait-until)) |

- 되살리는 때는 깨워서 그 업무를 다시 열 때와, 잠재움 기록에 실패해 보류를 되돌릴 때다.
- 다시 여는 때 이미 지났거나 24시간보다 먼 `waitUntil`, 모양이 맞지 않는 값은 그 값만 버린다. 업무는 열리고 나머지 칸은 되살아난다.
- 되살린 값의 적은 시각(`since`·`waitUntilSetAt`)은 처음 적은 시각이 아니라 다시 연 시각이다.
- 그 사이 바뀐 업무는 열지 않으므로(`unheldSkipped`) 새로 적은 대기 값을 덮어쓰지 않는다.

### `wakeable`과 `wakeBlock`

목록은 깨우기 명령과 **같은 확인**(실행 모델 설정·모델 목록·대화 파일·작업 폴더)을 조회할 때마다 다시 한다.

| `wakeable` | 뜻 | `wakeBlock` |
| --- | --- | --- |
| `true` | 확인한 범위에서 깨울 수 있다 | `null` |
| `false` | 깨울 수 없음이 **확정**이다. 깨우기 단추를 막는다 | 아래 확정 코드 가운데 하나 |
| `null` | 확인이 오류로 끝나 **모른다**("확인 필요"). 눌러 보게 둔다 | `code: "unknown"` |

`wakeBlock.code`의 값(`forceable`은 늘 `false` — 깨우기에는 `--force`가 없다):

| `code` | `details` | 뜻 |
| --- | --- | --- |
| `runner-no-resume` | `runner`. 있을 때만 `reason`: `as-not-allowed`·`resume-unbuildable` | 그 실행기·명령으로는 이어 열 수 없다 |
| `model-unregistered` | `runner`, `model`, `reason: "model-missing"` | 시작 때의 모델이 지금 설정의 모델 목록에 없다 |
| `no-conversation` | `reason`: `not-recorded`(잠재움 기록에 대화 번호 없음) · `start-missing`(시작 기록을 찾지 못함) | 다시 열 대화를 정하지 못한다 |
| `conversation-file-missing` | `reason: "file-missing"` | 대화 저장 파일이 없다 |
| `cwd-missing` | `cwd` | 작업 폴더가 없다 |
| `unknown` | `check`: `runner`·`cwd`·`stored`, `error` | 그 확인이 오류로 끝났다(`wakeable: null`) |

- 여럿이 걸리면 **확정이 먼저**다: 이어 열기·모델 → 대화 → 작업 폴더. 확정이 하나라도 있으면 `false`다.
  확정이 없고 오류만 있으면 `null`이고 `check`는 `runner` → `cwd` → `stored` 순으로 처음 것이다. 나머지를 싣는 칸은 없다.
- 실행 모델 설정이 없거나 읽지 못하면 확정 거절이 없는 **모든** 항목이 `null`·`unknown`(`check: "runner"`)이다.
- **"없다"는 없음이 확정일 때만이다.** 대화 파일도 작업 폴더도 그 파일·폴더가 없을 때만 `false`
  (`conversation-file-missing`·`cwd-missing`)다. 권한이 없어 폴더를 볼 수 없는 것처럼 확인하지 못했으면
  `wakeable: null`·`unknown`이다. 대화 파일이면 `storedChecked: false`, `details`는 `check: "stored"`와
  `error`(`EACCES` 같은 오류 코드)다. 권한이 돌아오면 다음 조회에 다시 판정한다: 대화 파일이 실제로 있으면 `true`,
  없으면 `false`(`conversation-file-missing`)다.
- 깨우기 명령이 내는 `runner-unregistered`·`wake-check-failed`는 목록에 나오지 않는다([7절](#7-거절실패-코드와-이유-낱말--전체-표)의 짝).

### 우편 두 수

| 칸 | 세는 것 | 세지 않는 것 |
| --- | --- | --- |
| `unreadMail` | 역할이 꺼져 있어 보관된 채 아직 읽지 않은 우편. 잠들기 전에 보관된 것도 센다 | 바로 전달된 우편, 다른 역할 앞 우편 |
| `waitingQuestions` | 이 역할에게 답을 요청했고 아직 답·취소가 없는 질문 | 답을 요청한 **발령**(카드에 묶인 우편), 일반 우편 |

- `waitingQuestions`는 [오늘 패널](today-panel-api.md)의 `mine.sleepingQuestions`와 맥 알림이 세는 수와 같다.
- 두 수는 **겹칠 수 있다.** 보관된 채 안 읽은 질문 1통은 두 수에 모두 든다. 더해서 쓰지 않는다.
- 우편 상태를 만들지 못하면 200이고 모든 항목의 두 수가 `null`이다.

### 모를 때

| 못 읽은 것 | 응답 |
| --- | --- |
| 원장 | 503 |
| 실행 모델 설정·모델 목록, 대화 파일, 작업 폴더 | 200. 그 항목의 `wakeable: null`(확정 거절이 있으면 `false`) |
| 관계표 | 200. `parent: null`, `children`의 세 수 모두 `null`(`children` 객체는 있다) |
| 세션 목록(약 1.5초 안에 안 온 경우 포함) | 200. 하위가 있는 역할의 `children.live`만 `null` |
| 우편 상태 | 200. `unreadMail`·`waitingQuestions`가 `null` |

- 관계표가 **등록된 적이 없거나**, 읽은 관계표에서 이 역할 아래에 **아무도 없으면** 하위 없음이 확정이라 `children`의 세 수가
  모두 `0`이다. 세션 목록을 읽지 못해도 같다(셀 하위가 없으니 `live`도 `0`이 맞다).

### 정렬

`sleptAt` 최신 먼저. 시각이 없거나 읽을 수 없는 항목은 맨 뒤. 같으면 `role` 오름차순이다.
이름 비교는 JS 기본 문자열 비교(UTF-16 코드 단위 순)다. 언어별 정렬이 아니고 유니코드 코드 포인트 순과도 다르다 —
U+FFFF를 넘는 글자(이모지 등)가 전각 글자(`Ａ` U+FF21)보다 앞에 온다. 받는 쪽은 다시 정렬하지 말고 온 순서를 쓴다.

### 예시

깨울 수 있는 역할, 깨울 수 없는 역할, 확인이 필요한 역할 하나씩이다.

```json
{
  "collectedAt": "2026-12-03T03:00:00.000Z",
  "sleeping": [
    {
      "role": "app-감독",
      "session": "kadan-app-감독",
      "profile": "conductor",
      "parent": "@user",
      "sleptAt": "2026-12-03T02:40:13.000Z",
      "sleptBy": "사람",
      "runner": "claude",
      "model": "example-model",
      "cwd": "/home/example/app",
      "repoRoot": "/home/example/app",
      "hasConversation": true,
      "wakeable": true,
      "storedChecked": true,
      "wakeBlock": null,
      "forced": ["owned-open-works"],
      "children": {"total": 2, "live": 1, "sleeping": 1},
      "unreadMail": 2,
      "waitingQuestions": 1,
      "heldWorks": [{"key": "app/work-login", "revision": 4}],
      "leftoverTab": null
    },
    {
      "role": "app-작업자",
      "session": "kadan-app-작업자",
      "profile": "worker",
      "parent": "app-감독",
      "sleptAt": "2026-12-03T02:31:00.000Z",
      "sleptBy": "app-감독",
      "runner": "claude",
      "model": "example-model",
      "cwd": "/home/example/_worktrees/app-login",
      "repoRoot": "/home/example/app",
      "hasConversation": true,
      "wakeable": false,
      "storedChecked": true,
      "wakeBlock": {
        "code": "cwd-missing",
        "message": "역할 작업 폴더가 없어 깨울 수 없다: /home/example/_worktrees/app-login",
        "forceable": false,
        "details": {"cwd": "/home/example/_worktrees/app-login"}
      },
      "forced": [],
      "children": {"total": 0, "live": 0, "sleeping": 0},
      "unreadMail": 0,
      "waitingQuestions": 0,
      "heldWorks": [],
      "leftoverTab": null
    },
    {
      "role": "app-검수자",
      "session": "kadan-app-검수자",
      "profile": "reviewer",
      "parent": "app-감독",
      "sleptAt": "2026-12-03T02:30:00.000Z",
      "sleptBy": "app-감독",
      "runner": "codex",
      "model": "example-model",
      "cwd": "/home/example/app",
      "repoRoot": "/home/example/app",
      "hasConversation": true,
      "wakeable": null,
      "storedChecked": false,
      "wakeBlock": {
        "code": "unknown",
        "message": "깨울 수 있는지 확인하지 못했다(runner: 모델 목록 읽기 실패)",
        "forceable": false,
        "details": {"check": "runner", "error": "모델 목록 읽기 실패"}
      },
      "forced": [],
      "children": {"total": 0, "live": 0, "sleeping": 0},
      "unreadMail": null,
      "waitingQuestions": null,
      "heldWorks": [],
      "leftoverTab": {
        "rottieTerminalId": "example-tab-7",
        "closed": true,
        "removed": false,
        "error": "example-error",
        "message": "탭을 목록에서 지우지 못했다"
      }
    }
  ]
}
```

(`unreadMail`·`waitingQuestions`의 `null`은 실제로는 한 응답의 모든 항목에 같이 나온다. 위는 모양을 한 응답에 모아 보인 것이다.)

## 3. 조회 주기와 비용

- **잠든 역할 서랍이 보일 때만** 5초 간격으로 부르고 `If-None-Match`를 보낸다(대부분 304). 서랍이 가려지면 멈춘다.
- 재우기·깨우기를 부른 직후에는 1초 간격으로 최대 10번 다시 읽는다.
- **304여도 서버는 본문을 만든다**(해시를 내려면 본문이 필요하다). 304가 아끼는 것은 전송과 받는 쪽의 다시 그리기다.
- 서버가 조회마다 하는 일은 원장 길이에 묶이지 않는다: 원장에 새 줄이 없으면 원장을 읽지 않고, 잠든 역할마다
  작업 폴더 확인 1번과 기억해 둔 대화 파일 경로 확인 1번만 한다. 잰 값은
  [대시보드 조회 범위와 재계산](dashboard-read-cost.md)의 "잠재움 목록" 절에 있다.
- **`kadan sleep --list`는 주기 조회에 쓰지 않는다.** 뜰 때마다 원장을 처음부터 읽고 위의 기억도 없다([4절](#4-kadan-sleep---list---json)).

## 4. `kadan sleep --list [--json]`

대시보드 서버가 꺼져 있어도 잠든 역할을 볼 수 있는 명령이다. **한 번 확인하는 용도다. 주기 조회에 쓰지 않는다** —
뜰 때마다 원장을 처음부터 읽고, 대화 파일 경로의 기억도 없다.

- `--json`이면 stdout은 [2절](#2-잠재움-목록--get-apidashboardsleeping)의 GET 본문과 **같은 모양** 한 덩어리다
  (맨 위 칸·항목 칸·정렬·`null` 규칙 모두 같다. 같은 함수가 만든다). 잠든 역할이 없으면 `{"collectedAt": "…", "sleeping": []}`.
- `--json`이 없으면 사람용 줄이다: 첫 줄 `잠든 역할 N개`, 역할마다 한 줄, 마지막에 깨우는 명령. 없으면 `잠든 역할 없음`.
  이 글자는 약속이 아니다 — 기계가 읽을 때는 `--json`을 쓴다.
- 읽기 전용이다. 원장에 아무것도 쓰지 않고, 역할 세션·사람 셸 어디서 불러도 같으며, Autopilot 중에도 막지 않는다.

| 종료 코드 | 언제 |
| --- | --- |
| 0 | 목록을 읽었다. 깨울 수 없는 항목(`wakeable: false`·`null`)이 있어도 0이다 |
| 1 | 원장을 읽지 못했다(`--json`이면 `code: "internal"` 객체 하나, 없으면 stderr `오류: …`). 빈 목록을 내지 않는다 |
| 1 | `--list`에 역할 이름이나 `--force`를 같이 줬다(`--json`이면 `code: "usage"` 객체 하나). 아무도 재우지 않는다 |

## 5. 재우기 — `kadan sleep <역할> [<역할>...] [--force] --json`

- **호출 환경**: 바깥 화면은 `KADAN_ROLE`·`KADAN_WINDOW`를 넣지 않고 부른다(사람이 셸에서 부른 것과 같다).
- stdout은 `{"results": […]}` 한 덩어리뿐이고 사람용 줄은 모두 stderr로 간다.
- 여러 이름은 적은 순서가 아니라 관계표의 **하위 → 상위** 순으로 처리한다(부르는 역할 자신은 맨 마지막).
  한 역할의 거절·실패가 나머지를 막지 않는다. `results`는 처리한 순서다.
- **거절은 끄기 전에 끝난다.** 거절된 역할은 원장·업무·세션이 하나도 바뀌지 않는다.

`results[]`의 항목:

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `role` | 글자 | 역할 이름 |
| `ok` | 참·거짓 | 잠들었거나(이미 잠듦 포함) 넘겨졌으면 `true` |
| `result` | 글자 | `slept`·`already-asleep`·`recorded`·`handed-off`·`refused`·`failed`([7절](#7-거절실패-코드와-이유-낱말--전체-표)) |
| `code` | 글자 | 거절·실패일 때의 코드 |
| `message` | 글자 | 거절·실패일 때 사람이 읽는 문장(약속 아님) |
| `forceable` | 참·거짓 | 거절일 때, `--force`를 붙여 다시 부르면 넘어가는가 |
| `details` | 객체 | 코드마다 다른 덧붙임 값 |
| `also` | 배열 | 같이 걸린 다른 거절 `[{code, message, forceable, details}]`. 앞의 것이 `code`다 |
| `sleptAt` | 시각 \| `null` | 잠든 시각. `handed-off`면 아직 `null`(판정 사이에 다른 요청이 먼저 재운 `already-asleep`도 `null`일 수 있다) |
| `conversation` | 참·거짓 | 다시 열 대화 번호를 정했는가. 성공한 항목(`ok: true`)에 실린다. 번호 자체는 싣지 않는다 |
| `heldWorks` | 배열 \| `null` | `--force`로 넘겨 보류로 돌린 업무 `[{key, revision, waiting?, waitUntil?}]`(없으면 `[]`, 뒤의 두 칸은 [2절](#heldworks의-대기-칸)). `already-asleep`·`recorded`는 앞선 잠재움 기록의 보류 목록. `handed-off`면 아직 몰라 `null` |
| `holdSkipped` | 배열 \| `null` | 보류하지 않은 업무 `[{key, reason}]`(없으면 `[]`). `handed-off`면 `null` |
| `warnings` | 배열 | 재우되 알릴 것 `[{code, message, …}]` |
| `windowIncomplete` | 참·거짓 \| `null` | 탭 정리가 끝나지 않았는가(그 역할은 잠들었다). `handed-off`면 `null` |
| `tab` | 객체 \| `null` | 그 역할에 기록된 로티 탭과 정리 결과 `{rottieTerminalId, closed, removed, error, message}`. `slept`에서 탭 기록이 있던 역할이면 **정리가 끝났어도 실린다**(`closed: true, removed: true, error: null, message: null`). 탭 기록이 없던 역할과 `already-asleep`·`recorded`·`handed-off`는 `null` |
| `pollAfterMs` | 수 | `handed-off`일 때 목록을 다시 읽기를 권하는 간격 |

- `tab`이 있다고 탭이 남은 것이 아니다. 정리가 끝났는지는 `windowIncomplete`(또는 `tab.closed`·`tab.removed`)로 가른다.
  목록의 `leftoverTab`은 같은 모양이되 **정리가 끝나지 않았을 때만** 실린다.
- 실패 `record-failed`의 `details`는 갈래가 둘이다([7절](#7-거절실패-코드와-이유-낱말--전체-표)): 세션을 끈 뒤 기록에 실패한 경우와,
  이미 꺼져 있던 역할을 잠재움으로 기록만 하다 실패한 경우(`sessionStopped: false`).
- 이름이 없거나 판정 전에 오류가 나면 `results` 없이 `code`가 `usage`·`internal`인 객체 하나다.
- **종료 코드**: 실패가 하나라도 있으면 1(탭 정리 미완료·보류 저장 오류 포함 — 그 역할은 잠들었다), 없고 거절이 있으면 2, 아니면 0.
  **분기는 종료 코드가 아니라 항목의 `ok`·`result`·`code`로 한다.**
- `--force`는 `forceable: true`인 거절만 넘긴다. 깨울 수 없음이 확정된 거절과 `decision-unreadable`은 넘기지 못한다 — 그래도 끄려면 `kadan stop`이다.
  `--force`로 owner인 열린 업무를 넘기면 세션을 끈 뒤 그 업무를 보류로 돌리고 `heldWorks`에 싣는다.
- 판정 순서·원장에 남는 칸 등 명령의 나머지 동작은 [명령 문서](commands.md)에 있다.

## 6. 깨우기 — `kadan wake <역할> [<역할>...] [--hidden] --json`

잠든 역할을 같은 대화로 다시 연다. 옛 이름 `kadan reopen`도 같다.

- stdout은 `{"results": […]}` 한 덩어리뿐이다(이름이 하나여도 배열). 사람용 줄은 모두 stderr로 간다.
- 여러 이름은 관계표의 **상위 → 하위** 순으로 하나씩 연다. 한 역할의 거절·실패가 나머지를 막지 않는다.
  관계표를 읽지 못하면 거절하지 않고 적은 순서로 깨운다.

깨운 항목(칸 15개):

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `role` | 글자 | 역할 이름 |
| `ok` | `true` | — |
| `result` | `"woken"` | — |
| `session` | 글자 | 세션 이름 |
| `runner` · `model` | 글자 | 다시 연 실행기와 모델 |
| `panePid` | 글자 \| `null` | 새 세션의 pane PID. 읽지 못했으면 `null` |
| `window` | 글자 | 창을 연 방식의 이름. 창을 열지 않았으면 `hidden` |
| `rottieTerminalId` | 글자 \| `null` | 이번에 열린 로티 탭 번호 |
| `rottieTerminalIdReason` | 글자 \| `null` | 탭 번호가 없는 이유. 번호가 있으면 `null`. 어느 이유든 역할은 깨어난 것이다 |
| `storedChecked` | 참·거짓 | 대화 저장 파일을 확인했는가 |
| `pendingCards` | 배열 | 받았지만 끝내지 않은 카드(안내용. 세지 못하면 `[]`) |
| `watchContinues` | 참·거짓 | 감시기가 이 시작 기록으로 끝내지 않은 발령을 이어서 볼 수 있는가 |
| `unheld` | 글자 배열 | 재울 때 보류했다가 이번에 다시 연 업무 키 |
| `unheldSkipped` | 배열 | 풀지 않은 업무 `[{key, reason}]`. 그 사이 바뀐 업무(`changed`)만 지금 `revision`을 같이 싣는다 |

못 깨운 항목: `{role, ok: false, result, code, message, forceable: false, details, also: [], warnings: []}`.
깨우기는 처음 걸린 곳에서 멈추므로 `also`는 늘 비고, `--force`가 없으므로 `forceable`은 늘 `false`다.

- 이름이 없거나 명령 본체 앞에서 오류가 나면 `results` 없이 `code`가 `usage`·`internal`인 객체 하나다.
- **종료 코드**: `--json`이면 실패가 하나라도 있으면 1, 없고 거절이 있으면 2, 모두 깨웠으면 0.
  `--json`이 없으면 거절·실패가 하나라도 있으면 1(tmux 바닥이 아님·창 설정 오류만 2).
  깨운 역할의 보류 풀기가 저장 오류로 끝났으면 어느 쪽이든 1이다.

## 7. 거절·실패 코드와 이유 낱말 — 전체 표

재우기·깨우기·목록이 내는 **기계가 읽는 낱말 전부**다. "어디서" 칸의 재 = `kadan sleep`, 깨 = `kadan wake`(옛 이름 `reopen`),
목 = 목록의 `wakeBlock`. 깨우기의 `forceable`은 늘 `false`라 칸에는 재우기 값만 적는다.

### 결과 (`result`)

| 낱말 | 어디서 | `ok` | 뜻 |
| --- | --- | --- | --- |
| `slept` | 재 | true | 재웠다(탭 정리 미완료·보류 저장 오류여도 `true`) |
| `already-asleep` | 재 | true | 이미 잠든 역할. 기록을 더 쓰지 않는다 |
| `recorded` | 재 | true | 세션이 이미 없는 역할을 잠재움으로 기록만 했다 |
| `handed-off` | 재 | true | 자기 세션이라 분리된 프로세스가 이어서 끈다. 아직 끄기 전이라 `sleptAt`·`heldWorks`·`holdSkipped`·`windowIncomplete`·`tab`이 모두 `null`이다 |
| `woken` | 깨 | true | 깨웠다(탭이 없어도, 보류 풀기 저장 오류여도 `true`) |
| `refused` | 재·깨 | false | 거절. 아무것도 바뀌지 않았다 |
| `failed` | 재·깨 | false | 실행 실패. `code`에 따라 일부가 바뀌었을 수 있다 |

### 거절 코드 (`code`, `result: "refused"`)

| `code` | 어디서 | 재우기 `forceable` | `details` 칸과 이유 낱말(`reason`) | 뜻 |
| --- | --- | --- | --- | --- |
| `autopilot-force` | 재 | false | — | Autopilot 중 역할 세션이 `--force`를 붙임. 적은 이름 전부가 이 항목 |
| `infrastructure` | 재·깨 | false | — | 비서·대시보드·디코·watch |
| `unknown-role` | 재·깨 | false | 깨: `reason: "not-canonical"` + `canonical`(정확하지 않은 이름) | 시작 기록이 없는 이름 |
| `non-tmux` | 재·깨 | false | 깨: `reason: "start-floor"`(시작 기록이 tmux 것이 아님) | tmux 바닥이 아님 |
| `in-progress` | 재·깨 | false | `retryAfterMs` | 같은 역할에 다른 재우기·깨우기·복원이 도는 중 |
| `pid-mismatch` | 재·깨 | false | 깨: `reason: "role-collision"`(다른 역할의 주소) · `"generation-changed"` + `retryable: true`(확인하는 사이 세대가 바뀜) | 이름은 같은데 다른 프로세스·다른 세대 |
| `handover-open` | 재 | false | — | 그 역할이 낀 인계가 진행 중(상태를 못 읽어도 여기) |
| `already-alive` | 깨 | — | — | 이미 살아 있음. 재우기의 `already-asleep`(성공)과 달리 거절이다 |
| `not-stopped` | 깨 | — | — | 마지막 기록이 `stop`이 아님(카단이 끈 기록 없이 사라진 세션) |
| `handover-ended` | 깨 | — | — | 인계로 끝난 역할 |
| `runner-no-resume` | 재·깨·목 | false | `runner`. `reason` 없음(이어 열기 틀이 없음) · `"model-missing"` + `model`(재우기만 — 깨우기·목록은 `model-unregistered`) · `"as-not-allowed"`(`--as` 값이 지금 정책에서 막힘) · `"resume-unbuildable"`(시작 명령을 이어 열기로 다시 만들 수 없음) | 그 실행기·명령으로는 이어 열 수 없음이 확정 |
| `model-unregistered` | 깨·목 | — | `runner`, `model`, `reason: "model-missing"` | 시작 때의 모델이 지금 설정의 목록에 없음. 재우기의 짝은 `runner-no-resume` + `model-missing` |
| `runner-unregistered` | 깨 | — | `reason: "identity-unreadable"`(시작 명령에서 실행기를 못 읽음) · `"settings-missing"`(실행 모델 설정이 없음) · `reason` 없이 `runner`(설정에 등록되지 않음) | 실행기를 정하지 못함. 목록에서는 `unknown`(`check: "runner"`) 또는 `runner-no-resume` |
| `no-conversation` | 재·깨·목 | false | 재(살아 있는 역할): `reason`에 대화 번호를 못 찾은 이유 — `no-start`·`not-ai-runner`·`unsupported`·`non-tmux`·`pane-changed`·`lookup-failed`·`timeout`·`no-executor`·`undetermined`·`error`, 그리고 `file-missing`(번호는 찾았는데 저장 파일이 없음). `timeout`·`lookup-failed`면 `retryable: true`. 재(세션 없는 역할): `no-stop`·`handover-ended`·`not-recorded`·`other-generation`, 또는 앞 `stop`에 적힌 못 찾은 이유(`session-gone` 등 위 낱말). 깨: `stop-missing` + `missing`(끌 때의 낱말) · `legacy` · `start-missing` · `generation-mismatch`. 목: `not-recorded`·`start-missing` | 다시 열 대화 번호를 정하지 못함 |
| `conversation-file-missing` | 깨·목 | — | `reason: "file-missing"` | 대화 저장 파일이 없음(확정). 재우기의 짝은 `no-conversation` + `file-missing` |
| `cwd-missing` | 재·깨·목 | false | `cwd`. 깨: `reason: "inside-home"`(작업 폴더가 카단 홈 안) | 작업 폴더가 없음 |
| `decision-unreadable` | 재 | false | `lines`(결정 기록에서 읽지 못한 줄 번호, 1부터) | 읽지 못한 결정이 이 역할이 물어 둔 것이거나, 누구 것인지 알 수 없음. 다른 역할의 것으로 읽히면 걸리지 않는다. `--force`로 넘길 수 없으니 결정 기록을 확인한 뒤 다시 부른다 |
| `wake-check-failed` | 재·깨 | **true** | `check`: `runner`(설정·모델 목록 확인 오류) · `cwd`(재우기만) · `stored`(대화 파일 확인 오류), `error`(깨: `EACCES` 같은 오류 코드, 코드가 없으면 `error`. 원인 문장은 `message`에 있다) | 깨울 수 있는지 확인하다 오류 — "확인 필요". 목록의 짝은 `unknown` |
| `unknown` | 목 | — | `check`: `runner`·`cwd`·`stored`, `error` | 목록에서 `wakeable: null`일 때의 코드 |
| `window-refused` | 깨 | — | `reason: "window-setting"`(기계 창 설정 오류 — 적은 이름마다 같은 항목) | 창 규칙 거절(로티에 연결되지 않음, 프로필 역할의 `--hidden` 등). 세션을 만들기 전이다 |
| `busy` | 재 | **true** | — | 화면이 응답 생성 중(자기 세션은 보지 않는다) |
| `pending-cards` | 재 | **true** | `cards`, 있을 때만 `ambiguous`(카드 판독이 모호해 끝났는지 확인하지 못한 발령 ID — `cards`에도 든다) | 받았지만 끝내지 않은 카드 |
| `owned-open-works` | 재 | **true** | `works` | 이 역할이 owner인 열린 업무. `--force`로 넘기면 자동 보류 |
| `waiting-questions` | 재 | **true** | `count`(답을 요청한 발령도 센다) | 이 역할이 답할 질문이 열려 있음 |
| `live-children` | 재 | **true** | `children`·`liveChildren`·`allIdle`·`roles`·`command` | 관계표 아래에 살아 있는 세션 |
| `hierarchy-unreadable` | 재 | **true** | `error` | 등록된 관계표를 읽지 못함(`live-children` 자리). 깨우기는 이때 거절하지 않고 적은 순서로 깨운다 |

### 실패 코드 (`code`, `result: "failed"`, 종료 코드 1)

| `code` | 어디서 | `details` | 뜻 |
| --- | --- | --- | --- |
| `handoff-failed` | 재 | — | 자기 세션 끄기를 분리된 프로세스로 넘기지 못함. 바뀐 것 없음 |
| `stop-failed` | 재 | `error` | 세션을 끄지 못함. 바뀐 것 없음 |
| `record-failed` | 재 | 세션을 끈 뒤: `sessionStopped: true`·`heldWorks`(보류로 남은 업무, 모양은 같다)·`error`·`conversation`·`cwd`·`recover`(같은 대화로 다시 여는 명령. `--as`로 띄운 역할이면 `--cmd` 대신 같은 `--as` 값과 `--resume`을 싣는다). 이미 꺼져 있던 역할: `sessionStopped: false`·`heldWorks: []` 둘뿐 | 잠재움 기록을 못 씀 — 잠든 것으로 보이지 않는다(목록에 없다). `sessionStopped: true`면 세션은 꺼졌고, `false`면 이번 명령이 끈 것도 바꾼 것도 없다 |
| `record-failed` | 깨 | `sessionClosed`(닫음 `true` · 닫지 않음 `false` · 확인 못 함 `null`), `error` | 세션은 만들었는데 시작 기록을 못 씀 |
| `start-failed` | 깨 | `error` | 새 세션을 만들지 못함 |
| `usage` | 재·깨 | — | 인자 오류. `results` 없이 객체 하나(`kadan sleep --list`에 이름·`--force`를 같이 준 경우 포함) |
| `internal` | 재·깨 | 깨: `error` | 예상하지 못한 오류. 명령 본체 앞이면 `results` 없이 객체 하나(`kadan sleep --list`가 원장을 읽지 못한 경우 포함) |

### 그 밖의 낱말

| 칸 | 값 | 어디서 |
| --- | --- | --- |
| `warnings[].code` | `asked-waiting`(`count`) · `open-decision`(`count`) · `unread-mail`(`count`) · `stored-unchecked` · `held-with-live-children`(`works`·`children`) | 재 |
| `holdSkipped[].reason` | `user-turn` · `changed` · `error`(이때 종료 코드 1) | 재 |
| `unheldSkipped[].reason` | `not-held` · `changed`(+ 지금 `revision`) · `owner-changed` · `missing` · `error`(이때 종료 코드 1) | 깨 |
| `rottieTerminalIdReason` | `hidden` · `window-none` · `not-rottie` · `rottie-unreachable` · `open-failed`(번호가 있으면 `null`) | 깨 |
| 원장 잠재움 기록의 칸 | `sleep`·`conversation`·`conversationStart`·`stopOf`·`repoRoot`·`sleepForced`·`sleepHeldWorks`·`sleepHoldSkipped`·`sessionGone`·`sleepEnded` | (바깥 화면이 읽을 일 없음 — 참고) |

## 8. 진행 중 상태

"재우는 중"·"깨우는 중"을 알리는 단계 기록은 따로 없다. 한 명령이 끝날 때 결과가 정해진다.

| 상황 | 바깥 화면이 아는 방법 |
| --- | --- |
| 재우는 중 | 호출이 끝날 때까지가 "재우는 중"이다. 부른 화면이 자기 요청의 진행 표시를 한다 |
| 깨우는 중 | 명령이 `woken`으로 돌아오면 탭이 열린다. 대화가 다 뜰 때까지는 그 탭 화면이 보여 준다 |
| 자기 세션 재우기(`handed-off`) | 목록을 `pollAfterMs` 간격(없으면 1초)으로 최대 10번 다시 읽어 그 역할이 나타나면 끝난 것이다. 안 나타나면 "확인 필요" |
| 다른 화면·다른 사람이 건 요청 | 보이지 않는다. 끝나면 목록에 반영된다 |

- `handed-off`는 역할이 **자기 탭에서** `kadan sleep <자기>`를 쳤을 때만 나온다. 바깥 화면이 띄운 명령에서는 나오지 않는다.
- 같은 역할에 요청이 겹치면 뒤의 것이 `in-progress`로 거절된다(`details.retryAfterMs`, `--force`로 넘길 수 없다).

## 9. 모양을 바꾸는 규칙

- **버전 번호는 없다. 칸 추가만 한다.** 이미 있는 칸의 이름·타입·뜻은 바꾸지 않고 지우지 않는다.
- 코드 칸(`code`·`result`·`details.reason`·`details.check`·`rottieTerminalIdReason`·경고 코드)에는 **값이 더해질 수 있다.**
  받는 쪽은 모르는 칸은 무시하고, 모르는 코드는 `message`를 보이며 `forceable`만 믿는다.
- 목록에서 모르는 `wakeBlock.code`를 만나면 `wakeable` 값대로 다룬다(`false`면 막고, `null`이면 "확인 필요").
- 뜻을 깨야 하는 변경은 새 주소·새 플래그로 낸다.
- 사람용 문장(`message`·stderr 줄·`--json` 없는 출력)은 약속이 아니다.

## 10. 알려 둘 차이

- **같은 상황에 재우기와 깨우기·목록이 다른 코드를 낸다.**

  | 상황 | 재우기 | 깨우기 | 목록 |
  | --- | --- | --- | --- |
  | 시작 모델이 지금 모델 목록에 없음 | `runner-no-resume` + `reason: model-missing` | `model-unregistered` | `model-unregistered` |
  | 대화 저장 파일이 없음 | `no-conversation` + `reason: file-missing` | `conversation-file-missing` | `conversation-file-missing` |
  | 확인이 오류로 끝남 | `wake-check-failed`(`forceable: true`) | `wake-check-failed` | `unknown`(`wakeable: null`) |
  | 실행 모델 설정이 없음 | `wake-check-failed`(`check: runner`) | `runner-unregistered` + `reason: settings-missing` | `unknown`(`check: runner`) |
  | 이미 그 상태임 | `already-asleep`(성공) | `already-alive`(거절) | — |

  "대화 저장 파일이 없음" 줄은 없음이 확정일 때만이다. 권한이 없어 저장 폴더를 볼 수 없으면 셋 모두 "확인이 오류로 끝남" 줄
  (`check: stored`)이다.

- **목록의 `waitingQuestions`와 재우기 거절 `waiting-questions`의 `count`는 다를 수 있다.** 재우기 판정은 답을 요청한 발령도 세고,
  목록·오늘 패널·맥 알림은 세지 않는다.
- **`wakeable: true`는 성공 보증이 아니다.** 목록은 원장 기준이라, 잠재움 기록 뒤에 그 이름의 세션이 카단 밖에서 떠 있어도
  역할을 싣고 `wakeable`은 그것을 보지 않는다. 그때 깨우기는 `already-alive`로 거절된다. 조회와 누름 사이에 파일·설정이 바뀔 수도 있다.
- 깨우기가 확인하는 **세대 어긋남**(`no-conversation` + `generation-mismatch`)은 목록이 미리 보지 않는다.
- 잠든 역할은 [현황 응답](dashboard-status-guide.md)의 `stopped`와 `sleeping`에 **같이** 나온다. 화면은 `sleeping`을 먼저 본다.

## 관련 문서

- [명령](commands.md) — `kadan sleep`·`kadan wake`의 판정 순서와 원장에 남는 칸
- [오늘 패널 읽기 창구](today-panel-api.md) — 같은 서버의 읽기 창구(조건부 조회·오류 규칙의 선례), `mine.sleepingQuestions`
- [대시보드 조회 범위와 재계산](dashboard-read-cost.md) — 목록 창구의 조회 비용
- [현황 화면 안내](dashboard-status-guide.md) — 현황 응답의 `stopped`·`sleeping`
