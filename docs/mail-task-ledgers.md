# 작업·우편 원장 계약

## Why

사용자가 작업의 진행·완료와 역할 사이의 질문·답장을 따로 확인하고, 누가 답해야 하는지 놓치지 않도록 원장을 작업·우편·시스템으로 나누고 기존 우편함을 모든 역할로 넓힌다.

## 원장 구분

전체 구조·수신자 ack·미확인 우편 감시·인계 정책은 [구조 기준](architecture.md)을 따른다. 이 문서는 구현된 저장·조회 계약을 설명한다.

| 영역 | 기록하는 것 | 저장 스트림 |
| --- | --- | --- |
| 작업 | 업무·실행 카드의 상태 이력, 계획·발령·완료 사건 | 기존 `works/.../events.jsonl`, `cards/.../events.jsonl` 및 `tasks/events.jsonl` |
| 우편 | 보낸 편지, 읽음 확인, 질문 취소, 답 대기 닫기 | `mail/events.jsonl` |
| 시스템 | 세션 시작·종료, 감시 등 운영 사건 | `system/events.jsonl` |

비교 모드의 `compare-pick`(회차·프리셋 선택 예약)과 Autopilot의 `autopilot-note`(대신 정한 것·보류·관문·머지·시작 기록)도 시스템 사건이다.
`kadan autopilot repo`가 저장소별 Autopilot 중 자동 머지 정책을 바꿀 때 남기는 `autopilot-repo-policy`(`repo`·`before`·`after`·`by`·`t`. `before`·`after`는 각각 `{deployBranch, nightMerge, requiredChecks, mergeGate}`이고 비어 있는 칸은 `null`이다. 역할 세션이 kyle 원문을 옮겨 썼으면 `quote`·`viaChat`도 있다)도 시스템 사건이다. 원장에 먼저 적고 정책 파일을 바꾸므로, 파일 바꾸기만 실패하면 같은 칸에 `applied: false`·`failure`(오류 코드)를 더한 사건이 바로 뒤에 한 줄 더 남는다. 이 줄은 바로 앞 변경이 적용되지 않았고 정책 파일은 `before` 그대로라는 뜻이다. 이 줄마저 못 남기면 원장에는 바뀐 것으로만 남고, 명령과 화면의 오류 안내가 그 사실을 알린다. `kadan autopilot source`는 없어졌다(2026-11-03, 고정 온톨로지 폴더로 대체). 켜짐 계산(`autopilot` 사건)과 섞지 않는다.
카드 발령 `send`는 당시 세션의 `settingsPreset`, `compareMode`, `pickId`, `runnerChoice`와
검수 대상 `reviewFor`를 보존한다. 보고서는 이 전달 사건으로 귀속을 읽고 현재 PID로 과거를 추정하지 않는다.

SQLite에서는 같은 `kadan.sqlite` 안의 스트림을 구분한다. 별도 DB를 세 개 만드는 것이 아니다. `tasks/events.jsonl` 같은 이름은 DB 안의 스트림 이름이며 파일이 아니다. 기존 `ledger.jsonl` 이력은 수정·이동·재정렬하지 않는다. 우편 본문은 기존 `mail/<지문>.txt`에 둔다.

`tasks/events.jsonl`은 작업 영역의 발령·완료 사건 원장이다. 기존 업무·카드의 상태 이력을 대체하지 않으며, 업무·실행과 별개인 새로운 작업 개념도 아니다. [업무 카드와 실행](business-work.md)의 완료 기준은 그대로다.

## 기록과 조회 계약

- `send --task`는 우편의 `send`와 작업의 `dispatch`를 같은 `mailId`·`dispatchId`로 연결한다. 일반 편지의 업무·실행 연결(`--work`, `--execution`)은 작업 발령이 아니다.
- `readTaskLedger(home)`는 계획·발령·완료 사건, `readSystemLedger(home)`는 시스템 사건을 반환한다. 과거 겸용 `send`는 작업 조회에서 `dispatch`로 읽으며 과거 원문은 바꾸지 않는다.
- `readMailLedger(home)`는 우편 사건에 더해 책임 계산용 확정 `handover/transferred`와 `done`을 원래 저장 순서로 반환한다(우편함 조회 `readMailboxLedger`도 같다). `completionMailId`가 없는 `done`도 넣는다. 다른 역할·다른 저장소의 완료까지 세어야 짧은 실행 ID가 어느 카드인지 전체 읽기와 똑같이 정해지기 때문이다. 완료 근거는 짧은 실행 ID와 정식 주소가 섞인 자동 결과 우편도 원본 발령에 대한 유효한 최종 답변인지 검증하는 데 사용한다. `done`은 작업 원장, 확정 인계는 시스템 원장에 각각 한 번만 저장하며 우편 원장에 사본을 저장하지 않는다.
- 같은 역할·같은 주소의 `done`은 조회마다 첫 줄만 남긴다. 확정 인계(`handover/transferred`)의 `taskIds`에 적힌 실행은 넘긴 역할의 완료 기억을 풀어, 그 역할이 다시 발령받아 낸 완료를 중복으로 접지 않는다. 같은 인계가 다시 저장돼도 한 번만 푼다. `r/x` 인계는 `r/x`와 저장소 없이 적은 `x`의 완료만 풀고 `s/x`는 그대로 둔다. 짧은 `x`로 적힌 인계는 그때까지 원장에 나온 `x`의 정식 주소가 둘 이상이면 풀지 않는다(카드 목록이 아니라 원장으로 가린다). 인계 줄이 없는 작업 조회(`readTaskLedger`)는 풀지 않는다.
- `readLedger(home)`는 기존 호출자를 위한 통합 호환 조회다. 작업 발령은 기존 `send` 형태로 한 번 노출하며 새 `dispatch`를 중복 노출하지 않는다. 원장별 건수를 더한 값은 호환 조회 건수와 다를 수 있다.
- `readSendLedger(home)`는 우편 전송 길(`send`·`mail`·`dispatch`) 전용 통합 조회다. `readLedger`와 똑같이 원장 전체를 읽고 검증하며(손상 감지가 같다), 결과에서 전송 길이 읽지 않는 감시 사건 여섯 종류(`watch-cycle`·`watch-ai-request`·`watch-ai-call`·`watch-ai-report`·`watch-scope`·`watch-ai-retired`)만 뺀다. 나머지 줄의 내용과 순서는 같다. 우편함 세대 판정이 읽는 `watch-mail-reminder`는 남긴다. 전송 길의 코드가 뺀 종류를 읽게 되면 목록(`SEND_UNUSED_KINDS`)에서 빼야 하고, `tests/send-ledger-narrow.test.mjs`가 소비 모듈을 지킨다.
- 우편함 명령(`inbox`·`mail`·`send`)은 위 조회를 통째로 읽지 않고 **같은 결과를 내는 좁은 읽기**를 쓴다(2026-11-27).
  `readMailboxLedgerNarrow(home)`는 `readMailboxLedger`와, `readSendLedgerNarrow(home)`는 `readSendLedger`와 같은 줄·같은 순서를 낸다.
  `readHandoverLedger(home)`는 `readLedger` 결과의 인계 줄만 낸다(차례 반환의 업무 책임자 계산용).
  세 영역의 모든 줄을 한 번씩 훑되 판정에 쓰는 줄만 본문을 JS로 풀고, 나머지는 SQL이 저장 순번·종류만 꺼낸다.
  고른 줄은 저장 순번(`_ledgerOrder`)으로 합치고, 과거 원문 영역은 통째로 읽는다. 시각으로 재정렬하지 않는다.
  - **무결성 경계:** 이 읽기의 결과로 읽음·취소·우편 저장·최종 답장·차례 반환이 원장에 줄을 붙이므로, 전체 읽기가 막는 손상은 좁은 읽기도 같은 문구로 막는다.
    본문을 풀지 않는 줄까지 포함해 모든 줄의 모양(종류·영역·순번·`broken`), 영역 안 순번 역전, 순번 빠짐, 순번 중복, send/dispatch 짝, 우편 ID 중복을 확인한다.
    우편함·전송 길 읽기는 완료 우편과 `done`의 연결(없는 우편·어긋난 칸·중복·`done` 없는 완료 우편, 답하는 발령이 인계·별칭 규칙으로
    다시 계산한 원발령과 같은지)도 확인한다. 원발령은 완료를 저장할 때와 같은 줄(`send`·`dispatch`·`done`·확정 인계)의 주소로만 다시 계산한다.
    계획·경보·알림 줄의 작업 주소는 세지 않는다(2026-12-23: 이를 세던 읽기가 저장이 받은 완료를 거절해 원장 전체가 막힐 수 있었다). 순번이 없는 과거 원문의 인계 줄이 빠진 경우가 여기서 잡힌다. 과거 원문 줄 자체의 손상은 우편함 조회가 막는다.
    본문을 풀지 않는 줄에서도 전체 읽기 검사가 어느 종류의 줄에서든 읽는 칸(저장 순번·`broken`·종류·우편 ID·작업 ID·실행 주소·자동 생성 표지)은
    SQL로 꺼내 같은 검사에 넣는다. 종류에 따라서만 읽는 칸은 그 종류의 줄(send·dispatch·done·handover)을 본문째 풀어서 본다.
    검사는 모두 투영 전의 원본 줄로 한다(본문을 푼 줄은 풀어 낸 객체, 풀지 않은 줄은 SQL로 꺼낸 칸). 출력용으로 다듬은 줄(예: 작업 주소를 뺀
    넣은 알림)은 결과에만 쓰고 검사에 넣지 않는다.
  - **손상 모델:** 저장 함수(`appendLedger`)가 받아 주는 줄로 된 원장과, 거기서 줄이 빠지거나 순번이 겹치거나 뒤바뀐 원장에서는 전체 읽기가 거절하면
    좁은 읽기도 같은 문구로 거절한다. 저장 함수가 거절할 줄을 DB에 직접 넣은 원장은 이 보장의 밖이다.
  - **일부러 남긴 차이(전체 읽기만 막는다):** (1) 인계 읽기에서의 완료 우편 연결(우편·완료 줄을 풀지 않는다. 같은 명령이 전송 길 읽기를 먼저 해
    거기서 같은 문구로 막힌다). (2) 한 줄의 JSON에 같은 칸이 두 번 적힌 줄: 본문을 풀지 않는 줄에서 SQL은 첫 값을, 전체 읽기는 마지막 값을 본다
    (저장 함수는 이런 줄을 만들지 못한다. DB를 직접 고쳐야 생긴다). SQL로 알아내려면 읽기 한 번에 약 0.3~0.45초가 더 들어
    `inbox`가 전체 읽기 때보다 느려지므로 넣지 않았다(2026-11-27 실측, 그때 원장 16만 줄에 해당 줄 0건).
  - 비용: 무결성 확인은 원장 줄 수에 비례하는 시간이 든다(JS 메모리는 거의 들지 않는다).
  - 두 읽기의 결과가 같은지는 `tests/ledger-narrow-read.test.mjs`가, 손상 원장에서 같이 막히는지는 `tests/ledger-narrow-integrity.test.mjs`가
    와 `tests/ledger-narrow-integrity-rows-*.test.mjs`·`tests/ledger-narrow-integrity-fields-*.test.mjs`가
    (줄 빼기·순번 겹치기·맞바꾸기와, 제품이 쓰는 사건 종류를 모두 담은 원장에서 모든 줄의 모든 칸을 지우고·바꾸고·붙이는 변형),
    저장이 받은 원장을 모든 읽기 길이 받고 깨진 완료 연결은 모두 거절하는지는 `tests/ledger-completion-consistency.test.mjs`(시드 고정 무작위 원장)가,
    정상 원장에서 붙는 줄이 같은지는 `tests/mailbox-narrow-write.test.mjs`가 지킨다.
- 감시기의 전송(`createWatchSenders`)은 이미 보관한 감시 원문 배열을 이어 읽는다.
  경보·미확인 우편 재알림·429 재개는 시작 기록 선택과 `guardedSend` 양쪽에서,
  입력 큐 재개는 시작 기록 선택에서 호출 시점의 새 사건을 확인한다.
  주기 시작의 배열을 고정해 돌려쓰지 않으며, `guardedSend`의 소유·세대·PID 검사는 유지한다.
  감시 배열은 `watch-cycle`·`watch-scope`를 자리표로 줄이고 `send.roleInstructions`를 빼므로,
  전송 소비자가 그 필드를 읽지 않는다는 시험도 유지한다. 공유 배열은 전송 길에서 고치지 않는다.
  일반 `send`·`mail`·`dispatch`와 인자 없는 `lastStartFor`의 기본 읽기는 그대로다.
  원장이 10배면 전송마다 더하던 전체 읽기·임시 객체는 없어지지만, 기존 감시 배열의 보관과
  새 사건 때 배열 참조 복사·전송 판정의 순회 비용은 여전히 과거 건수에 비례한다.
- 과거 기록은 원래 순서, 신규 기록은 전체 저장 순번으로 읽는다. 사건 시각을 기준으로 원장을 다시 정렬하지 않는다. 화면의 최신순은 이 순서의 역순이다.
- 완료 중복 처리는 기존 조회 규칙을 유지하며 원시 사건은 보존한다. 분리 조회는 과거 이력을 이미 새 저장소로 옮겼다는 뜻이 아니다.

감시용 주소 해석은 새 카드가 과거 줄의 해석을 바꾸지 않는다고 확인되면 기존 투영과
우편·역할·업무 상태를 유지한다. 이전 투영 위치 이하의 정식 주소·짧은 ID·인계 목록 참조를
검사하며, 충돌·제거·주소 교체·근거 부족이면 전체 재생한다. RAM 해석도 같은 투영 revision을
따른다. 원문과 주소 해석 규칙은 바꾸지 않는다.
[건너뛰는 조건과 독립 정기 대조](watch-overview.md#카드-추가-때-과거-재생을-건너뛰는-조건)를 따른다.

## 모든 역할의 우편함과 질문

공통 `Mailbox(home, role)`과 `mailboxLetters(entries, role)`을 사용한다. `mailboxLetters`의 역할을 생략하면 모든 역할의 편지를 보여준다. 역할 선택·조회·질문·답장 명령은 [역할 우편함 안내](secretary-mailbox.md)를 따른다.

질문 상태는 `waiting`·`answered`·`cancelled`·`resolved`(답 없이 닫힘)이며, 질문이 아닌 편지는 `not-requested`다. 읽음과 중간 답장은 `waiting`을 유지한다. 현재 수신 책임자의 최종 답변, 현재 발신 책임자의 취소, 또는 답 대기 닫기(`mail-resolve`)로 대기를 끝내며 먼저 확정된 것만 인정한다.

답 대기 닫기(2026-12-18)는 답장 우편 없이 표시만 닫는 append-only 사건이다. 두 갈래가 있다.

- 수동: 현재 수신 책임자 또는 사용자가 `kadan inbox resolve <우편ID> --reason "<이유>"`(이유 필수·500자 이내). 사건은 `{kind:'mail-resolve', role:<현재 수신 책임자>, mailId, by, mode:'manual', reason}`. 읽음(`mail-read`)·답장은 기록하지 않고, 이미 닫힌 질문은 새 줄 없이 `already: true`로 돌려준다. 질문이 아니거나 이미 답변·취소된 질문은 거절한다.
- 업무 마감: `work complete`·`work cancel`(대시보드 포함)이 저장된 뒤 그 업무가 직접 소유한 답 대기 질문에 `{kind:'mail-resolve', mode:'work-close', workKey, workAction:'complete'|'cancel', reason}`을 붙인다. 소유는 (a) 우편의 `workKey`가 이 업무이고 `executionKey`가 없거나 이 업무의 실행인 것, (b) `workKey`가 없고 작업 주소가 이 업무의 실행으로 풀리는 것이다. `work mail`로 참조만 건 우편(본문 지문·여러 업무 공유·다른 업무 실행·동료 슈퍼·비서의 외부 요청)은 제외한다. 그 질문의 답할 책임은 이 업무 마감으로 끝나지 않는다. 후보는 업무 기록의 쓰기 잠금이 풀린 뒤에 고르고, 쓰기 직전 업무 기록이 마감한 그 판(revision) 그대로인지(중간 reopen·실행 이동·재마감이면 닫지 않음), 질문이 아직 대기이고 최신 업무의 실행에 속하는지 다시 본다.
- 이유: 저장 전 줄바꿈·제어문자를 빈칸으로 바꾸고, 제어문자만 든 이유는 명령도 투영도 받지 않는다. `inbox resolve`는 `--role`·`--reason` 밖의 옵션(`--dry-run` 등)과 여분 인자를 쓰기 전에 거절한다.

우편함 투영(`mailbox-state.mjs`)과 조회 캐시(`mail-view.mjs`)는 같은 검증(`validMailResolve`)을 쓰고, 맞지 않는 줄(다른 role·빈 이유·권한 없는 manual·다른 업무의 work-close)은 무시한다. 닫힌 질문에는 `resolvedBy`·`resolvedMode`·`resolvedReason`·`resolvedAt`(work-close면 `resolvedWorkKey`·`resolvedWorkAction`)이 붙고 `finalReplyId`는 없다. 닫힌 뒤의 최종 답장·취소는 거절한다. 조회 캐시는 판 2부터 이 사건을 반영하며 열 구조는 판 1과 같다. 판이 바뀐 뒤 처음 읽을 때 한 번 다시 만든다(감시기·대시보드 재시작 필요, 옛 판독기와 새 판독기가 같은 파일을 함께 쓰면 번갈아 다시 만든다). 사용자 권한에 의한 처리도 공통 우편함의 검증을 따른다. 읽음·답변·실행 DONE·업무 완료의 의미는 [상태 구분](architecture.md#서로-대신할-수-없는-상태)을 따른다.

터미널 전달 뒤 최종 답변·취소가 경합하면 실제 전달 사실은 보존하지만 그 답장이 질문을 끝내지 못할 수 있다. `replyFinalRejected: true`를 남기고 먼저 확정된 질문 상태를 유지한다.

신규 `mailId`가 있는 편지는 읽음 미확인에서 시작한다(`--raw` 창 전달 성공은 아래 전달 읽음 예외). 읽음 기록이 없는 옛 전달 중 `mailId`도 없는 것은 읽음 상태를 모름으로 표시한다. `read`와 웹 본문 펼치기는 조회만 하고 자동으로 읽음 처리하지 않는다.

읽음은 수신자의 명시적인 `mail-read` 사건으로 기록한다. 최종 답장·DONE도 자동 읽음으로 취급하지 않는다. 유일한 예외는 우편 ID를 붙이지 않는 `--raw`의 창 전달 성공으로, send 기록의 `deliveredRead: true`로 남기고 수신자 직접 확인과 구분해 표시한다. 사용자 수동 확인 예외와 알림 정책은 [구조 기준](architecture.md#읽음-확인과-미확인-우편-알림)을 따른다.

## 기존 화면에서 확인하기

화면 사용법은 [역할 우편함 안내](secretary-mailbox.md#화면과-오류)를 따른다. 화면의 조회 계약은 다음과 같다.

- 역할 필터는 현재 수신 책임자(`currentRecipient`)와 발신 책임자(`currentSender`)를 사용한다. 원래 `role`·`by`도 표시하며 현재 필드가 비어 있으면 원래 값을 사용한다.
- 업무·실행 인박스는 명시한 주소나 고유한 답장 연결만 따라가며 본문으로 연결을 추측하지 않는다. 운영 흐름도 같은 우편의 읽음·최종 답변·취소 상태를 사용한다.
- 원문 주소는 과거 `ledger:legacy:<순번>`과 신규 `ledger:new:<전체순번>`을 구분한다. 옛 `ledger:<순번>` 주소는 과거 이력만 가리킨다.
- 조회만으로 편지 발송·읽음 기록·완료 처리를 하지 않는다. 원장이 손상됐거나 읽을 수 없으면 `0건` 대신 `모름`을 표시한다.

## 완료 결과 통지

코어가 실행의 `done`을 기록할 때 원본 발령의 발신자에게 결과 우편을 한 번 저장한다. 수신자는 원본 발신자, 발신자는 완료 역할이며 `replyTo`로 원본 우편을 연결한다. 이 우편은 `transport: mailbox`, `mailKind: report`, `completion: true`, `systemGenerated: task-completion`, `notificationOnly: true`, `replyFinal: true`로 구분한다.

결과 우편에는 발령을 뜻하는 `taskId`를 넣지 않는다. `executionKey`·`workKey`·`replyTo`로 연결하고, 등록되지 않은 과거 실행은 `completionTaskId`와 본문에 대상을 남긴다. 화면에는 **실행 결과 통지**로 표시한다. 원본 발신자를 알 수 없는 경우 추측해서 받는 역할을 만들지 않는다.

자동 결과 우편은 **우편함 저장까지**다. 터미널에 입력하거나 추가 미확인 알림을 보내지 않는다. 읽음이 자동으로 바뀌는 것은 아니지만 **기록용 · 추가 알림 없음** 우편은 `inbox --unread`와 미확인 집계에서 제외한다. 기존 직속 감독에게 보내는 완료 편지와 DONE 확인 절차는 [발령과 대기](../skills/kadan-conductor/references/dispatch-wait.md)를 따른다. 결과 우편이 있다는 이유로 검수 합격·업무 최종 완료를 확정하지 않는다.

## 성공 기준

기존 원문·순서 불변, 신규 사건의 작업·우편·시스템 분리, 읽음·중간 답장 뒤 질문 대기 유지, 최종 답장·취소의 종료 구분, 같은 실행 완료 결과 우편 한 번 저장을 확인한다. 격리된 JSONL·SQLite의 렌더링과 HTTP 조회에서 원문 참조가 충돌하지 않고 조회 전후 기록이 같아야 한다. 실제 운영 반영은 별도로 확인한다.

## 운영 반영

코드와 격리 시험이 끝난 것과 실제 운영 반영은 별개다. 운영 DB·설정 전환과 기반 프로세스 재시작은 승인된 전환 구간에서 [SQLite 저장 운영 안내](sqlite-storage.md)에 따라 수행한다. 과거 원장·본문·기존 상태 이력을 보존하며, 새 기록을 만든 뒤 과거 JSONL만으로 되돌리지 않는다. JSONL 비용·비원자성, SQLite 트랜잭션, 구형 작성자 혼용 금지와 남을 수 있는 본문 파일은 [분리 원장의 저장 경계](sqlite-storage.md#분리-원장의-저장-경계)를 따른다.
