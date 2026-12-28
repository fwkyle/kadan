import test from 'node:test';
import assert from 'node:assert/strict';
import {applyTheme,darkColor,themeStyleSheet} from '../src/theme.mjs';
import {renderCenterWall} from '../src/center-wall.mjs';

test('React 정적 CSS는 기존 HTML 테마와 같은 밝은·어두운 값을 사용한다', () => {
  const css = ':root{--surface:#f5f6f7}.panel{background:white;color:#202724}@media(max-width:799px){#abc-panel{border-color:#21684e}}';
  const expected = [...applyTheme(`<style>${css}</style>`).matchAll(/<style>([\s\S]*?)<\/style>/g)].map(match => match[1]).join('\n');
  assert.equal(themeStyleSheet(css), expected);
  assert.match(themeStyleSheet(css), /#abc-panel\{border-color:var\(--kc-21684e\)\}/);
  assert.ok(!themeStyleSheet(css).includes('<script>'));
});

test('09-24 다크 모드: 선언 안의 색만 변수로 바꾸고 선택자·white-space는 건드리지 않는다', () => {
  const html = applyTheme('<html><head><style>#abc-panel{color:#202724;background:white}.x #fed,.y{border:1px solid #dce2de}@media (max-width:800px){.a{background:#fff0d0}}@keyframes k{to{color:#21684e}}.w{white-space:nowrap}</style></head><body><i style="width:5%;background:#158064"></i></body></html>');
  assert.match(html, /#abc-panel\{color:var\(--kc-202724\);background:var\(--kc-ffffff\)\}/);
  assert.match(html, /\.x #fed,\.y\{border:1px solid var\(--kc-dce2de\)\}/);
  assert.match(html, /@media \(max-width:800px\)\{\.a\{background:var\(--kc-fff0d0\)\}\}/);
  assert.match(html, /@keyframes k\{to\{color:var\(--kc-21684e\)\}\}/);
  assert.match(html, /\.w\{white-space:nowrap\}/);
  assert.match(html, /style="width:5%;background:var\(--kc-158064\)"/);
  // 밝은 값은 원래 색 그대로, 어두운 값은 시스템 설정과 직접 선택 두 경로.
  assert.match(html, /:root\{color-scheme:light;[^}]*--kc-202724:#202724/);
  assert.match(html, /@media \(prefers-color-scheme:dark\)\{:root:not\(\[data-theme="light"\]\)\{color-scheme:dark;[^}]*--kc-202724:#[0-9a-f]{6}/);
  assert.match(html, /:root\[data-theme="dark"\]\{color-scheme:dark;/);
  // 기억한 테마는 스타일보다 먼저 붙인다(밝은 화면 번쩍임 방지).
  assert.ok(html.indexOf("localStorage.getItem('kadan-theme')") < html.indexOf('<style>'));
});

test('09-24 어두운 색 계산: 배경은 어둡게, 글자는 밝게, 색상 유지, 반투명한 어두운 그림자는 그대로', () => {
  const lum = hex => { const n = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255); return (Math.max(...n) + Math.min(...n)) / 2; };
  assert.ok(lum(darkColor('#ffffff')) < 0.15);
  assert.ok(lum(darkColor('#202724')) > 0.75);
  const green = darkColor('#21684e');
  assert.ok(lum(green) > 0.6 && parseInt(green.slice(3, 5), 16) > parseInt(green.slice(1, 3), 16));
  assert.equal(darkColor('#20272415'), '#20272415');
  assert.equal(darkColor('#fff').length, 7);
});

test('09-24 대시보드 전체: 스타일 선언에 색이 직접 남지 않고 테마 단추가 운영 메뉴 앞에 있다', () => {
  const html = renderCenterWall({center:null, entries:[], ledgerLines:0});
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].slice(1).map(m => m[1]).join('');
  assert.deepEqual(styles.match(/:[^;{}]*#[0-9a-fA-F]{3,8}\b/g) || [], []);
  assert.match(html, /<button type="button" class="dw-theme" data-theme-toggle aria-label="화면 테마 바꾸기">테마: 자동<\/button><details class="dw-more">/);
  assert.match(html, /localStorage\.setItem\('kadan-theme',next\)/);
});

// 잠든 역할 보이기(2026-12-04, 기대값 표 S11): 남보라는 대시보드 빌드와 같은 길(gui/styles.mjs)에서 테마 변수로 바뀐다.
test('12-04 잠재움 남보라: 어두운·우주 테마 값은 색 계산(darkColor)으로 나오고 밝은 색이 직접 남지 않는다', async () => {
  const fs = await import('node:fs');
  const {dashboardStyles} = await import('../gui/styles.mjs');
  const out = dashboardStyles(fs.readFileSync(new URL('../gui/src/style.css', import.meta.url), 'utf8'));
  const rules = out.match(/[^{}]*(?:sm-s-sleeping|st-sup-sleeping|sm-t-sleeping|smt-sleep-word)[^{}]*\{[^}]*\}/g) || [];
  // 점(범례·옆 칸), 칸 안 표시, 점선 표시, 둘째 줄 글자, 요약 숫자, 현황 줄 띠, 현황 줄 생존 칸.
  assert.equal(rules.length, 7, rules.join('\n'));
  for (const rule of rules) {
    assert.match(rule, /var\(--kc-(6a72c1|444c9e)\)/, rule);
    assert.doesNotMatch(rule, /#[0-9a-fA-F]{3,8}\b|rgb\(/, '선언에 색이 직접 남지 않는다: ' + rule);
  }
  // 변수 값: 밝은 테마는 적은 색 그대로, 어두운 테마(자동·직접 고름)는 darkColor 값. 우주 테마는 data-theme="dark" 위에
  // 겉모습(data-skin)만 얹으므로 같은 변수를 쓴다 — 잠재움 색을 따로 덮는 우주 테마 규칙이 없어야 한다.
  for (const hex of ['#6a72c1', '#444c9e']) {
    const name = '--kc-' + hex.slice(1), dark = darkColor(hex);
    assert.notEqual(dark, hex);
    assert.ok(out.includes(`${name}:${hex}`), '밝은 값 ' + hex);
    assert.equal(out.split(`${name}:${dark}`).length - 1, 2, '어두운 값은 자동(prefers-color-scheme)과 data-theme="dark" 두 곳');
  }
  assert.deepEqual(rules.filter(rule => /data-skin|data-theme/.test(rule)), []);
});
