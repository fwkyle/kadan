// kadan tree·wall·dashboard (HW-3-impl: cli.mjs에서 옮김)
import { readLedgerState, projectLedger } from "../ledger-domains.mjs";
import { storageMode, storageSnapshot } from "../storage.mjs";
import { captureRuntimeVersion } from "../runtime-version.mjs";
import { attachWatchOverview, createAsyncWatchProcesses, createCachedWatchProcesses } from "../watch-overview.mjs";
import { watchProcessName } from "../watch-system.mjs";
import { defaultProfilePath } from "../watch-profile.mjs";
import { CardStore } from "../card-store.mjs";
import { buildCardCenter } from "../card-center.mjs";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { floor } from "../floor.mjs";
import { ledgerHome, ledgerPath, readLedger, readMailBody } from "../ledger.mjs";
import { buildWallSnapshot, createWallServer, readSnapshotData, withWaitSnapshots } from "../wall.mjs";
import { collectResources } from "../watch-resource.mjs";
import {
  collectProcesses, createProcessCache, exceededSignals, processThresholds, PS_ARGS, psOptions,
} from "../process-watch.mjs";
import { currentSocket, tmux, tmuxClientEnv, tmuxConfPath } from "../floor-tmux.mjs";
import { assertNotLiveFloor } from "../live-floor-guard.mjs";
import { serverState } from "../server-restore.mjs";
import { readSettings } from "../runner-settings.mjs";
import { recentSends, die } from "../cli-basics.mjs";
import { buildTree, renderTree } from "../cli-tree.mjs";
import { collectCardFiles } from "../cli-guarded-send.mjs";
import { centerSummary } from "../center-summary.mjs";
import { executionKindByRole } from "../role-execution-kind.mjs";
import { buildLineage, lineageFor } from "../role-lineage.mjs";
import { nextTimeBoundary, wallCache } from "../wall-snapshot-cache.mjs";
import {dashboardDataVersions} from '../dashboard-data-versions.mjs';
import {createTreeInputCache} from '../dashboard-tree-inputs.mjs';
import {DatabaseSync} from 'node:sqlite';
import {mailScopeOf} from '../mail-view-store.mjs';
import {ledgerViewPath} from '../ledger-view-store.mjs';
import {isBusy} from '../source-tail.mjs';
import {createDashboardStoreReader} from '../dashboard-store-reader.mjs';
import { createDashboardSummaryReader } from "../dashboard-summary-reader.mjs";
import {readHumanBriefInputs} from '../human-brief.mjs';
import {readOperationsFlowInputs} from '../operations-flow.mjs';
import {DecisionStore,decisionSkipWarning} from '../decisions.mjs';
import {createDashboardLedgerReader} from '../dashboard-ledger-reader.mjs';
import {createDashboardMailReader} from '../dashboard-mail-reader.mjs';
import {createDashboardPresetsReader} from '../dashboard-presets-reader.mjs';
import {createDashboardTodayReader} from '../dashboard-today.mjs';
import {createDashboardSleepingReader} from '../dashboard-sleeping.mjs';
import {createDashboardRolesReader} from '../dashboard-roles.mjs';
import {strictSessions} from '../strict-sessions.mjs';
import {prewarmDashState, sourceMark} from '../dashboard-state-store.mjs';
import {prewarmSlimInputs, slimTree, transientTreeInputs} from '../dashboard-ledger-inputs.mjs';
import {createWallLedger} from '../dashboard-wall-ledger.mjs';

export function cmdTree(_argv, flags = {}) {
  if (!flags.legacy) {
    // 요약(centerSummary)에 쓰는 것만 읽는다: 카드 본문·지문·설명 입력·결정·업무 흐름·자원·프로세스·대기 출력은 건너뛴다.
    // 데이터가 10배면? 일회성 CLI라 기억이 없어 원장·카드·업무 사건 전체를 한 번 읽는다(사건 수에 비례). 2026-12-11 사본
    // (원장 19.6만 줄)에서 원장 읽기 약 6초·최대 메모리 약 0.8GB였으니 10배면 약 60초·약 8GB [추정]라 버티지 못한다.
    // 근본 해법은 떠 있는 서버의 /api/cards 기억 재사용이다.
    const snapshot=loadWallSnapshot(null,{centerOnly:true});
    if (snapshot.centerError) die(snapshot.centerError);
    const c=snapshot.center;
    console.log(JSON.stringify(centerSummary(c),null,2)); return;
  }
  let sessions;
  try {
    sessions = floor.list();
  } catch (error) {
    die(error.message, error.exitCode || 1);
  }
  const aliveBySession = Object.fromEntries(
    sessions
      .filter((item) => item.alive !== false)
      .map((item) => [item.session, item])
  );
  console.log(renderTree(buildTree(readLedger(), aliveBySession,new CardStore(ledgerHome()).listSummaries())));
}

const treeInputs = createTreeInputCache();
let stores = null;
function dashboardStores(home) {
  if (stores?.home !== home) stores = {home,
    cards: createDashboardStoreReader(home, 'cards'),
    // 대시보드 서버 경로(요약 본문 모드)와 업무는 과거 이력을 RAM에 두지 않고 사실만 든다. 이력은 상세에서 SQL로 읽는다.
    summaryCards: createDashboardStoreReader(home, 'cards', {summaryBodies: true, facts: true}),
    works: createDashboardStoreReader(home, 'works', {facts: true})};
  return stores;
}
// 원장/카드/업무 버전을 나눠 바뀐 입력만 다시 읽는다. 사건 분류는 새 부분만 이어서 한다.
// 생존 여부·자원·감시 프로세스는 원장에 없는 값이라 매번 새로 읽는다.
// centerOnly(`kadan tree`): 카드 상태 요약만 만든다. 한 번 쓰고 끝나는 프로세스라 기억 재사용 키(버전)를 읽지 않고,
// 카드는 본문 없이 사건 행만(readRows) 읽으며, 설명 입력·결정·업무 흐름 입력은 읽지 않는다.
// pre: 조회 캐시 잠금 안에서 미리 모은 상태표 사실(dashboard-wall-ledger.mjs prepare). 있으면 원장 배열을 읽지 않는다.
// 그 사실은 잠금 안에서 본 원본 상태의 것이라, 이 snapshot(db)의 원본 상태 표식이 다르면 쓰지 않고 null을 돌린다(부르는 쪽이
// 다시 모은다). 캐시 잠금 안에서 부른 경우(mark null)는 한 시점 읽기라 대조하지 않는다.
// 데이터가 10배면? 사실 경로는 원장 길이와 무관(새 꼬리만). 사실이 없는 경로만 원장 전체를 한 번 읽는다.
function readWallData(runtime, listOnly, summaryBodies, includeWaitSnapshots, centerOnly, pre = null, db = null) {
  const collectedAt = new Date();
  const home = ledgerHome();
  const ledger = pre?.facts ?? null;
  if (ledger && pre.mark !== null && sourceMark(home, db) !== pre.mark) return null;
  let versions = {all: null, cards: null, works: null};
  if (!centerOnly) try { versions = dashboardDataVersions(home); } catch { /* 버전 없음: 이번 수집은 재사용하지 않는다 */ }
  const transientFallback = !ledger && !centerOnly && storageMode(home) !== 'none';
  const version = ledger ? versions.all : null;
  const file = ledgerPath();
  // 사실 경로에서는 entries가 없다(undefined). 원장 사건 배열을 직접 읽는 옛 HTML 화면만 요청 때 따로 읽는다(withEntries).
  let entries = ledger ? undefined : [];
  let ledgerLines = null,ledgerState=null;
  const errors = [];
  if (ledger) ledgerLines = ledger.lines;
  else try {
    ledgerState = readLedgerState(home);
    entries = projectLedger(ledgerState);
    ledgerLines = entries.length;
  } catch (error) {
    errors.push(`원장 못 읽음(0개가 아니라 모름): ${error.message}`);
  }

  let cards=[],cardError=null,registeredWorks=null,workError=null;
  const cardReader = summaryBodies || centerOnly ? 'summaryCards' : 'cards';
  const readCards = () => centerOnly ? dashboardStores(home).summaryCards.readRows()
    : dashboardStores(home)[cardReader].read();
  try {cards=wallCache.memo(cardReader, versions.cards, readCards);}
  catch(error){cardError=error;}
  try {registeredWorks=wallCache.memo("works", versions.works, () => dashboardStores(home).works.read());}
  catch(error){workError=error;}
  let operationsInputs=null,operationsInputsError=null,decisions=[],decisionError=null,decisionWarning=null;
  if (centerOnly) return {runtime,listOnly,summaryBodies,includeWaitSnapshots,centerOnly,collectedAt,home,versions,
    version,file,entries,ledger,transientFallback,ledgerLines,ledgerState,errors,cards,cardError,
    registeredWorks,workError,
    briefInputs:null,operationsInputs,operationsInputsError,decisions,decisionError};
  const briefInputs=readHumanBriefInputs(home,cards.map(c=>c.key));
  try{
    const read=new DecisionStore(home).readList({dashboard:true});
    decisions=read.decisions;decisionWarning=decisionSkipWarning(read.skipped);
  }catch(error){decisionError=error.message;}
  if(registeredWorks)try{
    // 사실 경로: 후속 판정 재료(상태표가 모아 둔 원문 주소)의 본문만 이 snapshot에서 읽는다(운영 흐름 목록과 같은 방식).
    operationsInputs=ledger
      ?readOperationsFlowInputs(home,registeredWorks,{cards,decisions,decisionError},
        {rows:pre.workRows(db)})
      :readOperationsFlowInputs(home,registeredWorks,{cards,ledgerState,decisions,decisionError});
  }catch(error){operationsInputsError=error.message;}
  return {runtime,listOnly,summaryBodies,includeWaitSnapshots,centerOnly,collectedAt,home,versions,version,file,entries,
    ledger,transientFallback,ledgerLines,ledgerState,errors,cards,cardError,registeredWorks,workError,
    briefInputs,operationsInputs,
    operationsInputsError,decisions,decisionError,decisionWarning};
}

// 감시 프로세스 목록도 ps라 같은 15초로 재사용한다(실패는 저장하지 않는다).
const cachedWatchProcesses = createCachedWatchProcesses();
// 카단 tmux 서버 아래 프로세스. 대시보드 요청마다 ps를 부르지 않도록 15초 재사용한다.
const cachedProcesses = createProcessCache(() => collectProcesses(spawnSync, { socket: currentSocket() }));
const processSnapshot = () => withThresholds(cachedProcesses());
function withThresholds(result, home = ledgerHome()) {
  let settings = null;
  try { settings = readSettings(home); } catch { /* 시작값 */ }
  const thresholds = processThresholds(settings);
  return result.ok ? { ...result, thresholds, exceeded: exceededSignals(result, thresholds) } : result;
}

// 역할 창구(/api/dashboard/roles)의 OS 조회는 비동기로 병렬 실행한다: 동기 spawnSync가 이벤트 루프를 막아
// 같은 서버의 잠재움 목록 요청까지 2초 제한을 넘겼다(2026-12-11, 38역할 2.57초). 해석은 기존 동기 함수에 결과만 넘긴다.
// execFile 결과를 spawnSync 결과 모양으로 맞춘다: 시간 초과·실행 실패는 status null(serverState가 모름으로 읽는다).
// 시간 초과로 보낸 SIGTERM을 자식이 가로채 숫자 코드로 끝나도(killed) 시간 초과다.
// 오류가 없어도 kill을 보냈으면(child.killed) 시간 초과다: 이벤트 루프가 막혀 있던 동안 자식은 0으로 끝났는데 출력은
// 비어 온다(2026-12-23 재현). 성공으로 읽으면 "세션 0개"가 되어 살아 있는 역할이 0명으로 보인다.
export function runAsync(cmd, args, options = {}) {
  return new Promise(resolve => {
    const child = execFile(cmd, args, {encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024, ...options},
      (error, stdout, stderr) => {
        if (!error && child.killed) return resolve({status: null, stdout, stderr, signal: null});
        if (!error) return resolve({status: 0, stdout, stderr});
        if (typeof error.code === "number" && !error.signal && !error.killed) {
          return resolve({status: error.code, stdout, stderr});
        }
        resolve({status: null, stdout, stderr, error, signal: error.signal ?? null});
      });
  });
}

// floor-tmux.mjs tmux()와 같은 규칙: 운영 바닥 보호 확인, -u -L 소켓, 설정 파일, 창 선택 값을 뺀 환경, 5초 제한.
// home: 부르는 쪽이 아는 원장 홈(설정 파일 자리). 생략하면 환경의 홈이다.
function tmuxAsync(args, home) {
  assertNotLiveFloor();
  const conf = tmuxConfPath(home);
  const prefixArgs = fs.existsSync(conf) ? ["-f", conf] : [];
  return runAsync("tmux", ["-u", "-L", currentSocket(), ...prefixArgs, ...args], {env: tmuxClientEnv()});
}

// strict-sessions.mjs strictSessions의 비동기판. 목록 형식은 floor.list가 고르는 인자를 먼저 받아 적어 그대로 쓴다.
// 겹친 요청은 진행 중인 한 번을 같이 기다린다(TTL 없음: 끝나면 다음 요청은 새로 조회해 새 역할이 늦게 보이지 않는다).
// 홈마다 따로 든다: 설정 파일이 다른 홈의 결과를 나눠 쓰지 않는다.
const inflightSessions = new Map();
function strictSessionsAsync(home) {
  if (!inflightSessions.has(home))
    inflightSessions.set(home, listSessionsOnce(home).finally(() => { inflightSessions.delete(home); }));
  return inflightSessions.get(home);
}
async function listSessionsOnce(home) {
  let args = null;
  try { floor.list({strict: true, run: given => { args = given; return {status: 1}; }}); } catch { /* 인자만 받는다 */ }
  if (!args) throw new Error("tmux 세션 목록 인자를 만들지 못함");
  const result = await tmuxAsync(args, home);
  try { return floor.list({strict: true, run: () => result}); }
  catch (error) { if (serverState(result) === "missing") return []; throw error; }
}

// process-watch.mjs collectProcesses와 같은 두 명령을 병렬로 돌리고, 해석은 collectProcesses에 결과만 넘겨 맡긴다.
// tmux 쪽은 tmuxAsync를 거친다(운영 바닥 보호·설정 파일·창 선택 값을 뺀 환경).
export async function collectProcessesAsync(home) {
  const [panes, ps] = await Promise.all([
    tmuxAsync(["list-panes", "-a", "-F", "#{pid} #{session_name} #{pane_pid}"], home),
    runAsync("ps", PS_ARGS, psOptions()),
  ]);
  return collectProcesses(cmd => (cmd === "tmux" ? panes : ps), {socket: currentSocket()});
}

// 시간 안에 끝나지 않으면 onTimeout()의 값으로 답한다(던지면 거절). 원래 작업은 그대로 끝까지 간다.
function withinMs(promise, ms, onTimeout) {
  let timer;
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms);timer.unref(); }).then(onTimeout);
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// createProcessCache의 비동기판. 겹친 요청은 진행 중인 한 번을 같이 쓴다. at은 조회가 끝난 시각이다.
//  - ttlMs 안: 기억한 값(실패도 그동안 재사용)
//  - ttlMs~maxStaleMs: 성공한 옛 값을 바로 주고 뒤에서 한 번만 새로 읽는다
//  - 값이 없거나 더 오래됨: waitMs까지만 기다리고, 넘으면 모름(ok: false). 늦게 끝난 결과는 다음 요청이 쓴다
export function createAsyncProcessCache(collect, {ttlMs = 15_000, maxStaleMs = 60_000, waitMs = 800,
  now = Date.now} = {}) {
  let at = -Infinity, value = null, inflight = null;
  const refresh = () => {
    inflight ??= Promise.resolve()
      .then(collect)
      .catch(error => ({ok: false, reason: error?.message ?? String(error)}))
      .then(result => { value = result;at = now();inflight = null;return result; });
    return inflight;
  };
  return () => {
    const age = now() - at;
    if (age < ttlMs) return value;
    const pending = refresh();
    if (value?.ok && age < maxStaleMs) return value;
    return withinMs(pending, waitMs, () => ({ok: false, reason: "시간 초과"}));
  };
}
const processCaches = new Map(); // 홈 → 기억. 한 프로세스가 보는 홈 수만큼만 는다(대시보드는 하나)
function cachedProcessesAsync(home) {
  if (!processCaches.has(home)) processCaches.set(home, createAsyncProcessCache(() => collectProcessesAsync(home)));
  return processCaches.get(home)();
}
// 세션 목록은 waitMs까지만 기다린다. 넘으면 거절해 sessionsOk: false·live: null(모름)이 된다. 0명이 아니다.
const SESSION_WAIT_MS = 1500;
const rolesSessions = (waitMs, home) => (floor.name === "tmux"
  ? withinMs(strictSessionsAsync(home), waitMs, () => { throw new Error("tmux 세션 목록 조회 시간 초과: 생존 상태 모름"); })
  : strictSessions());
const rolesProcesses = home => (floor.name === "tmux" ? cachedProcessesAsync(home) : processSnapshot());

// 세션 목록 조회가 실패했을 때만 부른다(추가 tmux 호출 1번). 판정은 up --auto의 서버 손실 판정과 같은 함수(serverState)다:
// "no server running"·소켓 파일 없음만 '없음'이고, 그 밖의 실패·시간 초과는 모름이다. tmux가 아닌 바닥은 판정하지 않는다.
function tmuxServerMissing() {
  if (floor.name !== "tmux") return false;
  try { return serverState(tmux(["list-sessions", "-F", "#{session_name}"], undefined, { timeout: 5000 })) === "missing"; }
  catch { return false; }
}

// os: 서버가 미리 비동기로 읽어 온 OS 조회 결과(createDashboardReaders의 readWallOs). 있으면 여기서 tmux·ps를 부르지 않는다.
// 없으면(`kadan tree`·한 번 수집) 지금까지처럼 여기서 동기로 읽는다.
function buildWallData(data, os = null) {
  const {runtime,listOnly,summaryBodies,includeWaitSnapshots,centerOnly,collectedAt,home,versions,version,file,entries,
    ledger=null,ledgerLines,ledgerState,cards,cardError,registeredWorks,workError,briefInputs,operationsInputs,
    operationsInputsError,decisions,decisionError,decisionWarning=null}=data;
  const errors=[...data.errors];
  const resourceSnapshot = listOnly || centerOnly ? {}
    : buildWallSnapshot({ collect: () => collectResources(spawnSync) });
  let sessions = [];
  try {
    // 엄격 모드: 목록 조회 실패를 빈 목록(= 모두 죽음)으로 읽지 않고 모름으로 넘긴다. 실패하면 아래 runtimeKnown이 거짓이 되어
    // 현황 응답의 live·stopped가 모름(null)이 되고, 지도·질문 칸은 아무도 숨기지 않고 막지 않는다(검수 exec-61aef215 발견 2:
    // 세션은 살아 있는데 list-sessions만 실패하자 살아 있는 역할이 "세션 사라짐"으로 보이고 질문이 막혔다).
    sessions = os ? os.sessions() : floor.list({ strict: true });
  } catch (error) {
    // tmux 서버가 아예 없으면(빈 홈·처음 켠 기계) 세션이 없다고 확인된 것이라 빈 목록 그대로 둔다. 그 밖의 실패만 모름이다.
    // 미리 읽은 결과는 서버 없음을 이미 빈 목록으로 가렸으므로, 실패면 다시 묻지 않고 모름이다.
    if (os || !tmuxServerMissing()) errors.push(`생존 못 읽음(죽음이 아니라 모름): ${error.message}`);
  }
  const aliveBySession = Object.fromEntries(
    sessions
      .filter((item) => item.alive !== false)
      .map((item) => [item.session, item])
  );
  // 사실 경로는 슬림 트리 입력(상태표)을, 아니면 원장 배열에서 거른 트리 입력을 쓴다. 계산 함수는 같다.
  // 두 입력의 revision은 번호 체계가 달라 기억 키에 경로 표시를 붙인다.
  const inputs = ledger ? ledger.slim : transientTreeInputs(entries);
  const revision = `${ledger ? 's' : 'e'}${inputs.revision}`;
  const aliveKey = JSON.stringify(Object.keys(aliveBySession).sort()
    .map(name => [name, aliveBySession[name].pid ?? null]));
  const treeKey = version && JSON.stringify([versions.cards, revision, aliveKey]);
  const baseTree = wallCache.memo('tree', treeKey, () => (ledger ? slimTree(inputs, aliveBySession, cards)
    : buildTree(inputs.entries,aliveBySession,cards)));
  // 대기 출력 꼬리(out/*.wait-*.txt)는 옛 HTML 화면만 쓴다. 새 화면 수집은 건너뛰고 옛 화면을 그릴 때 붙인다.
  const tree = includeWaitSnapshots ? withWaitSnapshots(baseTree,home) : baseTree;
  let center=null, centerError=null,centerKey=null;
  try {
    if (ledgerLines===null) throw new Error("원장을 읽을 수 없어 카드 상태 모름");
    if(cardError)throw cardError;
    const runtimeKnown=!errors.some(x=>x.startsWith("생존"));
    // 카드 상태 계산은 원장·카드 파일과 세션 생존 여부(pid 포함)가 같으면 결과가 같다.
    centerKey = version && JSON.stringify([versions.cards, revision, runtimeKnown, aliveKey, summaryBodies]);
    // 상태 판정이 현재 시각을 본다(card-center의 activityAt 비교). 계산한 시각을 쓰고, 카드에 적힌 다음 시각 경계가 지나면 다시 계산한다.
    let builtAt = 0;
    const cached = wallCache.memo("center", centerKey, () => buildCardCenter({cards,entries:inputs.entries,tree,runtimeKnown,now:(builtAt=Date.now())}),
      { boundary: () => nextTimeBoundary(cards, builtAt) });
    // 대기 출력 꼬리(out/*.wait-*.txt)는 원장 밖 파일이라 재사용한 카드 상태에 낡은 값이 남는다. 역할 목록은 매번 새 tree의 것을 쓴다.
    // 역할마다 지금 배정된 미완료 실행의 종류를 붙인다(카드·업무 목록을 한 번 훑는다. 원장은 다시 읽지 않는다).
    const kinds = executionKindByRole(cached.cards, registeredWorks);
    // 대체한 이전 세대 식별자: tree가 이미 읽은 사건 배열을 한 번 훑어 사슬을 만든다(원장 추가 읽기 없음). 사건이 바뀔 때만 다시 만든다.
    // 현재 살아 있는 세대의 값 빼기는 생존 상태에 따라 달라지므로 매번 싸게 다시 한다.
    const roles = [...new Map(tree.flatMap(b => b.roles).map(r => [r.role, r])).values()];
    const built = wallCache.memo("lineage", version && revision, () => buildLineage(inputs.entries));
    const lineage = lineageFor(built, roles.filter(r => r.life?.state === "alive"));
    center = { ...cached, roles: roles.map(r => ({ ...r, executionKind: kinds.get(r.role) ?? null,
      supersedes: lineage.get(r.role) ?? [], firstStartedAt: built.firstStartedAt.get(r.role) ?? null })) };
    if(workError)throw workError;
    if(!listOnly){
      const watchName=watchProcessName(home),profilePath=defaultProfilePath(home);
      // 사실 경로: 슬림 입력 + 감시 개요가 더 읽는 사건만 든 배열(답 대기 우편은 그 배열에 미리 넣어 둔 현재 상태).
      center=attachWatchOverview(center,ledger?ledger.watchEntries:entries,{works:registeredWorks,watchName,
        readProcesses:os?os.watchProcesses:()=>cachedWatchProcesses(watchName),profilePath:fs.existsSync(profilePath)?profilePath:null});
    }
  } catch(error) { centerError=error.message; }
  let cardFiles = null;
  const filesOf = list => collectCardFiles(list, {readBody: digest => readMailBody(digest, home)});
  return {
    center,centerError,tree,waitSnapshotsApplied:includeWaitSnapshots,ledgerState,registeredWorks,runtime,
    // 상태표 사실(없으면 entries로 옛 계산). 화면 판독기(dashboard/*.mjs)는 이것이 있으면 원장 배열 없이 계산한다.
    ledger, transientFallback: data.transientFallback,
    // 옛 HTML 화면(서버 렌더)은 원장 사건 배열을 직접 읽는다. 사실 경로의 snapshot에는 배열이 없으므로 그 요청에서만
    // 원장을 한 번 읽어 얹은 사본을 준다. 사본은 응답 뒤 버린다(snapshot·기억에 넣지 않는다 — 상주 없음).
    // 데이터가 10배면? 옛 HTML 요청 한 번에 원장 전체 읽기 한 번(요청 수에 비례). JSON 창구는 이 함수를 부르지 않는다.
    withEntries() {
      if (!ledger) return this;
      let list, lines = null, files = null;
      try { list = readLedger(home);lines = list.length; } catch { list = []; }
      return Object.defineProperties({}, {...Object.getOwnPropertyDescriptors(this),
        entries: {value: list, enumerable: true}, ledgerLines: {value: lines, enumerable: true},
        mailbox: {value: lines === null ? null : recentSends(list), enumerable: true},
        cardFiles: {get() { return files ??= lines === null ? {} : filesOf(list); }, enumerable: true}});
    },
    registeredWorkError:workError?.message??null,
    briefInputs,operationsInputs,operationsInputsError,decisions,decisionError,decisionWarning,
    ...resourceSnapshot,
    processes: listOnly || centerOnly ? null : os ? os.processes : processSnapshot(),
    entries,
    centerKey,
    // 업무 후속 판정에는 우편/흐름 등 더 넓은 입력이 필요하므로 기존 전체 버전을 유지한다.
    workModelKey: version && JSON.stringify([version, centerKey]),
    version: fs.existsSync(new URL("../../package.json", import.meta.url)) ? JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version : "",
    mailbox: ledgerLines === null || centerOnly || !entries ? null : recentSends(entries),
    // 옛 HTML 카드 본문을 펼칠 때만 쓴다. 새 대시보드 API는 과거 첨부 파일을 읽지 않는다.
    get cardFiles() {
      cardFiles ??= ledgerLines === null || !entries ? {} : filesOf(entries);
      return cardFiles;
    },
    collectedAt,
    ledgerPath: file,
    ledgerLines,
    error: errors.length > 0 ? errors.join(" / ") : null,
  };
}

// 서버는 read만 DB snapshot으로 묶고 build·렌더는 닫힌 뒤 실행한다.
// 대시보드 서버 경로(prepare가 있는 loader)는 원장 배열을 들지 않는다: 조회 캐시 잠금(prepare)을 원본 snapshot 밖에서
// 먼저 쥐었다 놓고 상태표 사실을 모은 뒤, snapshot 안의 read가 원본 상태 표식이 같을 때만 그 사실을 쓴다(wall.mjs load).
// 잠금 순서는 늘 조회 캐시 → 원본이다. 표식이 거듭 어긋나면 readLocked가 캐시 잠금 안에서 한 번에 읽는다.
// 상태표 사실은 프로세스에 한 벌만 둔다(현황 loader와 목록 loader가 같이 쓴다).
// 데이터가 10배면? 슬림 행·작업 사건 원문·send 연결 칸·최근 감시와 활동이 늘어난다(dashboard-wall-ledger.mjs).
// OS 조회와 상태 계산은 DB를 붙잡지 않는다.
let wallLedger = null;
export function wallLedgerOf(home) {
  if (wallLedger?.home !== home) wallLedger = {home, ledger: createWallLedger(home)};
  return wallLedger.ledger;
}
// includeWaitSnapshots: 대기 출력 꼬리를 tree에 붙일지. 기본은 옛 호출자와 같게 요약 본문 모드(대시보드 서버)만 끈다.
// centerOnly: `kadan tree` 전용(위 readWallData 참고). 대기 출력 꼬리도 붙이지 않는다(요약에 없는 칸).
// readOs: 서버가 수집 전에 먼저 기다릴 비동기 OS 조회(wall.mjs가 loader.readOs로 부르고 결과를 build에 넘긴다).
export function createWallSnapshotLoader(runtime=null,
  {listOnly=false,summaryBodies=false,centerOnly=false,includeWaitSnapshots=!summaryBodies&&!centerOnly,
    readOs=null}={}) {
  const read=(pre=null,db=null)=>readWallData(runtime,listOnly,summaryBodies,includeWaitSnapshots,centerOnly,pre,db);
  const loader={read,build:buildWallData};
  if(readOs)loader.readOs=()=>readOs({listOnly});
  // `kadan tree`(centerOnly)는 한 번 쓰고 끝나는 프로세스라 조회 캐시를 열지 않는다(원장 한 번 읽기).
  if(centerOnly)return loader;
  loader.prepare=()=>{
    const home=ledgerHome();
    return storageMode(home)==='none'?null:wallLedgerOf(home).prepare();
  };
  loader.readLocked=()=>{
    const home=ledgerHome();
    return wallLedgerOf(home).locked(pre=>storageSnapshot(home,db=>read(pre,db)));
  };
  return loader;
}
// 한 번 수집. 서버와 같은 두 단계 읽기를 쓴다(`kadan tree`는 prepare가 없어 원장을 한 번 읽는다).
export function loadWallSnapshot(runtime=null,options={}) {
  const loader=createWallSnapshotLoader(runtime,options);
  return loader.build(readSnapshotData(loader,ledgerHome()));
}

// 대시보드 서버의 요약·우편 읽기를 한 벌로 묶는다. 둘이 같은 카드·업무 읽기와 트리 입력을 쓴다.
// Why: cmdWall 하나에 카드 약 7,600장 기억이 3벌, 트리 입력이 2벌 올라 있었다. 요약·우편은 사건에서 온 행만 쓰므로
// 본문(card.md)을 읽지 않는 readRows()를 직접 연결한다: 무관한 사건 뒤에도 파일 stat이 없고, heads 손상은 호출마다
// 잡히며, 바뀐 것이 없으면 같은 배열이라 요약 쪽의 "입력 그대로면 다시 세지 않기"가 유지된다.
const defaultSessions = () => floor.list();
export function createDashboardReaders(home, {runtime = null, listSessions = defaultSessions, now = Date.now,
  sessionWaitMs = SESSION_WAIT_MS} = {}) {
  const readCards = () => dashboardStores(home).summaryCards.readRows();
  const readWorks = () => dashboardStores(home).works.readRows();
  const defaultOs = listSessions === defaultSessions;
  // spentMs: 그 요청이 잠금 재시도에 이미 쓴 시간. 두 대기를 더해도 sessionWaitMs를 넘지 않게 뺀다.
  const asyncSessions = (spentMs = 0) => rolesSessions(Math.max(0, sessionWaitMs - spentMs), home);
  const watchProcesses = createAsyncWatchProcesses({run: runAsync, now});
  // 화면 수집(현황·업무 목록·카드 상세·/api/cards)이 쓰는 OS 조회. 거절하지 않고, 세션·감시기 조회의 실패는 꺼내 읽을 때
  // 던지는 함수로 준다(모름과 "0개"를 가르는 곳은 buildWallData다). 프로세스 조회는 실패도 값({ok: false})이라 그대로 준다.
  // 목록 수집(listOnly)은 ps를 쓰지 않으므로 세션만 읽는다. 시험이 넘긴 listSessions는 그대로 쓰고 ps도 동기로 읽는다.
  // 세션 목록은 맨 뒤에 읽는다: ps를 기다리는 동안 새로 뜬 역할이 원장에는 있고 목록에는 없어 죽은 것으로 보이지 않게.
  const settled = async read => {
    try { const value = await read();return () => value; } catch (error) { return () => { throw error; }; }
  };
  const readWallOs = async ({listOnly = false} = {}) => {
    const readWatch = defaultOs ? watchProcesses : cachedWatchProcesses;
    const [watch, processes] = listOnly ? [() => [], null] : await Promise.all([
      settled(() => readWatch(watchProcessName(home))), defaultOs ? rolesProcesses(home) : processSnapshot()]);
    const sessions = await settled(defaultOs ? asyncSessions : listSessions);
    return {sessions, watchProcesses: watch, processes: processes && withThresholds(processes, home)};
  };
  // 잠재움 목록 창구와 역할 창구가 판독기 하나(원장 훑기·우편 상태 기억 하나)를 같이 쓴다.
  // 기본 세션 조회면 비동기로 읽어, 느린 tmux가 같은 서버의 다른 창구를 막지 않게 한다.
  const loadSleeping = createDashboardSleepingReader(home, {now,
    listSessions: defaultOs ? asyncSessions : listSessions});
  // 역할 창구: 기본 세션 조회면 세션 목록·프로세스를 비동기 병렬로 읽고(시험이 넘긴 listSessions는 그대로),
  // 받은 세션 결과를 잠재움 판독기에 넘겨 같은 목록을 두 번 조회하지 않는다.
  const readRoles = createDashboardRolesReader(home, {now,
    listSessions: defaultOs ? asyncSessions : listSessions,
    readProcesses: defaultOs ? () => rolesProcesses(home) : processSnapshot,
    budgetMs: sessionWaitMs,
    loadSleeping: defaultOs ? (sessions, budget) => loadSleeping.withSessions(sessions, budget) : loadSleeping});
  // 겹친 역할 요청은 진행 중인 조립 하나를 같이 기다린다(끝나면 바로 놓는다. 재사용 시간 없음). 받는 쪽이 제한 시간 뒤
  // 끊고 다시 불러도 버려진 요청의 계산이 쌓이지 않는다. 동기로 끝난 조회는 그대로 돌려준다.
  let rolesInflight = null;
  const loadRoles = () => {
    if (rolesInflight) return rolesInflight;
    const result = readRoles();
    if (typeof result?.then !== "function") return result;
    rolesInflight = result.finally(() => { rolesInflight = null; });
    return rolesInflight;
  };
  return {readCards, readWorks, treeInputs, readWallOs,
    // 상단 요약: 세션 조회 실패를 '비서 꺼짐'으로 읽지 않게 엄격 조회하고, 기본이면 비동기라 Promise를 돌려준다.
    loadSummary: createDashboardSummaryReader(home, {runtime, now, readCards, readWorks, treeInputs,
      listSessions: defaultOs ? asyncSessions : listSessions}),
    loadMail: createDashboardMailReader(home, {runtime, now, readCards}),
    loadPresets: createDashboardPresetsReader(home, {readWorks, now}),
    // 오늘 패널 목록 창구: 같은 카드·업무 기억과 트리 입력을 쓴다. 세션 목록은 실패를 "모두 죽음"으로 읽지 않게 엄격 조회한다.
    // 기본이면 세션 목록과 감시기 프로세스 목록을 비동기로 읽어 Promise를 돌려준다(느린 tmux·ps가 다른 요청을 막지 않게).
    loadToday: createDashboardTodayReader(home, {readCards, readWorks, treeInputs, now,
      listSessions: defaultOs ? asyncSessions : listSessions,
      // 감시기 생존은 현황 화면과 같은 판독 규칙의 프로세스 목록(15초 재사용)으로 본다.
      readWatchProcesses: defaultOs ? () => watchProcesses(watchProcessName(home)) : null}),
    // 잠재움 목록 창구: 원장은 같은 증분 읽기(같은 배열이라 우편 상태를 오늘 패널과 같이 쓴다), 세션 목록은
    // 엄격 조회다(기본이면 비동기라 Promise를 돌려준다).
    loadSleeping,
    loadRoles};
}

// 시작 예열: 요약을 한 번 읽어 프로세스 첫 조회 비용(조회 캐시 열기·첫 열기 대조, 카드·업무 사실 첫 구성)을 첫 화면 요청이
// 떠안지 않게 한다. 실패해도 서버는 그대로이고, 첫 요청에서 기존 오류 처리(503)가 돈다. 요약이 Promise면 결과도 Promise다.
export function prewarmDashboard(loadSummary, {log = console.error, clock = () => performance.now()} = {}) {
  const started = clock();
  const done = () => ({ok: true, ms: Math.round(clock() - started)});
  const failed = error => {
    log(`관제 화면 예열 실패(첫 요청에서 다시 읽음): ${error.message}`);
    return {ok: false, ms: Math.round(clock() - started), error: error.message};
  };
  try {
    const result = loadSummary();
    return typeof result?.then === "function" ? result.then(done, failed) : done();
  } catch (error) { return failed(error); }
}

// 예열해도 되는가. 'ready': 조회 캐시 파일과 대시보드 우편함 상태가 이미 있고 아무도 쓰기 잠금을 쥐고 있지 않다.
// 'busy': 다른 프로세스가 쓰는 중이다. 'missing': 아직 없거나 읽을 수 없다(배포 직후 첫 생성 25~76초는 첫 요청이 만든다).
// 읽기 전용 연결은 WAL에서 쓰는 중인 프로세스를 못 본다(BEGIN IMMEDIATE도 통과, 격리 실측). 그래서 보통 연결로 쓰기 잠금만
// 잡았다 놓는다. 아무것도 쓰지 않고, 잠겨 있으면 기다리지 않는다(기다리는 동안 서버가 멈춘다).
export function prewarmReadiness(home) {
  const file = ledgerViewPath(home);
  if (!fs.existsSync(file)) return 'missing';
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return db.prepare('SELECT 1 FROM mail_view_meta WHERE domain=?').get(mailScopeOf('mailbox')) ? 'ready' : 'missing';
  } catch (error) { return isBusy(error) ? 'busy' : 'missing'; }
  finally {
    if (db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
  }
}

// 잠겨 있으면 비는 때까지 다시 본다. 감시기를 다시 켠 바로 뒤에 대시보드를 켜면 감시기의 첫 순회(대개 20~35초, 길면 2분)가
// 캐시를 여러 번 나눠 쥔다. 전에는 한 번만 보고 예열을 건너뛰어 첫 화면이 다 떠안았다(2026-12-31 하룻밤 8번 켜서 7번).
// 'ready'는 그 순간 비었다는 뜻이다(순회가 끝났다는 뜻이 아니다). 시작한 뒤 다시 잠기는 것은 prewarmChunks가 다룬다.
// 한도까지 못 잡으면 'busy'를 돌려준다. 기다림은 unref라 닫힌 서버를 붙잡지 않는다.
const PREWARM_WAIT_MS = 120_000;
export async function waitPrewarmReady(home, {everyMs = 1000, limitMs = PREWARM_WAIT_MS, stop = () => false,
  onBusy = () => {}, check = prewarmReadiness} = {}) {
  for (let waited = 0; ; waited += everyMs) {
    const state = check(home);
    if (state !== 'busy' || waited >= limitMs) return state;
    if (!waited) onBusy();
    await new Promise(resolve => setTimeout(resolve, everyMs).unref());
    if (stop()) return 'busy';
  }
}

export function cmdWall(_argv, flags) {
  if (flags.help) {
    console.log("사용법: kadan dashboard [--port 8790] [--cache-sec 초]  (모든 판: 주소 뒤에 ?all=1, 카단 판정: ?judge=1)");
    return;
  }
  const rawPort = flags.port ?? "8790";
  if (
    typeof rawPort !== "string" ||
    !/^\d+$/.test(rawPort) ||
    Number(rawPort) > 65535
  ) {
    die("--port는 0부터 65535까지의 정수여야 한다");
  }
  const cacheSec=flags['cache-sec']===undefined?10:Number(flags['cache-sec']);
  // 같은 주소를 15초마다 다시 읽는 화면을 위해 응답을 잠깐 재사용한다. 0이면 끈다.
  if(!Number.isInteger(cacheSec)||cacheSec<0)die('--cache-sec는 0 이상의 정수여야 한다');
  const runtime=captureRuntimeVersion();
  const home = ledgerHome();
  const {loadSummary, loadMail, loadPresets, loadToday, loadSleeping, loadRoles, readWallOs} =
    createDashboardReaders(home, {runtime});
  // 업무 라운드 창구(today-work)는 loadToday.work로 같은 기억을 쓴다(wall.mjs가 꺼내 쓴다).
  const server = createWallServer(createWallSnapshotLoader(runtime, {summaryBodies:true,readOs:readWallOs}),
    {home,cacheSec,gui:true,loadSummary,loadPresets,loadToday,loadSleeping,loadRoles,runtime,
    loadLedger:createDashboardLedgerReader(home, {runtime}),
    loadMail,
    loadListSnapshot: createWallSnapshotLoader(runtime,
      {listOnly:true,summaryBodies:true,readOs:readWallOs})});
  server.on("error", (error) => {
    console.error(`오류: 관제 화면 서버 시작 실패: ${error.message}`);
    process.exitCode = 1;
  });
  // 포트를 먼저 연다(재시작 확인이 바로 닿고, 쓰는 중인 포트는 예열 전에 실패한다). 예열은 listen 뒤 한 번, 준비된 캐시에서만
  // 돈다. 예열은 비동기다: 상태표·슬림 입력·화면 수집 사실은 청크마다 양보하고, 마지막 요약 예열은 세션 목록을 비동기로
  // 기다린다. 들어온 요청은 청크 하나나 요약의 저장소 읽기·계산(그사이 캐시가 잠기면 풀릴 때까지)이 도는 동안만 기다린다.
  server.listen(Number(rawPort), "127.0.0.1", () => {
    const address = server.address();
    console.log(
      `관제 화면: http://127.0.0.1:${address.port} (Ctrl+C로 종료)`
    );
    // 상태표(판 4)를 청크마다 양보하며 먼저 만든다. 첫 생성 중에도 다른 요청을 처리한다.
    // 실패하면 한 줄 남기고 첫 요청이 만든다. 데이터가 10배면? 청크 수만 늘고 청크마다 양보한다.
    const timer = setTimeout(async () => {
      // 서버가 닫히면 기다림과 청크 사이에서 멈춘다(닫힌 서버를 위해 프로세스·쓰기 잠금을 붙잡지 않음).
      const stop = () => !server.listening;
      const ready = async (what, everyMs) => {
        const state = await waitPrewarmReady(home, {stop, everyMs, onBusy: () =>
          console.log(`${what} 예열 미룸: 다른 프로세스가 조회 캐시를 쓰는 중(풀리면 시작한다)`)});
        if (state !== 'ready' && !stop()) console.log(state === 'busy'
          ? `${what} 예열 그만둠: 조회 캐시가 ${PREWARM_WAIT_MS / 1000}초 동안 잠겨 있었음(첫 요청에서 만든다)`
          : `${what} 예열 건너뜀: 조회 캐시가 아직 준비되지 않음(첫 요청에서 만든다)`);
        return state === 'ready' && !stop();
      };
      if (!await ready('관제 화면')) return;
      const started = performance.now();
      try {
        const {chunks} = await prewarmDashState(home, {stop});
        console.log(`대시보드 상태표 예열: ${Math.round(performance.now() - started)}ms, ${chunks}청크`);
        if (stop()) return;
        const slim = await prewarmSlimInputs(home, {stop});
        console.log(`슬림 트리 입력 예열: ${Math.round(performance.now() - started)}ms, ${slim.chunks}청크`);
        if (stop()) return;
        // 화면 수집용 사실(send 연결 칸·며칠 치 감시 사건·하루 치 활동)도 청크마다 양보하며 미리 읽는다.
        const wall = await wallLedgerOf(home).prewarm({stop});
        console.log(`화면 수집 사실 예열: ${Math.round(performance.now() - started)}ms, ${wall.chunks}청크`);
      } catch (error) { console.error(`대시보드 상태표 예열 실패(첫 요청에서 만든다): ${error.message}`); }
      // 요약은 캐시를 여러 번 이어 읽고 그때마다 동기로 기다린다. 쥐고 있는 동안 시작하면 서버도 같이 서므로 풀린 때 시작한다.
      if (stop() || !await ready('업무 요약', 100)) return;
      const warm = await prewarmDashboard(loadSummary);
      if (warm.ok) console.log(`관제 화면 예열: ${warm.ms}ms`);
    }, 0);
    timer.unref?.();
    server.once('close', () => clearTimeout(timer));
  });
  return server;
}
