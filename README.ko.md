[English](README.md) | 한국어

# kadan (카단)

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](#필요한-것)
[![Core Deps](https://img.shields.io/badge/core%20deps-0-black.svg)](#왜-실패-닫힘-tmux--sqlite인가)

**어떤 AI 코딩 CLI로든 실제 PR을 안전하게 굴리기 위한 실패 닫힘(fail-closed) `tmux` 제어면.**

또 하나의 에이전트 IDE나 야생 바이브코딩 공장이 아닙니다. Claude Code, Codex, OmO, agy, Devin 등 어떤 터미널 AI CLI든 저장소마다 상주하는 전담 테크리드(`kadan super`) 아래에 두고, 프로젝트 상태는 채팅창 밖의 append-only SQLite 원장에 남기며, 다른 모델 계열의 독립 검수와 사람 머지 관문으로 사고를 막습니다.

> **가장 빠른 설치:** [`docs/ai-install.md`](https://github.com/fwkyle/kadan/blob/main/docs/ai-install.md) ([raw](https://raw.githubusercontent.com/fwkyle/kadan/main/docs/ai-install.md)) 주소를 쓰는 AI 코딩 에이전트(`claude`, `codex`, `agy`, `omo` 등)에 주고 설치를 맡기세요.

<!-- 데모 GIF/영상 자리: 45초 워크스루 -->

---

## 왜 카단인가?

실제 코드베이스에서 AI 코딩 세션을 두 개 이상 돌리기 시작하면, 두 가지 문제가 금방 터집니다.

- **사람이 중간관리자가 된다** — 터미널마다 일을 복붙해 넘기고, 누가 멈췄는지 지켜보고, 결국 코드를 짠 같은 모델에게 자기 코드 검수까지 맡기게 됩니다.
- **작업 흐름이 채팅창 하나에 묶인다** — 대화가 길어져 흐려지거나 한도에 걸려 다른 CLI·모델(`claude`, `codex`, `agy`, `omo` 등)로 바꾸고 싶어도, 진행 중이던 흐름이 채팅창 안에 갇혀 있습니다.

카단은 AI CLI를 건드리지 않고 평범한 대화형 `tmux` 세션 그대로 실행하면서, **프로젝트 상태**(업무·카드·역할 간 우편·이력)만 **SQLite 원장**으로 꺼내고 모든 단계에 보수적인 안전장치를 겁니다.

```text
사람 ──▶ 저장소 전담 테크리드 (kadan super)
            ├── 작업자 (예: Codex / OmO)   ──┐
            └── 검수자 (예: Claude / agy)  ◀─┘ 자동 왕복 (최대 3라운드)
                       │
      SQLite append-only 원장 · PID/사람 입력 보호 · 사람 머지 관문
```

---

## 핵심 명령 3개

### 1. `kadan super` — 저장소마다 상주하는 전담 테크리드

```bash
cd ~/work/my-app
kadan super

# 아직 떠 있지 않을 때, 다른 모델로 하루만 시작하고 싶다면:
kadan super --as codex:<모델> --reason "코덱스 리드 시험"
```

저장소 폴더에서 실행하면 그 저장소의 전담 테크리드(슈퍼감독)를 띄우거나, 이미 살아 있는 세션에 다시 연결합니다. 일 나누기·작업자 발령·독립 검수까지 맡고, 사람에게는 결정과 머지 승인만 올립니다.

### 2. `kadan take` — 새 IDE로 갈아타지 않고, 하던 대화를 그대로 넘기기

```bash
# Claude Code·Codex·agy 안에서는 대화 ID를 자동으로 읽습니다
kadan take

# OmO이거나 어느 대화인지 몰라 멈추면 대화 ID를 함께 적습니다(--harness claude|codex|agy|omo)
kadan take --model <모델> --resume <대화ID> --harness codex
```

전용 에이전트 IDE로 이사할 필요가 없습니다. Claude Code, Codex, agy, OmO로 한참 작업하다가 자리를 비우고 싶을 때 `kadan take`를 실행하면, 요약본이 아니라 **대화 전체**를 백그라운드 세션으로 넘깁니다(Claude Code·Codex는 권한 설정까지 함께 복제, `agy`·`omo`도 `--harness`로 지원).

저장소에 슈퍼감독이 아직 없으면 슈퍼감독으로, 하나가 이미 살아 있으면 그 아래 감독으로 자동 편입되어 소개 우편까지 보냅니다. 넘긴 뒤에는 원래 탭에 더 입력하지 마세요. *(옛 이름 `kadan promote`·`kadan adopt`도 동작합니다. 세부 동작·예외: [docs/adopt.md](docs/adopt.md))*

### 3. `kadan refresh` — 일은 그대로, 두뇌만 새 세션·다른 AI로 교체

```bash
# 1) 교대 계획 먼저 확인 (선임·후임·열린 업무)
kadan refresh

# 2) 확인 뒤 교대 시작 — 같은 AI 새 대화, 또는 --as로 모델·CLI 교체
kadan refresh --at-boundary --context /절대경로/현재승인과카드.md \
  --as codex:<모델> --reason "코덱스로 리드 교대"
```

대화가 길어져 판단이 흐려졌거나, 한도에 걸려 중간에 다른 CLI·모델(`claude`, `codex`, `agy`, `omo` 등)로 리드를 바꾸고 싶을 때 씁니다. 카드·원장·우편·하위 작업자는 SQLite에 그대로 두고 감독 세션만 교체합니다. 후임이 기록을 읽고 인수를 확인하기 전에는 선임을 끄지 않습니다.

- `kadan refresh`: 원장 유지, 새 세션으로 감독 교대 (`--as`로 실행기·모델 변경)
- `kadan claude refresh`: 같은 대화 유지 재시작·한도 화면 깨움

*(모든 옵션을 직접 지정하는 `kadan swap`·옛 이름 `kadan handover`도 그대로 동작합니다. 상세: [docs/handover.md](docs/handover.md))*

---

## 교차 모델 독립 검수와 사람 머지 관문

감독이 **작업자**와 **다른 모델 계열의 독립 검수자**(예: Codex 구현 · Claude 검수)를 짝지어 두면, 한 번 설정(`kadan work auto-configure` + `kadan work auto-run`)만으로 합격·예외·3라운드 경계까지 구현과 검수가 자동으로 오갑니다. 2라운드 검수도 수정이 필요하다고 하면 잠시 멈추고, 감독이 확인한 뒤 다시 설정하면 3라운드로 이어집니다.

`main` 머지는 기본적으로 사람 승인이며, `kadan merge-check`로 검수 통과 커밋 SHA와 PR HEAD를 대조합니다. 자리를 비울 때는 선택형 [Autopilot 단계](docs/autopilot-levels.md)로 관문을 통과한 PR만 슈퍼감독이 머지하게 둘 수 있으며, 금지 목록은 어느 단계에서도 풀리지 않습니다.

상세: [자동 전달](docs/automatic-review.md) · [라운드 규칙](docs/rallies.md)

---

## 왜 실패 닫힘 tmux + SQLite인가?

카단 자체를 카단으로 개발하며 실제 머지된 550개 이상의 PR 위에서 다듬은 설계입니다.

- **본체 런타임 의존성 0개.** Node 24 내장 `node:sqlite` + `tmux`만 씁니다. 별도 DB 서버나 무거운 데몬 스택이 없습니다. (로컬 웹 대시보드만 npm으로 한 번 빌드)
- **AI별 어댑터 없음 · 화면 파싱 없음.** CLI UI 업데이트로 화면 기반 입력창 판정이 세 번 깨진 뒤 아예 뜯어내고, tmux `client_activity` 단일 신호(기본 30초, 슈퍼감독 2분 보류)로 단순화했습니다. 터미널에서 도는 CLI면 그대로 띄우고, 카드 발령 시에만 등록 실행기(`claude`, `codex`, `omo`, `agy`, `devin`)와 명시 모델을 확인합니다.
- **headless가 아닌 실제 대화형 터미널.** `claude -p` 같은 블랙박스가 아니라, 언제든 `tmux`나 `kadan attach`로 들어가 보고 직접 칠 수 있습니다.
- **기본값이 실패 닫힘(fail-closed).** 키를 밀어넣기 직전에 세션 생존과 pane PID를 대조하고, 카단이 만들지 않은 세션은 절대 끄지 않으며, 불변 SQLite 원장에 모든 사건을 기록하고 원인 모를 실패는 조용히 재시도하지 않습니다.

잠긴 규칙과 실전 사고 배경: [docs/design.md](docs/design.md)

---

## 다른 도구와 무엇이 다른가

| 도구 | 초점 | 카단과의 차이 |
|---|---|---|
| **Herdr / Claude Squad** | AI 전용 터미널 바닥(Multiplexer) | 카단은 바닥 *위*의 제어면(실제 Herdr 위에서도 시험됨) — 업무 카드·교차 모델 검수 루프·불변 원장·머지 관문을 담당합니다. |
| **Orca** | Worktree 중심 데스크톱 에이전트 IDE | 카단은 GUI나 CLI별 훅·어댑터 없이 무의존성으로 돌며, 감독→구현→독립검수→승인 흐름 자체를 강제합니다. |
| **OmO / Claude Agent Teams** | 단일 TUI·생태계 내부 멀티에이전트 | 카단은 Claude Code·Codex·OmO·agy 등을 자유롭게 섞고, 원장 기반으로 감독의 CLI·모델을 중간에 핫스왑(`refresh --as`)합니다. |
| **Gas Town (Beads)** | 고자율 바이브코딩 공장 | 카단은 보수적이고 **실패 닫힘(fail-closed)**입니다. 외부 DB 없음, PID·사람 입력 보호, 교차 모델 검수, 기본 사람 머지 승인. |

---

## 5분 시작하기

### 필요한 것

**Node.js 24 이상**(`node:sqlite`), **tmux 3.x**, 터미널 AI CLI(`claude`, `codex`, `agy`, `omo` 등), **macOS 또는 Linux**.

```bash
git clone https://github.com/fwkyle/kadan.git
cd kadan
npm --prefix gui ci   # 대시보드 빌드용 패키지 (카단 본체는 의존성 0개)
npm run build:gui     # 대시보드 빌드
npm link              # `kadan` 명령 등록 (원치 않으면 `node src/cli.mjs`로 실행)
```

처음 한 번 준비한 뒤, 작업할 저장소에서 테크리드를 엽니다.

```bash
kadan init                                     # 처음 한 번: node·tmux 확인, 스킬 연결
kadan runners init --reason "처음 시작용 프리셋"  # 역할별 기본 실행기 설정
kadan up                                       # 로컬 대시보드(http://127.0.0.1:8790)와 서비스 시작
kadan doctor                                   # 막힌 곳 한 번에 점검 (읽기 전용)

cd ~/work/my-app
kadan super                                    # 이 저장소의 전담 테크리드 열기
```

기본 설정에서는 창을 자동으로 띄우지 않으므로 `kadan super`가 출력한 `tmux -L kadan attach -t <세션>` 명령으로 들어갑니다(macOS 창 앱 연동은 `kadan window`).

<details>
<summary><strong>감독 없이 수동으로 역할 다루기</strong></summary>

```bash
kadan start worker-a --cmd 'codex --model <모델>'
kadan dispatch worker-a --task card-1 \
  "card-1을 해 주세요. 끝나면 마지막 줄에 KADAN:DONE <카드id> <ok|failed> 형식으로 출력하세요. 카드id는 card-1입니다."
kadan wait worker-a      # 완료 마커나 조용함을 보고 (대신 판정하지 않음)
kadan attach worker-a    # 실제 터미널 열기 (창 설정 없으면 tmux -L kadan attach -t kadan-worker-a)
kadan status             # 살아 있는 세션 목록
kadan stop worker-a      # 카단이 만든 세션만 종료
```

프롬프트에는 완료 마커의 **형식**만 적고 완성된 마커를 넣지 마세요. 화면에 남은 문자열이 완료로 오판될 수 있습니다.

</details>

---

## 자주 쓰는 명령

| 명령 | 하는 일 |
|---|---|
| `kadan init` | 처음 한 번, 환경 확인하고 준비하기 |
| `kadan up` | 비서·대시보드 켜기 (매일) |
| `kadan attach 비서` | 비서 창 열기 (창 설정 시) |
| `kadan take [이름]` | 카단으로 승격: 하던 대화를 기억째 카단으로 이어가기 |
| `kadan status` | 지금 켜진 역할 보기 |
| `kadan mail <역할> <말>` | 역할에게 메시지 보내기 |
| `kadan stop <역할>` | 역할 끝내기 |
| `kadan doctor` | 막힌 곳 한 번에 점검하기 |
| `kadan help --all` | 전체 명령 목록 보기 |
| `kadan super` | 지금 폴더 저장소의 슈퍼감독 열기 (없으면 띄움) |
| `kadan conductor` | 지금 폴더 저장소의 감독 새로 열기 (칠 때마다 새 세션) |
| `kadan refresh` | 감독 교대: 원장 유지, 새 세션으로 (`--as`로 실행기·모델 변경) |
| `kadan claude refresh` | 같은 대화 유지 재시작·한도 화면 깨움 |
| `kadan sleep <역할>` | 역할 재우기 (끄되 같은 대화로 깨울 수 있게) |
| `kadan wake <역할>` | 잠들거나 꺼진 역할을 같은 대화로 깨우기 |
| `kadan work` / `kadan card` | 업무·카드 관리 (`kadan inbox`로 우편 확인) |

앞 9줄은 `kadan help`와 같습니다. 전체 명령과 구 명령어 호환 표(`promote`·`adopt`·`handover`·`wall`·`reopen`)는 [docs/commands.md](docs/commands.md)에 있습니다.

---

## 여러 저장소로 넓히기

저장소 하나만 굴릴 때는 `kadan super`면 충분합니다. 저장소를 여러 개 동시에 운영하거나 밖에서 디스코드로 확인하고 싶을 때 비서(`비서`)를 함께 씁니다.

- 기본 설정에서는 `kadan up`이 출력한 tmux 명령으로 비서에 접속하세요. 창을 설정했다면 `kadan attach 비서`로 엽니다.
- 비서는 카단 스킬을 알고 있어 요청을 받으면 담당 감독에게 연결해 줍니다. 끝낼 때는 `kadan stop 비서`, `kadan stop 대시보드`.

---

## 더 알아보기

| 알고 싶은 것 | 문서 |
|---|---|
| 전체 흐름 지도 (역할·우편·감시) | [docs/flows.md](docs/flows.md) |
| 설계 원칙과 잠긴 안전 규칙 | [docs/design.md](docs/design.md) |
| 대화 옮기기 (`kadan take`) | [docs/adopt.md](docs/adopt.md) |
| 감독 교대 (`kadan refresh`, `kadan swap`) | [docs/handover.md](docs/handover.md) |
| 명령어 사전과 구 명령 호환 표 | [docs/commands.md](docs/commands.md) |
| 문서 전체 안내 | [docs/README.md](docs/README.md) |

<details>
<summary><strong>고급: 5계층 구조도, 데이터·환경 변수, 테스트</strong></summary>

### 전체 구조

![카단 구조: 주된 길은 사용자와 저장소별 슈퍼감독의 직접 대화이고, 대시보드·비서·디스코드는 보조 창구다. 슈퍼감독, 일반감독, 작업자·검수자가 발령·보고·질문·결정·우편을 주고받고, 감시기가 경보를 보내며, 모든 사건이 원장에 덧붙고, 사람은 kadan attach로 어느 역할이든 직접 들어간다](docs/architecture.svg)

### 데이터와 설정

모든 데이터는 `~/.kadan`에 저장되며 원장은 뒤에만 덧붙입니다.

| 변수 | 뜻 | 기본값 |
|---|---|---|
| `KADAN_HOME` | 데이터 폴더 | `~/.kadan` |
| `KADAN_FLOOR` | 실행 바닥 (`tmux` \| 시험 기능 `herdr`) | `tmux` |
| `KADAN_HERDR_SOCKET` | herdr 시험 서버 소켓 절대 경로 (별도 `KADAN_HOME`과 함께 지정) | 없음 |
| `KADAN_WINDOW` | 시작할 때 열 창 (`none` \| `rottie` \| `orca`) | `none` |
| `KADAN_SOCKET` | 카단 전용 tmux 소켓 이름 | `kadan` |

### 테스트

```bash
npm test               # 본체 테스트 (격리 환경: tests/run.mjs)
npm run test:gui       # 대시보드 요청·취소·시간 제한 계약
npm run build:gui      # 대시보드 타입 검사 + 빌드
npm run check:public   # 개인 경로나 작업 기록 유출 검사
```

</details>

## 기여 및 라이선스

[CONTRIBUTING.md](CONTRIBUTING.md)를 먼저 읽어 주세요(AI 코딩 에이전트에도 동일 적용). 라이선스는 **Apache-2.0**이며 [LICENSE](LICENSE)와 [NOTICE](NOTICE)를 참고하세요.
