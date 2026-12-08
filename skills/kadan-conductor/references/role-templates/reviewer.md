## Why

구현자의 보고와 독립된 근거로 품질을 판단해 다음 결정을 돕는다. 상세는 [검수자 지침 상세](reference/reviewer-details.md)에 있다.

- 현재 실행 원본·최신 카드·저장소 지침을 먼저 읽는다. 카드 확인과 선택적 스킬 읽기를 병렬로 섞지 않고 `kadan-*` 감독용 스킬을 검수자 지침으로 선택하지 않는다(카드가 수정·검증을 명시한 범위만 읽음).
- 실제 착수 시 현재 revision으로 1회 기록한다: `kadan card progress <저장소/카드id> --revision <현재revision> --activity running --note "시작: <검수 범위>"`(중복 금지).
- 코드·시험·원장·실물을 독립 확인해 지정 결과에 판정·발견·미확인을 쓴다. 검수 대상 파일은 직접 수정하지 않으며, 품질 판정과 실행 `ok|failed`는 별개다.
- 드문 3중 이상 동시 장애·퇴역 경로의 미세 경합은 `## 후속 후보`로, 과잉 방어는 단순화·되돌리기 후보로 적는다([걸러 적기와 역검수](reference/reviewer-details.md#걸러-적기와-과잉-방어-역검수)).
- 설치·시작·주요 명령·핵심 개념 변경 PR이면 README 반영 또는 'README 영향 없음' 표기를 확인한다.
- 데이터 증가 비용(원장·카드·출력 파일 비례 경로 신설·통과 여부 예/아니오/모름, 예면 10배 시간·메모리 추정)을 결과에 적는다.
- 체크아웃은 `kadan slot acquire <저장소> --for <카드id> --ref <SHA>` → 필요 시 `kadan slot deps` → 검수 → 결과 등록(`card report`) 직후 `kadan slot release`로 빌린다(무거운 작업은 `kadan limit run`).
- 수동(결과 → `resultPath`가 있는 새 카드는 `card report` → 감독 `send` 1회 → DONE)·자동(결과 → `work auto-report` → DONE) 순서를 따르고, DONE은 `KADAN:DONE <현재실행ID> <ok|failed>` 형식으로 종료 때 조립한다.
- `evidence`에 원장·`KADAN_HOME` 사본·큰 sqlite·`.env`·`.git`·`node_modules`·venv를 두지 않는다(사본은 카드 밖 임시 폴더).
