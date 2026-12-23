// `kadan solo`의 직전 선택 기억 — $KADAN_HOME/solo-last.json.
// Why: kyle이 자유 세션을 열 때마다 실행기·모델·강도를 다시 고르지 않게 한다. 자주 바뀌는 기계 상태라 revision·이유를 받는
// runner-settings.json에 넣지 않는다. 읽기 실패·손상은 "직전 선택 없음"이다: 이 파일 때문에 시작이 막히지 않는다.
// 읽은 값은 믿지 않는다. 쓰는 쪽(commands/solo.mjs)이 띄우기 직전에 지금 설정으로 다시 검사한다.
// 이 데이터가 10배면? 기억한 실행기 수만큼의 고정 크기 파일이라 원장·카드 수와 무관하다.
import fs from 'node:fs';
import path from 'node:path';

export const SOLO_LAST_FILE = 'solo-last.json';
export const soloLastPath = home => path.join(home, SOLO_LAST_FILE);

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value !== '';
const cell = value => plain(value) && text(value.model) && (value.effort == null || text(value.effort));

// {version, last, byRunner} 또는 null(파일 없음·읽기 실패·JSON 손상·형식 불일치).
// byRunner에서는 model·effort만 꺼낸다. 다른 실행기 이름이 적힌 항목은 손상으로 보고 그 항목만 버린다(검수 b001980e-3).
export function readSoloLast(home) {
  let value;
  try { value = JSON.parse(fs.readFileSync(soloLastPath(home), 'utf8')); } catch { return null; }
  const ok = plain(value) && value.version === 1 && cell(value.last) && text(value.last.runner)
    && plain(value.byRunner) && Object.values(value.byRunner).every(cell);
  if (!ok) return null;
  const own = Object.entries(value.byRunner).filter(([key, {runner = key}]) => runner === key);
  return {...value, byRunner: Object.fromEntries(own.map(([key, {model, effort = null}]) => [key, {model, effort}]))};
}

// 그 실행기로 마지막에 고른 값 {runner, model, effort} 또는 null. constructor 같은 상속 속성 이름은 값이 아니다.
export function soloLastFor(saved, runner) {
  if (!saved || !Object.hasOwn(saved.byRunner, runner)) return null;
  const {model, effort} = saved.byRunner[runner];
  return {runner, model, effort};
}

// 새 세션을 실제로 만든 뒤에만 부른다. 다른 실행기의 기억은 그대로 둔다. 임시 파일 → 이름 바꾸기, 권한 600(window-setting.mjs와 같은 꼴).
export function writeSoloLast(home, {runner, model, effort = null}) {
  const value = {version: 1, last: {runner, model, effort},
    byRunner: {...(readSoloLast(home)?.byRunner ?? {}), [runner]: {model, effort}}};
  fs.mkdirSync(home, {recursive: true});
  const file = soloLastPath(home), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(tmp, file);
  return value;
}
