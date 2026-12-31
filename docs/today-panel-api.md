# 오늘 패널 읽기 창구 — 응답 모양 약속

## Why

카단 진행을 업무 단위로 한 화면에서 보려는 외부 화면(로티의 '오늘' 패널과 가운데 '카단' 탭)이, 카단이 내줄 값의 모양을
미리 알고 같은 모양의 가짜 자료(fixture)로 화면을 먼저 만들 수 있게 한다. 이 문서는 그 약속이다.

- 상태: **두 창구 모두 있다.** 목록 창구(`/api/dashboard/today`)와 업무 라운드 창구(`/api/dashboard/today-work`)가 이 약속대로 답한다.
- 창구는 둘이다: 목록 하나(`/api/dashboard/today`)와 업무 하나의 라운드(`/api/dashboard/today-work`).
- 화면과 창구의 짝: '오늘' 패널은 목록 창구를 읽는다. 패널에서 업무 줄을 펼칠 때와, 업무 줄의 **'넓게 보기'** 를 눌러
  가운데 '카단' 탭에 그 업무를 열 때는 둘 다 그 업무의 `key`로 라운드 창구를 부른다. 가운데 탭의 왼쪽 업무 목록은 패널과 같은
  목록 응답을 쓴다. 화면마다 따로 계산하지 않으므로 숫자가 어긋나지 않는다.
- 둘 다 읽기 전용이다. 업무·카드·원장·설정을 바꾸지 않는다.
- 열린 업무에는 **'기다리는 것'(`waiting`) 한 칸**이 있다(2026-12-06 추가, 칸 추가만): 목록 `open.items[].waiting`과 라운드 창구 `work.waiting`이 같은 값이다("기다리는 것 — `waiting`").

## 공통 약속

### 접근

[프리셋 읽기 창구](runner-settings.md)와 같은 대시보드 서버·같은 포트(`127.0.0.1`, 예시 `8790`)의 GET이다.

```sh
curl 'http://127.0.0.1:8790/api/dashboard/today?project=%2FUsers%2Fexample%2FDev%2Fapp'
curl 'http://127.0.0.1:8790/api/dashboard/today-work?work=app%2Fwork-login'
```

- **이 기계에서 온 요청만 받는다.** 대시보드의 원격 접속 기능을 켠 서버에서 인증을 통과한 원격 요청도 이 두 창구는 거절한다(403).
  프리셋 창구 등 다른 읽기 창구는 인증된 원격 조회를 받지만 이 두 창구는 받지 않는다.
- GET만 받는다. 다른 사이트 출처(`Origin`·`Sec-Fetch-Site: cross-site`)의 브라우저 요청은 거절하므로,
  외부 앱은 웹 화면 안의 `fetch`가 아니라 앱 본체에서 부른다.
- 쿼리 값은 UTF-8을 퍼센트 인코딩한다(한글·공백·`/` 포함). 같은 키를 여러 번 쓰는 꼴(`project=a&project=b`)만 쓰고
  쉼표로 잇지 않는다.

### 조건부 조회 (ETag / 304)

- 200 응답은 `ETag: W/"<64자리 16진수>"`, `Cache-Control: private, no-cache`,
  `Content-Type: application/json; charset=utf-8`, `X-Content-Type-Options: nosniff`를 싣는다.
- 받은 `ETag`를 `If-None-Match`로 보내면, 맨 위 `collectedAt` 말고 달라진 것이 없을 때 본문 없는 304다(헤더는 200과 같다).
  `If-None-Match`는 `W/`를 뺀 값, 쉼표로 이은 여러 값, `*`도 받는다.
- `fresh`(값 없이 `?fresh`)를 붙이면 성공 응답에서 `If-None-Match`가 있어도 304를 내지 않고 200이다. 오류 응답(400·403·404·503)에는 영향이 없다. 평소에는 쓰지 않는다.
- 304가 실제로 나오도록 본문에는 "지금"에 따라 변하는 값(진행 중 경과 시간, "몇 분 전" 글자)을 싣지 않는다.
  시각과 끝난 구간의 길이만 주고, 진행 중 경과는 받는 쪽이 시각으로 계산한다. 목록 순서는 아래 "정렬"로 고정이다.
  하루에 한 번 날짜가 바뀔 때는 `done`의 기준 시각이 달라져 200이 한 번 나온다.

### 오류

오류 본문은 JSON이 아니라 사람이 읽는 한 줄 글자다. 400·404, 인증된 원격 요청을 거절하는 403, 읽기 실패 503은
`text/plain; charset=utf-8`·`Cache-Control: no-store`로 온다. 그 밖의 403(허용되지 않은 주소로 온 요청·원격 인증 실패·다른 사이트 출처)과 405, 저장소가 없는 503은 서버 앞단에서 형식 헤더 없이 온다.
**분기는 상태 코드로만 한다.** 본문 글자는 바뀔 수 있다.

| 상태 | 언제 | 본문 예 |
| --- | --- | --- |
| 400 | 쿼리가 잘못됨: `project`가 비었거나 절대경로가 아님, 64개 초과, `work`가 없거나 둘 이상이거나 키 꼴이 아님 | `project는 절대경로여야 합니다` |
| 403 | 이 기계 밖에서 온 요청(인증된 원격 접속 포함). 본문 예는 인증된 원격 요청의 것이고, 앞단에서 걸린 요청은 본문이 다르다 | `이 창구는 이 기계에서만 조회할 수 있습니다` |
| 403 | 다른 사이트 출처의 브라우저 요청 | `다른 사이트에서 조회할 수 없습니다` |
| 404 | 라운드 창구에서 그 키의 업무가 없음 | `없는 업무: app/work-login` |
| 405 | GET이 아님(`Allow: GET`) | `조회만 지원합니다` |
| 503 | 업무·카드·원장을 읽지 못함(원장에 손상된 줄이 있는 경우 포함), 또는 대시보드에 저장소가 없음 | `저장소 확인 불가: …` |

- 업무·카드·원장을 읽지 못했을 때 빈 목록이나 0을 주지 않는다(503). 받는 쪽은 직전 값을 그대로 두고 "못 읽음"을 보인다.
- 원장에 손상된 줄이 있으면 두 창구 모두 503이다(일부 칸만 비워 200으로 답하지 않는다). 원장을 읽지 않는 `project` 0개 요청만 예외로 200 빈 결과다(아래 "프로젝트 거르기").
- 일부만 모를 때는 200이고 그 수만 `null`이다. `null`이 되는 경우는 아래 세 가지뿐이다.

| 칸 | `null`이 되는 때 | 그때 나머지 |
| --- | --- | --- |
| `mine.decisions.count` | 결정 기록을 읽지 못함 | `mine.decisions.items`는 `[]` |
| `attention.stuck.count` | 세션 생존 목록을 읽지 못함(살아 있는지 모르면 진행 중 실행이 모두 막힘으로 보이므로 수를 내지 않는다) | 다른 칸은 그대로 계산 |
| `mine.sleepingQuestions.count` | 잠든 역할이 있는데 우편 상태를 만들지 못함(같은 우편 ID가 두 번 있는 원장 등. 손상된 줄이 있으면 위 규칙대로 503이다) | `mine.sleepingQuestions.items`는 `[]`, 다른 칸은 그대로 계산 |

- 결정 기록 가운데 **일부 결정만** 못 읽으면 그 결정만 빼고 200으로 답하며, 목록·라운드 응답 맨 위에 `warnings`(글자 배열, 예: `["결정 기록 1줄을 읽지 못해 건너뜀(…) — 나머지 결정만 보입니다"]`)가 붙는다.
  모두 읽었거나 결정 기록을 통째로 못 읽었으면(위 표의 `null`) 이 칸은 없다.
- `mine.turnWaits.count`와 `attention.alerts.count`는 타입이 `수 | null`이지만 지금 약속에서 `null`이 되는 경우가 없다
  (재료를 못 읽거나 원장에 손상된 줄이 있으면 503).
  `mine.merges.count`는 지금 늘 `null`이다("미룬 칸").
- **`count`가 `null`이어도 짝인 `items`는 늘 배열이다**(`[]`). `items`가 `null`인 경우는 없다.

### 값 규칙

- **`null`은 "모름"이다. 0이 아니다.** 수가 `null`이면 그 칸을 그리지 않거나 "모름"으로 보인다. 0으로 그리지 않는다.
- **시각**은 모두 UTC ISO 8601 글자(`2026-12-02T04:17:00.000Z`, 밀리초 포함)다. 날짜·시각 글자로 다듬어 주지 않는다.
- **길이**는 밀리초 정수(`durationMs`)이고 음수가 없다.
- **업무 키**는 `저장소/업무ID` 한 가지 꼴이다(`app/work-login`). `work:` 같은 머리말을 붙이지 않는다.
  두 마디 모두 글자·숫자·`_`·`-`만 쓰고 `/`는 정확히 하나다. **실행 키**도 `저장소/실행ID`다
  (`app/exec-1111aaaa-0000-4000-8000-000000000001`).
- **수와 목록은 따로다.** `count`는 전체 수이고 `items`는 표에 적은 상한까지만 싣는다. `items.length`로 수를 세지 않는다.
- **글자 칸**(`label`·`title`·`next`·`text`)은 표시용이다. 문구는 바뀔 수 있으므로 분기는 영문 코드 칸으로 한다.
- **글자 자르기는 한 가지다.** 상한이 N자인 칸은 N자를 넘으면 앞 N−1자 + `…`로 준다(합쳐 N자). 상한을 적지 않은 칸은 자르지 않는다.
- **"응답에 경로를 되돌려 주지 않는다"는 경로를 싣는 구조 칸이 없다는 뜻이다.** 보낸 `project` 경로를 되돌리는 칸도, 저장소 경로 전용 칸도 없다.
  감독·작업자가 직접 쓴 자유 글(업무 제목·다음 행동·감독 기록·결정 제목)은 **적힌 그대로** 전하므로, 그 글 안에 경로나 주소가
  적혀 있으면 그대로 나온다. 카단은 그 글을 고치거나 가리지 않는다.

### 정렬

순서가 같아야 같은 자료에서 같은 ETag가 나온다. 모든 목록은 아래 규칙으로 순서가 하나로 정해진다.

- 표에 적은 정렬 키로 먼저 놓는다.
- 정렬 키가 `null`인 항목은 오름차순·내림차순 모두 **맨 뒤**다.
- 키 값이 같거나 둘 다 `null`이면 표에 적은 다음 키(업무 키·실행 키·결정 ID)의 **오름차순**이다.
  글자 비교는 유니코드 코드 포인트 순이다(언어별 정렬 아님).

### 모양을 바꾸는 규칙

- **칸 추가만 한다.** 이미 있는 칸의 이름·타입·뜻은 바꾸지 않고 지우지 않는다.
- 처음부터 `수 | null`로 약속한 칸이 `null`에서 수로 채워지는 것은 타입 변경이 아니다(아래 "미룬 칸").
- 코드 칸(`state`·`verdict`·`phase`·`outcome`·`link` 등)에는 새 값이 더해질 수 있다. 받는 쪽은 모르는 칸은 무시하고,
  모르는 코드 값은 "그 밖"으로 다룬다.
- 뜻을 깨야 하는 변경은 새 주소로 낸다.

## 라운드와 단계 — 값의 뜻 (두 창구 공통)

두 창구의 `round`·`stage`·`showNotes`와 목록의 `note`는 한 계산에서 나오므로 같은 자료에서 늘 같은 값이다.
어떻게 계산하는지는 카단의 몫이고, 받는 쪽은 아래 뜻대로 그리기만 한다.

- **`round`(지금 라운드)**: 구현·수정·검수 실행이 있는 가장 큰 라운드 번호. **발령 전 초안(`draft`·`ready`)과 취소·대체된 실행은
  세지 않는다.** 그래서 라운드 창구의 `rounds[]`에 더 큰 번호(초안이나 취소된 실행만 있는 라운드)가 보여도 `round`는 그보다 작을 수 있다.
  셀 실행이 없거나 라운드 번호를 병렬 실행 번호표(100 이상)로 쓴 업무는 `null`이다.
- **`stage`**: 그 라운드가 지금 어디까지 왔는지. `round`가 `null`이면 `null`이다.
- **`showNotes`와 목록의 `note`**: '왜'(감독 기록)는 `round`가 4 이상일 때만 보인다. 초안 실행은 여기에도 세지 않는다.
  업무가 끝났는지와는 상관없다.

`stage.verdict`의 값과 뜻:

| `verdict` | 뜻 | 함께 오는 `label` |
| --- | --- | --- |
| `pending` | 아직 판정이 없다: 구현·수정이 진행 중이거나, 검수를 기다리거나 검수 중이거나, 검수는 끝났지만 통과·수정 필요 판정이 등록되지 않았다 | 구현 진행 중 · 수정 진행 중 · 검수 대기 · 검수 중 · 검수 판정 미기록 |
| `pass` | 그 라운드의 유효한 검수가 모두 끝났고(판정 등록만이 아니라 완료 표시까지) 모두 통과이며, 그 뒤 같은 라운드에 새 구현·수정이 없다 | 최종 검수 통과 |
| `changes` | 그 라운드의 유효한 검수가 모두 끝났고 수정 필요 판정이 하나라도 있으며, 그 뒤 같은 라운드에 새 구현·수정이 없다 | 수정 필요 |
| `exception` | 그 라운드의 구현·수정·검수 가운데 실패한 것이 있다 | 실행 중단 · 검수 중단 |
| `unconfirmed` | 연결된 실행 카드를 찾지 못해 판정할 수 없다 | 연결 확인 필요 |

- 한 라운드에 검수가 여러 장인 것(검수자 여럿)은 정상이다. **유효한 검수는 같은 라운드에서 담당 역할마다 가장 늦게 등록된 검수 하나다**(초안·취소·대체된 검수는 빼고 `registeredAt`이 가장 늦은 것, 같으면 실행 키가 뒤인 것. 같은 역할이 다시 검수하면 앞의 판정은 쓰지 않는다). 다만 그 검수의 결과가 등록된 뒤(결과가 아직 없으면 연결된 뒤) 같은 라운드에 새 구현·수정(초안·취소·대체된 것은 빼고)이 연결되면 그 검수도 유효하지 않다. 유효하지 않은 검수는 실패한 것이라도 `stage`의 어떤 값에도 쓰지 않으며, 유효한 검수가 하나도 없으면 아직 검수가 없는 것과 같다. 유효한 검수가 모두 끝나야 `pass`·`changes`가 난다. **초안·취소·대체된 실행은 `stage`에 쓰지 않는다**: 위 표와 이 설명의 구현·수정·검수는 모두 그런 실행을 뺀 것이다.
- `label`은 표시용 문구라 바뀔 수 있다. 분기는 `verdict`로 한다.

## 기다리는 것 — `waiting` (두 창구 공통)

열린 업무가 지금 무엇을 기다리는지 한 칸으로 준다. 받는 쪽은 그대로 보이기만 한다(`next` 글에서 추정하지 않는다).
값은 `{"kind", "label", "since"}` 또는 `null`(기다리는 것이 없다)이다. 칸은 늘 있다. 목록의 `open.items[].waiting`과 라운드 창구의
`work.waiting`은 같은 자료에서 늘 같은 값이다. 열린(`open`) 업무가 아니면 라운드 창구에서도 `null`이다.

| 칸 | 타입 | 뜻 |
| --- | --- | --- |
| `kind` | 코드 | `user-answer` · `user-turn`(조회 때 계산) / `merge` · `deploy` · `verify` · `external`(감독이 적는 값) |
| `label` | 글자(120자까지) | 사람이 읽는 한 줄. `user-turn`은 늘 `내 차례`다 |
| `since` | 시각 \| null | 기다리기 시작한 시각. 계산 값은 원본 기록의 시각(아래), 적은 값은 적은 시각. 원본 시각을 못 읽을 때만 `null`이다 |

- **계산하는 값**
  - `user-answer`: 그 업무에 걸린 열린 결정이 있다. `label`은 결정 제목(`mine.decisions.items[].title`과 같은 자르기),
    `since`는 결정 `at`이다. 열린 결정이 여럿이면 가장 오래된 것이다. 결정이 어느 업무에 걸리는지는 `mine.decisions`와 같다
    (업무가 먼저, 없으면 카드가 연결된 업무). 다만 프로젝트 거르기로 결정을 빼지 않는다: 업무가 보이는 곳에서 그 업무의 결정은 늘 센다.
  - `user-turn`: `mine.turnWaits`와 같은 조건(차례 칸이 사용자이고 그 기록 뒤에 하위 실행이 움직이지 않음)이다. `since`는 `turnAt`이다.
- **적는 값** `merge` · `deploy` · `verify` · `external`: 감독이 `kadan work update <키> --revision N --waiting <kind>:<한 줄 120자까지> --note …`로 적는다.
  `--waiting none`으로 비운다. `since`는 적은 시각이고, 수정 기록(revision)에 남으며 `work show`로 읽힌다.
  업무당 한 칸이다. 업무가 `open`을 벗어나는 수정, `work complete`·`cancel`·`reopen`은 칸을 비운다(`--wait-until`과 같다).
  `user-answer`·`user-turn`은 적을 수 없고, 빈 글·120자 초과·줄바꿈(`\r`·`\n`·U+2028·U+2029, 앞뒤 포함)은 거절한다(기록도 revision도 그대로).
- **겹칠 때 우선순위**: `user-answer` > 감독이 적은 값 > `user-turn`. 열린 결정이 가장 구체적인 막힘이고,
  적은 값(`PR #30 머지`)은 `내 차례`보다 많은 정보를 주기 때문이다. 한 업무에는 하나만 나간다.
- **결정 기록을 못 읽을 때**(`mine.decisions.count`가 `null`인 경우): `user-answer`만 건너뛰고 다음 순위로 간다. 응답은 오류 없이 성공이다.
- 값은 업무·결정 기록이 바뀔 때, 그리고 `user-turn`은 그 업무에 연결된 실행 카드가 바뀔 때만 바뀐다(차례 뒤 하위 실행이 움직였는지 보기 때문). 시각이 지나는 것만으로는 바뀌지 않으므로 ETag/304가 그대로 유지된다.
- 칸이 생기기 전의 옛 업무 기록, 모양이 틀린 기록은 `null`이다(오류 없음). 모르는 `kind`가 오면 받는 쪽은 그 글을 그대로 보이면 된다(코드 칸에는 새 값이 더해질 수 있다).

## 1. 목록 창구 — `GET /api/dashboard/today`

### 쿼리

| 키 | 값 | 규칙 |
| --- | --- | --- |
| `project` | 열린 프로젝트 폴더의 절대경로 | 0번 이상 반복. 중복을 합치기 전 64개까지(넘으면 400). 빈 값·상대경로는 400 |
| `fresh` | 값 없음 | 304를 내지 않는다 |

### 프로젝트 거르기

업무·실행·결정·경보를 "보낸 프로젝트에 속한 것"으로 거른다.

- **맞추는 기준은 본 저장소 뿌리다.** 카단은 보낸 경로와 기록에 적힌 저장소 경로를 **양쪽 모두** 같은 함수로 바꾼다:
  실제 경로로 풀고(심볼릭 링크 해소) → git 저장소 안이면 그 저장소의 뿌리로 올라가고 → git worktree면
  공통 git 폴더(git common dir)가 있는 본 저장소의 뿌리로 맞춘다.
  그래서 본 저장소를 열든 그 worktree 하나를 열든 하위 폴더를 열든, 그 저장소와 모든 worktree에 등록된 것이 함께 잡힌다.
- **같은 폴더면 철자가 달라도 같다.** 대소문자, 한글 자모 조합 방식(NFC/NFD), 끝의 `/`, 링크 경유 차이는 카단이 흡수한다.
  받는 쪽은 가진 경로를 그대로 보내면 된다.
- git 저장소가 아닌 폴더는 실제 경로 그 자체가 기준이다(앞머리 일치로 넓히지 않는다).
- **무엇의 경로로 거르나:**

| 대상 | 기준 경로 |
| --- | --- |
| 업무 | 업무에 적힌 저장소 경로 |
| 실행(막힌 것 세기) | 그 실행 카드에 적힌 저장소 경로. 업무에 연결됐는지와 상관없다 |
| 결정 | (1) 결정에 업무가 적혀 있으면(결정이 막고 있는 업무) **그 업무**의 경로. 카드가 다른 저장소여도 업무가 우선이다. (2) 업무가 없고 카드가 있으면 **그 카드**의 경로. (3) 업무도 카드도 없는 채팅 결정은 어느 프로젝트에도 속하지 않아 이 창구에서 세지 않는다. (4) 적힌 업무·카드를 찾지 못하면 세지 않는다 |
| 경보 | 경보에는 저장소가 없다. 범위 안의 끝나지 않은 업무의 책임 감독과, 범위 안의 끝나지 않은 실행을 맡은 역할을 모아, 경보의 대상 역할이나 받는 사람이 그 안에 있으면 센다 |
| 잠든 역할 앞 질문 | 그 역할을 재울 때 기록한 저장소 뿌리(`kadan sleep`이 남긴 값). 그 값이 없는 역할(git 저장소 밖 작업 폴더)은 그 역할을 띄운 작업 폴더. 둘 다 없으면 세지 않는다 |

- **`project`가 0개면 전체가 아니라 빈 결과다.** 저장소를 읽지 않고 200으로 답하며, 이 규칙이 읽기 실패·원장 손상(503)보다 먼저다(그런 상태여도 200 빈 결과다. 403·405와 저장소가 없는 503만 이보다 앞이다): 모든 `count`는 `0`
  (`mine.decisions.count`도 `null`이 아니라 `0`), 모든 `items`는 `[]`, `mine.merges.count`만 `null`이다.
  열어 둔 프로젝트가 없는 화면에 다른 프로젝트의 업무가 새지 않게 한다.
- **모르는 경로·없는 경로는 오류가 아니다.** 그 경로는 아무것도 맞추지 않고 `scope.projects`에 상태만 남는다.
- **정규화 실패**(폴더가 지워짐·권한 없음): 보낸 쪽이 실패하면 그 경로는 `unresolved`로 아무것도 맞추지 않는다.
  기록 쪽이 실패하면(등록된 저장소 폴더가 사라짐) 저장된 경로 글자 그대로를 기준으로 삼는다. 어느 쪽도 요청 전체를 실패시키지 않는다.
- `scope.projects`는 보낸 순서의 상태만 싣는다(경로를 되돌려 주지 않는다).

### 응답 칸

맨 위:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `collectedAt` | 시각 | `"2026-12-02T04:17:00.000Z"` | 늘 있음 | 이 응답을 만든 시각. ETag 계산에서 빠진다 |
| `scope.projects` | 배열 | `[{"status":"matched"}]` | `[]` | 보낸 `project`마다 한 칸, 보낸 순서 그대로(중복도 한 칸씩) |
| `scope.projects[].status` | 코드 | `"matched"` | — | `matched` 등록된 업무가 하나 이상 있음(끝난 업무 포함) · `empty` 풀었지만 업무 없음 · `unresolved` 경로를 풀지 못함 |
| `mine` | 객체 | 아래 | 늘 있음 | '내가 할 것' |
| `attention` | 객체 | 아래 | 늘 있음 | 감시 경보·막힌 것 |
| `open` | 객체 | 아래 | 늘 있음 | 열린 업무(진행 중) |
| `paused.count` | 수 | `6` | `0` | 일시정지(`hold`) 중인 업무 수. 목록은 싣지 않는다 |
| `done` | 객체 | 아래 | 늘 있음 | 오늘·직전 날 끝난 업무 |

`mine` — 내가 할 것:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `mine.decisions.count` | 수 \| null | `1` | `0`. 결정 기록을 못 읽으면 `null` | 범위 안의 열린 결정 수. 무엇을 열린 결정으로 세는지는 대시보드 현황의 '내 결정 대기'와 같고 **PR 주소가 든 머지 요청 결정도 포함한다**. 어느 프로젝트의 결정인지는 위 거르기 표를 따르므로 프로젝트별 수는 대시보드와 다를 수 있다 |
| `mine.decisions.items` | 배열(20개까지) | 아래 | `[]` | `at` 오름차순(오래된 것 먼저), 다음 키는 `id` |
| `…items[].id` | 글자 | `"d-0001"` | 늘 있음 | 결정 ID |
| `…items[].title` | 글자(120자까지) | `"로그인 문구 A/B"` | `""` | 질문 제목 또는 질문의 첫 줄 |
| `…items[].workKey` | 업무 키 \| null | `"app/work-login"` | `null` | 거르기 표의 (1)이면 그 업무, (2)이면 그 카드가 실행으로 연결된 업무(연결된 업무가 없으면 `null`) |
| `…items[].requestedBy` | 글자 \| null | `"app-감독"` | `null` | 요청한 역할 |
| `…items[].at` | 시각 \| null | `"2026-12-02T03:50:00.000Z"` | `null` | 요청 시각 |
| `…items[].merge` | 참/거짓 | `false` | 늘 있음 | 사용자 앞 결정이고 글에 GitHub PR 주소가 있으면 `true` |
| `mine.turnWaits.count` | 수 \| null | `1` | `0` | 내 차례 대기: 범위 안의 열린 업무 중 차례 칸이 사용자이고 그 기록 뒤에 하위 실행이 움직이지 않은 것. **대기 시각(`--wait-until`)만 걸린 업무는 세지 않는다.** 감시 주기 기록이 아니라 조회 시점의 업무에서 바로 센다 |
| `mine.turnWaits.items` | 배열(20개까지) | 아래 | `[]` | `since` 오름차순(오래 기다린 것 먼저), 다음 키는 `workKey` |
| `…items[].workKey` | 업무 키 | `"app/work-search"` | 늘 있음 | 내 차례인 업무 |
| `…items[].title` | 글자 | `"검색 속도"` | 늘 있음 | 업무 제목 |
| `…items[].since` | 시각 | `"2026-12-02T01:00:00.000Z"` | 늘 있음 | 차례가 사용자에게 넘어온 시각 |
| `mine.merges.count` | 수 \| null | `null` | **지금은 늘 `null`** | 머지 대기 수. "미룬 칸" 참고 |
| `mine.sleepingQuestions.count` | 수 \| null | `3` | `0`. 우편 상태를 만들지 못하면 `null`("오류"의 `null` 표) | 잠든 역할(`kadan sleep`으로 재운 역할) 앞으로 답을 기다리는 질문(`--expect-reply`)의 **통 수 합** — 역할 수가 아니다. 범위 안의 잠든 역할만 센다. 답이 달리거나 취소된 질문, 일반 우편·발령·기록용 알림, 잠든 역할이 묻는 질문은 세지 않는다. 역할을 깨우거나 `kadan stop`으로 끝내면 다음 조회부터 빠진다. 감시기의 맥 알림이 갔는지와는 무관하게 조회 시점의 상태에서 센다 |
| `mine.sleepingQuestions.items` | 배열(20개까지) | 아래 | `[]` | 역할마다 한 칸. `oldestAt` 오름차순(오래 기다린 것 먼저), 다음 키는 `role` |
| `…items[].role` | 글자 | `"app-감독"` | 늘 있음 | 잠든 역할 이름. 깨우는 명령은 `kadan wake <role>` |
| `…items[].count` | 수 | `2` | 늘 있음(1 이상) | 그 역할 앞의 답 대기 질문 통 수 |
| `…items[].oldestAt` | 시각 \| null | `"2026-12-02T02:10:00.000Z"` | `null` | 그 가운데 가장 오래된 질문을 보낸 시각 |

`attention`:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `attention.alerts.count` | 수 \| null | `0` | `0` | 해소 전 감시 경보 수(거르기 표의 경보 기준). 지금 `null`이 되는 경우는 없다 |
| `attention.stuck.count` | 수 \| null | `0` | `0`. 세션 생존 목록을 못 읽으면 `null` | 지금 막힌 것: 범위 안의 끝나지 않은 실행 중 '막힘'·'오래된 미확정' 묶음의 수. 대시보드 현황의 '지금 막힌 것'과 같은 묶음 기준 |

`open` — 열린 업무:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `open.count` | 수 | `2` | `0` | 범위 안의 진행 중(`open`) 업무 수. 일시정지는 `paused`에만 센다 |
| `open.items` | 배열(100개까지) | 아래 | `[]` | `openedAt` 내림차순(최근에 연 것 먼저), 다음 키는 `key` |
| `…items[].key` | 업무 키 | `"app/work-login"` | 늘 있음 | 라운드 창구의 `work` 값으로 그대로 쓴다 |
| `…items[].title` | 글자 | `"로그인 개편"` | 늘 있음 | 업무 제목 |
| `…items[].state` | 코드 | `"running"` | 늘 있음 | 이 목록에서는 늘 `running` |
| `…items[].owner` | 글자 | `"app-감독"` | 늘 있음 | 지금 책임 감독(역할 인계 반영) |
| `…items[].openedAt` | 시각 \| null | `"2026-12-01T00:08:00.000Z"` | `null` | 마지막으로 열거나 다시 연 시각 |
| `…items[].round` | 수 \| null | `4` | `null` | 지금 라운드("라운드와 단계 — 값의 뜻") |
| `…items[].stage` | 객체 \| null | `{"verdict":"pending","label":"수정 진행 중"}` | `round`가 `null`이면 `null` | 그 라운드가 지금 어디까지 왔는지 |
| `…items[].stage.verdict` | 코드 | `"pending"` | 늘 있음 | `pending` · `pass` · `changes` · `exception` · `unconfirmed` (뜻은 "라운드와 단계 — 값의 뜻"의 표) |
| `…items[].stage.label` | 글자 | `"수정 진행 중"` | 늘 있음 | 같은 표의 문구(표시용) |
| `…items[].next` | 글자(220자까지) | `"수정 완료 통지 뒤 재검수 연결"` | `""` | 업무에 적어 둔 다음 행동(`work update --next-action`) 그대로. 적지 않았으면 빈 글자이고 카단이 대신 채우는 문구는 없다 |
| `…items[].waiting` | 객체 \| null | 아래 세 칸 | `null` | 이 업무가 지금 기다리는 것 한 칸. 값의 뜻·우선순위는 "기다리는 것 — `waiting`" |
| `…items[].waiting.kind` | 코드 | `"user-answer"` | 늘 있음 | `user-answer` · `user-turn` · `merge` · `deploy` · `verify` · `external` |
| `…items[].waiting.label` | 글자(120자까지) | `"로그인 문구 A/B"` | 늘 있음 | 기다리는 것을 설명하는 한 줄. `user-turn`은 `내 차례` |
| `…items[].waiting.since` | 시각 \| null | `"2026-12-02T03:50:00.000Z"` | 계산 값의 원본 시각을 못 읽을 때만 `null` | 기다리기 시작한 시각 |
| `…items[].note` | 객체 \| null | 아래 세 칸 | `null` | '왜'(감독 기록). **`round`가 4 이상이고 지금 진행 기록이 비어 있지 않을 때만** 값이 있다. 기준은 카단이 적용하므로 받는 쪽은 `null`이 아니면 그린다 |
| `…items[].note.text` | 글자(220자까지) | `"수정 exec-88881111 발령, 범위는 판정표 3건"` | 늘 있음 | 지금 진행 기록(`work update --progress`). 라운드 창구 `notes`의 마지막 줄과 같은 기록이다 |
| `…items[].note.at` | 시각 | `"2026-12-02T04:11:00.000Z"` | 늘 있음 | 그 진행 기록을 적은 시각 |
| `…items[].note.by` | 글자 | `"app-감독"` | 늘 있음 | 적은 역할 |
| `…items[].roles` | 배열(16개까지) | 아래 두 칸 | `[]` | 이 업무의 세션 맞대기용 이름. 책임 감독이 맨 앞, 그 뒤는 이 업무의 실행을 맡은 역할을 최근에 연결한 실행부터(연결 시각 내림차순, 다음 키는 실행 키) 중복 없이 |
| `…items[].roles[].role` | 글자 | `"app-작업자"` | 늘 있음 | 역할 이름 |
| `…items[].roles[].session` | 글자 | `"kadan-app-작업자"` | 늘 있음 | 카단의 세션 이름 규칙으로 만든 세션 이름. **받는 쪽은 이 값으로 자기 세션과 맞댄다**(규칙을 다시 만들지 않는다). 세션이 살아 있는지는 확인하지 않는다 |

`done` — 끝난 업무:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `done.timeZone` | 글자 | `"Asia/Seoul"` | 늘 있음 | 날짜를 자른 시간대. **늘 `Asia/Seoul`(KST)** 이다. 서버 기계의 시간대 설정을 따르지 않는다 |
| `done.today.since` | 시각 | `"2026-12-01T15:00:00.000Z"` | 늘 있음 | 오늘(KST)이 시작한 시각 = KST 자정 |
| `done.today.count` | 수 | `1` | `0` | `closedAt`이 `done.today.since` 이상인 범위 안 업무 수 |
| `done.today.items` | 배열(50개까지) | 아래 세 칸 | `[]` | `closedAt` 내림차순(최근에 끝난 것 먼저), 다음 키는 `key` |
| `done.previous.since` | 시각 | `"2026-11-30T15:00:00.000Z"` | 늘 있음 | 직전 날(KST 달력으로 어제)이 시작한 시각 |
| `done.previous.count` | 수 | `1` | `0` | `closedAt`이 `done.previous.since` 이상이고 `done.today.since` **미만**인 업무 수 |
| `done.previous.items` | 배열(50개까지) | 아래 세 칸 | `[]` | `done.today.items`와 같은 모양·같은 정렬 |
| `done.*.items[].key` | 업무 키 | `"app/work-docs"` | 늘 있음 | 라운드 창구의 `work` 값으로 쓸 수 있다 |
| `done.*.items[].title` | 글자 | `"문서 정리"` | 늘 있음 | 업무 제목 |
| `done.*.items[].closedAt` | 시각 | `"2026-12-02T02:34:00.000Z"` | 늘 있음 | 최종 완료를 기록한 시각 |

- **날짜는 카단이 KST로 자른다.** 받는 쪽은 `closedAt`으로 다시 자르지 않고 두 묶음을 그대로 쓴다.
- 세는 것은 지금 상태가 최종 완료(`done`)인 업무뿐이다. 취소한 업무와 다시 연 업무는 세지 않는다.
- 직전 날보다 앞의 끝난 업무는 이 창구에 없다.

### 예시

아래 두 예시(목록·라운드)는 **같은 시각의 같은 자료**다. `app/work-login`의 공통 칸은 두 응답에서 같은 값이다.

```json
{
  "collectedAt": "2026-12-02T04:17:00.000Z",
  "scope": {"projects": [{"status": "matched"}, {"status": "unresolved"}]},
  "mine": {
    "decisions": {"count": 1, "items": [
      {"id": "d-0001", "title": "로그인 문구 A/B", "workKey": "app/work-login",
       "requestedBy": "app-감독", "at": "2026-12-02T03:50:00.000Z", "merge": false}]},
    "turnWaits": {"count": 1, "items": [
      {"workKey": "app/work-search", "title": "검색 속도", "since": "2026-12-02T01:00:00.000Z"}]},
    "merges": {"count": null},
    "sleepingQuestions": {"count": 3, "items": [
      {"role": "app-감독", "count": 2, "oldestAt": "2026-12-02T02:10:00.000Z"},
      {"role": "app-검수자", "count": 1, "oldestAt": "2026-12-02T03:05:00.000Z"}]}
  },
  "attention": {"alerts": {"count": 0}, "stuck": {"count": 0}},
  "open": {"count": 2, "items": [
    {"key": "app/work-login", "title": "로그인 개편", "state": "running", "owner": "app-감독",
     "openedAt": "2026-12-01T00:08:00.000Z", "round": 4,
     "stage": {"verdict": "pending", "label": "수정 진행 중"},
     "next": "수정 완료 통지 뒤 재검수 연결",
     "waiting": {"kind": "user-answer", "label": "로그인 문구 A/B", "since": "2026-12-02T03:50:00.000Z"},
     "note": {"text": "수정 exec-88881111 발령, 범위는 판정표 3건",
              "at": "2026-12-02T04:11:00.000Z", "by": "app-감독"},
     "roles": [{"role": "app-감독", "session": "kadan-app-감독"},
               {"role": "app-작업자", "session": "kadan-app-작업자"},
               {"role": "app-검수자", "session": "kadan-app-검수자"},
               {"role": "app-검수자-2", "session": "kadan-app-검수자-2"}]},
    {"key": "app/work-search", "title": "검색 속도", "state": "running", "owner": "app-감독",
     "openedAt": "2026-11-30T02:00:00.000Z", "round": null, "stage": null,
     "next": "",
     "waiting": {"kind": "user-turn", "label": "내 차례", "since": "2026-12-02T01:00:00.000Z"}, "note": null,
     "roles": [{"role": "app-감독", "session": "kadan-app-감독"}]}]},
  "paused": {"count": 6},
  "done": {"timeZone": "Asia/Seoul",
    "today": {"since": "2026-12-01T15:00:00.000Z", "count": 1, "items": [
      {"key": "app/work-docs", "title": "문서 정리", "closedAt": "2026-12-02T02:34:00.000Z"}]},
    "previous": {"since": "2026-11-30T15:00:00.000Z", "count": 1, "items": [
      {"key": "app/work-icons", "title": "아이콘 교체", "closedAt": "2026-12-01T08:20:00.000Z"}]}}
}
```

## 2. 업무 라운드 창구 — `GET /api/dashboard/today-work`

누른 업무 하나만 따로 읽는다. 목록 응답에는 라운드 줄을 싣지 않는다. 패널의 펼침과 '넓게 보기'(가운데 '카단' 탭)가 같은 조회다.

### 쿼리

| 키 | 값 | 규칙 |
| --- | --- | --- |
| `work` | 업무 키(`저장소/업무ID`) | 정확히 한 번. 목록의 `open.items[].key`·`done.*.items[].key`를 그대로 퍼센트 인코딩해 넣는다(`/`는 `%2F`, 한글은 UTF-8). 인코딩하지 않은 `/`도 받는다. 없거나 둘 이상이거나 키 꼴이 아니면 400, 그 업무가 없으면 404 |
| `fresh` | 값 없음 | 304를 내지 않는다 |

프로젝트로 거르지 않는다. 진행 중·일시정지·완료·취소한 업무 모두 조회할 수 있다.

### 응답 칸

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `collectedAt` | 시각 | `"2026-12-02T04:17:00.000Z"` | 늘 있음 | 응답을 만든 시각. ETag 계산에서 빠진다 |
| `work.key` | 업무 키 | `"app/work-login"` | 늘 있음 | 요청한 업무 |
| `work.title` | 글자 | `"로그인 개편"` | 늘 있음 | 업무 제목 |
| `work.owner` | 글자 | `"app-감독"` | 늘 있음 | 지금 책임 감독(역할 인계 반영) |
| `work.state` | 코드 | `"running"` | 늘 있음 | `running` 진행 중 · `hold` 일시정지 · `done` 완료 · `cancelled` 취소 |
| `work.openedAt` | 시각 \| null | `"2026-12-01T00:08:00.000Z"` | `null` | 마지막으로 열거나 다시 연 시각 |
| `work.closedAt` | 시각 \| null | `null` | 끝나지 않았으면 `null` | 완료·취소를 기록한 시각 |
| `work.round` | 수 \| null | `4` | `null` | 지금 라운드. 목록의 `round`와 같은 값이며 끝난 업무도 값이 있다(마지막 모습) |
| `work.stage` | 객체 \| null | `{"verdict":"pending","label":"수정 진행 중"}` | `work.round`가 `null`이면 `null` | 목록의 `stage`와 같은 모양·같은 값 |
| `work.executionCount` | 수 | `8` | `0` | 이 업무에 연결된 실행 수. `rounds[].steps`를 모두 더한 수와 같다 |
| `work.roles` | 배열(16개까지) | 목록의 `roles`와 같은 모양 | `[]` | 목록과 같은 뜻·같은 순서 |
| `work.waiting` | 객체 \| null | 목록의 `waiting`과 같은 모양 | `null` | 목록 `open.items[].waiting`과 같은 값("기다리는 것 — `waiting`"). 열린 업무가 아니면 `null` |
| `showNotes` | 참/거짓 | `true` | 늘 있음 | '왜'를 보이는 기준(4라운드째부터)을 넘었는가: `work.round`가 4 이상이면 `true`, 그 밖(`null` 포함)은 `false`. `false`면 `notes`가 있어도 그리지 않는다 |
| `rounds` | 배열 | 아래 | `[]` | `number` 오름차순. 업무에 연결된 **모든** 실행(모든 단계 종류, 취소·대체 포함)을 라운드 번호로 묶는다. 줄이지 않는다 |
| `rounds[].number` | 수 | `1` | 늘 있음 | 라운드 번호(연결할 때 적은 값 그대로) |
| `rounds[].steps` | 배열 | 아래 | 늘 한 개 이상 | 그 라운드의 실행. 한 단계에 여러 장이 있을 수 있으므로 늘 배열이다. `registeredAt` 오름차순, 다음 키는 `executionKey` |
| `…steps[].executionKey` | 실행 키 | `"app/exec-2222bbbb-0000-4000-8000-000000000002"` | 늘 있음 | 실행의 전체 키. 짧게 보일지는 받는 쪽이 정한다 |
| `…steps[].phase` | 코드 | `"review"` | 늘 있음 | `implementation` · `review` · `fix` · `release` · `research` · `other` |
| `…steps[].phaseLabel` | 글자 | `"검수"` | 늘 있음 | 구현 · 검수 · 수정 · 배포·연결 · 조사 · 기타 |
| `…steps[].role` | 글자 \| null | `"app-검수자"` | `null` | 배정된 역할 그대로(인계 반영). 실제로 지시를 보냈는지와는 별개다. 배정 전이면 `null` |
| `…steps[].state` | 코드 | `"done"` | 카드를 못 찾으면 `"unknown"` | 실행 카드의 지금 상태. 아래 표 |
| `…steps[].result` | 코드 \| null | `"ok"` | `null` | 완료 표시의 결과. 아래 "결과·판정·끝난 시각" |
| `…steps[].outcome` | 코드 \| null | `"changes"` | `null` | 등록한 결과 판정. 아래 "결과·판정·끝난 시각" |
| `…steps[].registeredAt` | 시각 \| null | `"2026-12-01T02:27:00.000Z"` | `null` | 이 실행이 이 업무에 처음 연결된 시각 |
| `…steps[].endedAt` | 시각 \| null | `"2026-12-01T02:33:00.000Z"` | 끝나지 않았으면 `null` | 끝난 시각. 아래 "결과·판정·끝난 시각" |
| `…steps[].durationMs` | 수 \| null | `360000` | `null` | `endedAt − registeredAt`. 둘 중 하나가 `null`이거나 `endedAt`이 `registeredAt`보다 앞이면(끝난 뒤에 연결한 실행) `null`이다. 진행 중 경과(업무에 연결된 뒤 지난 시간)는 받는 쪽이 `registeredAt`으로 계산하되, `state`가 `running`·`waiting`·`unconfirmed`·`orphaned`일 때만 시계를 돌린다 |
| `notes` | 배열(최근 100개까지) | 아래 | `[]` | 감독 기록. `at` 오름차순, `at`이 같으면 업무 이력에 적힌 순서 |
| `notesTotal` | 수 | `4` | `0` | 감독 기록 전체 수(100개를 넘으면 `notes`는 최근 100개) |
| `notes[].at` | 시각 | `"2026-12-01T02:35:00.000Z"` | 늘 있음 | 적은 시각 |
| `notes[].by` | 글자 | `"app-감독"` | 늘 있음 | 적은 역할 |
| `notes[].text` | 글자 | `"검수 exec-2222bbbb changes(중요 1)"` | 늘 있음(빈 글자 없음) | 진행 기록 원문 전체. 자르지 않는다 |
| `notes[].link` | 코드 | `"matched"` | 늘 있음 | 단계에 어떻게 이었나: `recorded` 기록에 실행 키가 같이 적힘 · `matched` 글에 적힌 실행 ID(전체 주소·전체 ID·8자 이상의 짧은 앞부분)가 이 업무의 실행 하나로 정해져 카단이 맞춤 · `none` 잇지 못함(ID가 없거나 하나로 정해지지 않음) |
| `notes[].executionKey` | 실행 키 \| null | `"app/exec-2222bbbb-0000-4000-8000-000000000002"` | `link`가 `none`이면 `null` | 이어진 실행 |
| `notes[].round` | 수 \| null | `1` | `link`가 `none`이면 `null` | 이어진 실행의 라운드. `null`인 기록을 받는 쪽이 시각으로 추측해 붙이지 않는다 |

**감독 기록이 되는 줄**: 업무 이력에서 진행 기록(`work update --progress`) 글이 직전 줄과 달라진 줄. 달라진 뒤 글이
비어 있으면(진행 기록을 지운 줄) 싣지 않고 `notesTotal`에도 세지 않는다. 실행을 연결하기만 한 줄처럼 글이 그대로인 줄도 싣지 않는다.

**`steps[].state`** — 실행 카드의 지금 상태(모르는 값은 "그 밖"으로):

| 값 | 뜻 |
| --- | --- |
| `draft` · `ready` | 발령 전 초안(초안 · 설계 완료). `round`·`stage`·'왜'에 세지 않는다 |
| `archived` | 시작 전에 미뤄 둠(보류) |
| `assigned` | 역할이 배정됨(실제로 지시를 보냈는지와는 별개), 시작 보고 전 |
| `running` · `waiting` | 작업 중 · 외부 결과 대기 |
| `hold` | 일시정지 |
| `unconfirmed` | 발령했지만 진행 보고가 없음, 또는 세션이 살아 있는지 확인하지 못함 |
| `orphaned` | 발령했는데 담당 세션이 없음 |
| `failed` | 실패 완료 표시가 있음 |
| `done` · `cancelled` · `superseded` | 완료 · 취소 · 대체 |
| `unknown` | 연결된 실행 카드를 찾지 못함 |

세션 생존 목록을 읽지 못해도 라운드 창구는 200으로 답한다. 그때는 `running`·`waiting`·`orphaned`가 될 실행이 모두
`unconfirmed`로 나온다(`round`·`stage`는 영향이 없다).

**결과·판정·끝난 시각** — 모두 **지금 발령**에 대한 값이다. 끝난 실행을 다시 발령하면 새 완료 표시·새 결과 등록이 올 때까지
`result`·`outcome`·`endedAt`·`durationMs`가 다시 `null`이 된다(옛 판정을 보이지 않는다).

| 칸 | 값 |
| --- | --- |
| `result` | `failed` 담당 중 하나라도 실패 완료 표시를 냄(다른 담당이 아직 안 끝났어도) · `ok` 모든 담당이 ok 완료 표시를 냄 · `null` 그 밖(완료 표시가 없거나, 일부 담당만 ok를 냈거나, 확인하지 못함) |
| `outcome` | 등록된 판정 그대로 여섯 가지: `implemented` · `pass` · `changes` · `exception` · `ok` · `failed`. 바꿔 주지 않는다. `ok`는 "판정 없이 결과만 등록"(검수자가 여럿일 때 중간 검수 카드가 지적만 등록할 때)이다. 미등록이면 `null` |
| `endedAt` | 실행 전체가 끝난 시각. 취소·대체된 실행은 그 상태로 바꾼 시각이고, 그 밖에는 **모든 담당이 완료 표시를 냈을 때**(ok든 실패든)의 마지막 완료 표시 시각이다. 아직 완료 표시를 내지 않은 담당이 있으면 `null`이다. `result`와 따로 정하므로 **`result`가 `failed`인데 `endedAt`이 `null`일 수 있다**(한 담당은 실패, 다른 담당은 진행 중). 완료 표시 없이 상태만 완료로 바꾼 실행(`state`는 `done`, `result`는 `null`)도 `null`이다 |

### 예시

목록 예시와 같은 시각·같은 자료다(`app/work-login`). 줄이지 않은 전체 응답이다.

```json
{
  "collectedAt": "2026-12-02T04:17:00.000Z",
  "work": {"key": "app/work-login", "title": "로그인 개편", "state": "running", "owner": "app-감독",
    "openedAt": "2026-12-01T00:08:00.000Z", "closedAt": null, "round": 4,
    "stage": {"verdict": "pending", "label": "수정 진행 중"}, "executionCount": 8,
    "roles": [{"role": "app-감독", "session": "kadan-app-감독"},
              {"role": "app-작업자", "session": "kadan-app-작업자"},
              {"role": "app-검수자", "session": "kadan-app-검수자"},
              {"role": "app-검수자-2", "session": "kadan-app-검수자-2"}],
    "waiting": {"kind": "user-answer", "label": "로그인 문구 A/B", "since": "2026-12-02T03:50:00.000Z"}},
  "showNotes": true,
  "rounds": [
    {"number": 1, "steps": [
      {"executionKey": "app/exec-1111aaaa-0000-4000-8000-000000000001", "phase": "implementation",
       "phaseLabel": "구현", "role": "app-작업자", "state": "done", "result": "ok",
       "outcome": "implemented", "registeredAt": "2026-12-01T00:08:00.000Z",
       "endedAt": "2026-12-01T02:26:00.000Z", "durationMs": 8280000},
      {"executionKey": "app/exec-2222bbbb-0000-4000-8000-000000000002", "phase": "review",
       "phaseLabel": "검수", "role": "app-검수자", "state": "done", "result": "ok",
       "outcome": "changes", "registeredAt": "2026-12-01T02:27:00.000Z",
       "endedAt": "2026-12-01T02:33:00.000Z", "durationMs": 360000}]},
    {"number": 2, "steps": [
      {"executionKey": "app/exec-3333cccc-0000-4000-8000-000000000003", "phase": "fix",
       "phaseLabel": "수정", "role": "app-작업자", "state": "done", "result": "ok",
       "outcome": "implemented", "registeredAt": "2026-12-01T02:40:00.000Z",
       "endedAt": "2026-12-01T03:10:00.000Z", "durationMs": 1800000},
      {"executionKey": "app/exec-4444dddd-0000-4000-8000-000000000004", "phase": "review",
       "phaseLabel": "검수", "role": "app-검수자", "state": "done", "result": "ok",
       "outcome": "changes", "registeredAt": "2026-12-01T03:11:00.000Z",
       "endedAt": "2026-12-01T03:16:00.000Z", "durationMs": 300000}]},
    {"number": 3, "steps": [
      {"executionKey": "app/exec-5555eeee-0000-4000-8000-000000000005", "phase": "fix",
       "phaseLabel": "수정", "role": "app-작업자", "state": "done", "result": "ok",
       "outcome": "implemented", "registeredAt": "2026-12-01T03:30:00.000Z",
       "endedAt": "2026-12-01T04:00:00.000Z", "durationMs": 1800000},
      {"executionKey": "app/exec-6666ffff-0000-4000-8000-000000000006", "phase": "review",
       "phaseLabel": "검수", "role": "app-검수자", "state": "done", "result": "ok",
       "outcome": "ok", "registeredAt": "2026-12-01T04:01:00.000Z",
       "endedAt": "2026-12-01T04:07:00.000Z", "durationMs": 360000},
      {"executionKey": "app/exec-7777aaaa-0000-4000-8000-000000000007", "phase": "review",
       "phaseLabel": "검수", "role": "app-검수자-2", "state": "done", "result": "ok",
       "outcome": "ok", "registeredAt": "2026-12-01T04:01:00.000Z",
       "endedAt": "2026-12-01T04:12:00.000Z", "durationMs": 660000}]},
    {"number": 4, "steps": [
      {"executionKey": "app/exec-88881111-0000-4000-8000-000000000008", "phase": "fix",
       "phaseLabel": "수정", "role": "app-작업자", "state": "running", "result": null,
       "outcome": null, "registeredAt": "2026-12-02T04:10:00.000Z",
       "endedAt": null, "durationMs": null}]}
  ],
  "notes": [
    {"at": "2026-12-01T02:35:00.000Z", "by": "app-감독", "text": "검수 exec-2222bbbb changes(중요 1)",
     "link": "matched", "executionKey": "app/exec-2222bbbb-0000-4000-8000-000000000002", "round": 1},
    {"at": "2026-12-01T03:18:00.000Z", "by": "app-감독", "text": "재검수 exec-4444dddd changes(사소 2)",
     "link": "matched", "executionKey": "app/exec-4444dddd-0000-4000-8000-000000000004", "round": 2},
    {"at": "2026-12-01T04:15:00.000Z", "by": "app-감독", "text": "검수보조 두 곳 지적 판정: 3건 받아들임",
     "link": "none", "executionKey": null, "round": null},
    {"at": "2026-12-02T04:11:00.000Z", "by": "app-감독", "text": "수정 exec-88881111 발령, 범위는 판정표 3건",
     "link": "matched", "executionKey": "app/exec-88881111-0000-4000-8000-000000000008", "round": 4}
  ],
  "notesTotal": 4
}
```

이 예시에서 `round`가 4인 것은 4라운드에 진행 중인 수정이 있어서다(`pending` · `수정 진행 중`, `showNotes`는 `true`).
그 수정 실행이 아직 초안(`state`가 `draft`)으로 연결만 돼 있었다면 `rounds`에는 4라운드가 보여도 `round`는 3이고,
3라운드 검수 두 장이 통과·수정 필요 판정 없이 끝났으므로 `stage`는 `pending` · `검수 판정 미기록`, `showNotes`는 `false`,
목록의 `note`는 `null`이다.

## 3. 결정 원문 단건 창구 — `GET /api/dashboard/today-decision` (2026-12-09)

목록에서 `hasBody: true`이거나 긴 질문/이유를 펼쳐 볼 때 누른 결정 하나만 읽는다. 로컬 전용·GET 전용·`ETag`/`304` 규칙은 앞의 두 창구와 같다. 세션 목록·업무·카드를 읽지 않고 결정 판독기와 원문 파일만 읽는다.

| 쿼리 | 값 | 규칙 |
| --- | --- | --- |
| `id` | 결정 ID | 정확히 한 번. 공백·제어문자·`-` 시작 불가, 최대 128자(어긋나면 400, 없으면 404). 기록을 못 읽어 건너뛴 결정이면 404가 아니라 503(`저장소 확인 불가: 결정 기록을 읽지 못함: <id>`) |
| `fresh` | 값 없음 | 304를 내지 않는다 |

응답은 `{collectedAt, decision: {id, revision, status, workKey, cardKey, repo, chat, requestedBy, at, question, reason, options, recommendation, replyTo, bodyText, bodyError}}`이다.

## 1단계 확장 칸 (`GET /api/dashboard/today`, 2026-12-09)

기존 칸을 깨지 않고 아래 쿼리와 칸을 더했다.

- **전체 저장소 조회(`scope=all`)**: `project` 없이 `?scope=all`로 요청하면 모든 저장소(업무·카드에 묶이지 않은 `--chat` 결정 포함)를 집계한다. `scope=all`과 `project`를 함께 주면 400이다. `scope.mode`는 `"all"` 또는 `"projects"`다.
- **`repos[]`**: 범위 안 저장소별 요약(`{repo, decisions, merges, alerts, stuck, open, paused}`, 최대 64개). 긴급도(`decisions + alerts + stuck`) 내림차순 → `open` 내림차순 → `repo` 오름차순이며 `repo: null`(채팅 결정 등)은 맨 뒤다.
- **`system`**: `{autopilot: {on, level, since, until}, secretary: {alive, session}, watch: {state, label}}`. `project` 0개 빈 응답에서는 `null`이다. `watch.state`는 `ok`·`stale`·`absent`·`starting`·`error`·`unknown`이며, 정상 주기(`ok` → `ok`)가 이어지는 동안 본문과 `ETag`가 바뀌지 않는다.
- **`mine.merges.count`**: 범위 안 `merge === true`인 열린 결정 수(결정 읽기 실패 시 `null`, `project` 0개는 `0`).
- **`mine.decisions.items[]` 추가 칸**: `revision`, `repo`, `chat`, `options`(최대 8개), `recommendation`, `reason`(220자), `hasBody`, `proceeded`, `mergeInfo`(`merge: true`일 때 `{prs, head, reviewSha, review, match, matchLabel, ci, ciAt}`, 아니면 `null`).
  - **`mergeInfo.reviewSha`**: 업무에서 가장 최근에 통과한 검수가 본 커밋이다(통과한 검수가 없거나 그 검수에 커밋 기록이 없으면 `null`). PR head와 맞춰 고른 값이 아니다. 한 업무에 PR이 여럿이면 다른 PR의 커밋일 수 있다: A, B 순서로 통과한 뒤 A의 머지 요청을 보면 `reviewSha`는 B인데 `match`는 A 기준으로 `same`이다. PR head가 검수됐는지는 `match`로만 본다.
  - **`mergeInfo.match`**: 결정 글에 적힌 PR head와 업무의 검수 커밋을 맞춰 본 결과다. `review: "pass"`는 통과한 검수가 있다는 뜻일 뿐이므로 이 칸을 함께 본다.

    | 값 | 뜻 |
    | --- | --- |
    | `same` | PR head와 같은 커밋을 본 검수자들의 최신 판정이 모두 통과다. `kadan review-dismiss`로 유효하게 기각한 `changes`만 남은 경우도 이 값이다(`kadan merge-check`의 `같음(기각 있음)`) |
    | `changes` | PR head와 같은 커밋을 본 검수자 중 최신 판정이 `changes`인 사람이 있다. 다른 검수자의 통과가 있어도 이 값이다. 기각 기록이 없거나 유효하지 않거나 읽지 못했을 때도 이 값이다 |
    | `different` | 통과한 검수가 PR head와 다른 커밋을 봤다 |
    | `ambiguous` | 결정 글의 짧은 head가 서로 다른 검수 커밋 둘 이상과 맞아 하나로 정할 수 없다 |
    | `changes-no-sha` | PR head를 통과한 검수가 있지만, 커밋을 적지 않은 `changes`가 남아 머지를 막고 있다. `matchLabel`에 화면 문구가 온다 |
    | `null` | 맞춰 보지 못했다(PR head·연결 업무·통과한 검수·검수 커밋 중 하나를 모름) |

    `changes`와 `ambiguous`는 2026-12-23에 더했다. 그전에는 두 경우 모두 `null`이었다. 칸 이름과 타입은 그대로이고, 위 코드 칸 약속대로
    받는 쪽은 모르는 값을 `null`과 같이 "그 밖"으로 다루면 된다(같은 커밋이 통과했다고 표시하는 것은 `same`일 때만).
    `changes-no-sha`는 2026-12-29에 더했다. 그전에는 이 경우도 `null`이라 PR head를 모르는 것과 구분되지 않았다.
  - **`mergeInfo.matchLabel`** (2026-12-29): `match`가 `changes-no-sha`일 때만 `"SHA 없는 changes가 막는 중"`이고, 그 밖에는 늘 `null`이다. 받은 문구를 그대로 보이면 된다.
- **`attention.alerts.items[]` / `attention.stuck.items[]`**: 각 최대 30개. 경보(`{id, kind, role, session, recipient, workKey, repo, summary, at}`)와 막힘(`{executionKey, workKey, repo, title, role, session, bucket, reason, since}`). `stuck.count === null`이면 `stuck.items`는 `[]`다.
- **`open.items[].repo`** 및 **`paused.items[]`**: 열린 업무마다 `repo` 추가, 보류 업무 목록(`{key, repo, title, owner, pausedAt, reason, round, stage}`, 최대 50개) 추가.

## 미룬 칸 — 지금 모양을 확정한다

| 칸 | 지금 | 나중 | 바뀌지 않는 것 |
| --- | --- | --- | --- |
| `notes[].link` = `recorded` | 진행 기록에 실행 키를 같이 적는 칸이 아직 없어 `matched`·`none`만 나온다 | 그 칸이 생기면 새로 적는 기록부터 `recorded`가 나온다. 옛 기록은 그대로 `matched`·`none`이다 | `notes[]`의 칸 이름·타입. `executionKey`·`round`는 처음부터 `값 \| null`이다 |

## 상시 조회 (60초)

목록 창구는 외부 화면이 60초마다 부른다(화면이 가려지면 멈추고, 다시 보일 때 한 번 읽는다).

- **같은 요청과 같은 자료면 성공 응답의 본문(`collectedAt` 제외)과 ETag가 같다.** 같은 요청이란 쿼리의 `project` 값·순서·중복까지 같은 것이다.
  자료에는 업무·카드·원장·결정 기록뿐 아니라 세션이 살아 있는지(막힌 것 수·실행 상태), 카드에 적힌 시각이 지났는지,
  KST 날짜도 들어간다. 이것들이 그대로면, 받은 `ETag`를 `If-None-Match`로 보낸 다음 조회는 304다(`fresh`를 붙이지 않았을 때).
- **요청이 다르면 그 요청 기준의 본문이다.** `scope.projects`는 요청마다 보낸 순서·중복 그대로 만든다. 같은 프로젝트들을
  다른 순서로 보내 `scope.projects`의 상태 순서가 달라지면 본문과 ETag도 달라진다.
- **데이터가 10배면?** 항목 수는 상한으로 묶인다(`items` 20·50·100개). 상한 안에서는 자료가 늘면 본문도 커진다. 60초 조회가 자료 크기에 따라 느려지지 않게 하는 것은
  창구를 만드는 PR의 합격 기준이고, 그때 잰 값을 [대시보드 읽기 비용](dashboard-read-cost.md)에 적는다.

## 관련 문서

- [실행 모델 설정](runner-settings.md) — 같은 서버의 프리셋 읽기 창구(조건부 조회의 선례)
- [대시보드 조회 범위와 재계산](dashboard-read-cost.md) — 증분 읽기와 재사용 기준
- [업무 카드와 실행](business-work.md) — 업무·실행·라운드·진행 기록
