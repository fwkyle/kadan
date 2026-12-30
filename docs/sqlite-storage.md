# SQLite 저장 운영 안내

## Why

같은 카드에 여러 프로세스가 쓰거나 명령이 중간에 종료되어도 카드의 현재 상태와 변경 이력이 함께 보존되도록 한다.

## 현재 적용 경계

2026-09-07 실제 기본 데이터 폴더 `~/.kadan`를 SQLite로 전환했다. 현재 원본은 `kadan.sqlite`의 `events` 하나다. 옛 JSONL 백엔드는 제거했다(마지막 지원 태그 `jsonl-last`). 전환 시점의 동결 JSONL 파일은 코드가 더 읽지 않으며, 머지·재시작 뒤 그 기계의 휴지통 규칙에 따라 옮기고 삭제는 사람이 한다(아래 '동결 JSONL 파일').

- 기본 선택: 새 홈은 SQLite로 자동 시작한다. storage.json·kadan.sqlite(-wal/-shm)와 옛 흔적이 모두 없는 홈에서 `kadan init`·`kadan up` 또는 첫 쓰기가 일어나면 `ensureStorage`가 DB와 storage.json을 만든다. 읽기는 홈을 만들지 않는다(빈 홈 읽기는 빈 결과). storage.json이 이미 있으면(backend가 무엇이든) 건드리지 않는다.
- 옛 흔적이 있으면 멈춘다: storage.json이 없는데 `ledger.jsonl`·`cards/*/*/events.jsonl`·`card.md` 등 옛 JSONL 파일이 있는 홈에 쓰면 오류로 멈춘다. DB 파일만 있고 storage.json이 없는 홈은 아래 판정을 따른다.
- **옛 JSONL 홈 변환**: 옛 JSONL 홈 변환은 태그 `jsonl-last`를 체크아웃해 그 버전의 `kadan storage import`로 한다. 이 버전에는 `import`·`export`·`activate`·`inspect`가 없고 `kadan storage`는 `verify`·`pause`·`resume`만 안다(`kadan doctor`의 변환 안내가 이 문장을 가리킨다).
- 초기화는 SQLite 자체 잠금으로 한다. 폴더 잠금·주인 기록·회수·`.trash` 이동은 없다. `ensureStorage`는 `kadan.sqlite`를 열거나 만들고 `BEGIN IMMEDIATE` 안에서 스키마(모든 문장이 `IF NOT EXISTS`)와 `application_id`·`user_version`을 설정해 커밋한 **뒤에** `storage.json`을 임시 파일+rename으로 쓴다. 동시에 들어온 첫 쓰기는 SQLite 잠금에서 줄을 서고, 뒤에 온 쪽은 이미 카단 표식이 있어 아무것도 하지 않는다. 프로세스가 죽으면 OS가 파일 잠금을 풀고 트랜잭션은 롤백되므로 남는 잠금이 없고, 중간에 죽은 홈은 다음 쓰기가 마저 만든다. 코드는 어떤 경우에도 `kadan.sqlite*`를 옮기거나 지우지 않는다.
- 표시 파일이 없는데 DB가 있을 때: `application_id`와 `user_version`(1)을 읽기 전용으로 확인한다. 둘 다 카단 값이면 읽기(`storageMode`)는 기다리지 않고 `sqlite`를 돌려주고(파일을 쓰지 않는다) 쓰기는 표시 파일을 마저 쓴다. 표식도 테이블도 없는 빈 DB(0바이트 포함)는 초기화 전으로 본다. 다른 `application_id`, 표식은 같지만 `user_version`이 다른 DB, 표식 없이 테이블이 있는 DB, 깨진 파일, 링크, 본 파일 없는 `-wal`/`-shm`은 'SQLite 파일은 있으나 저장소 선택 기록 없음' 오류이고 아무것도 바꾸지 않는다. 잠긴 규칙의 '자동 JSONL 우회 금지'는 JSONL로 몰래 내려가지 않는다는 뜻이다. 카단 표식이 찍힌 DB를 sqlite로 마저 여는 것은 우회가 아니다.
- SQLite 선택: storage.json `{ "version": 1, "backend": "sqlite" }`. DB 누락·다른 버전·손상은 오류. 자동 JSONL 폴백 없음.
- Node 24 이상/내장 node:sqlite 사용. 이번 검증은 Node24.20.0·SQLite3.53.4.

## 구조

- `events`: 스트림별 순번·원문 payload·수입 출처/원시 행. UPDATE/DELETE 금지.
- `heads`: 스트림의 마지막 순번·현재 상태 payload. 같은 트랜잭션 안에서 사건과 함께 갱신하며 events를 외래키로 참조한다.
- `imports`: 옛 JSONL 수입 때 기록한 원본의 해시·바이트·행 수. UPDATE/DELETE 금지. 새 홈에서는 빈 표다. 스키마(`events.source/source_line/raw` 열 포함)는 append-only라 바꾸지 않는다.
- 스트림 이름(`ledger.jsonl`, `cards/<저장소>/<ID>/events.jsonl`, `tasks|mail|system/events.jsonl` 등)은 DB 안의 영역 이름이며 파일이 아니다. 접미사가 `.jsonl`이어도 이름을 바꾸지 않는다.
- 작업 영역의 업무·카드 상태 이력은 기존 works/cards 스트림을 유지하고, 계획·발령·완료 사건은 `tasks/events.jsonl`, 우편 사건은 `mail/events.jsonl`, 세션·감시 사건은 `system/events.jsonl`로 나눈다. 모두 같은 DB의 events/heads를 사용한다. 사용자 결정·brief 스트림도 유지한다. 도메인 상태 계약은 기존 WorkStore/CardStore/DecisionStore가 담당한다.

계획에 열거한 카드/결정별 개별 테이블 대신 동일한 append-only 저장을 공통 events/heads로 구현했다. 기존 JSON payload·revision·CLI 출력 호환을 유지하고 스키마 중복을 줄인다. 현재 상태와 사건의 원자적 저장은 유지한다. 독립 실행 차수·새 상태·선행 관계를 추가하지 않았다.

기존 `ledger.jsonl` 이력은 불변으로 보존하며 통합 `readLedger`는 호환 조회다. 신규 사건은 전체 저장 순번으로 이어 읽고 과거 task send는 읽기용으로만 분류한다. 분리 저장·질문·완료 결과 통지의 정확한 의미는 [작업·우편 원장 계약](mail-task-ledgers.md)을 따른다.

카드 Markdown, 우편 본문, 보고서, 인계 JSON, 계층 설정은 파일로 유지한다. 새 실행의 `cards/<저장소>/<실행ID>/result.md`와 `evidence/`도 파일이며, 백업·이전 때 DB와 `cards/` 전체를 함께 보존한다. DB가 이 파일들의 변경까지 원자적으로 확정하는 것은 아니다. 신규 카드 생성 중 중단되면 본문만 남을 수 있으며 자동 삭제하지 않는다. 재생성 전에 원인 확인이 필요하다.

## 부분 색인 2개

우편을 저장할 때마다 쓰기 잠금을 쥔 채 우편 전체를, `status`와 프로필 슈퍼의 `decision cancel`은 시스템 영역 전체를 훑었다. 2026-12-23부터 원본 `events`에 찾는 길 두 개를 더했다. `events` 행·`user_version=1`·`application_id`·트리거는 바꾸지 않는다.

| 색인 | 담는 줄 | 쓰는 곳 |
| --- | --- | --- |
| `idx_events_send_mail_id` | 과거 원문·우편 영역의 `send`를 우편 ID로 | 우편 저장의 ID 중복 확인, 잠금 안 새 줄의 과거 ID 중복 확인 |
| `idx_events_system_kind` | 과거 원문·시스템 영역을 영역·종류·순번으로 | `status`·복원 조회·슈퍼 프로필(`readRecoveryLedger`), `up --auto`의 세션 수명(`readSessionLatestLifecycle`), `autopilot note`와 `merge-gate`의 마지막 Autopilot 기록(`readLastAutopilotEvent`), 감시 보고의 호출 기록 한 건(`readWatchRequest`), 완료 저장의 인계 조회 |

- **만드는 때:** 새 홈은 처음 만들 때 함께, 기존 홈은 새 코드의 **첫 쓰기 명령**이 만든다. 그 명령은 색인을 만드는 동안 쓰기 잠금을 쥐고(790MiB 사본 0.63~0.78초), 다른 쓰기는 `busy_timeout` 안에서 기다린다. 동시에 몰려도 한 번만 만든다. 이미 있으면 이름만 확인하고 지나간다.
- **읽기 전용 명령은 색인을 만들지 않는다.** 색인이 없어도 정상 DB의 결과는 같고 느릴 뿐이다(같은 사본에서 시작 기록 조회 0.6초, 시작·종료·창 조회 1.3초. 색인이 있으면 둘 다 0.05초 안팎). 색인을 모르는 옛 코드가 읽고 써도 SQLite가 색인을 함께 맞춘다.
- SQLite는 조회 조건의 글자가 색인의 조건과 같을 때만 부분 색인을 쓴다. 새 조회는 `src/storage.mjs`의 `SEND_MAIL_ROWS`·`SYSTEM_ROWS`를 그대로 넣고 `tests/cli-indexes-pr2.test.mjs`처럼 실행 계획을 확인한다.
- **깨진 JSON 행이 이미 있는 DB**(정상 저장은 `CHECK(json_valid)`가 막으므로 DB를 직접 고친 경우뿐이다)에서는 아래처럼 멈춘다. [복구](#복구)를 따른다.
  - **쓰기:** 두 색인이 담는 세 영역, 곧 과거 원문(`ledger.jsonl`)·우편(`mail/events.jsonl`)·시스템(`system/events.jsonl`)에 깨진 행이 있으면 색인을 만들 수 없어 쓰기가 `malformed JSON`으로 멈춘다(아무것도 남지 않는다). 작업·카드 같은 다른 영역의 깨진 행은 색인 생성을 막지 않는다.
  - **읽기(색인이 없는 동안):** 과거 원문·시스템 영역에 깨진 행이 있으면 찾는 종류가 아닌 줄(`watch-cycle` 등)이라도 `readRecoveryLedger`가 `malformed JSON`으로 멈춘다. `readSessionLatestLifecycle`은 그 행이 마지막 시작 기록 뒤에 있으면 `null`을 돌려 전체 검증으로 넘긴다. 예전에는 줄 앞머리만 보고 건너뛰었다. 손상을 숨기지 않으려고 일부러 좁힌 동작이다. `readWatchRequest`는 시스템 영역만 최신부터 보므로, 그 영역의 깨진 행이 찾는 호출 기록보다 뒤에 있거나 찾는 번호가 아예 없으면 `malformed JSON`으로 멈춘다.
- 우편 ID는 저장된 JSON과 같은 방법으로 풀어 비교하므로 짝 없는 서로게이트(`\uD800` 등)도 정확히 구분한다. 남는 한계는 한 줄에 `mailId` 칸이 두 번 적힌 JSON을 DB에 직접 넣은 경우다. `JSON.stringify`로는 만들 수 없는 모양이며, SQLite는 첫 값을, JS는 마지막 값을 본다(아래 좁은 읽기 공통의 한계와 같다. `TODO:KDN-TODO-807`).

### 재시작 순서(색인을 만들거나 지운 뒤 모두)

색인을 만들거나 지우면 원본의 `PRAGMA schema_version`이 바뀐다. 조회 캐시(`ledger-view-v3`)는 이 값이 달라지면 보호 장치를 믿지 않고, 처음 여는 새 프로세스가 **캐시 쓰기 잠금을 쥔 채 전체를 한 번 대조**한다(790MiB 사본 1.6~2.6초, 그다음 프로세스는 0.5~1.0초). 여러 곳을 함께 재시작하면 이 잠금 뒤에 줄을 선다.

1. 부하가 낮을 때 한다. 새 코드의 쓰기 명령이 한 번 돌아 색인이 생겼는지 확인한다.

   ```sh
   sqlite3 -readonly "${KADAN_HOME:-$HOME/.kadan}/kadan.sqlite" "SELECT name FROM sqlite_master WHERE name LIKE 'idx_events_%'"
   ```

2. 조회 캐시를 쓰는 프로세스를 **하나만**(예: 대시보드) 재시작하고 첫 화면이 뜨는지 확인한다.
3. 그다음 나머지(감시기)를 재시작한다.

### 되돌리기

**코드를 먼저 되돌린다.** 새 코드가 하나라도 살아 있으면 그 프로세스의 다음 쓰기가 색인을 다시 만든다.

1. 옛 코드로 되돌리고, 감시기·대시보드·디코 다리(`kadan discord watch --to-mail`) 등 **새 코드로 떠 있는 상주 쓰기 프로세스를 모두** 위 순서대로 한 곳씩 재시작한다. 하나라도 빠지면 2번에서 지운 색인을 그 프로세스의 다음 쓰기가 다시 만든다. 옛 코드는 색인이 있어도 정상으로 돌므로 여기서 멈춰도 된다.
2. 색인까지 없애려면 부하가 낮을 때 지운다. 사건은 지워지지 않고, 늘었던 공간은 DB 안의 빈 자리로 남는다.

   ```sh
   sqlite3 "${KADAN_HOME:-$HOME/.kadan}/kadan.sqlite" "PRAGMA busy_timeout=15000; DROP INDEX IF EXISTS idx_events_send_mail_id; DROP INDEX IF EXISTS idx_events_system_kind;"
   ```

3. `schema_version`이 또 바뀌었으므로 위 순서대로 한 곳씩 다시 재시작하고, `kadan storage verify`로 확인한다.

## 우편 명령이 읽는 곳

`kadan inbox`(목록)와 `inbox ack`·`cancel`·`resolve`는 감시기·대시보드가 만들어 둔 디스크 우편 보기(`ledger-view-v3`)를 읽기 전용으로 본다. 보기를 만들거나 고치지 않으므로 조회 캐시 쓰기 잠금을 잡지도 기다리지도 않는다.

다음 가운데 하나라도 해당하면 예전처럼 원장을 직접 읽는다. 결과는 같고 느릴 뿐이다.

- 보기가 없거나 열 수 없다. 판·세대·우편 수·원장 파일이 다르다.
- 원장의 `schema_version`이나 보호 트리거, 끝 줄, 행 번호 합이 보기와 다르다.
- 보기 뒤에 우편 상태에 닿는 줄(우편·읽음·인계·시작·종료·모르는 종류 등)이 붙었다. `ack`처럼 우편 하나만 보는 명령은 그 우편과 담당에 닿는 줄만 본다.

`inbox read`와 `mail`(전송)은 역할 지침 때문에 전송 길의 좁은 읽기를 한 번 한다. 이 두 명령은 원장이 길수록 느려진다.

## 비교 모드 예약과 보고 조회

`system/events.jsonl`의 `compare-pick`은 세션 생성 전의 선택 예약이다.
`pickId`, `epoch`(compare.enabledAt), `settingsRevision`, `preset`, `role`,
작업자·검수자 선택값을 남긴다. 성공한 start와 카드 발령 send는 같은 pickId를 보존한다.
예약 수는 실제 시작 수와 다를 수 있으며 보고서에서 둘을 나눠 표시한다.

예약 집계는 설정에 저장한 회차 시작 `rowid` 뒤만, 보고서는 최초 비교 시작 `rowid` 뒤만 읽는다.
관련 업무·카드는 `heads`의 stream 키로 읽고 전체 카드 상태 목록은 만들지 않는다.
기존 스키마·사건을 수정하지 않는다. [비교 모드](runner-settings.md#비교-모드) 참조.

## 검증

```sh
node src/cli.mjs storage verify
```

`verify`는 DB 무결성·외래키·사건 순번·heads 일치·`imports`가 가리키는 수입 행(행 수, `raw`가 `payload`와 같은 값인지)·카드 revision·결정 참조·brief를 검증한다. 동결 JSONL 원본 파일은 열지 않으므로 파일을 휴지통으로 옮겨도 통과한다. 사람이 가끔 치는 한 번짜리 명령이라 `events` 전체를 읽는다.

## 복구

SQLite 파일 하나가 원본이다. 복사본은 쓰기를 멈춘 뒤 만든다.

```sh
KADAN_HOME=/SQLite자료 node src/cli.mjs storage pause
# 진행 중 작성 명령과 기반 프로세스 종료를 확인한다.
sqlite3 /SQLite자료/kadan.sqlite "VACUUM INTO '/새경로/kadan.sqlite'"   # 또는 kadan.sqlite와 -wal 파일을 함께 복사
KADAN_HOME=/SQLite자료 node src/cli.mjs storage resume
```

`storage.json`도 같이 복사한 폴더에 `KADAN_HOME`을 맞추고 `storage verify`로 확인한다. DB 밖에 있는 파일(카드 본문 `cards/<저장소>/<ID>/card.md`, 새 실행의 `result.md`·`evidence/`, 우편 본문, 보고서, 인계 JSON, 계층 설정)은 DB 복사에 들어가지 않는다. 백업·이전 때 DB와 `cards/` 등 이 파일들을 함께 보존한다. `pause`는 쓰기 차단 표식만 만든다. 진행 중 명령과 옛 프로세스의 종료를 증명하지 않는다.

## 동결 JSONL 파일

2026-09-07 전환 때 `imports` 표에 기록한 옛 JSONL 원본(운영 홈 기준 260개: `ledger.jsonl`, `decisions/events.jsonl`, `cards/<저장소>/<ID>/events.jsonl`·`briefs.jsonl`)과 `storage-import.json`은 현재 코드가 읽지 않는다. 이동 방법은 다음과 같다.

- 옮기는 것은 `imports` 표에 적힌 파일뿐이다. 같은 폴더의 현행 `card.md`·`result.md`·`evidence/`는 건드리지 않는다.
- 그 기계의 휴지통 규칙이 정한 자리 아래에 **원래 상대경로를 유지**해 옮긴다(예: `<휴지통>/jsonl-frozen-<날짜>/cards/<저장소>/<ID>/events.jsonl`). 파일은 하나씩 절대경로로 옮기고, 이동 전 `shasum -a 256`으로 `imports.sha256`과 같은지 대조한 해시 목록을 그 폴더에 함께 남긴다.
- 복원은 같은 상대경로로 되돌리면 된다. 삭제는 사람이 한다.
- 이 버전의 `verify`는 이 파일이 없어도 통과한다. 태그 `jsonl-last` 같은 옛 버전의 `inspect`·`export`·`verify`는 이 파일을 읽으므로, 옛 버전을 쓸 때는 파일을 제자리로 복원해야 한다.

## 쓰기와 통지

SQLite는 짧은 BEGIN IMMEDIATE 트랜잭션, WAL, FULL, foreign_keys, 15초 busy_timeout(기본값, `src/storage.mjs`의 `BUSY_MS`)을 사용한다. 환경변수 `KADAN_BUSY_TIMEOUT_MS`(밀리초)로 덮어쓸 수 있고, Stop 훅은 훅 제한시간 안에 끝나도록 이 값을 800ms로 줄여 읽기 연결을 연다. 요청이 겹치면 카드/결정 revision 검사를 트랜잭션 안에서 수행한다. AI/외부 명령은 DB 잠금 안에서 실행하지 않는다. 잠금 시간 초과는 실패로 반환한다.

카드 기록·우편 저장·읽음·답 대기 취소와 닫기·차례 반환·결정 취소는 원장 전체를 읽는 계산을 쓰기 잠금 **밖에서** 먼저 한다(`prepareOutsideLock`). 잠금 안에서는 그 뒤 `events`에 붙은 줄만 보고(`src/ledger-delta.mjs`), 무관함이 확실하면 미리 한 계산을 쓴다. 확정 인계·같은 카드·업무·우편·결정의 새 줄처럼 결과를 바꾸는 줄이 있거나, 모르는 종류·깨진 줄·DB 교체처럼 판정할 수 없거나, 새 줄이 1,000개(`src/storage.mjs`의 `DELTA_MAX`)를 넘으면 잠금 안에서 전체를 다시 계산한다. 이 계산이 읽는 사건 종류를 늘리면 `ledger-delta.mjs`의 목록(`UNREAD_KINDS`·각 호출의 `ignore`)도 함께 고친다.

무관하다고 본 새 줄은 모양·저장 순번·발령 짝과, 새 우편의 ID가 과거 우편과 겹치지 않는지까지 확인한다. 정상 저장은 `appendLedger`가 겹친 ID를 거절하므로 여기서 걸리는 것은 DB에 직접 넣은 손상이고, 걸리면 전체를 다시 읽어 거절한다. 우편 하나마다 [우편 ID 색인](#부분-색인-2개)을 한 번 찾고, 새 줄에 우편이 없으면 찾지 않는다(`TODO:KDN-TODO-787` 해결, 2026-12-23).

감시 보고 저장(`kadan watch-report`)과 업무의 완료·취소·다시 열기·우편 연결은 다른 방법을 쓴다(`src/read-ahead.mjs`). 잠금 **밖에서** 원장·카드·업무를 읽어 두기만 하고, 잠금 안에서 같은 읽개로 그 뒤에 붙은 줄을 이어 읽은 다음 판정 전체를 최신 값으로 한다. 원장은 붙은 줄만 읽고, 카드·업무는 현재값(`heads`)을 한 줄씩 훑어 달라진 것만 다시 읽는다. 현재값과 이력 끝줄이 어긋난 카드가 있으면 완료·취소와 감시 보고를, 어긋난 업무가 있으면 감시 보고를 `이력 손상`으로 거절한다(전에는 감시 보고의 카드만 이렇게 봤다). 미리 한 계산을 쓰지 않으므로 무관한 줄을 고르는 목록이 없다. 읽어 둔 것과 저장된 것이 어긋나면(파일 교체·끝 순번 감소·같은 순번에 다른 내용) 잠금 안에서 처음부터 다시 읽는다.

`kadan work list`와 `kadan work create`(열린 업무 수), `kadan work link`(다른 업무에 이미 연결된 실행인지)는 업무의 현재값(`heads`)으로 먼저 거르고 고른 업무의 이력만 검증해 읽는다. 모든 업무에서 현재값과 이력 마지막 줄의 순번·내용이 같은지는 본다. 확인하지 않는 것은 걸러진 업무의 이력 중간 손상 하나이고, 그 업무를 `kadan work show`로 열면 드러난다.

단발 `work list`·`work show`의 후속 상태는 그 업무의 실행에 연결된 원장 줄과 인계만 돌려받는다(`src/operations-flow-ledger.mjs`). 연결을 검사하려고 업무와 무관한 자동 완료 우편(`systemGenerated: "task-completion"`)과 `null` 글자가 든 발령 짝(작업 `send`·`dispatch`)의 본문도 읽지만, 돌려주지는 않는다. 손상 검사는 전체 읽기와 같아서, 무관한 줄이라도 순번·종류·우편 ID·발령 짝·완료 우편 연결이 깨졌으면 모름이 된다. 남는 차이는 좁은 읽기 공통의 한 가지, 한 줄에 같은 칸이 두 번 적힌 JSON이다(`src/ledger.mjs`). 대시보드는 이 읽기를 쓰지 않는다.

`kadan merge-check`·`merge-gate`와 `work show`의 최근 통과 검수(`latestPassReviewSha`)도 그 업무에 연결된 것만 읽는다(`src/merge-check.mjs`). 판정 규칙은 전체를 읽던 때와 같다.

- **카드:** 업무의 실행에 연결된 카드만 이력째 읽고 `card.md`는 읽지 않는다. 연결된 카드의 이력이 깨졌으면 거절한다. 연결되지 않은 카드의 이력 손상에는 멈추지 않으며, 그것은 `kadan storage verify`나 그 카드를 여는 명령이 잡는다. 중앙에 없는 실행 키는 건너뛴다.
- **짧은 ID:** 모든 카드의 주소(`heads`의 스트림 이름)는 그대로 읽는다. 다른 저장소에 같은 짧은 ID가 있으면 짧은 ID만 적힌 기록은 예전처럼 모호한 것으로 남는다. 주소 모양은 카드를 읽을 때와 똑같이 확인해, 저장소와 카드ID 두 칸이 아니면 거절한다.
- **원장:** 손상 검사는 전체 읽기와 같고 거절 문구도 같다. 새 영역에서 판정에 넘기는 것은 연결된 `plan`·`send`·`done`과 인계, 그리고 작업·실행 주소가 문자열이 아닌 줄뿐이다(검사용 본문 읽기는 위 `work list`와 같다). 주소가 문자열이 아닌 줄은 업무와 무관해도 전체 읽기와 같은 주소 해석기(`src/task-identity.mjs`)를 거쳐 거절 여부까지 결과가 같다. 숫자 `42`처럼 해석기가 다루지 못하는 값은 거절되고, 해석기가 넘어가는 값은 전체 읽기에서도 넘어간다. 세션 시작·종료 기록은 기각 기록을 따질 때만 종류 색인으로 읽는다.
- **과거 원문의 깨진 줄:** 과거 원문에 `broken` 줄이 하나라도 있으면 멈춘다. 전체를 읽던 때는 같은 역할·작업의 앞선 `done`과 겹치는 깨진 `done`이면 접어서 지나갔다. 머지 판정에서는 멈추는 쪽이 안전해 그대로 둔다.
- **읽는 시점:** `merge-check`·`merge-gate`는 업무·카드 주소·연결된 카드·원장을 한 스냅샷에서 읽는다. 읽는 사이에 연결되거나 등록된 검수가 일부만 섞이지 않는다. `work show`도 업무, 후속 상태, 최근 통과 검수를 한 스냅샷에서 읽는다. 원장은 한 번만 훑어 뒤의 두 값에 함께 쓴다.
- **`merge-gate`:** 업무와 원장을 한 번만 읽는다. Autopilot이 켜졌는지는 저장소 정책을 적용하는 시점에 마지막 기록 한 건을 종류 색인으로 따로 읽어, 검수를 대조하는 사이에 끈 것도 반영한다. PR head가 소문자 40자리가 아니면 어차피 거절이라 원장을 훑지 않는다. 이 경우에는 무관한 원장 손상을 알리지 않으며, 거절한 관문 기록은 원장 전체 검증 없이 그대로 붙는다.

`kadan autopilot note`는 마지막 `autopilot` 기록 한 건(켬·끔·만료 모두)만 종류 색인으로 찾는다(`readLastAutopilotEvent`). 새 영역을 먼저 보고, 하나도 없을 때만 과거 원문을 본다.

- 원장 전체의 순번·발령 짝·완료 우편 연결은 확인하지 않는다. 다른 곳이 손상된 원장에서도 기록은 남고, 손상은 전체를 읽는 명령(`autopilot status`·`merge-gate` 등)과 `kadan storage verify`가 잡는다.
- 찾은 줄이 깨졌으면 그 앞의 켬 기록으로 넘어가지 않고 멈추며 아무것도 남기지 않는다.
- 색인이 없는 홈에서도 답은 같고 느릴 뿐이다. 그때 과거 원문·시스템 영역에 깨진 JSON 행이 있으면 다른 종류의 줄이라도 `malformed JSON`으로 멈출 수 있다([부분 색인 2개](#부분-색인-2개)).

`kadan send`·`mail`은 원장을 한 번 읽어 끝까지 쓰고, 안전 판정 직전마다 그 뒤에 붙은 줄을 확인해 관련된 줄이 있으면 전체를 다시 읽는다(`src/send-snapshot.mjs`).

결정에 답한 뒤 알릴 역할은 확정 인계 기록(종류 색인)과 카드 주소만 읽어 찾는다(`src/decisions.mjs`의 `answer`).

- 과거 원문에 `broken` 줄이 하나라도 있으면 그 역할에게 보내기 전에 멈춘다. 살아 있는 세션으로 바로 가는 `kadan send`는 그 줄을 보지 않기 때문이다. 전체를 읽던 때는 앞선 `done`과 겹치는 깨진 `done`이면 접어서 지나갔다(위 머지 판정과 같은 차이).
- `--reply-to`로 정한 역할의 편지는 이 확인과 상관없이 예전처럼 따로 시도한다.
- 새 영역의 손상은 여기서 확인하지 않는다. 이어서 실행하는 `kadan send`가 보내기 전에 거절하므로, 답은 저장되고 전달만 실패로 남는 것은 예전과 같다. 실패 글은 원인 대신 `통지 실패/불확실`로 남는다.
  - 카드에 걸린 결정은 인계 줄을 여기서 읽는다. 그 줄을 JSON으로 풀 수 없으면 `kadan send`를 부르기 전에 멈추고 실패 글에 원인이 남는다.
  - `kadan send`가 본문을 풀지 않는 감시 기록 여섯 종류(`src/ledger.mjs`의 `SEND_UNUSED_KINDS`)는 예외다. 그 줄 안에서 글자가 깨졌거나 같은 칸이 두 번 적힌 것은 지나가고, 답도 전해진다. 다만 그 줄이 시스템 영역의 맨 끝 줄이면 우편을 원장에 적다가 멈춰 전달이 실패로 남을 수 있다. 받는 세션이 살아 있으면 글은 이미 그 창에 들어갔을 수 있다.
- 카드 이력이나 `card.md`가 깨졌어도 답을 전한다(그 결정이 걸린 카드도 같다). 받을 역할은 인계 기록과 카드 주소로만 정해진다.

사용자 답변은 pending 저장→트랜잭션 밖 통지→sent/failed 저장이다. pending 상태에서 프로세스가 끊긴 뒤 같은 답변을 호출해도 자동 재전송하지 않는다. 일반 send의 실제 전달과 원장 저장 사이 중단 가능성은 기존과 같으며, SQLite가 외부 전송까지 정확히 한 번 보장하지 않는다.

## 분리 원장의 저장 경계

작업·우편·시스템 분리는 같은 SQLite 안에서 처리한다. 작업 발령의 우편 send와 작업 dispatch, 완료 사건과 자동 결과 우편은 같은 DB 트랜잭션으로 저장한다. 본문 파일은 DB 밖이므로 트랜잭션이 되돌아간 뒤 연결되지 않은 본문 파일이 남을 수 있다. 이를 자동 삭제하지 않는다.

다른 명령이 쓰는 중이면(원장·카드·업무) SQLite의 busy_timeout처럼 최대 15초(위 기본값) 기다렸다가 다시 얻는다(2026-10-08 — 즉시 포기하면 동시에 띄운 작업자 일부가 시작 기록 없이 세션만 남았다). 그 시간 안에 풀리지 않으면 기록은 보존하고 원인을 확인한다. `kadan start`는 시작 기록에 실패하면 방금 만든 세션을 닫는다.

구형 작성 프로세스와 신형 작성 프로세스의 혼용은 지원하지 않는다. 호환 조회는 과거 ledger 이력을 먼저, 신규 사건을 전체 저장 순번으로 이어 읽으므로 구형 프로세스가 과거 스트림에 계속 쓰면 실제 발생 순서를 보장할 수 없다. 코드를 바꾼 뒤에는 오래된 watch/wall/wait 프로세스를 정리하고 새 코드로 다시 시작한다.

## 감시기의 증분 읽기

감시기(`kadan watch`)는 원장을 주기마다 처음부터 읽지 않고, 프로세스 안에 들고 있는 상태에 커서 뒤 새 사건만 이어 붙인다(`src/ledger-incremental.mjs`). 상태는 디스크에 쓰지 않는다. 감시 보고 저장과 업무 마감의 미리 읽기(`src/read-ahead.mjs`)도 같은 판독기를 쓰되 상태를 자기 것으로 따로 들어, 일이 끝나면 프로세스에 남지 않는다(대시보드에서 업무를 마감해도 원장이 메모리에 남지 않는다).

- **커서**: 원장 세 영역(`tasks`·`mail`·`system`)의 `heads.seq`. 커서와 새 행 조회는 같은 읽기 스냅샷 안에서 하고, 새 행은 `seq>커서`를 한 번에 전부 읽는다(`send`+`dispatch`+완료 우편 묶음을 자르지 않으려고 LIMIT·나눠 읽기는 없다). 옛 `ledger.jsonl`은 한 번 읽고 이후에는 변하지 않았는지만 본다.
- **실패는 두 갈래**: (a) 새 묶음 검증 실패(순번 빈틈·`mailId` 중복·완료 우편 짝 깨짐·인계 충돌)는 증분 상태와 커서를 함께 버리고 전체 읽기와 같은 예외를 던진다. 다음 호출은 전체 다시 읽기다. (b) 어긋남 감지(끝 순번 감소·끝 행 지문 다름·DB 파일 식별값(inode·생성 시각) 변경·옛 원문 변경)는 로그 한 줄을 남기고 전체를 다시 읽는다. DB 파일 식별값은 파일이 새 파일로 교체되는 경우(이름 바꾸기·복원)를 잡는다. 같은 파일에 내용을 덮어쓴 경우는 식별값으로 못 잡고 끝 행 지문만 막는다.
- **전체 검증은 시작·복원·DB 교체 때만** 한다. 주기에서는 새 행만 검증하므로, 옛 행이 손상돼도 주기마다 잡던 일은 사라진다.
- 영역(기본·`tasks`·`mail`·`mailbox`·`system`)별 투영은 이 상태 위에서 영역마다 따로 이어 붙이며, 완료 사건의 첫 줄 거르개(`uniqueDone`)도 영역마다 따로 둔다. 확정 인계가 보이는 영역에서는 넘긴 역할의 그 실행 완료를 다시 첫 줄부터 센다(어느 완료를 푸는지는 [우편·작업 원장](mail-task-ledgers.md)). 결과는 전체 읽기와 같아야 하며 시험(`tests/ledger-incremental.test.mjs`)이 도메인 5종 sha256으로 확인한다.
