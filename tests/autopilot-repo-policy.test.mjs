import "./helpers/isolated-home.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendLedger, readLedger} from '../src/ledger.mjs';
import {autopilotCommand} from '../src/commands/autopilot.mjs';
import {autopilotGuard} from '../src/autopilot-guard.mjs';
import {createCenterHandler} from '../src/center-wall.mjs';
import {summarizeAutopilot} from '../src/autopilot-summary.mjs';
import {
  readPolicy, setRepoPolicy, normalizeGithub, parseRemote, parseDeployBranch, loadOntology, evaluateGithub, decideNightMerge,
  listRepos, policyPath, setupNeededLines, autopilotRepoHttpMessage,
} from '../src/autopilot-repo-policy.mjs';

// 격리 홈·임시 문서 폴더만 쓴다. 운영 홈·실제 개인 폴더·포트·GitHub에 닿지 않는다. 역할 이름·저장소 이름도 시험용이다.
const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const write = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), {recursive: true}); fs.writeFileSync(path.join(root, rel), text); };
const card = (dir, name, front, {raw} = {}) => write(dir, `${name}.md`, raw ?? `---\nid: project/${name}\ntype: project\n${front}\n---\n\n## Why\n본문\n`);
const autopilotOn = home => appendLedger({kind: 'autopilot', phase: 'on', by: '사람', text: '시험', viaChat: false,
  until: new Date(Date.now() + 3600_000).toISOString(), to: [], delivered: [], t: new Date().toISOString()}, home);
const home0 = () => tmp('kadan-repo-policy-');
const set = (home, repo, fields = {}) => setRepoPolicy(home, {repo, by: '사람', ...fields});
// 사용자가 하듯이 문서 폴더를 `$KADAN_HOME/ontology/<이름>` 링크로 연결한다(기본 이름 notes).
const link = (home, dir, name = 'notes') => {
  fs.mkdirSync(path.join(home, 'ontology'), {recursive: true});
  fs.symlinkSync(dir, path.join(home, 'ontology', name));
};
const NO_ONTOLOGY = {exists: false, files: 0, projects: 0, unreadable: 0};
const decide = (home, github, baseBranch) => decideNightMerge(home, {github, baseBranch});
const verdictOf = (home, github, baseBranch) => { const d = decide(home, github, baseBranch); return [d.action, d.reason]; };

test('키: 소문자·끝 .git·끝 / 정규화, 올바르지 않은 키는 거절', () => {
  assert.equal(normalizeGithub('Acme/Site'), 'acme/site');
  assert.equal(normalizeGithub('Acme/Site.git'), 'acme/site');
  assert.equal(normalizeGithub(' Acme/Site.git/ '), 'acme/site');
  for (const bad of ['site', 'a/b/c', '/a/b', 'a/', '../x', 'a/..', './a', 'a/.', 'a b/c', '소유자/이름', '', null, undefined, 3])
    assert.equal(normalizeGithub(bad), null, String(bad));
});

test('1. 설정 없음·온톨로지 폴더 없음 → 기본 허용(merge, 오류 아님). 개인 폴더 글롭도 환경변수도 읽지 않는다', () => {
  const home = home0();
  const hubs = tmp('kadan-notes-'); // 옛 글롭·환경변수 모양의 폴더를 만들어도 읽히지 않아야 한다
  card(path.join(hubs, 'notes/projects'), 'a', 'remote: acme/a\ndeploy_branch: 없음');
  process.env.KADAN_ONTOLOGY_DIRS = path.join(hubs, 'notes/projects');
  try {
    const info = evaluateGithub(home, 'acme/a');
    assert.deepEqual([info.verdict.action, info.verdict.reason], ['merge', 'allowed']); // 값 없음 = 허용(2026-11-23)
    assert.equal(info.verdict.exceptBranch, null);
    assert.deepEqual(info.card, null);
    assert.deepEqual(listRepos(home, [], {origin: () => null}), {corrupt: null, repos: [], legacy: [], sources: {ontology: NO_ONTOLOGY}, unreadable: []});
  } finally { delete process.env.KADAN_ONTOLOGY_DIRS; }
});

test('2. 카단 설정만으로 판정: 금지→hold, 배포 브랜치와 같음→hold, 다른 브랜치→merge, 없음→merge, 값 없음→merge, 브랜치를 모르면 hold', () => {
  const home = home0();
  set(home, 'Acme/Forbid', {deployBranch: 'main', nightMerge: '금지'});
  set(home, 'acme/web', {deployBranch: 'main'});
  set(home, 'acme/doc', {deployBranch: '없음'});
  set(home, 'acme/only-merge', {nightMerge: '허용'});
  assert.deepEqual(verdictOf(home, 'acme/forbid', 'dev'), ['hold', 'night-merge-forbidden']);
  assert.deepEqual(verdictOf(home, 'acme/web', 'main'), ['hold', 'deploy-branch']);
  assert.deepEqual(verdictOf(home, 'acme/web', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/web'), ['hold', 'setup-needed']); // 대상 브랜치를 모름
  assert.deepEqual(verdictOf(home, 'acme/doc', 'main'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/only-merge', 'main'), ['merge', 'allowed']); // deployBranch 비어 있음 = 막을 브랜치 없음
  assert.deepEqual(verdictOf(home, 'nobody/none', 'main'), ['merge', 'allowed']); // 값 없음 = 기본 허용
  assert.deepEqual(verdictOf(home, 'nobody/none'), ['merge', 'allowed']); // 막을 브랜치가 없으니 대상 브랜치를 몰라도 허용
  assert.equal(evaluateGithub(home, 'site').verdict.reason, 'setup-needed');
});

test('설정 쓰기: 칸 일부만 바꾸고, --clear로 칸을 지우고, 원장에 이전·이후가 남고, 잘못된 값은 거절', () => {
  const home = home0();
  const records = [];
  const record = e => records.push(e);
  set(home, 'Acme/Site.git', {deployBranch: 'main', nightMerge: '금지', record, now: () => 't1'});
  set(home, 'acme/site', {nightMerge: '허용', record, now: () => 't2'}); // deployBranch는 그대로
  assert.deepEqual(readPolicy(home).repos['acme/site'], {deployBranch: 'main', nightMerge: '허용', requiredChecks: null, mergeGate: null, at: 't2', by: '사람'});
  set(home, 'acme/site', {clear: 'nightMerge', record});
  assert.equal(readPolicy(home).repos['acme/site'].nightMerge, null);
  assert.deepEqual(records.map(r => [r.kind, r.repo, r.before, r.after]), [
    ['autopilot-repo-policy', 'acme/site', {deployBranch: null, nightMerge: null, requiredChecks: null, mergeGate: null}, {deployBranch: 'main', nightMerge: '금지', requiredChecks: null, mergeGate: null}],
    ['autopilot-repo-policy', 'acme/site', {deployBranch: 'main', nightMerge: '금지', requiredChecks: null, mergeGate: null}, {deployBranch: 'main', nightMerge: '허용', requiredChecks: null, mergeGate: null}],
    ['autopilot-repo-policy', 'acme/site', {deployBranch: 'main', nightMerge: '허용', requiredChecks: null, mergeGate: null}, {deployBranch: 'main', nightMerge: null, requiredChecks: null, mergeGate: null}]]);
  set(home, 'acme/site', {clear: 'deployBranch'});
  assert.deepEqual(readPolicy(home).repos, {}); // 모든 칸이 비면 줄이 사라진다
  assert.equal((fs.statSync(policyPath(home)).mode & 0o777), 0o600);
  assert.throws(() => set(home, 'acme/site', {}), /바꿀 칸이 없습니다: --deploy-branch, --auto-merge, --required-checks, --merge-gate, --clear/);
  assert.throws(() => set(home, 'acme/site', {deployBranch: 'main (설명)'}), /deployBranch는/);
  assert.throws(() => set(home, 'acme/site', {nightMerge: 'merge'}), /허용\|금지/);
  assert.throws(() => set(home, 'acme/site', {clear: 'at'}), /지울 칸/);
  assert.throws(() => set(home, 'acme/site', {deployBranch: 'main', clear: 'deployBranch'}), /같은 칸/);
  for (const bad of ['site', 'a/b/c', '../x']) assert.throws(() => set(home, bad, {deployBranch: 'main'}), /GitHub 소유자\/이름/, bad);
});

test('3. 온톨로지 문서가 빈 칸을 채우고, 카단 설정이 칸별로 문서를 이기고, 칸마다 출처가 보인다', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'site', 'remote: Acme/Site (비공개)\ndeploy_branch: main\nnight_merge: 허용');
  link(home, onto);
  const card_ = evaluateGithub(home, 'acme/site');
  assert.deepEqual(card_.effective, {deployBranch: {value: 'main', from: 'ontology'}, nightMerge: {value: '허용', from: 'ontology'}});
  assert.deepEqual(card_.card, {id: 'site', path: 'notes/site.md', deployBranch: 'main', nightMerge: '허용'});
  assert.deepEqual(verdictOf(home, 'acme/site', 'main'), ['hold', 'deploy-branch']);
  set(home, 'acme/site', {deployBranch: '없음'}); // 한 칸만 설정: 다른 칸은 문서
  const mixed = evaluateGithub(home, 'acme/site', {baseBranch: 'main'});
  assert.deepEqual(mixed.effective, {deployBranch: {value: '없음', from: 'kadan'}, nightMerge: {value: '허용', from: 'ontology'}});
  assert.deepEqual([mixed.verdict.action, mixed.verdict.reason], ['merge', 'allowed']);
  set(home, 'acme/site', {nightMerge: '금지'});
  assert.deepEqual(verdictOf(home, 'acme/site', 'dev'), ['hold', 'night-merge-forbidden']);
  // 문서가 없고 설정도 안 채운 칸은 출처가 null이다
  assert.deepEqual(evaluateGithub(home, 'acme/none').effective, {deployBranch: {value: null, from: null}, nightMerge: {value: null, from: null}});
  // 링크를 치우면 그 문서는 더 읽지 않는다
  fs.unlinkSync(path.join(home, 'ontology', 'notes'));
  assert.equal(evaluateGithub(home, 'acme/site').card, null);
});

test('4. 문서가 못 읽히는데 설정이 두 칸을 다 채우면 설정으로 판정, 한 칸만 채우면 setup-needed', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'dup1', 'remote: acme/app\ndeploy_branch: main');
  card(onto, 'dup2', 'remote: acme/app\ndeploy_branch: develop'); // 문서 둘 → 못 읽힘
  link(home, onto);
  assert.match(evaluateGithub(home, 'acme/app').verdict.detail, /문서가 여럿/);
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'setup-needed']);
  set(home, 'acme/app', {deployBranch: 'main'});
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'setup-needed']); // nightMerge 칸이 못 읽힘
  set(home, 'acme/app', {nightMerge: '허용'});
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/app', 'main'), ['hold', 'deploy-branch']);
  // 문서 한 장의 deploy_branch 칸만 못 읽히면 그 칸만 설정이 대신한다
  card(onto, 'odd', 'remote: acme/odd\ndeploy_branch: main push 때\nnight_merge: 허용');
  assert.match(evaluateGithub(home, 'acme/odd').verdict.detail, /deploy_branch 형식/);
  set(home, 'acme/odd', {deployBranch: '없음'});
  assert.deepEqual(verdictOf(home, 'acme/odd', 'main'), ['merge', 'allowed']);
});

test('5. 예전 merge|hold 저장값(맨 이름 키 포함)은 legacy로만 보이고 판정에 쓰지 않으며, 다시 써도 지우지 않는다. auto는 빠진다', () => {
  const home = home0();
  const entry = {value: 'hold', at: 't', by: '사람'};
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 1, repos: {site: entry, 'acme/old': {...entry, value: 'merge'}, gone: {...entry, value: 'auto'}}}));
  const policy = readPolicy(home);
  assert.equal(policy.corrupt, null);
  assert.deepEqual(policy.repos, {});
  assert.deepEqual(Object.keys(policy.legacy).sort(), ['acme/old', 'site']);
  assert.deepEqual(verdictOf(home, 'acme/old', 'main'), ['merge', 'allowed']); // 예전 merge는 무시(값 없음 = 허용)
  // 예전 hold도 같다: 옛 형식은 판정에 쓰지 않으므로 값 없음으로 읽혀 허용이 된다(예전에는 setup-needed 보류였다). 목록에서 '다시 설정 필요'로 따로 보인다.
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 1, repos: {'acme/held': {...entry, value: 'hold'}}}));
  assert.deepEqual(verdictOf(home, 'acme/held', 'main'), ['merge', 'allowed']);
  assert.deepEqual(listRepos(home, [], {origin: () => null}).legacy.map(l => [l.name, l.value]), [['acme/held', 'hold']]);
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 1, repos: {site: entry, 'acme/old': {...entry, value: 'merge'}, gone: {...entry, value: 'auto'}}}));
  const out = listRepos(home, [], {origin: () => null});
  assert.deepEqual(out.legacy, [{name: 'acme/old', value: 'merge', at: 't', by: '사람'}, {name: 'site', value: 'hold', at: 't', by: '사람'}]);
  assert.match(autopilotCommand(['repo', 'list'], {}, {home, by: '사람', deps: {readWorks: () => [], origin: () => null}}), /옛 형식 저장값\(판정에 쓰지 않음\): site = hold/);
  set(home, 'acme/new', {deployBranch: 'main'});
  const file = JSON.parse(fs.readFileSync(policyPath(home), 'utf8'));
  assert.equal(file.version, 2);
  assert.deepEqual([Object.keys(file.legacy).sort(), Object.keys(file.repos)], [['acme/old', 'site'], ['acme/new']]);
});

test('정책 파일 손상: 쓰기 거절(파일 그대로), 읽기는 setup-needed, 문구에 홈 경로 없음, 쓰기 거절은 CLI용으로 경로를 붙인다', () => {
  const home = home0();
  fs.writeFileSync(policyPath(home), '{깨진');
  assert.throws(() => set(home, 'acme/site', {deployBranch: 'main'}), error => error.message.includes(policyPath(home)) && !error.httpMessage.includes(home));
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), '{깨진');
  const info = evaluateGithub(home, 'acme/site');
  assert.deepEqual([info.verdict.action, info.verdict.reason], ['hold', 'setup-needed']);
  assert.match(info.verdict.detail, /손상/);
  assert.ok(!JSON.stringify(info).includes(home));
  for (const repos of [{'acme/site': {deployBranch: 'zzz zzz'}}, {'a/b/c': {deployBranch: 'main'}}, {'Acme/Site': {deployBranch: 'main'}}, {'acme/site': {nightMerge: 'merge'}}]) {
    fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos}));
    assert.ok(readPolicy(home).corrupt, JSON.stringify(repos));
  }
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos: {}, cards: ['상대/경로']}));
  assert.equal(readPolicy(home).corrupt, null); // 예전 cards 칸은 읽지도 검사하지도 않는다
});

test('정책: 읽기 권한 오류·임시 파일 쓰기 실패 문구에도 절대 경로가 없다', () => {
  const home = tmp('kadan-repo-policy-');
  set(home, 'acme/site', {deployBranch: 'main'});
  fs.chmodSync(policyPath(home), 0o000);
  try {
    const {corrupt} = readPolicy(home);
    assert.match(corrupt, /autopilot-repo-policy\.json \(EACCES\)/);
    assert.ok(!corrupt.includes(home), corrupt);
  } finally { fs.chmodSync(policyPath(home), 0o600); }
});

test('정책 파일이 깨진 심볼릭 링크면 손상이다: 파일 없음은 빈 정책, 정상 링크는 가리키는 내용을 읽는다', () => {
  const home = home0(), file = policyPath(home), target = path.join(tmp('kadan-policy-target-'), 'policy.json');
  const seen = () => { const d = decide(home, 'acme/app', 'main'); return [readPolicy(home).corrupt === null, d.action, d.reason, d.mergeGate]; };
  assert.deepEqual(seen(), [true, 'merge', 'allowed', 'relaxed']);
  fs.symlinkSync(target, file);
  assert.deepEqual(seen(), [false, 'hold', 'setup-needed', 'strict']);
  const {corrupt} = readPolicy(home);
  assert.match(corrupt, /autopilot-repo-policy\.json \(ENOENT\)/);
  for (const dir of [home, path.dirname(target)]) assert.ok(!corrupt.includes(dir), corrupt);
  for (const fields of [{deployBranch: 'main'}, {mergeGate: 'relaxed'}, {clear: 'mergeGate'}])
    assert.throws(() => set(home, 'acme/app', fields), /손상/);
  assert.equal(fs.readlinkSync(file), target);
  assert.ok(!fs.existsSync(target));
  assert.equal(policyEvents(home).length, 0);
  fs.writeFileSync(target, JSON.stringify({version: 2, repos: {'acme/app': {mergeGate: 'strict'}}}));
  assert.deepEqual(seen(), [true, 'merge', 'allowed', 'strict']);
});

test('remote·deploy_branch 읽기 형식(재사용): 세 형식, 낱말 하나·짝 목록, 설명 글은 못 읽음', () => {
  assert.equal(parseRemote('github.com/Acme/Site (공개)'), 'acme/site');
  assert.equal(parseRemote('git@github-personal:Acme/Site.git (비공개)'), 'acme/site');
  assert.equal(parseRemote('Acme/Site (비공개)'), 'acme/site');
  // 흔한 주소 꼴(2026-11-23 검수): https(끝 .git·/ 허용)·ssh://
  for (const form of ['https://github.com/Acme/Site', 'https://github.com/Acme/Site.git', 'http://www.github.com/Acme/Site/', 'https://github.com/acme/site.git/', 'ssh://git@github.com/Acme/Site.git', 'git@github.com:Acme/Site.git', 'github.com/Acme/Site.git'])
    assert.equal(parseRemote(`${form} (설명)`), 'acme/site', form);
  for (const none of ['없음 (원격 저장소 미연결)', 'Acme 조직 (a-web, b-web)', 'https://gitlab.com/acme/site', 'https://github.com/acme', 'https://github.com/a/b/c', 'acme', 'a/b/c', '', undefined])
    assert.equal(parseRemote(none), null, String(none));
  assert.deepEqual(parseDeployBranch('main (설명. (괄호) 중첩)'), {kind: 'word', value: 'main'});
  assert.deepEqual(parseDeployBranch('{Acme/Web: main, Acme/Admin: 없음}'), {kind: 'map', map: {'acme/web': 'main', 'acme/admin': '없음'}});
  assert.equal(parseDeployBranch(undefined), null);
  for (const bad of ['acme-web=main (머지되면 운영 자동 배포). acme-admin=없음 — 설명', '없음 — 설명이 괄호 없이 이어짐', 'main push 때', '', '{}', '{Acme/Web: main',
    '{web: main}', '{Acme/Web: main, acme/web: 없음}', '{Acme/Web: main (설명)}', 'main, develop'])
    assert.deepEqual(parseDeployBranch(bad), {kind: 'unreadable'}, bad);
});

test('8. 문서 찾기·우산 문서·엄격 읽기: 짝 목록이 remote보다 먼저, 목록에 없는 키는 못 찾고, night_merge는 문서 전체에 적용', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'umb', 'deploy_branch: {Acme/Web: main, Acme/Admin: 없음}\nnight_merge: 금지');
  card(onto, 'plain', 'remote: git@github.com:Acme/Plain.git\ndeploy_branch: 없음');
  card(onto, 'noremote', 'remote: 없음 (원격 미연결)\ndeploy_branch: main');
  link(home, onto);
  assert.deepEqual(['acme/web', 'acme/admin'].map(g => verdictOf(home, g, 'dev')[1]), ['night-merge-forbidden', 'night-merge-forbidden']);
  assert.deepEqual(verdictOf(home, 'ACME/PLAIN.git', 'main'), ['merge', 'allowed']);
  assert.equal(evaluateGithub(home, 'acme/other').card, null); // 목록에도 remote에도 없음
  assert.equal(decide(home, 'acme/plain', 'main').card, 'plain');
  const rows = listRepos(home, [], {origin: () => null}).repos;
  assert.deepEqual(rows.map(r => r.github), ['acme/admin', 'acme/plain', 'acme/web']); // 온톨로지 문서에서 읽힌 키
  // 판정 칸 엄격 읽기(검수 F1): 형식 틀림·중복은 못 읽음 → setup-needed, 정상 카드는 그대로
  const strict = fields => {
    const d = tmp('kadan-strict-'), h = home0();
    write(d, 'app.md', `---\ntype: project\nremote: Acme/App\n${fields}\n---\n`);
    link(h, d);
    return [h, evaluateGithub(h, 'acme/app', {baseBranch: 'dev'}).verdict];
  };
  for (const bad of ['deploy_branch: main\nnight_merge: 금지\nnight_merge: 허용', 'deploy_branch: main\n  night_merge: 허용', 'deploy_branch: main\n"night_merge": 금지',
    'Deploy_Branch: main', 'deploy_branch: main\nnight_merge: 모름', 'deploy_branch: main\nnight_merge:'])
    assert.equal(strict(bad)[1].reason, 'setup-needed', bad);
  assert.deepEqual(strict('deploy_branch: main')[1].reason, 'allowed'); // night_merge 칸이 아예 없으면 허용
  assert.match(strict('deploy_branch: main\nnight_merge: 금지\nnight_merge: 허용')[1].detail, /줄 \d+·\d+/);
  // 연결한 폴더가 사라지면(깨진 링크) 조용히 건너뛰지 않고 못 읽힘이다(절대 경로 없는 문구)
  fs.rmSync(onto, {recursive: true});
  const gone = evaluateGithub(home, 'acme/plain');
  assert.equal(gone.verdict.reason, 'setup-needed');
  assert.match(gone.verdict.detail, /온톨로지 문서 1건을 읽지 못함/);
  assert.ok(!JSON.stringify(gone).includes(onto));
});

test('목록: 설정 키·온톨로지 문서 키·업무 저장소(git origin)를 합치고, 각 줄 판정은 decideNightMerge와 같다', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'a', 'remote: acme/a\ndeploy_branch: main');
  link(home, onto);
  set(home, 'acme/saved', {deployBranch: '없음'});
  const origins = {'/work/site': 'acme/site', '/work/a': 'acme/a'};
  const works = [{key: 'site/w1', repoPath: '/work/site'}, {key: 'a/w2', repoPath: '/work/a'}, {key: 'x/w3', repoPath: '/work/none'}, {key: 'rel/w4', repoPath: 'relative'}];
  const out = listRepos(home, works, {origin: p => origins[p] ?? null});
  assert.deepEqual(out.repos.map(r => [r.github, r.repo]), [['acme/a', 'a'], ['acme/saved', null], ['acme/site', 'site']]);
  for (const row of out.repos) {
    assert.deepEqual([row.verdict.action, row.verdict.reason], verdictOf(home, row.github, 'zzz-other'));
    if (row.verdict.exceptBranch) assert.deepEqual(verdictOf(home, row.github, row.verdict.exceptBranch), ['hold', 'deploy-branch']);
  }
  // 값이 없는 저장소(acme/site·acme/ok-none)는 허용이라 설정 필요 줄이 나오지 않는다. 못 읽은 것만 나온다(아래 F1 시험).
  assert.deepEqual(setupNeededLines(out.repos.concat(evaluateGithub(home, 'acme/ok-none'))), []);
  assert.deepEqual(verdictOf(home, 'acme/site', 'main'), ['merge', 'allowed']);
});

test('autopilotGuard: 켜짐+역할 세션의 autopilot repo 쓰기는 거절, 읽기는 통과, 꺼짐·사람은 통과. autopilot source는 더 이상 규칙이 없다', () => {
  const home = tmp('kadan-repo-guard-');
  const env = {KADAN_ROLE: 'a-작업자'};
  const call = (args, flags = {}, e = env) => autopilotGuard({command: 'autopilot', args, flags, home, env: e});
  call(['repo', 'acme/kadan'], {'deploy-branch': 'main'}); // 꺼져 있으면 통과
  autopilotOn(home);
  assert.throws(() => call(['repo', 'acme/kadan'], {'deploy-branch': 'main'}), error => error.exitCode === 2 && /autopilot repo acme\/kadan/.test(error.message));
  for (const args of [['repo'], ['repo', 'list'], ['repo', 'show', 'acme/kadan'], ['source']]) call(args); // source는 명령 쪽에서 모르는 하위 명령 오류가 난다
  call(['repo', 'acme/kadan'], {'deploy-branch': 'main'}, {}); // 사람(역할 없음)
});

test('CLI 실행: 설정 저장, autopilot source는 없어짐, 켜짐+역할 세션은 종료 2·저장 안 됨, 읽기는 통과, 예전 merge|hold는 거절', () => {
  const home = tmp('kadan-repo-cli2-');
  const onto = tmp('kadan-onto-');
  card(onto, 'site', 'remote: acme/site\ndeploy_branch: main');
  link(home, onto);
  const run = (argv, role) => spawnSync(process.execPath, [CLI, ...argv], {
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: role ?? ''}, encoding: 'utf8', timeout: 20_000});
  for (const argv of [['autopilot', 'source'], ['autopilot', 'source', '--cards', onto], ['autopilot', 'source', '--clear']]) {
    const gone = run(argv);
    assert.equal(gone.status, 1, argv.join(' '));
    assert.match(gone.stderr, /알 수 없는 autopilot 명령/);
  }
  assert.ok(!fs.existsSync(policyPath(home)));
  const saved = run(['autopilot', 'repo', 'Acme/Site', '--night-merge', '금지']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /nightMerge 금지/);
  assert.match(saved.stdout, /온톨로지 문서 notes\/site\.md/);
  assert.ok(!saved.stdout.includes(onto) && !saved.stdout.includes(home));
  assert.match(saved.stdout, /최종 판정 Autopilot 중 자동 머지 안 함 \(night-merge-forbidden\)/);
  assert.equal(run(['autopilot', 'repo', 'acme/site', 'hold']).status, 1); // 예전 merge|hold 쓰기는 없다
  assert.equal(run(['autopilot', 'repo', 'acme/site', '--deploy-branch']).status, 1); // 값 없음
  autopilotOn(home);
  const before = fs.readFileSync(policyPath(home), 'utf8');
  const denied = run(['autopilot', 'repo', 'acme/kadan', '--deploy-branch', 'main'], 'a-작업자');
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /Autopilot이 켜져 있어/);
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
  assert.equal(run(['autopilot', 'repo', 'list'], 'a-작업자').status, 0);
});

test('별칭: --auto-merge는 --night-merge와 같은 저장·원장 기록, 함께 주면 종료 2, 값 없음·잘못된 값 거절, 켜진 동안 역할 세션은 똑같이 거절', () => {
  const run = (home, argv, role) => spawnSync(process.execPath, [CLI, ...argv], {
    env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: role ?? ''}, encoding: 'utf8', timeout: 20_000});
  // 시각·고유값을 뺀 정책 원장 줄 모양과 저장 결과(시각 칸 제외)만 견준다.
  const shape = home => ({
    saved: Object.fromEntries(Object.entries(readPolicy(home).repos['acme/site']).filter(([k]) => k !== 'at')),
    ledger: readLedger(home).filter(e => e.kind === 'autopilot-repo-policy').map(({repo, before, after, by}) => ({repo, before, after, by})),
  });
  const homes = {new: tmp('kadan-alias-new-'), old: tmp('kadan-alias-old-')};
  for (const value of ['금지', '허용']) {
    assert.equal(run(homes.new, ['autopilot', 'repo', 'acme/site', '--auto-merge', value]).status, 0);
    assert.equal(run(homes.old, ['autopilot', 'repo', 'acme/site', '--night-merge', value]).status, 0);
    assert.deepEqual(shape(homes.new), shape(homes.old), value);
  }
  assert.equal(shape(homes.new).saved.nightMerge, '허용'); // 같은 저장 칸(nightMerge)
  assert.equal(shape(homes.new).ledger.length, 2);
  // 새 이름으로 쓴 결과가 같은 출력(저장 줄·판정 줄)으로 보이고 사용법은 새 이름을 먼저, 옛 이름도 받는다고 알린다.
  const usage = run(homes.new, ['autopilot', 'repo']).stdout;
  assert.match(usage, /--auto-merge 허용\|금지 \(옛 이름 --night-merge도 받음\)/);
  assert.ok(usage.indexOf('--auto-merge') < usage.indexOf('--night-merge'));
  // 둘 다 주면 거절(종료 2), 어느 쪽 값도 저장되지 않는다. 순서를 바꿔도 같고, 값이 같아도 거절한다.
  const home = tmp('kadan-alias-both-');
  for (const argv of [['--auto-merge', '금지', '--night-merge', '허용'], ['--night-merge', '허용', '--auto-merge', '금지'], ['--auto-merge', '허용', '--night-merge', '허용'],
    ['--auto-merge', '허용', '금지', '--night-merge', '금지']]) { // 마지막: 값이 둘이어도 함께-거절이 먼저(종료 2)
    const both = run(home, ['autopilot', 'repo', 'acme/site', ...argv]);
    assert.equal(both.status, 2, argv.join(' '));
    assert.match(both.stderr, /함께 줄 수 없습니다/);
  }
  // 등호 형태(`--이름=값`)는 공통 해석기가 `이름=값`이라는 다른 키로 만들어 위 검사를 지나친다(검수 재현). 쓰기 전에 거절한다: 종료 2, 쓰기 0.
  for (const argv of [['--night-merge=금지', '--auto-merge', '허용'], ['--auto-merge=금지', '--night-merge', '허용'],
    ['--night-merge=금지'], ['--auto-merge=허용'], ['--night-merge=금지', '--deploy-branch', 'main'], ['--auto-merge=금지', '--auto-merge', '허용']]) {
    const eq = run(home, ['autopilot', 'repo', 'acme/site', ...argv]);
    assert.equal(eq.status, 2, argv.join(' '));
    assert.match(eq.stderr, /형태는 받지 않습니다/, argv.join(' '));
  }
  assert.ok(!fs.existsSync(policyPath(home)));
  assert.equal(readLedger(home).filter(e => e.kind === 'autopilot-repo-policy').length, 0);
  // 값 없음·잘못된 값·값 둘은 옛 플래그와 똑같이 거절된다.
  for (const flag of ['--auto-merge', '--night-merge']) {
    const none = run(home, ['autopilot', 'repo', 'acme/site', flag]);
    assert.equal(none.status, 1, flag);
    assert.match(none.stderr, new RegExp(`${flag}에는 값이 하나 필요`));
    const bad = run(home, ['autopilot', 'repo', 'acme/site', flag, 'merge']);
    assert.equal(bad.status, 1, flag);
    assert.match(bad.stderr, /허용\|금지/);
    assert.equal(run(home, ['autopilot', 'repo', 'acme/site', flag, '허용', '금지']).status, 1, flag); // 값 둘: 예전 merge|hold 쓰기 거절과 같은 길
  }
  assert.ok(!fs.existsSync(policyPath(home)));
  // 켜진 동안 역할 세션은 새 이름으로도 옛 이름과 똑같이 거절된다(위치 인자 기준 거절이라 플래그와 무관). 저장은 그대로다.
  autopilotOn(home);
  assert.equal(run(home, ['autopilot', 'repo', 'acme/kadan', '--deploy-branch', 'main'], 'a-작업자').status, 2);
  const outputs = ['--auto-merge', '--night-merge'].map(flag => run(home, ['autopilot', 'repo', 'acme/kadan', flag, '허용'], 'a-작업자'));
  for (const denied of outputs) { assert.equal(denied.status, 2, denied.stderr); assert.match(denied.stderr, /Autopilot이 켜져 있어/); }
  assert.equal(outputs[0].stderr, outputs[1].stderr);
  assert.ok(!fs.existsSync(policyPath(home)));
  assert.equal(run(home, ['autopilot', 'repo', 'list'], 'a-작업자').status, 0);
});

function fakeReq(method, pathname, {body = '', remote = false, origin, host = '127.0.0.1:1'} = {}) {
  const chunks = body ? [Buffer.from(body)] : [];
  return {method, url: pathname, headers: {host, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...(origin ? {origin} : {})}, kadanRemote: remote || undefined,
    async *[Symbol.asyncIterator]() { yield* chunks; }};
}
async function call(handler, req) {
  const out = {status: null, body: ''};
  const res = {writeHead(status) { out.status = status; }, end(text = '') { out.body += text; }};
  const handled = await handler.handle(req, res, new URL(req.url, 'http://127.0.0.1'));
  return {handled, ...out};
}
const form = (handler, fields) => new URLSearchParams({token: handler.token, ...fields}).toString();

test('7. API: GET 모양(원문 예)·절대 경로 없음, POST는 칸 일부만 바꾸고 기존 거절(토큰·출처·원격 405·Autopilot 켜짐 409)은 그대로', async () => {
  const home = tmp('kadan-repo-api-');
  const onto = tmp('kadan-onto-');
  card(onto, 'shop', 'remote: Acme/Shop (비공개)\ndeploy_branch: main');
  card(onto, 'umb', 'deploy_branch: {Acme/Web: main, Acme/Admin: 없음}\nnight_merge: 금지');
  write(onto, 'account.md', '---\ntype: account\nremote: acme/shop\nnight_merge: 금지\n---\n'); // 다른 type은 영향 없음
  link(home, onto);
  const handler = createCenterHandler(home);
  const get = JSON.parse((await call(handler, fakeReq('GET', '/api/autopilot/repos'))).body);
  assert.deepEqual(Object.keys(get), ['corrupt', 'repos', 'legacy', 'sources', 'unreadable']);
  assert.deepEqual(get.sources, {ontology: {exists: true, files: 3, projects: 2, unreadable: 0}});
  const shop = get.repos.find(r => r.github === 'acme/shop');
  assert.deepEqual(shop, {github: 'acme/shop', repo: null,
    settings: {deployBranch: null, nightMerge: null, requiredChecks: null, mergeGate: null, at: null, by: null},
    card: {id: 'shop', path: 'notes/shop.md', deployBranch: 'main', nightMerge: null},
    effective: {deployBranch: {value: 'main', from: 'ontology'}, nightMerge: {value: null, from: null}},
    verdict: {action: 'merge', reason: 'allowed', detail: null, exceptBranch: 'main'}});
  assert.deepEqual(get.repos.filter(r => r.github.startsWith('acme/') && r.github !== 'acme/shop').map(r => [r.github, r.verdict.reason]),
    [['acme/admin', 'night-merge-forbidden'], ['acme/web', 'night-merge-forbidden']]);
  assert.ok(!JSON.stringify(get).includes(onto) && !JSON.stringify(get).includes(home));

  const post = (fields, opts) => call(handler, fakeReq('POST', '/api/autopilot/repos', {body: form(handler, fields), ...opts}));
  assert.equal((await call(handler, fakeReq('POST', '/api/autopilot/repos', {body: new URLSearchParams({repo: 'acme/site', deployBranch: 'main'}).toString()}))).status, 403); // 토큰 없음
  assert.equal((await post({repo: 'acme/site', deployBranch: 'main'}, {origin: 'http://evil.example'})).status, 403);
  assert.equal((await post({repo: 'acme/site', deployBranch: 'main'}, {remote: true})).status, 405);
  assert.deepEqual(readPolicy(home).repos, {});
  assert.equal((await post({repo: 'Acme/Site.git', deployBranch: 'main'})).status, 200);
  assert.equal((await post({repo: 'acme/site', nightMerge: '금지', deployBranch: ''})).status, 200); // 빈 값은 그대로 둔다
  assert.deepEqual(readPolicy(home).repos['acme/site'], {deployBranch: 'main', nightMerge: '금지', requiredChecks: null, mergeGate: null, at: readPolicy(home).repos['acme/site'].at, by: '사람'});
  for (const bad of [{repo: 'acme/site', nightMerge: 'merge'}, {repo: 'site', deployBranch: 'main'}, {repo: 'acme/site', deployBranch: 'a b'}, {repo: 'acme/site'}]) {
    assert.equal((await post(bad)).status, 409, JSON.stringify(bad));
  }
  assert.equal((await call(handler, fakeReq('POST', '/api/autopilot/sources', {body: form(handler, {cards: '/x'})}))).handled, false); // 연결 바꾸기는 API로 열지 않는다
  autopilotOn(home);
  const blocked = await post({repo: 'acme/site', deployBranch: 'dev'});
  assert.equal(blocked.status, 409);
  assert.match(blocked.body, /Autopilot이 켜진 동안은 바꿀 수 없음/);
  assert.equal(readPolicy(home).repos['acme/site'].deployBranch, 'main');
});

test('POST 오류 응답에는 절대 경로·OS 원문이 없다(손상 파일, 임시 파일 쓰기 실패)', async () => {
  const home = tmp('kadan-repo-post-corrupt-');
  fs.writeFileSync(policyPath(home), '{bad');
  const handler = createCenterHandler(home);
  const r = await call(handler, fakeReq('POST', '/api/autopilot/repos', {body: form(handler, {repo: 'acme/app', deployBranch: 'main'})}));
  assert.equal(r.status, 409);
  assert.ok(!r.body.includes(home), r.body);
  assert.match(r.body, /autopilot-repo-policy\.json[\s\S]*JSON 구문 오류/);
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), '{bad');
  const home2 = tmp('kadan-repo-post-eisdir-');
  fs.mkdirSync(`${policyPath(home2)}.${process.pid}.tmp`);
  const handler2 = createCenterHandler(home2);
  const r2 = await call(handler2, fakeReq('POST', '/api/autopilot/repos', {body: form(handler2, {repo: 'acme/app', deployBranch: 'main'})}));
  assert.equal(r2.status, 409);
  assert.equal(r2.body, 'Autopilot 저장소 정책 처리 실패(EISDIR)');
});

test('아침 요약: 배포 저장소 보류 PR이 근거 파일과 함께 따로 보인다', () => {
  const T0 = Date.parse('2026-11-03T14:00:00.000Z');
  const start = {kind: 'autopilot', phase: 'on', by: '사람', text: '밤', viaChat: false, t: new Date(T0).toISOString(), until: new Date(T0 + 8 * 3600_000).toISOString(), to: [], delivered: []};
  const hold = {kind: 'autopilot-note', noteKind: 'hold', text: '사이트 PR 보류', by: 'a-감독', t: new Date(T0 + 60_000).toISOString(),
    holdKind: 'deploy-repo', pr: 'site#7', reason: 'vercel.json'};
  const s = summarizeAutopilot({start, phase: 'expired', endedAt: T0 + 8 * 3600_000, entries: [hold], decisionEvents: [], readBody: () => null});
  assert.match(s.text, /배포 저장소 보류[^\n]*site#7[^\n]*근거: vercel\.json/);
  assert.equal(s.counts.noteHolds['deploy-repo'], 1);
});

test('예전 정책 파일의 cards 칸은 판정에 쓰지 않고, 다시 써도 지우지 않는다', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'app', 'remote: acme/app\ndeploy_branch: main\nnight_merge: 금지');
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos: {}, cards: [onto]}));
  assert.equal(readPolicy(home).corrupt, null);
  assert.equal(evaluateGithub(home, 'acme/app').card, null); // 예전에 연결했던 폴더는 읽지 않는다
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['merge', 'allowed']); // 옛 cards는 안 읽으니 값 없음 = 허용
  set(home, 'acme/app', {deployBranch: 'main'});
  assert.deepEqual(JSON.parse(fs.readFileSync(policyPath(home), 'utf8')).cards, [onto]);
  assert.deepEqual(listRepos(home, [], {origin: () => null}).sources, {ontology: NO_ONTOLOGY});
});

// ---- PR #333 검수 F1·F3 (읽지 못한 문서는 "없음"이 아니다 / 문서 예시)를 온톨로지 폴더로 옮김 ----
// 금지 카드 하나와 카단 설정(deployBranch만 채움)을 만들고, 그 카드를 망가뜨린 뒤 판정한다.
const forbidSetup = (mutate) => {
  const home = home0(), dir = tmp('kadan-f1-');
  const file = path.join(dir, 'app.md');
  fs.writeFileSync(file, '---\ntype: project\nremote: acme/app\ndeploy_branch: main\nnight_merge: 금지\n---\n');
  link(home, dir);
  set(home, 'acme/app', {deployBranch: '없음'});
  mutate?.(file);
  return home;
};

test('F1. 읽지 못한 문서는 없는 문서가 아니다: 앞머리 손상·권한 오류·remote 형식 틀림이면 두 칸을 다 못 채운 저장소는 setup-needed', () => {
  const cases = {
    '닫는 --- 없음': f => fs.writeFileSync(f, '---\ntype: project\nremote: acme/app\nnight_merge: 금지\n'),
    '권한 오류': f => fs.chmodSync(f, 0o000),
    'remote 키 형식 틀림': f => fs.writeFileSync(f, '---\ntype: project\nremote : acme/app\nnight_merge: 금지\n---\n'),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const home = forbidSetup(mutate);
    const d = decide(home, 'Acme/App.git/', 'dev');
    assert.deepEqual([d.action, d.reason], ['hold', 'setup-needed'], name);
    assert.match(evaluateGithub(home, 'acme/app').verdict.detail, /온톨로지 문서 1건을 읽지 못함/, name);
    assert.ok(!evaluateGithub(home, 'acme/app').verdict.detail.includes(os.tmpdir()), name);
    // 다른 저장소도(그 문서가 누구 것인지 모르니) 두 칸을 설정으로 다 정하지 않았으면 보류
    assert.deepEqual(verdictOf(home, 'acme/other', 'dev'), ['hold', 'setup-needed'], name);
    // 반대 대조: 두 칸을 설정으로 다 채우면 손상 문서가 있어도 설정대로
    set(home, 'acme/app', {deployBranch: 'main', nightMerge: '허용'});
    assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['merge', 'allowed'], name);
    assert.deepEqual(verdictOf(home, 'acme/app', 'main'), ['hold', 'deploy-branch'], name);
    set(home, 'acme/app', {nightMerge: '금지'});
    assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden'], name);
    for (const f of fs.readdirSync(path.join(home, 'ontology', 'notes'))) fs.chmodSync(path.join(home, 'ontology', 'notes', f), 0o600); // 임시 파일 권한 복원
  }
});

test('F1. 목록(GET·CLI)에 unreadable이 상대 경로·이유로 보이고 절대 경로는 없다', () => {
  const home = forbidSetup(f => fs.writeFileSync(f, '---\ntype: project\nremote: acme/app\n'));
  const out = listRepos(home, [], {origin: () => null});
  assert.deepEqual(out.unreadable, [{path: 'notes/app.md', reason: '앞머리를 읽을 수 없음'}]);
  assert.ok(!JSON.stringify(out).includes(os.tmpdir()));
  // deploy_branch 짝 목록 형식이 틀려도 읽지 못한 문서다
  const dir = tmp('kadan-f1-map-'), h2 = home0();
  card(dir, 'umb', 'deploy_branch: {Acme/Web: main, 깨짐');
  link(h2, dir);
  assert.deepEqual(listRepos(h2, [], {origin: () => null}).unreadable, [{path: 'notes/umb.md', reason: 'deploy_branch 짝 목록 형식이 틀림'}]);
});

test('우산 문서: remote가 자유 글이어도 짝 목록이 정상이면 못 읽음 0, 아니면 setup-needed', () => {
  const free = 'remote: Acme 조직 (web, admin)';
  // (가) 자유 글 remote + 정상 짝 목록: 못 읽음 0, 키 저장소는 문서 값대로, 값 없는 다른 저장소는 허용
  const dir = tmp('kadan-umb-ok-'), home = home0();
  card(dir, 'umb', `${free}\ndeploy_branch: {Acme/Web: 없음, Acme/Admin: main}\nnight_merge: 금지`);
  card(dir, 'plain', 'remote: acme/plain\ndeploy_branch: 없음');
  link(home, dir);
  assert.deepEqual(listRepos(home, [], {origin: () => null}).unreadable, []);
  assert.deepEqual(verdictOf(home, 'acme/web', 'dev'), ['hold', 'night-merge-forbidden']);
  assert.deepEqual(verdictOf(home, 'acme/other', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/plain', 'dev'), ['merge', 'allowed']);
  // (가-2) 정상 주소 remote는 짝 목록에 키가 없는 저장소를 찾을 때 계속 쓰인다: 문서의 금지가 적용되고, 배포 브랜치는 못 읽은 칸이다
  const d1 = tmp('kadan-umb-remote-'), h1 = home0();
  card(d1, 'umb', 'remote: acme/hub\ndeploy_branch: {Acme/Web: main}');
  link(h1, d1);
  assert.equal(evaluateGithub(h1, 'acme/hub', {baseBranch: 'dev'}).card.id, 'umb');
  assert.deepEqual(verdictOf(h1, 'acme/hub', 'dev'), ['hold', 'setup-needed']);
  setRepoPolicy(h1, {repo: 'acme/hub', deployBranch: '없음', by: 'kyle'});
  assert.deepEqual(verdictOf(h1, 'acme/hub', 'dev'), ['merge', 'allowed']);
  // (나) 자유 글 remote + 짝 목록 아님: 여전히 못 읽음 → 값 없는 저장소는 setup-needed
  const d2 = tmp('kadan-umb-word-'), h2 = home0();
  card(d2, 'one', `${free}\ndeploy_branch: 없음`);
  link(h2, d2);
  assert.deepEqual(listRepos(h2, [], {origin: () => null}).unreadable, [{path: 'notes/one.md', reason: 'remote 주소 형식을 읽을 수 없음'}]);
  assert.deepEqual(verdictOf(h2, 'acme/other', 'dev'), ['hold', 'setup-needed']);
  // (다) 자유 글 remote + 깨진 짝 목록: 못 읽음 → setup-needed
  const d3 = tmp('kadan-umb-broken-'), h3 = home0();
  card(d3, 'bad', `${free}\ndeploy_branch: {Acme/Web: main, 깨짐`);
  link(h3, d3);
  assert.deepEqual(listRepos(h3, [], {origin: () => null}).unreadable, [{path: 'notes/bad.md', reason: 'deploy_branch 짝 목록 형식이 틀림'}]);
  assert.deepEqual(verdictOf(h3, 'acme/other', 'dev'), ['hold', 'setup-needed']);
});

test('F1. 반대 대조: 정상 금지 문서는 hold, night_merge 칸이 정말 없는 정상 문서는 merge, 설정 main + 대상 main은 hold', () => {
  const home = forbidSetup();
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden']);
  assert.deepEqual(listRepos(home, [], {origin: () => null}).unreadable, []);
  const dir = tmp('kadan-f1-ok-'), h2 = home0();
  card(dir, 'ok', 'remote: acme/ok\ndeploy_branch: 없음');
  link(h2, dir);
  assert.deepEqual(verdictOf(h2, 'acme/ok', 'dev'), ['merge', 'allowed']);
  set(h2, 'acme/web', {deployBranch: 'main'});
  assert.deepEqual(verdictOf(h2, 'acme/web', 'main'), ['hold', 'deploy-branch']);
});

test('F3. 문서의 예시를 그대로 복사하면 의도대로 판정된다(night_merge 금지 → 보류)', () => {
  const doc = fs.readFileSync(new URL('../docs/autopilot-repo-cards.md', import.meta.url), 'utf8');
  const example = /```\n(---\n[\s\S]*?\n---)\n```/.exec(doc)[1].replace('github.com/소유자/이름', 'github.com/acme/app');
  const dir = tmp('kadan-f3-'), home = home0();
  write(dir, 'app.md', example + '\n');
  link(home, dir);
  assert.deepEqual(listRepos(home, [], {origin: () => null}).unreadable, []);
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden']);
  assert.equal(evaluateGithub(home, 'acme/app').effective.deployBranch.value, 'main');
  assert.match(doc, /`#` 주석은 지원하지 않는다/);
  assert.match(doc, /읽지 못한 문서가 하나라도 있으면, 두 칸을 카단 설정으로 다 정하지 않은 저장소는 설정 필요/);
});

// ---- 온톨로지 폴더 훑기 (PR C2a) ----
const onto = home => path.join(home, 'ontology');
const rels = ontology => ontology.cards.map(c => c.path).sort();

test('O1. 하위 폴더 문서를 읽고, 링크 폴더·링크 파일(폴더 밖을 가리키는 것 포함)을 따라간다. .git·node_modules·.md 아닌 파일은 건너뛴다', () => {
  const home = home0(), outside = tmp('kadan-outside-');
  card(path.join(onto(home), 'deep/er'), 'a', 'remote: acme/a\ndeploy_branch: main');
  card(outside, 'b', 'remote: acme/b\ndeploy_branch: 없음');
  card(outside, 'c', 'remote: acme/c\ndeploy_branch: 없음');
  fs.symlinkSync(outside, path.join(onto(home), 'linked-dir'));
  fs.symlinkSync(path.join(outside, 'c.md'), path.join(onto(home), 'deep', 'c-file.md'));
  card(path.join(onto(home), '.git'), 'skip1', 'remote: acme/s1');
  card(path.join(onto(home), 'node_modules/x'), 'skip2', 'remote: acme/s2');
  write(onto(home), 'memo.txt', '---\ntype: project\nremote: acme/txt\n---\n');
  const out = loadOntology(home);
  // 같은 실제 파일(outside/c.md)은 링크 경로가 둘이어도 한 번만 읽는다: 먼저 만나는 쪽(정렬 순서의 deep/c-file.md)이 남는다
  assert.deepEqual(rels(out), ['deep/c-file.md', 'deep/er/a.md', 'linked-dir/b.md']);
  assert.deepEqual(out.stats, {exists: true, files: 3, projects: 3, unreadable: 0});
  assert.deepEqual(verdictOf(home, 'acme/a', 'dev'), ['merge', 'allowed']); // 하위 폴더 문서(a는 main 배포)로 판정
  assert.deepEqual(verdictOf(home, 'acme/a', 'main'), ['hold', 'deploy-branch']);
});

test('O2. 순환 링크(a→b→a, 자기 자신)에서도 끝나고 같은 파일·폴더를 두 번 세지 않는다', () => {
  const home = home0();
  card(path.join(onto(home), 'a'), 'doc', 'remote: acme/doc\ndeploy_branch: 없음');
  fs.symlinkSync(path.join(onto(home), 'b'), path.join(onto(home), 'a', 'to-b'));
  fs.mkdirSync(path.join(onto(home), 'b'));
  fs.symlinkSync(path.join(onto(home), 'a'), path.join(onto(home), 'b', 'to-a'));
  fs.symlinkSync(path.join(onto(home), 'a', 'self'), path.join(onto(home), 'a', 'self')); // 자기 자신을 가리키는 링크
  fs.symlinkSync(onto(home), path.join(onto(home), 'a', 'root-again')); // 루트로 되돌아가는 링크
  fs.symlinkSync(path.join(onto(home), 'a'), path.join(onto(home), 'a-twin')); // 같은 폴더를 두 이름으로
  const out = loadOntology(home);
  assert.deepEqual(rels(out), ['a/doc.md']);
  assert.equal(out.stats.files, 1);
  // 자기 자신 링크는 stat이 실패(ELOOP)해 읽지 못함 1건이다: 판정은 안전 쪽
  assert.equal(out.unreadableCards.length, 1);
  assert.match(out.unreadableCards[0].reason, /읽을 수 없음/);
  assert.deepEqual(verdictOf(home, 'acme/doc', 'dev'), ['hold', 'setup-needed']);
});

test('O3. 상한(깊이·폴더·파일)을 넘으면 읽기를 멈추고 읽지 못함 1건, 판정은 안전 쪽. 상한은 주입해 작게 시험한다', () => {
  const mk = () => {
    const home = home0();
    for (const n of ['a', 'b', 'c']) card(path.join(onto(home), n), `doc-${n}`, `remote: acme/${n}\ndeploy_branch: 없음`);
    return home;
  };
  const home = mk();
  assert.equal(loadOntology(home).unreadable, null); // 기본 상한 안
  for (const [name, limits] of [['폴더', {depth: 8, dirs: 3, files: 100}], ['파일', {depth: 8, dirs: 100, files: 2}], ['깊이', {depth: 0, dirs: 100, files: 100}]]) {
    const out = loadOntology(home, {limits});
    assert.match(out.unreadable, /^온톨로지 폴더 상한 초과/, name);
    assert.equal(out.unreadableList.filter(u => u.path === null).length, 1, name);
    // 판정: 설정이 두 칸을 다 채우지 않은 저장소는 setup-needed
    const info = evaluateGithub(home, 'acme/a', {baseBranch: 'dev', ontology: out});
    assert.deepEqual([info.verdict.action, info.verdict.reason], ['hold', 'setup-needed'], name);
    assert.match(info.verdict.detail, /상한 초과/, name);
    assert.deepEqual(decideNightMerge(home, {github: 'acme/a', baseBranch: 'dev', ontology: out}).action, 'hold', name);
    assert.ok(!JSON.stringify(info).includes(home), name);
  }
  // 목록(API 값)에도 한 건으로 보이고, 설정이 두 칸을 다 채운 저장소는 설정대로 판정한다
  set(home, 'acme/a', {deployBranch: 'main', nightMerge: '허용'});
  const listed = listRepos(home, [], {origin: () => null, limits: {depth: 8, dirs: 3, files: 100}});
  assert.equal(listed.unreadable.length, 1);
  assert.deepEqual(listed.sources.ontology.unreadable, 1);
  assert.deepEqual(listed.repos.filter(r => r.github === 'acme/a').map(r => r.verdict.reason), ['allowed']);
});

test('O4. 다른 type 문서와 앞머리 없는 README는 읽고 무시하고, type 칸 없음·틀림·깨진 앞머리는 읽지 못함이다', () => {
  const home = home0();
  card(onto(home), 'ok', 'remote: acme/ok\ndeploy_branch: 없음');
  write(onto(home), 'accounts/acct.md', '---\ntype: account\nremote: acme/ok\nnight_merge: 금지\ndeploy_branch: main\n---\n');
  write(onto(home), 'devices/dev.md', '---\ntype: device\nnight_merge: 모름\nnight_merge: 두번\n---\n'); // 판정 칸이 틀려도 project가 아니면 무시
  write(onto(home), 'README.md', '# 안내\nremote: acme/ok\nnight_merge: 금지\n');
  write(onto(home), 'rule.md', '---\ntype: "rule"\n---\n');
  let out = loadOntology(home);
  assert.deepEqual(rels(out), ['ok.md']);
  assert.deepEqual(out.unreadableList, []);
  assert.deepEqual(verdictOf(home, 'acme/ok', 'main'), ['merge', 'allowed']); // account의 금지·main이 영향 없음
  assert.equal(listRepos(home, [], {origin: () => null}).sources.ontology.files, 5);
  // type 칸이 없는 앞머리 문서 → 읽지 못함(project 문서일 수도 있음)
  write(onto(home), 'maybe.md', '---\nremote: acme/maybe\ndeploy_branch: main\n---\n');
  out = loadOntology(home);
  assert.deepEqual(out.unreadableList, [{path: 'maybe.md', reason: 'type 칸이 없음'}]);
  assert.deepEqual(verdictOf(home, 'acme/ok', 'main'), ['hold', 'setup-needed']);
  set(home, 'acme/ok', {deployBranch: '없음', nightMerge: '허용'});
  assert.deepEqual(verdictOf(home, 'acme/ok', 'main'), ['merge', 'allowed']); // 설정이 두 칸을 다 채우면 설정대로
  // 그 밖의 type 문제: 중복·형식 틀림·project로 보이는 틀린 값·깨진 앞머리
  const bad = {'dup.md': '---\ntype: project\ntype: account\n---\n', 'form.md': '---\n"type" : project\n---\n', 'case.md': '---\ntype: Project\n---\n',
    'note.md': '---\ntype: project # 메모\n---\n', 'empty.md': '---\ntype:\n---\n', 'open.md': '---\ntype: account\n'};
  for (const [name, text] of Object.entries(bad)) { write(onto(home), name, text); fs.rmSync(path.join(onto(home), 'maybe.md'), {force: true}); }
  out = loadOntology(home);
  assert.deepEqual(out.unreadableList.map(u => u.path).sort(), Object.keys(bad).sort());
  // 괄호 설명이 붙은 project와 들여쓴 하위 type은 읽는다
  const h2 = home0();
  write(onto(h2), 'p.md', '---\ntype: project (카드)\nowner:\n  type: person\nremote: acme/p\ndeploy_branch: 없음\n---\n');
  assert.deepEqual([rels(loadOntology(h2)), loadOntology(h2).unreadableList], [['p.md'], []]);
});

test('O5. 깨진 링크와 권한 오류(폴더·파일)는 읽지 못함이고 판정은 안전 쪽이다', () => {
  const home = home0();
  card(onto(home), 'ok', 'remote: acme/ok\ndeploy_branch: 없음');
  fs.symlinkSync(path.join(home, '없는-곳'), path.join(onto(home), 'broken'));
  write(onto(home), 'locked/x.md', '---\ntype: project\n---\n');
  write(onto(home), 'secret.md', '---\ntype: project\n---\n');
  fs.chmodSync(path.join(onto(home), 'locked'), 0o000);
  fs.chmodSync(path.join(onto(home), 'secret.md'), 0o000);
  try {
    const out = loadOntology(home);
    assert.deepEqual(out.unreadableList.map(u => u.path).sort(), ['broken', 'locked', 'secret.md']);
    assert.deepEqual(rels(out), ['ok.md']);
    assert.ok(!JSON.stringify(out).includes(home));
    assert.deepEqual(verdictOf(home, 'acme/ok', 'dev'), ['hold', 'setup-needed']);
  } finally { fs.chmodSync(path.join(onto(home), 'locked'), 0o700); fs.chmodSync(path.join(onto(home), 'secret.md'), 0o600); }
  // 루트가 폴더가 아니면 폴더 전체를 못 읽음
  const h2 = home0();
  fs.writeFileSync(onto(h2), '파일');
  assert.deepEqual(loadOntology(h2).stats, {exists: false, files: 0, projects: 0, unreadable: 0}); // 폴더가 아니면 없는 것과 같다
});

test('O6. 홈 안 ontology 자체가 링크여도 따라가고, 목록 API는 숫자만 담는다', () => {
  const home = home0(), real = tmp('kadan-real-onto-');
  card(real, 'x', 'remote: acme/x\ndeploy_branch: 없음');
  fs.symlinkSync(real, onto(home));
  assert.deepEqual(rels(loadOntology(home)), ['x.md']);
  const sources = listRepos(home, [], {origin: () => null}).sources;
  assert.deepEqual(sources, {ontology: {exists: true, files: 1, projects: 1, unreadable: 0}});
  assert.ok(!JSON.stringify(sources).includes(real));
});

test('O7. type 값은 엄격하다: 닫지 않은 따옴표·대문자·공백 낀 값은 못 읽음, 정상 인용·공백은 project, 올바른 다른 낱말만 무시', () => {
  const run = type => {
    const home = home0();
    set(home, 'acme/app', {deployBranch: '없음'});
    write(onto(home), 'd.md', `---\ntype: ${type}\nremote: acme/app\ndeploy_branch: main\nnight_merge: 금지\n---\n`);
    return verdictOf(home, 'acme/app', 'dev');
  };
  for (const type of ["'project", '"project', 'project"', "'Project'", 'my project', 'project x', '""', "''"])
    assert.deepEqual(run(type), ['hold', 'setup-needed'], type);
  for (const type of ['project', '"project"', "'project'", '   project   ', '"project" '])
    assert.deepEqual(run(type), ['hold', 'night-merge-forbidden'], type);
  for (const type of ['account', '"device"', 'rule-x_1']) assert.deepEqual(run(type), ['merge', 'allowed'], type);
});

test('O8. 루트 ontology 링크: 깨진 링크·파일을 가리키는 링크는 못 읽음, 정상 링크는 읽고, 아예 없으면 빈 상태', () => {
  const setup = () => { const home = home0(); set(home, 'acme/app', {deployBranch: '없음'}); return home; };
  const broken = setup();
  fs.symlinkSync(path.join(broken, '없는-곳'), onto(broken));
  assert.deepEqual(verdictOf(broken, 'acme/app', 'dev'), ['hold', 'setup-needed']);
  assert.deepEqual(loadOntology(broken).stats, {exists: true, files: 0, projects: 0, unreadable: 1});
  const toFile = setup(), file = path.join(toFile, 'plain.txt');
  fs.writeFileSync(file, '파일');
  fs.symlinkSync(file, onto(toFile));
  assert.deepEqual(verdictOf(toFile, 'acme/app', 'dev'), ['hold', 'setup-needed']);
  const good = setup(), real = tmp('kadan-real-onto-');
  write(real, 'f.md', '---\ntype: project\nremote: acme/app\ndeploy_branch: main\nnight_merge: 금지\n---\n');
  fs.symlinkSync(real, onto(good));
  assert.deepEqual(verdictOf(good, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden']);
  const none = setup();
  assert.deepEqual(loadOntology(none).stats, NO_ONTOLOGY);
  assert.deepEqual(verdictOf(none, 'acme/app', 'dev'), ['merge', 'allowed']);
});

test('기본 허용(합격 기준 2): 값 없음→merge, 금지→hold, deploy_branch=main이면 대상 main→hold·dev→merge, 설정 파일 손상→setup-needed', () => {
  const home = home0();
  assert.deepEqual(verdictOf(home, 'acme/none', 'main'), ['merge', 'allowed']); // 설정·문서 모두 값 없음
  set(home, 'acme/forbid', {nightMerge: '금지'});
  assert.deepEqual(verdictOf(home, 'acme/forbid', 'dev'), ['hold', 'night-merge-forbidden']);
  set(home, 'acme/main', {deployBranch: 'main'});
  assert.deepEqual(verdictOf(home, 'acme/main', 'main'), ['hold', 'deploy-branch']);
  assert.deepEqual(verdictOf(home, 'acme/main', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/main'), ['hold', 'setup-needed']); // 그 브랜치만 보류인데 대상 브랜치를 모름
  assert.deepEqual(verdictOf(home, 'bad key', 'main'), ['hold', 'setup-needed']); // GitHub 이름 오류
  // 문서가 deploy_branch를 적은 저장소도 같다: 문서 값이 막는 길이 된다
  const onto = tmp('kadan-onto-');
  card(onto, 'doc', 'remote: acme/doc\ndeploy_branch: main');
  link(home, onto);
  assert.deepEqual(verdictOf(home, 'acme/doc', 'main'), ['hold', 'deploy-branch']);
  assert.deepEqual(verdictOf(home, 'acme/doc', 'dev'), ['merge', 'allowed']);
  fs.writeFileSync(policyPath(home), '{손상');
  assert.deepEqual(verdictOf(home, 'acme/none', 'main'), ['hold', 'setup-needed']); // 설정 파일 손상
});

// ---- 카드 `deploy:` 칸 보호(2026-11-23 kyle: 자동 배포인데 배포 브랜치가 비어 있으면 main으로 가는 PR만 보류) ----
const deployCard = (home, name, front) => {
  const onto = tmp('kadan-onto-');
  card(onto, name, `remote: acme/${name}\n${front}`);
  link(home, onto);
};

test('deploy 칸(합격 기준 2): 자동+배포 브랜치 비어 있음은 main만 hold(deploy-unset), 다른 브랜치는 merge', () => {
  const home = home0();
  deployCard(home, 'auto', 'deploy: 자동 (push 기반 Vercel)');
  assert.deepEqual(verdictOf(home, 'acme/auto', 'main'), ['hold', 'deploy-unset']);
  assert.deepEqual(verdictOf(home, 'acme/auto', 'dev'), ['merge', 'allowed']);
  const info = evaluateGithub(home, 'acme/auto', {baseBranch: 'main'});
  assert.match(info.verdict.detail, /자동 배포·배포 브랜치 미설정/);
  assert.equal(decide(home, 'acme/auto', 'main').detail, info.verdict.detail);
  assert.deepEqual(verdictOf(home, 'acme/auto'), ['hold', 'setup-needed']); // main만 보류인데 대상 브랜치를 모름
  // 대시보드 줄(대상 브랜치 없음): 허용이지만 main만 보류한다는 사실이 사유와 함께 보인다
  const row = listRepos(home, [], {origin: () => null}).repos.find(r => r.github === 'acme/auto');
  assert.deepEqual([row.verdict.action, row.verdict.exceptBranch, row.verdict.exceptReason], ['merge', 'main', 'deploy-unset']);
  assert.equal(row.card.deploy, '자동');
});

test('deploy 칸: 자동+deploy_branch=release는 release만 hold(deploy-branch), 다른 대상은 merge. 명시 없음은 허용(명시값 우선)', () => {
  const home = home0();
  deployCard(home, 'rel', 'deploy: 자동\ndeploy_branch: release');
  assert.deepEqual(verdictOf(home, 'acme/rel', 'release'), ['hold', 'deploy-branch']);
  assert.deepEqual(verdictOf(home, 'acme/rel', 'main'), ['merge', 'allowed']);
  const home2 = home0();
  deployCard(home2, 'none', 'deploy: 자동\ndeploy_branch: 없음');
  assert.deepEqual(verdictOf(home2, 'acme/none', 'main'), ['merge', 'allowed']);
  // 카단 설정의 deployBranch(없음 포함)도 문서 deploy 칸보다 이긴다
  const home3 = home0();
  deployCard(home3, 'saved', 'deploy: 자동');
  set(home3, 'acme/saved', {deployBranch: '없음'});
  assert.deepEqual(verdictOf(home3, 'acme/saved', 'main'), ['merge', 'allowed']);
});

test('deploy 칸: 수동·없음·칸 없음·카드 없음은 값 없음이어도 merge(wrangler 같은 파일이 있어도 파일은 보지 않는다)', () => {
  for (const [name, front] of [['manual', 'deploy: 수동 (npm run deploy → Cloudflare Worker)'], ['nodeploy', 'deploy: 없음 (로컬 CLI)'], ['nofield', 'tags: x']]) {
    const home = home0();
    deployCard(home, name, front);
    assert.deepEqual(verdictOf(home, `acme/${name}`, 'main'), ['merge', 'allowed'], name);
  }
  assert.deepEqual(verdictOf(home0(), 'acme/nocard', 'main'), ['merge', 'allowed']); // 카드 없음
});

test('deploy 칸: 첫 낱말이 자동|수동|없음이 아니거나 형식이 틀리면 setup-needed(값 없을 때만). 값이 있으면 읽지 않는다', () => {
  for (const front of ['deploy: 모름', 'deploy:', 'deploy: ', 'deploy: 자동\ndeploy: 수동', ' deploy: 자동', 'Deploy: 자동']) {
    const home = home0();
    deployCard(home, 'bad', front);
    assert.deepEqual(verdictOf(home, 'acme/bad', 'main'), ['hold', 'setup-needed'], JSON.stringify(front));
  }
  // 값이 이미 있으면(설정) deploy 칸의 첫 낱말은 판정에 쓰이지 않는다(문서 판정 칸 형식 문제는 별개로 남는다)
  const home = home0();
  deployCard(home, 'valued', 'deploy: 모름');
  set(home, 'acme/valued', {deployBranch: 'main'});
  assert.deepEqual(verdictOf(home, 'acme/valued', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/valued', 'main'), ['hold', 'deploy-branch']);
});

// ---- PR #472 검수 changes 1(높음): 읽지 못하는 remote 주소가 금지를 가리면 안 된다 ----
test('못 읽는 remote 주소 + night_merge 금지 카드: 설정에 값 없는 저장소는 setup-needed(경로가 detail에), 설정 값이 있으면 그 값으로 판정. 지원 꼴 대조군은 금지', () => {
  const home = home0();
  const onto = tmp('kadan-onto-');
  card(onto, 'weird', 'remote: ssh://example.com/x/y.git\nnight_merge: 금지');
  link(home, onto);
  const d = decide(home, 'acme/other', 'main');
  assert.deepEqual([d.action, d.reason], ['hold', 'setup-needed']);
  assert.match(d.detail, /온톨로지 문서 1건을 읽지 못함\(notes\/weird\.md\)/);
  assert.ok(!d.detail.includes(onto) && !d.detail.includes(home)); // 절대 경로 없음
  // 설정이 두 칸을 다 채운 저장소는 지금처럼 그 값으로 판정한다
  set(home, 'acme/saved', {deployBranch: 'main', nightMerge: '허용'});
  assert.deepEqual(verdictOf(home, 'acme/saved', 'dev'), ['merge', 'allowed']);
  assert.deepEqual(verdictOf(home, 'acme/saved', 'main'), ['hold', 'deploy-branch']);
  // 지원하는 주소 꼴로 바꾸면(대조군) 그 저장소는 금지, 다른 저장소는 값 없음 = 허용
  for (const remote of ['https://github.com/acme/weird', 'https://github.com/acme/weird.git', 'git@github.com:acme/weird.git', 'github.com/acme/weird']) {
    const h = home0(), o = tmp('kadan-onto-');
    card(o, 'weird', `remote: ${remote}\nnight_merge: 금지`);
    link(h, o);
    assert.deepEqual(verdictOf(h, 'acme/weird', 'main'), ['hold', 'night-merge-forbidden'], remote);
    assert.deepEqual(verdictOf(h, 'acme/other', 'main'), ['merge', 'allowed'], remote);
  }
  // 없음·칸 없음은 읽지 못함이 아니다
  for (const front of ['remote: 없음 (원격 없음)\nnight_merge: 금지', 'tags: x']) {
    const h = home0(), o = tmp('kadan-onto-');
    card(o, 'norem', front);
    link(h, o);
    assert.deepEqual(verdictOf(h, 'acme/other', 'main'), ['merge', 'allowed'], front);
  }
});

test('잠금 해제: 정상·오류 경로 모두 .released-* 빈 폴더를 남기지 않고, 폴더를 못 지워도 저장은 성공한다', t => {
  const home = home0();
  const left = () => fs.readdirSync(home).filter(name => name.includes('-lock'));
  const record = () => { throw new Error('기록 실패'); };
  const failing = () => setRepoPolicy(home, {repo: 'acme/app', nightMerge: '허용', by: '사람', record});
  set(home, 'acme/app', {nightMerge: '금지'});
  assert.deepEqual(left(), []);
  assert.throws(failing, /기록 실패/);
  assert.deepEqual(left(), []);
  const rmdir = t.mock.method(fs, 'rmdirSync', () => { throw Object.assign(new Error('못 지움'), {code: 'EACCES'}); });
  assert.equal(set(home, 'acme/app', {nightMerge: '금지'}).nightMerge, '금지');
  assert.throws(failing, /기록 실패/);
  assert.equal(rmdir.mock.callCount(), 2);
  rmdir.mock.restore();
  // 이름은 바뀌었으므로 잠금은 풀려 있다: 다음 저장이 기다리지 않고 된다
  assert.ok(!fs.existsSync(path.join(home, '.autopilot-repo-policy-lock')));
  assert.equal(set(home, 'acme/app', {deployBranch: 'main'}).deployBranch, 'main');
});

test('앞머리 닫는 --- 뒤의 공백·탭은 허용하고, 닫는 줄 누락과 판정 칸 엄격 검증은 그대로다', () => {
  for (const close of ['---', '--- ', '---\t', '--- \t ', '--- \r']) {
    const home = home0(), name = JSON.stringify(close);
    write(onto(home), 'app.md', `---\ntype: project\nremote: acme/app\nnight_merge: 금지\n${close}\n\n본문\n`);
    assert.deepEqual(loadOntology(home).unreadableList, [], name);
    assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden'], name);
    // 판정 칸 형식 틀림·중복과 type 문제는 닫는 줄 모양과 상관없이 여전히 못 읽음이다
    for (const front of [
      'type: project\nremote: acme/app\nnight_merge : 금지',
      'type: project\nremote: acme/app\nremote: acme/b',
      'type: Project\nremote: acme/app',
    ]) {
      write(onto(home), 'app.md', `---\n${front}\n${close}\n`);
      assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'setup-needed'], `${name} ${front}`);
    }
  }
  for (const body of ['', '-- -\n', '----\n', '--- 끝\n']) {
    const home = home0();
    write(onto(home), 'app.md', `---\ntype: project\nremote: acme/app\nnight_merge: 금지\n${body}`);
    assert.deepEqual(loadOntology(home).unreadableList.map(u => u.path), ['app.md'], JSON.stringify(body));
  }
});

test('앞머리 안의 들여쓴 ---는 닫는 줄이 아니다: 그 뒤의 night_merge: 금지가 그대로 지켜진다', () => {
  for (const inner of ['  ---', '\t---', '  --- ']) {
    const home = home0();
    write(onto(home), 'app.md', `---\ntype: project\nremote: acme/app\nnotes: |\n${inner}\nnight_merge: 금지\n---\n`);
    assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), ['hold', 'night-merge-forbidden'], JSON.stringify(inner));
  }
});

// ---- 등록 검사(requiredChecks, 2026-12-21): 브랜치 보호가 없는 저장소의 필수 검사 이름 ----
const diskOf = home => JSON.parse(fs.readFileSync(policyPath(home), 'utf8')).repos;
const policyEvents = home => readLedger(home).filter(e => e.kind === 'autopilot-repo-policy');
const cliRun = (home, argv, role = '') => spawnSync(process.execPath, [CLI, 'autopilot', 'repo', ...argv], {
  env: {...process.env, KADAN_HOME: home, KADAN_WINDOW: 'none', KADAN_ROLE: role}, encoding: 'utf8', timeout: 20_000});

test('등록 검사 1. 저장·읽기·판정 값에 실리고, 다른 칸만 바꾸면 보존되며, --clear로 지우면 세 칸이 다 빌 때만 줄이 사라진다', () => {
  const home = home0(), records = [];
  const record = e => records.push(e);
  const names = ['test', 'build (ubuntu, 22)'];
  set(home, 'Acme/App', {requiredChecks: names, record});
  assert.deepEqual(readPolicy(home).repos['acme/app'].requiredChecks, names);
  assert.deepEqual(decide(home, 'acme/app', 'main').requiredChecks, names);
  assert.deepEqual(evaluateGithub(home, 'acme/app').settings.requiredChecks, names);
  assert.deepEqual(verdictOf(home, 'acme/app', 'main'), ['merge', 'allowed']); // 자동 머지 정책 판정은 그대로다
  assert.deepEqual([records[0].before.requiredChecks, records[0].after.requiredChecks], [null, names]);
  set(home, 'acme/app', {deployBranch: 'main', record});
  assert.deepEqual(readPolicy(home).repos['acme/app'].requiredChecks, names);
  set(home, 'acme/app', {requiredChecks: ['lint'], record}); // 더하기가 아니라 바꾸기
  assert.deepEqual([records[2].before.requiredChecks, records[2].after.requiredChecks], [names, ['lint']]);
  set(home, 'acme/app', {clear: 'deployBranch'});
  assert.deepEqual(diskOf(home)['acme/app'].requiredChecks, ['lint'], '등록 검사만 남아도 줄이 남는다');
  set(home, 'acme/app', {clear: 'requiredChecks'});
  assert.deepEqual(readPolicy(home).repos, {});
  assert.equal(decide(home, 'acme/app', 'main').requiredChecks, null);
});

test('등록 검사 2. 등록하지 않은 저장소 항목에는 requiredChecks 칸을 쓰지 않는다(다른 저장소를 바꿀 때도 그대로)', () => {
  const home = home0(), at = () => 't1';
  set(home, 'acme/plain', {deployBranch: 'main', nightMerge: '허용', now: at});
  assert.equal(JSON.stringify(diskOf(home)['acme/plain']), JSON.stringify({deployBranch: 'main', nightMerge: '허용', at: 't1', by: '사람'}));
  const before = JSON.stringify(diskOf(home)['acme/plain']);
  set(home, 'acme/checked', {requiredChecks: ['test']});
  set(home, 'acme/checked', {clear: 'requiredChecks'});
  assert.equal(JSON.stringify(diskOf(home)['acme/plain']), before);
  // 칸 하나만 정한 저장소도 다른 저장소를 바꿀 때 null 칸이 생기지 않는다(세 칸 모두).
  const single = {'acme/branch': {deployBranch: 'main'}, 'acme/merge': {nightMerge: '금지'}, 'acme/checks': {requiredChecks: ['test']}};
  for (const [repo, fields] of Object.entries(single)) set(home, repo, {...fields, now: at});
  set(home, 'acme/last', {requiredChecks: ['ci']});
  for (const [repo, fields] of Object.entries(single)) assert.deepEqual(diskOf(home)[repo], {...fields, at: 't1', by: '사람'}, repo);
});

test('원장 기록이 실패하면 정책 파일도 그대로다(처음 저장·바꾸기·지우기), 임시 파일·잠금이 남지 않고 다음 저장은 된다', () => {
  const home = home0();
  const locked = () => { throw new Error('database is locked'); };
  const files = () => fs.readdirSync(home).sort();
  assert.throws(() => set(home, 'acme/app', {requiredChecks: ['unit'], record: locked}), /database is locked/);
  assert.deepEqual(files(), []);
  set(home, 'acme/app', {requiredChecks: ['unit', 'e2e']});
  const before = fs.readFileSync(policyPath(home), 'utf8');
  for (const change of [{requiredChecks: ['unit']}, {clear: 'requiredChecks'}, {nightMerge: '허용'}]) {
    assert.throws(() => set(home, 'acme/app', {...change, record: locked}), /database is locked/);
    assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before, JSON.stringify(change));
    assert.deepEqual(files(), [path.basename(policyPath(home))]);
  }
  // 기록하는 순간에는 아직 옛 정책이다(기록 → 교체 순서).
  set(home, 'acme/app', {requiredChecks: ['unit'], record: () => assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before)});
  assert.deepEqual(diskOf(home)['acme/app'].requiredChecks, ['unit']);
});

test('autopilot repo 쓰기는 모르는 옵션과 모든 등호 표기를 종료 2로 거절하고 아무것도 저장하지 않는다', () => {
  const home = home0();
  for (const [argv, pattern] of [
    [['--deploy-branch=main', '--required-checks', 'test'], /--deploy-branch=값 형태는 받지 않습니다/],
    [['--required-checks', 'test', '--clear=requiredChecks'], /--clear=값 형태는 받지 않습니다/],
    [['--required-checks', 'test', '--quote=원문'], /--quote=값 형태는 받지 않습니다/],
    [['--required-check', 'test', '--auto-merge', '허용'], /autopilot repo가 모르는 옵션: --required-check\./],
    [['--deploy-branch', 'main', '--json'], /autopilot repo가 모르는 옵션: --json\./]]) {
    const r = cliRun(home, ['acme/app', ...argv]);
    assert.equal(r.status, 2, argv.join(' ') + r.stderr);
    assert.match(r.stderr, pattern, argv.join(' '));
  }
  assert.ok(!fs.existsSync(policyPath(home)));
  assert.equal(policyEvents(home).length, 0);
});

test('등록 검사 3. 빈 목록·잘못된 이름·중복·상한 초과·지우면서 바꾸기는 저장을 거절하고, 파일에 있으면 손상(실패 닫힘)이다', () => {
  const home = home0();
  const bad = [[], '', 'test', [''], [' test'], ['test '], ['a\nb'], ['a\u0000'], ['x'.repeat(201)], ['a', 'a'], [1], [null], Array.from({length: 51}, (_, i) => `c${i}`)];
  for (const requiredChecks of bad) assert.throws(() => set(home, 'acme/app', {requiredChecks}), /requiredChecks는 검사 이름 1~50개/, JSON.stringify(requiredChecks));
  assert.throws(() => set(home, 'acme/app', {requiredChecks: ['test'], clear: 'requiredChecks'}), /같은 칸/);
  assert.throws(() => set(home, 'acme/app', {}), /--required-checks/);
  assert.ok(!fs.existsSync(policyPath(home)));
  set(home, 'acme/app', {requiredChecks: Array.from({length: 50}, (_, i) => String(i).padEnd(200, 'x'))}); // 경계값
  for (const requiredChecks of bad) {
    fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos: {'acme/app': {requiredChecks}}}));
    assert.ok(readPolicy(home).corrupt, JSON.stringify(requiredChecks));
    const d = decide(home, 'acme/app', 'main');
    assert.deepEqual([d.action, d.reason, d.requiredChecks], ['hold', 'setup-needed', null]);
  }
  fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos: {'acme/app': {requiredChecks: null, deployBranch: 'main'}}}));
  assert.equal(readPolicy(home).corrupt, null);
});

test('등록 검사 4. CLI: 반복 지정(쉼표 든 이름은 나누지 않음, 같은 이름은 하나로)·보기·지우기. 값 없음·등호 문법은 거절', () => {
  const home = home0();
  const saved = cliRun(home, ['Acme/App', '--required-checks', 'test (a, b)', '--required-checks', 'lint', '--required-checks', 'lint']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /저장: acme\/app .*requiredChecks test \(a, b\) · lint, mergeGate \(미설정=relaxed\) \(이전 .*requiredChecks \(미설정\), mergeGate /);
  assert.deepEqual(diskOf(home)['acme/app'].requiredChecks, ['test (a, b)', 'lint']);
  assert.equal('quote' in policyEvents(home)[0], false); // 사람 셸은 원문이 필요 없다
  assert.match(cliRun(home, ['show', 'acme/app']).stdout, /requiredChecks test \(a, b\) · lint/);
  const before = fs.readFileSync(policyPath(home), 'utf8');
  for (const [argv, status, pattern] of [
    [['--required-checks'], 1, /검사 이름이 하나씩 필요/],
    [['--required-checks', 'test', '--required-checks'], 1, /검사 이름이 하나씩 필요/],
    [['--required-checks', ''], 1, /requiredChecks는 검사 이름/],
    [['--required-checks=test'], 2, /--required-checks=값 형태는 받지 않습니다/],
    [['--required-checks=test', '--deploy-branch', 'main'], 2, /--required-checks=값 형태는 받지 않습니다/],
    [['--required-checks', 'test', '--clear', 'requiredChecks'], 1, /같은 칸/]]) {
    const r = cliRun(home, ['acme/app', ...argv]);
    assert.equal(r.status, status, argv.join(' ') + r.stderr);
    assert.match(r.stderr, pattern, argv.join(' '));
  }
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
  assert.equal(policyEvents(home).length, 1);
  assert.equal(cliRun(home, ['acme/app', '--clear', 'requiredChecks']).status, 0);
  assert.deepEqual(diskOf(home), {});
  for (const usage of [cliRun(home, []).stdout, autopilotCommand([], {}, {home, by: '사람'})])
    assert.match(usage, /--required-checks <검사 이름>[\s\S]*--clear deployBranch\|nightMerge\|requiredChecks/);
});

test('등록 검사 5. 역할 세션은 Autopilot 켜짐·꺼짐 모두 kyle 원문이 있어야 등록하고, 원문·쓴 역할이 원장에 남는다', () => {
  const ROLE = 'a-작업자', words = '이 저장소는 test 검사로 자동 머지 등록해';
  for (const on of [false, true]) {
    const home = home0();
    if (on) autopilotOn(home);
    for (const quote of [[], ['--quote'], ['--quote', ''], ['--quote', '   ']]) {
      const denied = cliRun(home, ['acme/app', '--required-checks', 'test', ...quote], ROLE);
      assert.equal(denied.status, 2, `${on} ${quote} ${denied.stderr}`);
      assert.match(denied.stderr, /--quote "<kyle 원문>"/);
    }
    assert.ok(!fs.existsSync(policyPath(home)));
    assert.equal(policyEvents(home).length, 0);
    const ok = cliRun(home, ['acme/app', '--required-checks', 'test', '--quote', words], ROLE);
    assert.equal(ok.status, 0, ok.stderr);
    const [event] = policyEvents(home);
    assert.deepEqual([event.by, event.quote, event.viaChat, event.after.requiredChecks], [ROLE, words, true, ['test']]);
  }
});

test('등록 검사 5-1. 역할 세션은 Autopilot 켜짐·꺼짐 모두 등록 검사 지우기에도 kyle 원문이 있어야 한다. 사람 셸은 원문 없이 지운다', () => {
  const ROLE = 'a-작업자', words = '이 저장소 등록 검사는 지워', argv = ['acme/app', '--clear', 'requiredChecks'];
  for (const on of [false, true]) {
    const home = home0();
    set(home, 'acme/app', {requiredChecks: ['test']});
    if (on) autopilotOn(home);
    const before = fs.readFileSync(policyPath(home), 'utf8');
    for (const quote of [[], ['--quote'], ['--quote', ''], ['--quote', '   ']]) {
      const denied = cliRun(home, [...argv, ...quote], ROLE);
      assert.equal(denied.status, 2, `${on} ${quote} ${denied.stderr}`);
      assert.match(denied.stderr, /--quote "<kyle 원문>"/);
      if (!on) assert.match(denied.stderr, /등록 검사\(--required-checks, --clear requiredChecks\)를 바꾸려면/);
    }
    assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
    assert.equal(policyEvents(home).length, 0);
    const ok = cliRun(home, [...argv, '--quote', words], ROLE);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(diskOf(home), {});
    assert.deepEqual(policyEvents(home).map(e => [e.by, e.quote, e.viaChat, e.before.requiredChecks, e.after.requiredChecks]),
      [[ROLE, words, true, ['test'], null]]);
  }
  const home = home0();
  set(home, 'acme/app', {requiredChecks: ['test']});
  assert.equal(cliRun(home, argv).status, 0);
  assert.equal('quote' in policyEvents(home)[0], false);
  // 원문 요건은 검사와 관문 기준에만 있다: 다른 칸 지우기는 꺼짐일 때 그대로 된다.
  set(home, 'acme/app', {deployBranch: 'main'});
  assert.equal(cliRun(home, ['acme/app', '--clear', 'deployBranch'], ROLE).status, 0);
});

test('등록 검사 6. 대시보드 저장(POST)은 등록 검사를 보존하고, 목록(GET) settings에 보인다', async () => {
  const home = home0();
  set(home, 'acme/app', {requiredChecks: ['test']});
  const handler = createCenterHandler(home);
  const res = await call(handler, fakeReq('POST', '/api/autopilot/repos', {body: form(handler, {repo: 'acme/app', deployBranch: 'main', nightMerge: '허용'})}));
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(diskOf(home)['acme/app'].requiredChecks, ['test']);
  const get = JSON.parse((await call(handler, fakeReq('GET', '/api/autopilot/repos'))).body);
  assert.deepEqual(get.repos.find(r => r.github === 'acme/app').settings.requiredChecks, ['test']);
});

// ---- 관문 기준(mergeGate, 2026-12-23): 필수·등록 검사가 없는 저장소를 거절할지(strict) 보이는 검사만 볼지(relaxed, 기본) ----
test('관문 기준 1. 저장·읽기·지우기, 원장 이전·이후, 미설정은 relaxed, 네 칸이 다 빌 때만 줄이 사라지고 다른 항목에 null을 쓰지 않는다', () => {
  const home = home0(), records = [];
  const record = e => records.push(e);
  const gateOf = () => decide(home, 'acme/app', 'main').mergeGate;
  set(home, 'acme/plain', {deployBranch: 'main', now: () => 't1'});
  const plain = JSON.stringify(diskOf(home)['acme/plain']);
  assert.equal(gateOf(), 'relaxed', '항목이 없는 저장소');
  assert.equal(decide(home, 'acme/plain', 'dev').mergeGate, 'relaxed', '칸이 없는 저장소');
  set(home, 'Acme/App', {mergeGate: 'strict', record, now: () => 't2'});
  assert.deepEqual(diskOf(home)['acme/app'], {mergeGate: 'strict', at: 't2', by: '사람'});
  assert.equal(gateOf(), 'strict');
  assert.equal(evaluateGithub(home, 'acme/app').settings.mergeGate, 'strict');
  assert.deepEqual(Object.keys(evaluateGithub(home, 'acme/app').effective), ['deployBranch', 'nightMerge']);
  assert.deepEqual(verdictOf(home, 'acme/app', 'main'), ['merge', 'allowed']); // 자동 머지 정책 판정은 그대로다
  set(home, 'acme/app', {nightMerge: '허용', requiredChecks: ['test'], record});
  assert.equal(gateOf(), 'strict', '다른 칸을 바꿔도 보존');
  set(home, 'acme/app', {mergeGate: 'relaxed', record});
  assert.equal(gateOf(), 'relaxed');
  set(home, 'acme/app', {mergeGate: 'strict', record});
  set(home, 'acme/app', {clear: 'nightMerge'});
  set(home, 'acme/app', {clear: 'requiredChecks'});
  assert.equal(diskOf(home)['acme/app'].mergeGate, 'strict', '관문 기준만 남아도 줄이 남는다');
  set(home, 'acme/app', {clear: 'mergeGate', record});
  assert.equal(readPolicy(home).repos['acme/app'], undefined);
  assert.equal(gateOf(), 'relaxed');
  assert.deepEqual(records.map(r => [r.before.mergeGate, r.after.mergeGate]),
    [[null, 'strict'], ['strict', 'strict'], ['strict', 'relaxed'], ['relaxed', 'strict'], ['strict', null]]);
  assert.equal(JSON.stringify(diskOf(home)['acme/plain']), plain);
});

test('관문 기준 2. 잘못된 값·지우면서 바꾸기는 저장을 거절하고, 파일에 있으면 손상이며 손상·틀린 저장소 이름은 strict다', () => {
  const home = home0(), bad = ['', 'STRICT', 'strict ', 'loose', true, false, 0, 1, [], ['strict'], {}];
  for (const mergeGate of bad) assert.throws(() => set(home, 'acme/app', {mergeGate}), /mergeGate는 strict\|relaxed 중 하나/, JSON.stringify(mergeGate));
  assert.throws(() => set(home, 'acme/app', {mergeGate: 'strict', clear: 'mergeGate'}), /같은 칸/);
  assert.ok(!fs.existsSync(policyPath(home)));
  const onDisk = entry => fs.writeFileSync(policyPath(home), JSON.stringify({version: 2, repos: {'acme/app': entry}}));
  for (const mergeGate of bad) {
    onDisk({mergeGate, nightMerge: '허용'});
    assert.ok(readPolicy(home).corrupt, JSON.stringify(mergeGate));
    for (const repo of ['acme/app', 'acme/other']) {
      const d = decide(home, repo, 'dev');
      assert.deepEqual([d.action, d.reason, d.mergeGate], ['hold', 'setup-needed', 'strict'], `${repo} ${JSON.stringify(mergeGate)}`);
    }
  }
  onDisk({mergeGate: null, deployBranch: 'main'});
  assert.equal(readPolicy(home).corrupt, null);
  assert.equal(decide(home, 'acme/app', 'dev').mergeGate, 'relaxed');
  assert.equal(decide(home, 'bad key', 'dev').mergeGate, 'strict');
  // 이미 읽은 정책을 넘겨도 같은 판정이다. 온톨로지 문서의 칸은 읽지 않는다.
  assert.equal(decideNightMerge(home, {github: 'acme/app', baseBranch: 'dev', policy: {repos: {}, legacy: {}, corrupt: '손상'}}).mergeGate, 'strict');
  const onto = tmp('kadan-onto-');
  card(onto, 'app', 'remote: acme/doc\nmergeGate: strict\nmerge_gate: strict');
  link(home, onto);
  assert.equal(decide(home, 'acme/doc', 'dev').mergeGate, 'relaxed');
});

test('관문 기준 3. CLI: 저장·보기·지우기와 거절(값 없음·반복·값 둘·등호·모르는 값), 사람 셸은 원문이 필요 없다', () => {
  const home = home0();
  const saved = cliRun(home, ['Acme/App', '--merge-gate', 'strict']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /저장: acme\/app .*mergeGate strict \(이전 .*mergeGate \(미설정=relaxed\)\)/);
  assert.equal('quote' in policyEvents(home)[0], false);
  for (const argv of [['show', 'acme/app'], ['list']]) assert.match(cliRun(home, argv).stdout, /acme\/app: 카단 설정 .*mergeGate strict/);
  const before = fs.readFileSync(policyPath(home), 'utf8');
  for (const [argv, status, pattern] of [
    [['--merge-gate'], 1, /--merge-gate에는 값이 하나 필요/],
    [['--merge-gate', 'strict', '--merge-gate', 'relaxed'], 1, /--merge-gate에는 값이 하나 필요/],
    [['--merge-gate', 'strict', 'relaxed'], 1, /예전 merge\|hold 쓰기는 없어졌습니다/],
    [['--merge-gate', 'loose'], 1, /mergeGate는 strict\|relaxed/],
    [['--merge-gate', '', '--deploy-branch', 'main'], 1, /mergeGate는 strict\|relaxed/],
    [['--merge-gate=relaxed'], 2, /--merge-gate=값 형태는 받지 않습니다/],
    [['--merge-gate', 'relaxed', '--clear', 'mergeGate'], 1, /같은 칸/]]) {
    const r = cliRun(home, ['acme/app', ...argv]);
    assert.equal(r.status, status, argv.join(' ') + r.stderr);
    assert.match(r.stderr, pattern, argv.join(' '));
  }
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
  assert.equal(policyEvents(home).length, 1);
  assert.equal(cliRun(home, ['acme/app', '--clear', 'mergeGate']).status, 0);
  assert.deepEqual(diskOf(home), {});
  assert.match(cliRun(home, ['show', 'acme/app']).stdout, /mergeGate \(미설정=relaxed\)/);
  for (const usage of [cliRun(home, []).stdout, autopilotCommand([], {}, {home, by: '사람'})])
    assert.match(usage, /--merge-gate strict\|relaxed[\s\S]*--clear deployBranch\|nightMerge\|requiredChecks\|mergeGate/);
});

test('관문 기준 4. 역할 세션은 Autopilot 켜짐·꺼짐 모두 바꾸기와 지우기에 kyle 원문이 있어야 한다', () => {
  const ROLE = 'a-작업자', words = '이 저장소는 엄격하게 해';
  for (const on of [false, true]) {
    const home = home0();
    set(home, 'acme/app', {mergeGate: 'strict'});
    if (on) autopilotOn(home);
    const before = fs.readFileSync(policyPath(home), 'utf8');
    for (const change of [['--merge-gate', 'relaxed'], ['--clear', 'mergeGate']]) {
      for (const quote of [[], ['--quote'], ['--quote', ''], ['--quote', '   ']]) {
        const denied = cliRun(home, ['acme/app', ...change, ...quote], ROLE);
        assert.equal(denied.status, 2, `${on} ${change} ${quote} ${denied.stderr}`);
        assert.match(denied.stderr, /--quote "<kyle 원문>"/);
      }
    }
    assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
    assert.equal(policyEvents(home).length, 0);
    for (const change of [['--merge-gate', 'relaxed'], ['--clear', 'mergeGate']]) {
      const ok = cliRun(home, ['acme/app', ...change, '--quote', words], ROLE);
      assert.equal(ok.status, 0, ok.stderr);
    }
    assert.deepEqual(policyEvents(home).map(e => [e.by, e.quote, e.viaChat, e.before.mergeGate, e.after.mergeGate]),
      [[ROLE, words, true, 'strict', 'relaxed'], [ROLE, words, true, 'relaxed', null]]);
  }
});

test('관문 기준 5. 대시보드 저장(POST)은 관문 기준을 보존하고, 목록(GET) settings에 보인다', async () => {
  const home = home0();
  set(home, 'acme/app', {mergeGate: 'strict'});
  const handler = createCenterHandler(home);
  const res = await call(handler, fakeReq('POST', '/api/autopilot/repos', {body: form(handler, {repo: 'acme/app', deployBranch: 'main', nightMerge: '허용'})}));
  assert.equal(res.status, 200, res.body);
  assert.equal(diskOf(home)['acme/app'].mergeGate, 'strict');
  const get = JSON.parse((await call(handler, fakeReq('GET', '/api/autopilot/repos'))).body);
  assert.equal(get.repos.find(r => r.github === 'acme/app').settings.mergeGate, 'strict');
});

// 정책 파일로 바꾸는 rename만 실패시킨다. 잠금 해제도 renameSync를 쓰므로 나머지는 실제 함수로 넘긴다.
function failPolicyRename(t, home) {
  const real = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== policyPath(home)) return real(from, to);
    throw Object.assign(new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`), {code: 'EACCES'});
  });
}
const caught = fn => { try { fn(); } catch (error) { return error; } return assert.fail('오류가 나야 한다'); };

test('파일 바꾸기만 실패: 옛 정책·판정 유지, 원장에 적용 안 됨 기록, CLI·HTTP 안내, 잠금·임시 파일 정리, 다음 저장은 된다', t => {
  const home = home0();
  const record = e => appendLedger(e, home);
  set(home, 'acme/app', {nightMerge: '금지', record});
  const before = fs.readFileSync(policyPath(home), 'utf8');
  const verdict = verdictOf(home, 'acme/app', 'dev');
  const files = () => fs.readdirSync(home).filter(name => /^\.?autopilot-repo-policy/.test(name));
  const rename = failPolicyRename(t, home);
  const error = caught(() => autopilotCommand(['repo', 'acme/app'], {'auto-merge': '허용', quote: '허용해'}, {home, by: 'a-작업자', deps: {}}));
  rename.mock.restore();
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
  assert.deepEqual(verdictOf(home, 'acme/app', 'dev'), verdict);
  assert.deepEqual(files(), [path.basename(policyPath(home))]);
  const [, tried, failed] = policyEvents(home);
  assert.equal(policyEvents(home).length, 3);
  assert.ok(!('applied' in tried));
  assert.deepEqual([failed.applied, failed.failure], [false, 'EACCES']);
  assert.deepEqual([failed.repo, failed.before, failed.after, failed.by, failed.quote, failed.viaChat],
    [tried.repo, tried.before, tried.after, 'a-작업자', '허용해', true]);
  assert.ok(!JSON.stringify(failed).includes(home));
  for (const text of [error.message, autopilotRepoHttpMessage(error)]) {
    assert.match(text, /적용되지 않았습니다/);
    assert.match(text, /EACCES/);
    assert.match(text, /원장에도 적용되지 않았다고 남겼습니다/);
  }
  assert.ok(error.message.includes(policyPath(home)));
  assert.ok(!autopilotRepoHttpMessage(error).includes(home), autopilotRepoHttpMessage(error));
  // 켜짐 요약은 이 사건을 세지 않는다: 실패 기록이 있든 없든 같다.
  const T0 = Date.now() - 3600_000;
  const start = {kind: 'autopilot', phase: 'on', by: '사람', text: '밤', viaChat: false, t: new Date(T0).toISOString(), to: [], delivered: []};
  const summary = entries => summarizeAutopilot({start, phase: 'off', endedAt: Date.now() + 1000, entries, decisionEvents: [], readBody: () => null});
  assert.deepEqual(summary(readLedger(home)), summary(readLedger(home).filter(e => e.applied !== false)));
  assert.equal(set(home, 'acme/app', {nightMerge: '허용', record}).nightMerge, '허용');
  assert.ok(!('applied' in policyEvents(home).at(-1)));
});

test('파일 바꾸기 실패 뒤 두 번째 기록도 실패하면 둘 다 알리고, 기록 함수가 없으면 원장 말은 하지 않는다. 잠금은 풀린다', t => {
  const home = home0();
  set(home, 'acme/app', {nightMerge: '금지'});
  const before = fs.readFileSync(policyPath(home), 'utf8');
  const rename = failPolicyRename(t, home);
  const records = [];
  const record = e => { if (records.length) throw Object.assign(new Error(`못 씀 ${home}/kadan.sqlite`), {code: 'ERR_SQLITE_ERROR'}); records.push(e); };
  const both = caught(() => set(home, 'acme/app', {nightMerge: '허용', record}));
  const silent = caught(() => set(home, 'acme/app', {nightMerge: '허용'}));
  rename.mock.restore();
  assert.equal(records.length, 1);
  for (const text of [both.message, autopilotRepoHttpMessage(both)]) {
    assert.match(text, /적용되지 않았습니다/);
    assert.match(text, /EACCES/);
    assert.match(text, /적용되지 않았다는 기록도 실패해\(ERR_SQLITE_ERROR\) 원장에는 바뀐 것으로만 남아 있습니다/);
  }
  assert.ok(!autopilotRepoHttpMessage(both).includes(home));
  assert.match(silent.message, /적용되지 않았습니다/);
  assert.doesNotMatch(silent.message, /원장/);
  assert.equal(fs.readFileSync(policyPath(home), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(home), [path.basename(policyPath(home))]);
  assert.equal(set(home, 'acme/app', {nightMerge: '허용'}).nightMerge, '허용');
});

test('파일 바꾸기 실패: 대시보드 저장(POST)도 409로 적용 안 됨을 알리고 절대 경로가 없다(실제 EISDIR)', async t => {
  const home = tmp('kadan-repo-post-rename-');
  const handler = createCenterHandler(home);
  const real = fs.renameSync;
  // 저장 직전에 같은 이름의 폴더가 생긴 상황: 실제 rename이 실패한다.
  const rename = t.mock.method(fs, 'renameSync', (from, to) => { if (to === policyPath(home)) fs.mkdirSync(to); return real(from, to); });
  const r = await call(handler, fakeReq('POST', '/api/autopilot/repos', {body: form(handler, {repo: 'acme/app', deployBranch: 'main'})}));
  rename.mock.restore();
  assert.equal(r.status, 409);
  assert.match(r.body, /파일 바꾸기에 실패해\(EISDIR\) 변경이 적용되지 않았습니다/);
  assert.ok(!r.body.includes(home), r.body);
  assert.deepEqual(policyEvents(home).map(e => e.applied), [undefined, false]);
});
