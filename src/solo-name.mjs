// 자유 세션(solo)의 자동 이름 `<레포>-solo-N`.
// Why: 자유 세션을 열 때마다 이름을 짓지 않게 한다. 번호는 "한 번도 안 쓴 첫 번호"다: 끈 세션의 번호를 다시 쓰면 옛 대화를
// kadan wake로 못 깨우고 예전 우편과 섞인다(감독 자동 이름과 같은 규칙, take-plan.mjs nextUnusedConductorRole).
// 원장·카드·업무를 직접 읽지 않는다. 부르는 쪽이 읽은 묶음과 생존 확인 함수를 받는다.
// 이 데이터가 10배면? 쓴 이름 묶음을 만드는 데 시작 기록 수에 비례한다. 번호마다 원장을 다시 훑지 않는다(묶음을 먼저 본다).
import path from 'node:path';
import {canonicalRoleName, sessionName} from './cli-basics.mjs';
import {workdirInsideHome, workdirInsideHomeMessage} from './cli-start-support.mjs';
import {repoNameFor} from './role-name.mjs';
import {soloNameRefusal} from './solo-guard.mjs';

// 시작 기록이 없어도 건너뛰는 번호(살아 있음·관계표·카드·업무)를 위한 여유. 이만큼 더 봐도 없으면 직접 짓게 한다.
const SPARE_NUMBERS = 100;
const refuse = message => Object.assign(new Error(message), {exitCode: 2});
// 이름을 직접 정하는 방법 안내. 부르는 명령마다 다르다(kadan solo는 --name, kadan take는 위치 인자).
const NAME_HINT = '--name <이름>으로 직접 지어라';
const nameAt = (base, n) => base ? `${base}-solo-${n}` : `solo-${n}`;

// 이름 앞부분: git 저장소면 주 저장소 이름(worktree도 같다) 그대로, git 밖이면 폴더 이름에서 못 쓰는 글자를 -로 바꾼 것. 비면 ''.
export function soloNameBase(cwd, repo = repoNameFor(cwd)) {
  return repo ?? canonicalRoleName(path.basename(cwd));
}

// 고르는 화면을 띄우기 전에도 부르는 싼 검사: 기록 폴더 안이거나, 앞부분 때문에 어떤 번호도 쓸 수 없으면 던진다.
// 다른 이름을 지어내지 않고 --name을 요구한다. 번호 하나만의 사정(그 이름이 사용자 이름인 경우)과 가르려고 두 번호를 본다.
export function assertSoloNameable({cwd, home, base = soloNameBase(cwd), env = process.env, nameHint = NAME_HINT}) {
  const inside = workdirInsideHome(cwd, home);
  if (inside) throw refuse(workdirInsideHomeMessage(inside));
  const [first, second] = [1, 2].map(n => soloNameRefusal({role: nameAt(base, n), env}));
  if (first && second) throw refuse(`이 폴더 이름으로는 자동 이름을 지을 수 없다(${first}) — ${nameHint}`);
}

// 한 번도 안 쓴 첫 번호의 이름. entries: 시작 기록이 든 원장 배열, skip: 이번에 이미 시도한 이름.
export function nextSoloName({cwd, home, base = soloNameBase(cwd), entries = [], hierarchy = null, cards = [],
  works = [], alive = () => false, skip = new Set(), env = process.env, nameHint = NAME_HINT}) {
  assertSoloNameable({cwd, home, base, env, nameHint});
  // 역할 이름과 세션 이름을 함께 본다: 'a.b-solo-1'처럼 정규화 전 이름으로 뜬 기록도 같은 세션 주소를 쓴다.
  const used = new Set();
  for (const entry of entries) {
    if (entry?.kind !== 'start') continue;
    if (typeof entry.role === 'string' && canonicalRoleName(entry.role)) used.add(sessionName(entry.role));
    if (typeof entry.session === 'string') used.add(entry.session);
  }
  for (let n = 1; n <= used.size + skip.size + SPARE_NUMBERS; n++) {
    const role = nameAt(base, n);
    if (skip.has(role) || used.has(sessionName(role))) continue;
    if (soloNameRefusal({role, entries, hierarchy, cards, works, env})) continue;
    if (!alive(sessionName(role))) return role;
  }
  throw refuse(`쓸 수 있는 자동 이름(${nameAt(base, 'N')})을 찾지 못했다 — ${nameHint}`);
}
