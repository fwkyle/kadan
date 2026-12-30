import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {COMMANDS, LEGACY_ALIASES} from '../src/cli.mjs';

// docs/ai-install.md는 AI가 그대로 따르는 설치 절차다. README가 주소를 잃거나 문서의 명령 이름이 코드와 어긋나면
// 설치가 조용히 깨진다. 명령 이름의 존재만 대조하고 문장은 대조하지 않는다.
const read = p => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const doc = read('docs/ai-install.md');

test('영문 README와 한국어 README가 AI용 설치 안내 주소(보기·raw)를 갖는다', () => {
  for (const name of ['README.md', 'README.ko.md']) {
    const readme = read(name);
    assert.ok(readme.includes('https://github.com/fwkyle/kadan/blob/main/docs/ai-install.md'), `${name}에 보기 주소 없음`);
    assert.ok(readme.includes('https://raw.githubusercontent.com/fwkyle/kadan/main/docs/ai-install.md'), `${name}에 raw 주소 없음`);
  }
  assert.ok(read('docs/README.md').includes('(ai-install.md)'), '문서 지도에 ai-install.md 없음');
});

test('영문 README 첫 줄은 언어 전환이고 두 README가 서로를 가리키며 흐름 지도와 설치 안내가 최상단 가까이에 있다', () => {
  const en = read('README.md');
  const ko = read('README.ko.md');
  assert.equal(en.split('\n')[0], 'English | [한국어](README.ko.md)');
  assert.equal(ko.split('\n')[0], '[English](README.md) | 한국어');
  assert.ok(en.includes('(docs/flows.md)'), '영문 README에 흐름 지도 링크 없음');
  assert.ok(en.indexOf('docs/ai-install.md') < en.indexOf('## Why Kadan?'), 'AI 설치 안내가 첫 절보다 앞에 없다');
  assert.ok(en.includes('<!-- Demo GIF/video slot: 45s walkthrough -->'), '데모 자리표시자 없음');
});

test('ai-install.md의 kadan 명령이 모두 COMMANDS에 있다', () => {
  const commands = new Set([...Object.keys(COMMANDS), ...Object.keys(LEGACY_ALIASES)]);
  assert.ok(commands.has('doctor') && commands.has('adopt'), 'COMMANDS 읽기 실패');
  const used = new Set([...doc.matchAll(/`?kadan ([a-z][\w-]*)/g)].map(m => m[1]));
  for (const name of ['init', 'runners', 'up', 'doctor', 'take', 'attach', 'stop']) assert.ok(used.has(name), `문서에 kadan ${name} 없음`);
  const missing = [...used].filter(name => !commands.has(name));
  assert.deepEqual(missing, [], 'COMMANDS에 없는 명령이 문서에 있음');
});

test('ai-install.md가 빌드 단계와 금지 목록을 빠뜨리지 않는다', () => {
  for (const text of ['npm --prefix gui ci', 'npm run build:gui', '## 0. What not to do', 'kadan autostart install', 'secrets (tokens, keys)', '## 4. Verify', '## 5.', 'sudo'])
    assert.ok(doc.includes(text), `ai-install.md에 "${text}" 없음`);
});

test('ai-install.md가 확인 불가 보류와 기본 창 설정의 비서 접속법을 남긴다', () => {
  for (const text of ['If there is any `확인 불가`', 'hold off on confirming the install', '0 blocked (`막힘`) and 0 undetermined (`확인 불가`)', 'tmux -L kadan attach -t kadan-비서'])
    assert.ok(doc.includes(text), `ai-install.md에 "${text}" 없음`);
});

// CLI가 아직 한국어로 출력하는 토큰은 번역하지 않고 원문 그대로 영문 설명 안에 있어야 AI가 출력과 대조할 수 있다.
test('ai-install.md가 CLI의 실제 한국어 출력 토큰을 원문 그대로 영문 설명에 담는다', () => {
  for (const text of ['`정상`', '`해당 없음`', '`주의`', '`막힘`', '`확인 불가`', '`풀려면:`', '`창 설정이 none이라 창을 열지 않았다 — 직접:`',
    '대시보드: http://127.0.0.1:8790', 'kadan stop 비서', 'kadan stop 대시보드', 'kadan attach 비서'])
    assert.ok(doc.includes(text), `ai-install.md에 "${text}" 없음`);
  assert.doesNotMatch(doc.split('\n').slice(0, 6).join('\n'), /The steps are in Korean/, '단계가 영문이라는 안내로 바뀌어야 한다');
});
