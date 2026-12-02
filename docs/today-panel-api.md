# 오늘 패널 읽기 창구 — 응답 모양 약속

## Why

카단 진행을 업무 단위로 한 화면에서 보려는 외부 화면(로티의 '오늘' 패널과 가운데 '카단' 탭)이, 카단이 내줄 값의 모양을
미리 알고 같은 모양의 가짜 자료(fixture)로 화면을 먼저 만들 수 있게 한다. 이 문서는 그 약속이다.

- 상태: **약속만 있고 창구는 아직 만들지 않았다.** 창구가 생기는 PR이 이 줄을 고친다. 그 전에 두 주소가 돌려주는 것은 이 약속이 아니다.
- 창구는 둘이다: 목록 하나(`/api/dashboard/today`)와 업무 하나의 라운드(`/api/dashboard/today-work`).
  패널의 펼침과 가운데 탭은 같은 두 창구를 쓴다. 화면마다 따로 계산하지 않으므로 숫자가 어긋나지 않는다.
- 둘 다 읽기 전용이다. 업무·카드·원장·설정을 바꾸지 않는다.

## 공통 약속

### 접근

[프리셋 읽기 창구](runner-settings.md)와 같은 대시보드 서버·같은 포트(`127.0.0.1`, 예시 `8790`)의 GET이다.

```sh
curl 'http://127.0.0.1:8790/api/dashboard/today?project=%2FUsers%2Fexample%2FDev%2Fapp'
curl 'http://127.0.0.1:8790/api/dashboard/today-work?work=app%2Fwork-login'
```

- GET만 받는다. 다른 사이트 출처(`Origin`·`Sec-Fetch-Site: cross-site`)의 브라우저 요청은 거절하므로,
  외부 앱은 웹 화면 안의 `fetch`가 아니라 앱 본체에서 부른다.
- 쿼리 값은 UTF-8을 퍼센트 인코딩한다(한글·공백·`/` 포함). 같은 키를 여러 번 쓰는 꼴(`project=a&project=b`)만 쓰고
  쉼표로 잇지 않는다.

### 조건부 조회 (ETag / 304)

- 200 응답은 `ETag: W/"<64자리 16진수>"`, `Cache-Control: private, no-cache`,
  `Content-Type: application/json; charset=utf-8`, `X-Content-Type-Options: nosniff`를 싣는다.
- 받은 `ETag`를 `If-None-Match`로 보내면, 맨 위 `collectedAt` 말고 달라진 것이 없을 때 본문 없는 304다(헤더는 200과 같다).
  `If-None-Match`는 `W/`를 뺀 값, 쉼표로 이은 여러 값, `*`도 받는다.
- `fresh`(값 없이 `?fresh`)를 붙이면 `If-None-Match`가 있어도 늘 200이다. 평소에는 쓰지 않는다.
- 304가 실제로 나오도록 본문에는 "지금"에 따라 변하는 값(진행 중 경과 시간, "몇 분 전" 글자)을 싣지 않는다.
  시각과 끝난 구간의 길이만 주고, 진행 중 경과는 받는 쪽이 시각으로 계산한다. 목록 순서는 아래 표의 규칙으로 고정이다.
  하루에 한 번 날짜가 바뀔 때는 `done`의 기준 시각이 달라져 200이 한 번 나온다.

### 오류

오류 본문은 JSON이 아니라 사람이 읽는 한 줄 글자다. 400·404와 읽기 실패 503은 `text/plain; charset=utf-8`·
`Cache-Control: no-store`로 오고, 403·405와 저장소가 없는 503은 형식 헤더 없이 온다(다른 대시보드 읽기 창구와 같다).
**분기는 상태 코드로만 한다.** 본문 글자는 바뀔 수 있다.

| 상태 | 언제 | 본문 예 |
| --- | --- | --- |
| 400 | 쿼리가 잘못됨: `project`가 비었거나 절대경로가 아님, 64개 초과, `work`가 없거나 둘 이상이거나 키 꼴이 아님 | `project는 절대경로여야 합니다` |
| 403 | 다른 사이트 출처의 브라우저 요청 | `다른 사이트에서 조회할 수 없습니다` |
| 404 | 라운드 창구에서 그 키의 업무가 없음 | `없는 업무: app/work-login` |
| 405 | GET이 아님(`Allow: GET`) | `조회만 지원합니다` |
| 503 | 업무·카드·원장을 읽지 못함, 또는 대시보드에 저장소가 없음 | `저장소 확인 불가: …` |

- 읽지 못했을 때 빈 목록이나 0을 주지 않는다(503). 받는 쪽은 직전 값을 그대로 두고 "못 읽음"을 보인다.
- 결정 기록만 못 읽은 경우는 200이고 그 수만 `null`이다(아래 `mine.decisions`).

### 값 규칙

- **`null`은 "모름"이다. 0이 아니다.** 수가 `null`이면 그 칸을 그리지 않거나 "모름"으로 보인다. 0으로 그리지 않는다.
- **시각**은 모두 UTC ISO 8601 글자(`2026-12-02T04:17:00.000Z`, 밀리초 포함)다. 날짜·시각 글자로 다듬어 주지 않는다.
- **길이**는 밀리초 정수(`durationMs`)다.
- **업무 키**는 `저장소/업무ID` 한 가지 꼴이다(`app/work-login`). `work:` 같은 머리말을 붙이지 않는다.
  두 마디 모두 글자·숫자·`_`·`-`만 쓰고 `/`는 정확히 하나다. **실행 키**도 `저장소/실행ID`다(`app/exec-1111aaaa-…`).
- **수와 목록은 따로다.** `count`는 전체 수이고 `items`는 표에 적은 상한까지만 싣는다. `items.length`로 수를 세지 않는다.
- **글자 칸**(`label`·`title`·`next`·`text`)은 표시용이다. 문구는 바뀔 수 있으므로 분기는 영문 코드 칸으로 한다.

### 모양을 바꾸는 규칙

- **칸 추가만 한다.** 이미 있는 칸의 이름·타입·뜻은 바꾸지 않고 지우지 않는다.
- 처음부터 `수 | null`로 약속한 칸이 `null`에서 수로 채워지는 것은 타입 변경이 아니다(아래 "미룬 칸").
- 코드 칸(`state`·`verdict`·`phase`·`link` 등)에는 새 값이 더해질 수 있다. 받는 쪽은 모르는 칸은 무시하고,
  모르는 코드 값은 "그 밖"으로 다룬다.
- 뜻을 깨야 하는 변경은 새 주소로 낸다.

## 1. 목록 창구 — `GET /api/dashboard/today`

### 쿼리

| 키 | 값 | 규칙 |
| --- | --- | --- |
| `project` | 열린 프로젝트 폴더의 절대경로 | 0번 이상 반복. 중복을 합치기 전 64개까지(넘으면 400). 빈 값·상대경로는 400 |
| `fresh` | 값 없음 | 304를 내지 않는다 |

### 프로젝트 거르기

업무·실행·결정·경보를 "보낸 프로젝트에 속한 것"으로 거른다.

- **맞추는 기준은 본 저장소 뿌리다.** 카단은 보낸 경로와 업무에 적힌 저장소 경로를 **양쪽 모두** 같은 함수로 바꾼다:
  실제 경로로 풀고(심볼릭 링크 해소) → git 저장소 안이면 그 저장소의 뿌리로 올라가고 → git worktree면
  공통 git 폴더(git common dir)가 있는 본 저장소의 뿌리로 맞춘다.
  그래서 본 저장소를 열든 그 worktree 하나를 열든 하위 폴더를 열든, 그 저장소와 모든 worktree에 등록된 업무가 함께 잡힌다.
- **같은 폴더면 철자가 달라도 같다.** 대소문자, 한글 자모 조합 방식(NFC/NFD), 끝의 `/`, 링크 경유 차이는 카단이 흡수한다.
  받는 쪽은 가진 경로를 그대로 보내면 된다.
- git 저장소가 아닌 폴더는 실제 경로 그 자체가 기준이다(앞머리 일치로 넓히지 않는다).
- **`project`가 0개면 전체가 아니라 빈 결과다**: 200이고 모든 `count`는 0, 모든 `items`는 `[]`, `mine.merges.count`만 `null`이다.
  열어 둔 프로젝트가 없는 화면에 다른 프로젝트의 업무가 새지 않게 한다.
- **모르는 경로·없는 경로는 오류가 아니다.** 그 경로는 아무것도 맞추지 않고 `scope.projects`에 상태만 남는다.
- **정규화 실패**(폴더가 지워짐·권한 없음): 보낸 쪽이 실패하면 그 경로는 `unresolved`로 아무것도 맞추지 않는다.
  업무 쪽이 실패하면(등록된 저장소 폴더가 사라짐) 저장된 경로 글자 그대로를 기준으로 삼는다. 어느 쪽도 요청 전체를 실패시키지 않는다.
- **응답에 경로를 되돌려 주지 않는다.** `scope.projects`는 보낸 순서의 상태만 싣는다.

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
| `mine.decisions.count` | 수 \| null | `1` | `0`, 결정 기록을 못 읽으면 `null` | 범위 안의 열린 결정 수. 대시보드 현황의 '내 결정 대기'와 같은 기준이며 **PR 주소가 든 머지 요청 결정도 포함한다** |
| `mine.decisions.items` | 배열(20개까지) | 아래 | `[]` | 오래된 것부터(`at` 오름차순, 같으면 `id` 순) |
| `…items[].id` | 글자 | `"d-0001"` | — | 결정 ID |
| `…items[].title` | 글자(120자까지) | `"로그인 문구 A/B"` | `""` | 질문 제목 또는 질문의 첫 줄 |
| `…items[].workKey` | 업무 키 \| null | `"app/work-login"` | `null` | 결정이 가리키는 업무. 실행 카드에만 걸린 결정이고 그 실행이 업무에 안 묶였으면 `null` |
| `…items[].requestedBy` | 글자 \| null | `"app-감독"` | `null` | 요청한 역할 |
| `…items[].at` | 시각 \| null | `"2026-12-02T03:50:00.000Z"` | `null` | 요청 시각 |
| `…items[].merge` | 참/거짓 | `false` | — | 사용자 앞 결정이고 글에 GitHub PR 주소가 있으면 `true` |
| `mine.turnWaits.count` | 수 \| null | `0` | `0` | 내 차례 대기: 열린 업무 중 차례 칸이 사용자이고 그 기록 뒤에 하위 실행이 움직이지 않은 것. **대기 시각(`--wait-until`)만 걸린 업무는 세지 않는다.** 감시 주기 기록이 아니라 조회 시점의 업무에서 바로 센다 |
| `mine.turnWaits.items` | 배열(20개까지) | `[{"workKey":"app/work-login","title":"로그인 개편","since":"…"}]` | `[]` | `since`(차례가 넘어온 시각) 오름차순, 같으면 키 순 |
| `mine.merges.count` | 수 \| null | `null` | **지금은 늘 `null`** | 머지 대기 수. "미룬 칸" 참고 |

`attention`:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `attention.alerts.count` | 수 \| null | `0` | `0` | 해소 전 감시 경보 수. 경보에는 저장소 칸이 없으므로, 범위 안의 끝나지 않은 업무·실행을 맡은 역할이 대상이거나 받는 사람인 경보만 센다 |
| `attention.stuck.count` | 수 \| null | `0` | `0` | 지금 막힌 것: 저장소가 범위 안인 끝나지 않은 실행 중 '막힘'·'오래된 미확정' 묶음의 수(업무에 안 묶인 실행 포함). 대시보드 현황과 같은 묶음 기준 |

`open` — 열린 업무:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `open.count` | 수 | `3` | `0` | 범위 안의 진행 중(`open`) 업무 수. 일시정지는 `paused`에만 센다 |
| `open.items` | 배열(100개까지) | 아래 | `[]` | `openedAt` 내림차순(최근에 연 것 먼저), 같으면 키 오름차순 |
| `…items[].key` | 업무 키 | `"app/work-login"` | — | 라운드 창구의 `work` 값으로 그대로 쓴다 |
| `…items[].title` | 글자 | `"로그인 개편"` | — | 업무 제목 |
| `…items[].state` | 코드 | `"running"` | — | 이 목록에서는 늘 `running` |
| `…items[].owner` | 글자 | `"app-감독"` | — | 지금 책임 감독(역할 인계 반영) |
| `…items[].openedAt` | 시각 \| null | `"2026-12-01T09:08:00.000Z"` | `null` | 마지막으로 열거나 다시 연 시각 |
| `…items[].round` | 수 \| null | `7` | `null` | 지금 라운드: 구현·수정·검수 실행이 있는 라운드 중 가장 큰 번호. 값이 있으면 라운드 창구 `rounds`에서 그런 단계가 있는 마지막 라운드의 `number`와 **늘 같다**(두 창구가 같은 계산을 쓴다). 구현·수정·검수 실행이 아직 없거나, 라운드 번호를 병렬 실행 번호표(100 이상)로 쓴 업무는 `null` |
| `…items[].stage` | 객체 \| null | `{"verdict":"pass","label":"최종 검수 통과"}` | `round`가 `null`이면 `null` | 지금 단계 한 줄. `round`를 정한 바로 그 라운드 묶음(업무에 연결된 실행)의 마지막 라운드로 판정한다. 판정 규칙과 문구는 대시보드 업무 줄의 'N라운드째 · …'와 같다 |
| `…items[].stage.verdict` | 코드 | `"pending"` | — | `pending` 진행·검수 대기 · `pass` 검수 통과 · `changes` 수정 필요 · `exception` 검수 중단 · `unconfirmed` 연결 확인 필요 |
| `…items[].stage.label` | 글자 | `"수정 진행 중"` | — | 표시용 문구(예: 구현 진행 중 · 수정 진행 중 · 검수 대기 · 검수 중 · 최종 검수 통과 · 수정 필요 · 연결 확인 필요) |
| `…items[].next` | 글자(220자까지) | `"검수 결과 확인"` | `"다음 행동 미기록"` | 다음 행동. 늘 글자다 |
| `…items[].note` | 객체 \| null | `{"text":"재검수 pass. CI 대기","at":"…","by":"app-감독"}` | `null` | '왜'(감독 기록). **`round`가 4 이상이고 진행 기록이 있을 때만** 값이 있다. 3라운드까지와 `round`가 `null`인 업무는 `null`. 기준은 카단이 적용하므로 받는 쪽은 `null`이 아니면 그린다 |
| `…items[].note.text` | 글자(220자까지) | `"재검수 pass. CI 대기"` | — | 가장 최근 진행 기록. 넘으면 219자 + `…` |
| `…items[].note.at` / `.by` | 시각 / 글자 | `"2026-12-02T04:15:00.000Z"` / `"app-감독"` | — | 그 기록을 적은 시각과 역할 |
| `…items[].roles` | 배열(16개까지) | `[{"role":"app-감독","session":"kadan-app-감독"}]` | `[]` | 이 업무의 세션 맞대기용 이름. 책임 감독이 맨 앞, 그 뒤는 이 업무의 실행을 맡은 역할을 최근에 연결한 실행부터(중복 없음) |
| `…items[].roles[].role` | 글자 | `"app-작업자"` | — | 역할 이름 |
| `…items[].roles[].session` | 글자 | `"kadan-app-작업자"` | — | 카단의 세션 이름 규칙으로 만든 세션 이름. **받는 쪽은 이 값으로 자기 세션과 맞댄다**(규칙을 다시 만들지 않는다). 세션이 살아 있는지는 확인하지 않는다 |

`done` — 끝난 업무:

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `done.timeZone` | 글자 | `"Asia/Seoul"` | 늘 있음 | 날짜를 자른 시간대. 대시보드 서버 기계의 시간대다 |
| `done.today.since` | 시각 | `"2026-12-01T15:00:00.000Z"` | 늘 있음 | 오늘이 시작한 시각(그 시간대의 자정) |
| `done.today.count` | 수 | `2` | `0` | `since` 이후에 최종 완료된 범위 안 업무 수 |
| `done.today.items` | 배열(50개까지) | `[{"key":"app/work-docs","title":"문서 정리","closedAt":"…"}]` | `[]` | `closedAt` 내림차순, 같으면 키 오름차순 |
| `done.previous.since` | 시각 | `"2026-11-30T15:00:00.000Z"` | 늘 있음 | 직전 날(달력으로 어제)이 시작한 시각. 끝은 `done.today.since`다 |
| `done.previous.count` / `.items` | 수 / 배열(50개까지) | `8` / 위와 같은 모양 | `0` / `[]` | 직전 날에 최종 완료된 업무 |

- **날짜는 카단이 자른다.** 받는 쪽은 `closedAt`으로 다시 자르지 않고 두 묶음을 그대로 쓴다. 대시보드 서버와 외부 화면은
  같은 기계(`127.0.0.1`)에 있으므로 서버 기계의 자정이 사용자의 자정이다.
- 세는 것은 지금 상태가 최종 완료(`done`)인 업무뿐이다. 취소한 업무와 다시 연 업무는 세지 않는다.
- 직전 날보다 앞의 끝난 업무는 이 창구에 없다.

### 예시

```json
{
  "collectedAt": "2026-12-02T04:17:00.000Z",
  "scope": {"projects": [{"status": "matched"}, {"status": "unresolved"}]},
  "mine": {
    "decisions": {"count": 1, "items": [
      {"id": "d-0001", "title": "로그인 문구 A/B", "workKey": "app/work-login",
       "requestedBy": "app-감독", "at": "2026-12-02T03:50:00.000Z", "merge": false}]},
    "turnWaits": {"count": 0, "items": []},
    "merges": {"count": null}
  },
  "attention": {"alerts": {"count": 0}, "stuck": {"count": 0}},
  "open": {"count": 2, "items": [
    {"key": "app/work-login", "title": "로그인 개편", "state": "running", "owner": "app-감독",
     "openedAt": "2026-12-01T09:08:00.000Z", "round": 4,
     "stage": {"verdict": "pass", "label": "최종 검수 통과"}, "next": "머지 요청 올리기",
     "note": {"text": "재검수 pass. CI 대기", "at": "2026-12-02T04:15:00.000Z", "by": "app-감독"},
     "roles": [{"role": "app-감독", "session": "kadan-app-감독"},
               {"role": "app-검수자", "session": "kadan-app-검수자"}]},
    {"key": "app/work-search", "title": "검색 속도", "state": "running", "owner": "app-감독",
     "openedAt": "2026-12-01T02:00:00.000Z", "round": null, "stage": null,
     "next": "다음 행동 미기록", "note": null,
     "roles": [{"role": "app-감독", "session": "kadan-app-감독"}]}]},
  "paused": {"count": 6},
  "done": {"timeZone": "Asia/Seoul",
    "today": {"since": "2026-12-01T15:00:00.000Z", "count": 1, "items": [
      {"key": "app/work-docs", "title": "문서 정리", "closedAt": "2026-12-02T02:34:00.000Z"}]},
    "previous": {"since": "2026-11-30T15:00:00.000Z", "count": 0, "items": []}}
}
```

## 2. 업무 라운드 창구 — `GET /api/dashboard/today-work`

누른 업무 하나만 따로 읽는다. 목록 응답에는 라운드 줄을 싣지 않는다.

### 쿼리

| 키 | 값 | 규칙 |
| --- | --- | --- |
| `work` | 업무 키(`저장소/업무ID`) | 정확히 한 번. 목록의 `open.items[].key`·`done.*.items[].key`를 그대로 퍼센트 인코딩해 넣는다(`/`는 `%2F`, 한글은 UTF-8). 인코딩하지 않은 `/`도 받는다. 없거나 둘 이상이거나 키 꼴이 아니면 400, 그 업무가 없으면 404 |
| `fresh` | 값 없음 | 304를 내지 않는다 |

프로젝트로 거르지 않는다. 진행 중·일시정지·끝난 업무 모두 조회할 수 있다.

### 응답 칸

| 칸 | 타입 | 예시 | 비었을 때 | 뜻 |
| --- | --- | --- | --- | --- |
| `collectedAt` | 시각 | `"2026-12-02T04:17:00.000Z"` | 늘 있음 | 응답을 만든 시각. ETag 계산에서 빠진다 |
| `work.key` / `.title` / `.owner` | 글자 | `"app/work-login"` | — | 목록과 같은 뜻 |
| `work.state` | 코드 | `"running"` | — | `running` 진행 중 · `hold` 일시정지 · `done` 완료 · `cancelled` 취소 |
| `work.openedAt` / `.closedAt` | 시각 \| null | `"2026-12-01T09:08:00.000Z"` / `null` | `null` | 마지막으로 연 시각 / 끝난 업무의 마감 시각(끝나지 않았으면 `null`) |
| `work.round` / `.stage` | 수 \| null / 객체 \| null | `4` | `null` | 목록과 같은 값. 끝난 업무는 둘 다 `null` |
| `work.executionCount` | 수 | `8` | `0` | 이 업무에 연결된 실행 수 |
| `work.roles` | 배열 | 목록과 같은 모양 | `[]` | 목록과 같은 뜻 |
| `showNotes` | 참/거짓 | `true` | — | '왜'를 보이는 기준(4라운드째부터)을 넘었는가: `rounds`에서 구현·수정·검수 단계가 있는 가장 큰 `number`가 4 이상이면 `true`. 업무 상태와 상관없이 판정하므로 끝난 업무(`work.round`가 `null`)도 7라운드까지 갔으면 `true`다. 라운드 번호를 병렬 번호표(100 이상)로 쓴 업무와 그런 단계가 없는 업무는 `false`. `false`면 `notes`가 있어도 그리지 않는다 |
| `rounds` | 배열 | 아래 | `[]` | 라운드 번호 오름차순. 업무에 연결된 실행을 그 실행의 라운드 번호로 묶은 것이다(모든 단계 종류 포함) |
| `rounds[].number` | 수 | `1` | — | 라운드 번호(연결할 때 적은 값 그대로) |
| `rounds[].steps` | 배열 | 아래 | — | 그 라운드의 실행. 한 단계에 여러 장이 있을 수 있으므로 늘 배열이다. `registeredAt` 오름차순, 같으면 키 순 |
| `…steps[].executionKey` | 실행 키 | `"app/exec-1111aaaa-…"` | — | 실행의 전체 키. 짧게 보일지는 받는 쪽이 정한다 |
| `…steps[].phase` | 코드 | `"review"` | — | `implementation` · `review` · `fix` · `release` · `research` · `other` |
| `…steps[].phaseLabel` | 글자 | `"검수"` | — | 구현 · 검수 · 수정 · 배포·연결 · 조사 · 기타 |
| `…steps[].role` | 글자 \| null | `"app-검수자"` | `null` | 맡은 역할. 발령 전이면 `null` |
| `…steps[].state` | 코드 | `"done"` | 카드를 못 찾으면 `"unknown"` | 실행 카드의 지금 상태: `draft` `ready` `archived` `assigned` `running` `waiting` `hold` `done` `cancelled` `superseded` `unconfirmed` `orphaned` `failed` `needs-check` `unknown` |
| `…steps[].result` | 코드 \| null | `"ok"` | `null` | 완료 표시의 결과: `ok` · `failed`. 아직 없거나 모르면 `null` |
| `…steps[].outcome` | 코드 \| null | `"pass"` | `null` | 등록한 결과 판정: `implemented` · `pass` · `changes` · `exception`. 미등록이면 `null` |
| `…steps[].registeredAt` | 시각 \| null | `"2026-12-01T11:27:00.000Z"` | `null` | 이 실행이 업무에 처음 연결된 시각 |
| `…steps[].endedAt` | 시각 \| null | `"2026-12-01T11:33:00.000Z"` | 끝나지 않았으면 `null` | 완료(또는 취소·대체로 닫힌) 시각 |
| `…steps[].durationMs` | 수 \| null | `360000` | 끝나지 않았거나 시각을 모르면 `null` | `endedAt − registeredAt`. 진행 중 경과는 받는 쪽이 `registeredAt`으로 계산한다 |
| `notes` | 배열(최근 100개까지) | 아래 | `[]` | 감독 기록(업무의 진행 기록이 바뀐 줄). `at` 오름차순 |
| `notesTotal` | 수 | `12` | `0` | 감독 기록 전체 수 |
| `notes[].at` / `.by` | 시각 / 글자 | `"2026-12-01T11:35:00.000Z"` / `"app-감독"` | — | 적은 시각과 역할 |
| `notes[].text` | 글자 | `"검수 changes(중요 1)"` | — | 진행 기록 원문 전체 |
| `notes[].link` | 코드 | `"matched"` | — | 단계에 어떻게 이었나: `recorded` 기록에 실행 키가 같이 적힘 · `matched` 글에 적힌 실행 ID로 카단이 맞춤 · `none` 잇지 못함 |
| `notes[].executionKey` | 실행 키 \| null | `"app/exec-2222bbbb-…"` | `link`가 `none`이면 `null` | 이어진 실행. `matched`는 글에서 처음 나오는 이 업무의 실행 ID다 |
| `notes[].round` | 수 \| null | `2` | `link`가 `none`이면 `null` | 이어진 실행의 라운드. `null`인 기록을 받는 쪽이 시각으로 추측해 붙이지 않는다 |

### 예시

```json
{
  "collectedAt": "2026-12-02T04:17:00.000Z",
  "work": {"key": "app/work-login", "title": "로그인 개편", "state": "running", "owner": "app-감독",
    "openedAt": "2026-12-01T09:08:00.000Z", "closedAt": null, "round": 4,
    "stage": {"verdict": "pending", "label": "수정 진행 중"}, "executionCount": 7,
    "roles": [{"role": "app-감독", "session": "kadan-app-감독"}]},
  "showNotes": true,
  "rounds": [
    {"number": 1, "steps": [
      {"executionKey": "app/exec-1111aaaa-0000-4000-8000-000000000001", "phase": "implementation",
       "phaseLabel": "구현", "role": "app-작업자", "state": "done", "result": "ok",
       "outcome": "implemented", "registeredAt": "2026-12-01T09:08:00.000Z",
       "endedAt": "2026-12-01T11:26:00.000Z", "durationMs": 8280000},
      {"executionKey": "app/exec-2222bbbb-0000-4000-8000-000000000002", "phase": "review",
       "phaseLabel": "검수", "role": "app-검수자", "state": "done", "result": "ok",
       "outcome": "changes", "registeredAt": "2026-12-01T11:27:00.000Z",
       "endedAt": "2026-12-01T11:33:00.000Z", "durationMs": 360000}]},
    {"number": 4, "steps": [
      {"executionKey": "app/exec-7777cccc-0000-4000-8000-000000000007", "phase": "fix",
       "phaseLabel": "수정", "role": "app-작업자", "state": "running", "result": null,
       "outcome": null, "registeredAt": "2026-12-02T04:10:00.000Z",
       "endedAt": null, "durationMs": null}]}
  ],
  "notes": [
    {"at": "2026-12-01T11:35:00.000Z", "by": "app-감독", "text": "검수 exec-2222bbbb changes(중요 1)",
     "link": "matched", "executionKey": "app/exec-2222bbbb-0000-4000-8000-000000000002", "round": 1},
    {"at": "2026-12-02T04:09:00.000Z", "by": "app-감독", "text": "범위를 줄여 다시 맡김",
     "link": "none", "executionKey": null, "round": null}
  ],
  "notesTotal": 2
}
```

(예시는 가운데 라운드를 줄였다. 실제 응답은 모든 라운드를 싣는다.)

## 미룬 칸 — 지금 모양을 확정한다

| 칸 | 지금 | 나중 | 바뀌지 않는 것 |
| --- | --- | --- | --- |
| `mine.merges.count` | 칸은 있고 값은 늘 `null`(모름). 받는 쪽은 이 칸을 그리지 않는다 | 사용자가 머지해야 할 PR 수(범위 안). GitHub 조회가 필요해 따로 붙인다 | 칸 이름·타입(`수 \| null`). `mine.decisions.count`의 뜻도 그대로다: 머지 요청이 결정으로 올라온 것은 지금도 나중에도 결정 수에 들어 있고 `items[].merge`로 가려낸다. 두 수는 겹칠 수 있으므로 더하지 않는다 |
| `notes[].link` = `recorded` | 진행 기록에 실행 키를 같이 적는 칸이 아직 없어 `matched`·`none`만 나온다 | 그 칸이 생기면 새로 적는 기록부터 `recorded`가 나온다. 옛 기록은 그대로 `matched`·`none`이다 | `notes[]`의 칸 이름·타입. `executionKey`·`round`는 처음부터 `값 \| null`이다 |

## 상시 경로 비용

목록 창구는 외부 화면이 60초마다 부른다(화면이 가려지면 멈추고, 다시 보일 때 한 번 읽는다). 계속 늘어나는 원장·업무를 다루는
상시 요청 경로이므로 구현은 아래 방향을 지킨다. 숫자는 구현 PR에서 재서 [대시보드 읽기 비용](dashboard-read-cost.md)에 적는다.

- **데이터가 10배면?** 바뀐 것이 없는 조회는 "마지막 사건 번호 확인 한 줄 + 메모리에 기억한 업무·카드 표를 한 번 거르기"만 한다.
  DB 줄 읽기는 새 사건 수에 비례하고, 거르기는 업무·카드 수에 비례한다(이력 줄 수에 비례하지 않는다).
  응답 크기는 위 상한(`items` 20·50·100개)으로 묶여 과거 기록이 늘어도 커지지 않는다.
- **화면 전체 수집을 타지 않는다.** 프리셋 창구처럼 대시보드의 공유 수집·미리 수집보다 앞에서 답한다.
- **원장 전체를 다시 읽지 않는다.** 업무·카드는 대시보드가 이미 쓰는 증분 판독기(바뀐 흐름만 다시 읽고 사실만 기억)를,
  원장은 증분 읽기를, 결정은 머리 줄 한 줄 대조를 쓴다. '오늘 끝남'은 업무마다 기억한 "마지막 닫은 시각" 사실로 고르고
  끝난 업무의 이력을 열지 않는다.
- **경로 정규화 결과를 기억한다.** 경로 글자 → 본 저장소 뿌리는 프로세스 안에 기억하고 일정 시간마다만 다시 확인한다.
- **요청마다 git 하위 프로세스를 띄우지 않는다.** worktree의 본 저장소는 `.git` 파일과 그 안의 `commondir`를 읽어 찾는다.
- 라운드 창구는 사람이 눌렀을 때만 오므로 그 업무 하나의 이력과 실행 카드만 읽는다.

## 관련 문서

- [실행 모델 설정](runner-settings.md) — 같은 서버의 프리셋 읽기 창구(조건부 조회·접근 규칙의 선례)
- [대시보드 조회 범위와 재계산](dashboard-read-cost.md) — 증분 읽기와 재사용 기준
- [업무 카드와 실행](business-work.md) — 업무·실행·라운드·진행 기록
