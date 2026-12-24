import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/isolated-home.mjs';
import {decisionContent, splitQuestion} from '../src/decision-wall.mjs';

// 결정 글 속 주소: 뒤에 붙은 조사는 떼고, 주소 안의 질의·괄호·한글은 그대로 둔다(발견 F02).
const PR = 'https://github.com/o/r/pull/3';
const WIKI = 'https://en.wikipedia.org/wiki/Foo_(bar)';
// [글, 링크에 들어갈 주소, 링크 바로 뒤에 글자로 남을 부분]
const LINKS = [
  [`${PR}을 봅니다`, PR, '을 봅니다'],
  [`${PR}에서는 됩니다`, PR, '에서는 됩니다'],
  [`${PR}으로`, PR, '으로'],
  [`${PR}까지만 봅니다`, PR, '까지만 봅니다'],
  [`${PR}입니다.`, PR, '입니다.'],
  [`${PR}을.`, PR, '을.'],
  [`${PR}.`, PR, '.'],
  [`${PR}?`, PR, '?'],
  [`${PR} 을`, PR, ' 을'],
  [`https://app.notion.com/p/Plan-abc?pvs=4`, 'https://app.notion.com/p/Plan-abc?pvs=4', ''],
  [`https://app.notion.com/p/Plan-abc?pvs=4를 봅니다`, 'https://app.notion.com/p/Plan-abc?pvs=4', '를 봅니다'],
  [`(https://example.com/a)를`, 'https://example.com/a', ')를'],
  [`[글](https://example.com/a)`, 'https://example.com/a', ')'],
  [WIKI, WIKI, ''],
  [`${WIKI}를`, WIKI, '를'],
  [`(${WIKI})`, WIKI, ')'],
  ['https://example.com/한글/경로', 'https://example.com/한글/경로', ''],
  ['https://example.com/wiki/문서?pvs=4', 'https://example.com/wiki/문서?pvs=4', ''],
  ['https://example.com/wiki/C언어', 'https://example.com/wiki/C언어', ''],
  ['https://example.com/2026_회의', 'https://example.com/2026_회의', ''],
  ['https://example.com/w/이', 'https://example.com/w/이', ''],
  ['https://example.com/s?q=이', 'https://example.com/s?q=이', ''],
  ['https://ko.wikipedia.org/wiki/기생충_(영화)', 'https://ko.wikipedia.org/wiki/기생충_(영화)', ''],
  ['https://example.com/wiki/서울로', 'https://example.com/wiki/서울로', ''],
];
for (const [text, url, rest] of LINKS) test(`링크: ${text}`, () => {
  const html = decisionContent({question: '질문?', reason: '앞 ' + text}).reasonHtml;
  const link = html.match(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>([^<]*)<\/p>$/);
  assert.ok(link, html);
  assert.deepEqual([link[1], link[2], link[3]], [new URL(url).href, url, rest]);
});

const QUESTIONS = [
  ['https://app.notion.com/p/Plan-abc?pvs=4 대로 할까요? 자세히', 'https://app.notion.com/p/Plan-abc?pvs=4 대로 할까요?', '자세히'],
  ['https://app.notion.com/p/Plan-abc?pvs=4를 볼까요?\n본문', 'https://app.notion.com/p/Plan-abc?pvs=4를 볼까요?', '본문'],
  ['문서 https://a.com/b?c=1 확인\n본문은 여기?', '문서 https://a.com/b?c=1 확인', '본문은 여기?'],
  [`머지할까요 ${PR}?\n본문`, `머지할까요 ${PR}?`, '본문'],
  [`머지할까요 ${PR}? 본문`, `머지할까요 ${PR}?`, '본문'],
  [`(https://a.com/b?c=1)? 본문`, '(https://a.com/b?c=1)?', '본문'],
  ['합칠까요? https://a.com/b?c=1 참고', '합칠까요?', 'https://a.com/b?c=1 참고'],
  ['합칠까요? 정말요?', '합칠까요?', '정말요?'],
  ['물음표 없음\n본문', '물음표 없음', '본문'],
  [null, '', ''],
];
for (const [text, title, body] of QUESTIONS) test(`제목: ${JSON.stringify(text)}`, () => {
  assert.deepEqual(splitQuestion(text), [title, body]);
});
