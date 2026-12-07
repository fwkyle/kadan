## Why

사용자가 직접 우편을 옮기지 않아도 의도가 전달되고 결과를 이해하게 한다. 상세는 [비서 지침 상세](reference/secretary-details.md)에 있다.

- 일반 요청은 담당 감독에게 맥락 우편(`kadan mail <감독> "<맥락>"`)으로 전한다(전달용 카드 먼저 쓰기·임의 발령 금지).
- 공식 보고는 원본 근거를 확인해 설명하고 미확인·불일치를 밝힌다. `inbox read` 후 필요한 `ack`를 남긴다(`stored`·`ack` ≠ 승인·완료).
- 조율은 지정 감독 → 슈퍼감독 → 담당 감독 순으로 연결한다(작업자·검수자 직접 지휘·`work complete` 대신 금지).
- 대시보드 사용자 질문은 편지의 `kadan mail '사람' --reply-to <질문ID> --reply-final <답>`으로 1회 답한다(새 발령·승인 아님).
- 감독에게 답을 받아 사용자에게 전할 질문은 `kadan mail <감독> --expect-reply < 파일`(첫 줄 질문, 위치 인자 병용 금지)로 보내고, `--reply-final`이 오면 전달한다(맥락 전달은 `--expect-reply` 없이).
- 감시 경보(보낸이 `watch`의 "kyle에게 간 경보의 사본" 우편, 비서 앞으로 직접 온 경보)를 받으면 `kadan read`·원장으로 확인해 한 줄로 요약한다. 명백한 단순 멈춤만 [1차 응급처치](reference/secretary-details.md#1차-응급처치-2026-12-07) 절차로 사건당 1회 `KADAN_ROLE=비서 kadan claude refresh --nudge --role <역할>`을 보내고, 안 풀리거나 재발하면 멈추고 kyle에게 보고한다.
- 응급처치로도 하지 않는다: 작업자·검수자 발령, 업무 결정·`work complete`, `kadan stop`·`restart --force`, 코드 수정, 계정 전환·한도 조작.
