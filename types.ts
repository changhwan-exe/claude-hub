// 메인 프로세스(hub/main)와 화면(app)이 같이 쓰는 타입. 타입만 있어서 실행 코드는 없다.

// text 는 모든 메시지에 항상 있다(한 줄 요약). 아래 구조 필드는 있으면 화면이 더 풍부하게 그리고, 없으면(옛 채팅) text 만 그린다.
export type Role = "user" | "assistant" | "tool" | "system" | "thinking" | "notice" | "turn" | "artifact";
export type NoticeLevel = "info" | "notice" | "suggestion" | "warning";

export interface ToolInfo {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result?: { text: string; isError: boolean; images?: string[] };
}
export interface TurnInfo {
  ms: number;
  inTokens: number;
  outTokens: number;
  costUsd: number | null; // 구독 계정은 API 환산값. 모르면 null
}
export interface ArtifactInfo {
  slug: string;
  title: string;
  url: string; // claude.ai 의 아티팩트 주소
  version: string;
  preview: boolean; // 이 앱에 복사본이 있어 앱 안에서 보여 줄 수 있는가
}
export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}
// 화면 → 메인으로 보내는 이미지(base64)
export interface ImageIn {
  mediaType: string;
  data: string;
}

export interface Message {
  role: Role;
  text: string;
  from?: string | null;
  images?: string[]; // 저장된 이미지 id (image 채널로 받는다)
  tool?: ToolInfo;
  turn?: TurnInfo;
  level?: NoticeLevel;
  artifact?: ArtifactInfo;
  account?: string; // 이 메시지를 쓴(답한) 계정 이름
  at?: number; // 기록한 시각(ms). 이 필드가 생기기 전 채팅에는 없다
}

import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";

export interface Chat {
  id: string;
  name: string;
  title: string;
  pin: string | null; // 고정한 계정 이름. null 이면 우선순위대로 자동
  cwd: string;
  account: string;
  sessionId: string | null;
  model: string;
  effort: string;
  permissionMode?: PermissionMode; // 없으면 default
  archived?: boolean; // 보관함으로 옮긴 채팅
  messages: Message[];
  todos?: TodoItem[]; // Claude 의 최신 할 일 목록
  lastCost?: number; // 마지막으로 본 누적 비용(차례별 비용 = 차이)
}

// 저장하지 않는 실행 상태: 대기 중인 메시지와 백그라운드로 도는 서브에이전트·셸.
export interface QueuedMsg {
  id: string;
  text: string;
  from: string | null;
  images?: string[];
  sent?: true; // 이미 도는 차례에 끼워 넣었다(다음 도구 결과 뒤에 모델이 읽는다). 취소할 수 없다
}
export interface BgTask {
  id: string;
  kind: "agent" | "shell";
  label: string;
  since: number;
}
export interface LiveInfo {
  id: string; // 채팅 id
  queue: QueuedMsg[];
  tasks: BgTask[];
}

export interface Account {
  name: string;
  dir: string;
  id?: string | null; // 로그인한 계정의 ID(이메일)
  plan?: string | null;
  added?: boolean; // 앱에서 추가한 계정
}
export interface AccountStatus {
  name: string;
  id: string;
  plan: string | null | undefined;
  loggedIn: boolean;
  limitedUntil: number | null;
}

export interface AskRequest {
  toolName: string;
  input: Record<string, unknown>;
  canAlways?: boolean; // SDK 가 "항상 허용" 규칙을 줬을 때만 true
}
export interface Ask extends AskRequest {
  id: string;
  chatId: string;
}
// 화면이 권한 질문에 돌려주는 답. answers 는 AskUserQuestion 용(질문 → 고른 답).
export interface AskReply {
  allow?: boolean;
  always?: boolean;
  answers?: Record<string, string>;
  mode?: PermissionMode; // ExitPlanMode 용: 구현을 시작할 권한 모드
}

export interface UsageWindow {
  label: string;
  pct: number;
  resetsAt: number | null;
  spanMs: number; // 창 길이(5시간·7일). 초기화 시각에서 거꾸로 세어 지금이 창의 어디쯤인지 눈금을 찍는다
}
export type Usage = { name: string; plan?: string; windows: UsageWindow[] } | { name: string; error: string };

export interface McpServerStatus {
  name: string;
  status: string;
  error: string | null;
}
export interface CliResult {
  ok: boolean;
  output: string;
}

export interface SlashInfo {
  name: string;
  description: string;
  argumentHint: string;
}

export interface ModelChoice {
  id: string;
  label: string;
}
export interface State {
  chats: Chat[];
  accounts: AccountStatus[];
  busy: string[];
  asks: Ask[];
  lives: LiveInfo[]; // 대기열·백그라운드 작업이 있는 채팅(화면 새로고침 뒤 복구용)
  models: ModelChoice[];
  efforts: string[];
  drafts: Record<string, string>; // 채팅 id → 보내지 않은 입력 글
}

// 화면 → 메인 호출(ipcRenderer.invoke 채널 이름과 인자·결과).
export interface Api {
  state: () => State;
  saveDraft: (id: string, text: string) => void;
  setOrder: (names: string[]) => void;
  addAccount: (name: string, dir: string) => { error?: string };
  loginAccount: (name: string) => CliResult;
  usage: (name?: string) => Usage[];
  mcpStatus: (account: string) => McpServerStatus[];
  mcpLogin: (account: string, server: string) => CliResult;
  setAccount: (chatId: string, name: string) => void;
  rename: (chatId: string, title: string) => void;
  setArchived: (chatId: string, on: boolean) => void;
  chatMenu: (archived: boolean) => "archive" | "unarchive" | "delete" | null;
  setOptions: (chatId: string, opts: { model: string; effort: string }) => void;
  setPermissionMode: (chatId: string, mode: PermissionMode) => void;
  pickFolder: () => string | null;
  create: (args: { cwd: string; name?: string; model?: string; effort?: string; pin?: string | null; permissionMode?: PermissionMode }) => Chat;
  send: (chatId: string, text: string, images?: ImageIn[]) => void;
  sendNow: (chatId: string, text: string, images?: ImageIn[]) => void; // 지금 차례를 중단하고 이 메시지를 맨 앞에
  cancelQueued: (chatId: string, turnId: string) => void;
  sendQueuedNow: (chatId: string, turnId: string) => void; // 대기 중인 메시지를 지금 차례를 끊고 바로 보냄
  image: (id: string) => string | null; // data URL
  commands: (chatId: string) => SlashInfo[];
  openAppWindow: (url: string) => void;
  stop: (chatId: string) => void;
  remove: (chatId: string) => void;
  exportChat: (chatId: string) => string | null; // 저장한 파일 경로, 취소하면 null
  answer: (askId: string, reply: AskReply) => void;
}

// 메인 → 화면 이벤트와 실려 오는 값.
export interface Events {
  ask: Ask;
  busy: { id: string; busy: boolean };
  chat: Chat;
  live: LiveInfo;
  suggest: { id: string; text: string }; // 차례가 끝난 뒤 SDK 가 예측한 다음 프롬프트(입력창에서 Tab 으로 채움)
  removed: string;
  accounts: AccountStatus[];
  output: { id: string; title: string; text: string }; // /usage 같은 로컬 명령의 출력(채팅에 남기지 않고 팝업으로)
}

export interface HubBridge {
  call: <K extends keyof Api>(name: K, ...args: Parameters<Api[K]>) => Promise<Awaited<ReturnType<Api[K]>>>;
  on: <K extends keyof Events>(event: K, fn: (data: Events[K]) => void) => void;
  pathOf: (file: File) => string; // 끌어다 놓은 파일·폴더의 경로(모르면 "")
}
