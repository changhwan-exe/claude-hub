# Claude Hub

여러 Claude 계정을 **한 계정처럼** 쓰게 해 주는 Electron 데스크톱 앱입니다.
채팅마다 [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) 세션이 하나씩 붙고,
한 계정의 사용 한도에 걸리면 같은 대화를 다른 계정으로 옮겨 끊김 없이 이어 갑니다.

> 비공식 개인 프로젝트입니다. Anthropic 과 관련이 없습니다.

## 기능

- **계정 자동 전환**: 계정에 우선순위를 두고(첫째가 메인), 한도에 걸리면 세션 파일을 다음 계정 폴더로 복사해 이어서 진행합니다. 메인 계정이 풀리면 다음 메시지부터 메인으로 돌아옵니다. 모든 계정이 한도에 걸리면 풀리는 시각에 자동으로 다시 시작합니다.
- **채팅 간 위임**: 한 채팅이 다른 채팅에 일을 맡기고 최종 답변을 받습니다(`list_sessions`, `send_to_session`). 서로 답을 기다리다 멈추는 교착은 감지해서 막습니다.
- **채팅별 모델·노력 선택**: Opus, Sonnet, Fable, Haiku 와 Sonnet + Opus 조언자 조합을 고를 수 있습니다.
- **자동 모드**: 리드(Opus medium)가 일을 보고 `architect`(Opus), `coder`(Sonnet), `worker`·`researcher`(Haiku) 역할 에이전트에 나눠 맡깁니다.
- **플러그인 공유**: 한 계정에만 있는 claude.ai 동기화 플러그인을 다른 계정에서도 씁니다.
- **계정별 사용량**: 사이드바 아래에 메인 계정 한 줄(ID, 플랜, 사용률)만 보이고, 누르면 모든 계정의 플랜(Free·Pro·Max ×N 등), 상태, 5시간·7일 한도 사용률과 초기화 시각이 창으로 뜹니다(시작 때와 10분마다, ↻ 로 즉시 갱신). Claude Code 의 실험 API 를 쓰므로 SDK 가 바뀌면 깨질 수 있습니다.
- **테마**: 설정에서 기본, 차분한 다크, 밝은 종이, 고대비 중 고릅니다. 색만 바뀌고 바로 적용되며 다음 실행에도 유지됩니다.
- **설정 > MCP**: 서버 × 계정 연결 상태 표. `연결` 을 누르면 로그인이 필요한 계정을 차례로 브라우저에서 승인합니다(로그인은 계정마다 따로 저장돼 계정 수만큼 승인이 필요합니다).
- **선택형 질문**: Claude 의 `AskUserQuestion` 을 카드로 받아 보기를 고르거나 직접 입력해 답합니다.
- **안 읽음 표시**: 답이 끝났는데 보고 있지 않은 채팅은 목록에 `●` 로 표시합니다.
- **도구 승인 카드**: 도구 실행을 화면에서 허용·항상 허용·거부합니다.

## 준비

- Node.js 와 [Claude Code](https://claude.com/claude-code) 계정(구독 또는 API)
- 쓸 계정마다 별도 설정 폴더로 한 번씩 로그인합니다.

```bash
# 예: ~/.claude-2 폴더를 쓰는 계정 로그인 (claude 안에서 /login)
CLAUDE_CONFIG_DIR=~/.claude-2 claude
```

PowerShell 에서는 `$env:CLAUDE_CONFIG_DIR = "$HOME\.claude-2"; claude`.

## 실행

```bash
npm install
npm start
```

## 계정 설정

앱의 계정 목록에서 **+ 계정 추가** 로 계정을 더합니다(이름, 설정 폴더 → 브라우저 로그인). 추가한 계정은 앱 데이터 폴더의 `accounts.json` 에 저장됩니다. 계정은 로그인한 이메일(ID)로 표시되고, 로그인 전이거나 읽을 수 없으면 이름으로 표시됩니다.

기본 계정은 `hub.mjs` 의 `ACCOUNTS` 에 있습니다. 이름과 설정 폴더를 맞게 고쳐 쓰세요.

```js
export const ACCOUNTS = [
  { name: "claude2", dir: path.join(os.homedir(), ".claude-2") },
  { name: "claude3", dir: path.join(os.homedir(), ".claude-3") },
];
```

계정 순서(메인 지정)는 앱의 계정 목록에서 바꿀 수 있고 `order.json` 에 저장됩니다.

## 테스트

```bash
npm test
```

`hub.mjs` 의 계정 전환·위임·세션 복사 로직은 가짜 SDK 로 시험합니다. 화면 코드(`app.js`, `main.mjs`)는 자동 테스트가 없습니다.

## 알려진 한계

- 계정 삭제는 아직 없습니다. 앱 데이터 폴더의 `accounts.json` 에서 지우세요.
- 질문 카드에 입력 중일 때 같은 채팅에 다른 화면 갱신이 오면 입력 칸의 커서가 풀릴 수 있습니다(입력 내용은 유지).
- 한도 메시지는 SDK 이벤트 모양을 추정해 감지합니다. 실제 메시지는 앱 데이터 폴더의 `limits.log` 에 남습니다.
- 계정 간에 대화를 옮기는 방식은 Claude Code 의 세션 파일 구조에 기대고 있어, 그 구조가 바뀌면 깨질 수 있습니다.

## 라이선스

[MIT](LICENSE)
