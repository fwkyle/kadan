import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchesWatchTitle, shortWatchTitle } from "./watch-title.mjs";

// 모든 프로세스의 명령줄. Node 기본 출력 상한 1MB는 긴 명령줄이 많으면 넘는다(stop-hook-context.mjs와 같은 16MB).
// 못 읽으면 던진다: 못 읽은 것을 '중복 없음'으로 읽으면 같은 홈에 감시기가 둘 뜬다. ps 출력은 문구에 싣지 않는다.
function processLines(spawn) {
  const result = spawn("ps", ["-Ao", "pid=,command="], { encoding: "utf8", maxBuffer: 16 << 20 });
  if (result.status === 0) return (result.stdout ?? "").trim();
  const code = result.error?.code;
  const why = code === "ENOBUFS" ? "출력이 16MB를 넘음" : code ? `실행 실패 ${code}`
    : result.signal ? `신호 ${result.signal}로 끝남` : `종료 코드 ${result.status}`;
  throw new Error(`감시기 중복 확인 실패: 프로세스 목록(ps)을 읽지 못해 시작하지 않는다 (${why})`);
}

const BASE_NAME = "kadan-watch";

function realOrSelf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

// 기본 홈(~/.kadan, 링크면 실제 경로)의 감시기만 정확히 "kadan-watch".
// 다른 홈은 "kadan-watch:<폴더이름>-<실제경로 SHA-256 앞 16자(64비트)>"다. 같은 이름의 폴더는 해시로 구별하며,
// 서로 다른 경로가 같은 해시를 받을 확률은 무시할 만하지만 수학적으로 0은 아니다.
export function watchProcessName(home, defaultHome = path.join(os.homedir(), ".kadan")) {
  if (!home) return BASE_NAME;
  const real = realOrSelf(home);
  if (real === realOrSelf(defaultHome)) return BASE_NAME;
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 16);
  const label = path.basename(real).replace(/[^\w.-]/g, "_").slice(0, 24);
  return `${BASE_NAME}:${label}-${hash}`;
}

// 같은 이름의 감시기가 이미 있거나 있는지 확인하지 못하면 던진다. 이름은 반드시 받는다(기본 이름을 쓰지 않는다) — 없으면 프로세스 이름을 바꾸기 전에 던진다.
export function assertSingleWatch(spawn, name) {
  if (!name) throw new Error("감시기 프로세스 이름이 없다 — 이름을 정한 뒤 불러야 한다(기본 이름을 쓰지 않는다)");
  const before = process.title;
  process.title = name;
  // 명령줄이 짧아 이름이 잘렸으면 짧은 이름으로 바꾼다. 그것도 잘리면(16자 이하) 중복을 못 막으니 시작하지 않는다.
  const short = process.title === name ? null : shortWatchTitle(name);
  if (short) {
    process.title = short;
    if (process.title !== short) {
      process.title = before;
      throw new Error("명령줄이 너무 짧아 감시기 이름을 적을 수 없다 — cli.mjs를 절대경로로 실행하라");
    }
  }
  let output;
  try { output = processLines(spawn); }
  catch (error) { process.title = before; throw error; }
  const duplicate = output
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.+)$/))
    .find(
      (match) =>
        match &&
        Number(match[1]) !== process.pid &&
        matchesWatchTitle(match[2], name)
    );
  if (duplicate) {
    throw new Error(`watch가 이미 실행 중이다 (PID ${duplicate[1]})`);
  }
}

// 사용자 알림은 user-notify.mjs 한 통로를 지난다(디스코드 → 시스템 알림 순). 호출하는 쪽 import 경로를 유지하려고 다시 내보낸다.
export { notifyUser } from "./user-notify.mjs";
