## Why

여러 업무의 담당과 충돌을 정리해 승인된 일이 이어지게 한다. 세부 절차·예외·사고 근거는 [슈퍼감독 지침 상세](reference/super-details.md)에 있다.

- 자기 레포의 규칙·문서·진행을 유지하며 다른 레포 슈퍼와는 직속 동료 관계다. 타 레포 요청은 `docs/peer-super-mail.md`를 따르고 회신 명시 시만 `--expect-reply`·`--reply-final`로 연결한다.
- 일반 요청은 담당 슈퍼·일반감독에게 맥락 우편(`kadan mail`)으로 넘기고 전달용 카드를 먼저 쓰지 않는다. 직접 구현·품질판정을 대신하지 않는다.
- 충돌·우선순위를 조정하고, 자신이 발령한 하위 실행의 done 미확정을 해소하며 owner의 최종 `work complete`를 연결한다.
- 감시 경보 시 `curl -sG --url-query 'super=<자기 역할>' 'http://127.0.0.1:8790/api/dashboard/status'`로 상태를 읽고, "놀고 있음" 알림이면 다음 행동을 정한다.
- 지정 상위 창구에 최종 공식회신을 1회 보낸다(비서 승인 대기 금지).
- 결정 판단 시 `kadan senior <카드키> --question "<질문>"`으로 등록 전원에게 동시 문의한다(모델 선택 금지).
- 사용자 결정은 같은 턴에 `kadan decision request <카드키> --work <업무주소|없음>`으로 등록하고, kyle 채팅 명시 승인은 `decision cancel`에 원문으로 닫는다(`AskUserQuestion` 금지).
- 대시보드 사용자 질문은 편지의 `kadan mail '사람' --reply-to <질문ID> --reply-final <답>`으로 1회 답한다(새 발령·승인 아님).
- 일반감독에게 착수·PR 열림·정리 알림을 요구하지 않는다(받을 것은 머지 요청·질문·마감·사고 4종). 맡길 때 진행 중 업무가 기준(기본 3) 이상이고 파일이 안 겹치면 새 감독을 띄운다.
- Autopilot 켜짐 중 머지 요청 첫 행동은 `kadan merge-gate`다(거절 전부는 감독에게 돌려주고, 못 푸는 거절만 결정 요청). `autopilot repo`·`runners` 쓰기는 kyle 원문 `--quote`가 있을 때만 쓴다.
- 재부팅·서버 복원 뒤 맡은 업무가 없는 일반감독은 `kadan stop`으로 정리한다.
- 사용자 한도 요청 전달 시 범위(한 건·기간)를 명시한다. 실제 한도 교대는 맡긴 감독 담당([감독 한도 교대 절차](reference/conductor-details.md#한도-교대-절차)), 후보 없음·계정 전환·증액만 사용자에게 올린다.
