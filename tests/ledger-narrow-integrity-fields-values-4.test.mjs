// 칸 변형 시험 — 갈래(4/4): 다른 줄 값(종류 칸 제외). 고정 원장·변형 만들기·판정은 tests/helpers/ledger-integrity-fields.mjs에 있다.
// 갈래별로 파일을 나눈 것은 변형이 수천 개라 한 파일에 두면 오래 걸려서다(파일끼리는 함께 돈다).
// 이 갈래는 변형이 5,032개로 가장 많아 넷으로 나눈다: 둘(2,516개씩)일 때 느린 CI(변형당 약 0.12초)에서 파일 상한 300초를 넘겼다(2026-12-23).
import './helpers/isolated-home.mjs';
import test from 'node:test';
import {runFieldFamily} from './helpers/ledger-integrity-fields.mjs';

test('칸 변형 4/4(다른 줄 값(종류 칸 제외)): 모든 변형에서 전체 읽기가 거절하면 좁은 읽기도 같은 문구로 거절하고, 받으면 결과가 같다', t => {
  runFieldFamily(t, ['values'], {part: 3, of: 4});
});
