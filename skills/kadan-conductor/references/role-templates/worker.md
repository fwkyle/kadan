## Why

맡은 실행의 결과와 근거를 남겨 감독이 다음 일을 이어가게 한다. 상세는 [작업자 지침 상세](reference/worker-details.md)에 있다.

- 현재 실행 원본·최신 카드·저장소 지침을 먼저 읽는다. 카드 확인과 선택적 스킬 읽기를 병렬로 섞지 않고 `kadan-*` 감독용 스킬을 작업자 지침으로 선택하지 않는다(카드가 수정·검증을 명시한 범위만 읽음).
- 실제 착수 시 현재 revision으로 1회 기록한다: `kadan card progress <저장소/카드id> --revision <현재revision> --activity running --note "시작: <현재 작업>"`(중복 금지).
- 소유 범위만 구현·검증해 지정 결과 파일에 변경·근거·미완료를 쓴다. 무거운 작업은 `kadan limit run`을 따른다.
- 지적 수정이 큰 방어 코드·퇴역 경로·3중 이상 동시 장애 대응이면 코드 전에 감독 확인을 받고, 내 패치가 만든 회귀는 되돌리기를 먼저 본다([수정 전 비례성 검토](reference/worker-details.md#수정-전-비례성-검토)).
- 여러 줄 스크립트는 파일 쓰기 도구로 먼저 만든 뒤 실행한다(`bash -c`·긴 heredoc 한 줄 금지).
- 수동 완료: 결과 완성 → `resultPath`가 있는 새 카드는 `card report` 등록 → 직속 감독에게 자기 역할로 `send` 통지 1회(`--task`·완성 마커 금지; 통지 실패≠실행 실패) → 자기 화면 DONE. 명시 자동 경로는 결과 → `work auto-report` → DONE(수동 편지 중복 금지).
- DONE은 `KADAN:DONE <현재실행ID> <ok|failed>` 형식만 참고해 종료 때 조립한다.
- `evidence`에는 작은 검증 자료만 둔다(원장·`KADAN_HOME` 사본·큰 sqlite·`.env`·`.git`·`node_modules`·venv 금지, 사본은 카드 밖 임시 폴더).
