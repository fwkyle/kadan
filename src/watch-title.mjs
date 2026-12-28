// Why: process.title은 처음 명령줄 길이까지만 바뀐다(macOS·리눅스). 'cd src; node cli.mjs watch'처럼 짧게 켠 다른 홈의
// 감시기는 이름 끝의 해시가 잘려, 같은 홈의 감시기를 못 찾거나 이름이 같은 다른 폴더의 홈과 구별되지 않았다(TODO:KDN-TODO-825).
// 온전한 이름이 안 들어가면 같은 64비트 해시를 짧게 적은 'kadan:<11자>'(17자)를 쓰고, 찾는 쪽은 두 이름을 같은 감시기로 본다.
// 앞부분만 같은 이름은 받지 않는다: 해시 앞 6자(24비트)만 같은 다른 홈을 자기 감시기로 볼 수 있다.
// (watch-system.mjs에 두지 않는 이유: 그 모듈을 통째로 가짜로 바꿔 넣는 시험이 있고, 거기서도 목록 읽기는 그대로 돌아야 한다.)

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

// 'kadan-watch:<폴더>-<해시 16자>'의 짧은 이름. 기본 홈·시험용 이름처럼 해시가 없으면 null이다.
export function shortWatchTitle(name) {
  const hash = /^kadan-watch:.*-([0-9a-f]{16})$/.exec(name)?.[1];
  return hash ? `kadan:${Buffer.from(hash, "hex").toString("base64url")}` : null;
}

// ps의 명령줄이 이 이름의 감시기인가. 기본 홈은 지금처럼 정확히 같을 때만이다. 다른 홈은 첫 낱말만 본다:
// 이름이 명령줄 자리를 꽉 채우면 macOS의 ps가 이름 뒤에 환경 변수까지 붙여 보인다(두 이름 모두 빈칸이 없다).
export function matchesWatchTitle(command, name) {
  if (command === name) return true;
  const short = shortWatchTitle(name);
  if (!short) return false;
  const shown = command.split(" ", 1)[0];
  return shown === name || shown === short;
}
