// 여러 Claude 계정을 한 계정처럼: 채팅마다 Agent SDK 세션 하나, 한도가 걸리면 다른 계정으로 세션을 옮겨 이어간다.
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { EffortLevel, McpSdkServerConfigWithInstance, PermissionMode, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { Account, AccountStatus, ArtifactInfo, SlashInfo, AskReply, AskRequest, BgTask, Chat, CliResult, Events, ImageIn, LiveInfo, McpServerStatus, Message, TodoItem, Usage, UsageWindow } from "./types.ts";

// SDK 와 같은 버전의 claude 실행 파일(mcp login 처럼 SDK 에 없는 명령을 돌릴 때).
export function cliPath() {
  const pkg = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
  // 패키지 앱에서는 asar 안의 실행 파일을 못 돌리므로 asarUnpack 한 풀린 경로로 바꾼다.
  return path.join(path.dirname(pkg), process.platform === "win32" ? "claude.exe" : "claude").replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
}

// 계정 폴더에 로그인된 계정의 ID(이메일). 로그인 전이면 null.
interface OAuthAccount {
  emailAddress?: string;
  organizationType?: string;
  userRateLimitTier?: string;
  organizationRateLimitTier?: string;
}
// ~/.claude 는 Claude Code 기본 폴더라 CLAUDE_CONFIG_DIR 없이 쓰고, 그때 계정 정보는 ~/.claude.json 에 있다.
const isDefaultDir = (dir: string) => path.resolve(dir) === path.join(os.homedir(), ".claude");
const oauthOf = (dir: string): OAuthAccount | null => {
  try {
    const file = isDefaultDir(dir) ? path.join(os.homedir(), ".claude.json") : path.join(dir, ".claude.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).oauthAccount ?? null;
  } catch {
    return null;
  }
};
export const accountId = (dir: string): string | null => oauthOf(dir)?.emailAddress ?? null;

// 플랜 이름: "Free", "Pro", "Max ×5"(요금제 등급 문자열의 숫자 + x), "Team"... 로그인 전이면 null.
// shortcut: 모르는 플랜 이름은 organizationType 을 그대로 대문자화해 보여 준다. 새 플랜이 나오면 아래 표에 한 줄 추가.
export function accountPlan(dir: string): string | null {
  const o = oauthOf(dir);
  const type = String(o?.organizationType ?? "").replace(/^claude_/, "");
  if (!type) return null;
  const names: Record<string, string> = { free: "Free", pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" };
  const name = names[type] ?? type[0].toUpperCase() + type.slice(1);
  const x = type === "max" ? /(\d+)x/i.exec(o?.userRateLimitTier ?? o?.organizationRateLimitTier ?? "")?.[1] : null;
  return x ? `${name} ×${x}` : name;
}
const label = (a: Account): string => a.id ?? a.name;
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const envFor = (account: Account) => {
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_CONFIG_DIR: account.dir, CLAUDE_HUB: "1" };
  if (isDefaultDir(account.dir)) delete env.CLAUDE_CONFIG_DIR;
  return env;
};

// 홈 폴더의 .claude, .claude-<숫자> 중 있는 것이 계정이다(.claude-2 → claude2). .claude-bridge 같은 다른 도구 폴더는 뺀다. 하나도 없으면 ~/.claude 하나(앱에서 로그인).
export function discoverAccounts(home: string): Account[] {
  const found = fs
    .readdirSync(home, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\.claude(-\d+)?$/.test(e.name))
    .map((e) => ({ name: e.name.replace(/[.-]/g, ""), dir: path.join(home, e.name) }))
    .sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
  return found.length ? found : [{ name: "claude", dir: path.join(home, ".claude") }];
}
export const ACCOUNTS: Account[] = discoverAccounts(os.homedir());

const FIVE_HOURS = 5 * 3600_000;
const CACHE_TTL = 5 * 60_000; // 프롬프트 캐시 기본 수명
const ARTIFACT_PUBLISH = /claude-artifacts__(publish_version|publish_files|edit_version)$/;
const CONTINUE = "(계정 사용 한도로 직전 작업이 중단돼 다른 계정으로 옮겨 왔다. 중단된 곳부터 이어서 계속해라.)";

// Claude Code 가 세션 파일을 두는 폴더 이름: 경로의 영숫자 아닌 글자를 모두 '-' 로.
export const encodeCwd = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// 한도에 걸렸으면 풀리는 시각(ms), 아니면 null.
export function limitResetAt(m: SDKMessage, now = Date.now()): number | null {
  if (m.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected") {
    const s = m.rate_limit_info.resetsAt;
    return s ? s * 1000 : now + FIVE_HOURS;
  }
  if (m.type === "result" && m.is_error && /usage limit|limit reached|hit your limit/i.test(String(("result" in m ? m.result : m.errors) ?? ""))) {
    return now + FIVE_HOURS;
  }
  return null;
}

// from 이 to 에게 보내면 대기 사슬이 다시 from 으로 돌아오는가(교착).
export function makesCycle(waiting: Map<string, string>, from: string, to: string): boolean {
  for (let at: string | undefined = to, seen = 0; at && seen < 100; at = waiting.get(at), seen++) if (at === from) return true;
  return false;
}

// 세션 파일(+ 같은 이름의 부속 폴더)을 다른 계정 폴더로 덮어써서 복사. 원본이 없으면 false.
export function copySession(fromDir: string, toDir: string, cwd: string, sessionId: string): boolean {
  const rel = path.join("projects", encodeCwd(cwd));
  const src = path.join(fromDir, rel, `${sessionId}.jsonl`);
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.join(toDir, rel), { recursive: true });
  fs.copyFileSync(src, path.join(toDir, rel, `${sessionId}.jsonl`));
  const side = path.join(fromDir, rel, sessionId);
  if (fs.existsSync(side)) fs.cpSync(side, path.join(toDir, rel, sessionId), { recursive: true, force: true });
  return true;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

// 채팅을 사람이 읽을 마크다운으로(내보내기용). 말한 쪽이 바뀔 때만 제목을 달고, 도구 호출은 이름 한 줄로 줄인다. 생각·차례 요약은 뺀다.
export function chatMarkdown(chat: Chat): string {
  const out = [`# ${chat.title || chat.name}`, "", `폴더: \`${chat.cwd}\``, ""];
  let who = "";
  const say = (speaker: string, body: string) => {
    if (speaker !== who) out.push(`## ${speaker}`, "");
    who = speaker;
    out.push(body, "");
  };
  for (const m of chat.messages) {
    if (m.role === "user") say(m.from ? `${m.from} 채팅` : "나", m.text);
    else if (m.role === "assistant") say("Claude", m.text);
    else if (m.role === "tool" && m.tool) say("Claude", `> 도구 \`${m.tool.name}\`${m.tool.result?.isError ? " (실패)" : ""}`);
    else if (m.role === "artifact" && m.artifact) say("Claude", `> 아티팩트 [${m.artifact.title || m.artifact.url}](${m.artifact.url})`);
    else if (m.role === "system") out.push(`*${m.text}*`, "");
  }
  return out.join("\n");
}

// 채팅별 모델 선택지. "" 은 계정 settings.json 을 따른다.
interface ModelDef {
  id: string;
  label: string;
  model?: string;
  advisor?: string;
}
// CLI 처럼 4개만 쓴다. 예전에 저장된 bypassPermissions 등은 default 로 바꾼다.
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto"] as const;
const safeMode = (m?: string): PermissionMode => ((PERMISSION_MODES as readonly string[]).includes(m ?? "") ? (m as PermissionMode) : "default");

export const MODELS: ModelDef[] = [
  { id: "", label: "기본 (계정 설정)" },
  { id: "opus", label: "Opus 5.5", model: "opus" },
  { id: "sonnet", label: "Sonnet 5.5", model: "sonnet" },
  { id: "sonnet+opus", label: "Sonnet 5.5 + Opus 조언자", model: "sonnet", advisor: "opus" },
  { id: "fable", label: "Fable 5.2", model: "fable" },
  { id: "haiku", label: "Haiku 5.5", model: "haiku" },
];
export const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];

const knownModel = (id?: string): string => (MODELS.some((m) => m.id === id) ? (id as string) : "");

// 채팅 설정을 SDK 옵션으로. 바뀌었는지 비교할 key 도 같이.
export function modelOptions(chat: { account: string; model?: string; effort?: string }) {
  const m = MODELS.find((x) => x.id === (chat.model ?? "")) ?? MODELS[0]; // 없어진 "auto" 등 모르는 값은 기본으로
  const opts = {
    ...(m.model ? { model: m.model } : {}),
    ...(m.advisor ? { settings: { advisorModel: m.advisor } } : {}),
    ...(chat.effort ? { effort: chat.effort as EffortLevel } : {}),
  };
  return { opts, key: `${chat.account}|${m.id}|${chat.effort ?? ""}` };
}

// 계정의 claude.ai 동기화 플러그인: 이름 → 폴더. 폴더 이름 끝의 "~g2" 같은 꼬리는 뗀다.
export function syncedPlugins(dir: string): Record<string, string> {
  const root = path.join(dir, "plugins", "synced");
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  for (const bucket of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()))
    for (const e of fs.readdirSync(path.join(root, bucket.name), { withFileTypes: true }))
      if (e.isDirectory()) out[e.name.replace(/~.*$/, "")] = path.join(root, bucket.name, e.name);
  return out;
}

// 이 계정엔 없고 다른 계정엔 있는 동기화 플러그인 → SDK plugins 옵션. 계정이 바뀌어도 같은 플러그인을 쓰게.
export function extraPlugins(account: Account, accounts: Account[]) {
  const mine = syncedPlugins(account.dir);
  const add: Record<string, string> = {};
  for (const a of accounts)
    if (a !== account) for (const [name, p] of Object.entries(syncedPlugins(a.dir))) if (!(name in mine) && !(name in add)) add[name] = p;
  return Object.values(add).map((p) => ({ type: "local" as const, path: p }));
}

// SDK 에 넣는 사용자 메시지 내용: 글자 하나이거나, 글자+이미지 블록들.
type Content = SDKUserMessage["message"]["content"];

// 이미지가 있으면 글자 블록 뒤에 이미지 블록을 붙인다.
function contentOf(turn: Turn): Content {
  return turn.images?.length
    ? [{ type: "text", text: turn.prompt }, ...turn.images.map((i) => ({ type: "image" as const, source: { type: "base64" as const, media_type: i.mediaType as "image/png", data: i.data } }))]
    : turn.prompt;
}

// 아티팩트 복사본 저장소(앱 데이터 artifacts/<slug>/). main 이 주입하고, 화면 미리보기가 hub-artifact:// 로 읽는다.
export interface ArtifactStore {
  write(slug: string, rel: string, data: string | Buffer): void;
  read(slug: string, rel: string): string | null;
}
const NO_ARTIFACTS: ArtifactStore = { write() {}, read: () => null };

// 채팅 하나의 실행 상태(저장 안 함). q: 떠 있는 SDK 세션, current: 지금 처리 중인 요청.
interface Turn {
  id: string;
  prompt: string;
  images?: ImageIn[];
  resolve: (reply: string) => void;
  body?: string; // 사용자 메시지 원문. 없으면(내부 계속 프롬프트) 기록·대기 표시에 안 나온다
  from?: string | null;
  saved?: string[]; // 저장된 이미지 id
  merged?: Turn[]; // 이 차례가 도는 동안 끼워 넣은 메시지: 결과 하나로 함께 끝난다
}
interface Runtime {
  queue: Turn[];
  pending: Turn[]; // 끼워 넣었지만 아직 모델에 닿지 않은 메시지(대기 줄에 보이고, 닿으면 기록에 들어간다)
  tasks: Map<string, BgTask & { bg: boolean }>; // SDK task_started 로 본 서브에이전트·셸(bg: 백그라운드로 도는 것)
  current: Turn | null;
  q: Query | null;
  give: ((content: Content, priority?: "next") => void) | null;
  limited: number | null;
  interrupted?: boolean; // 우리가 interrupt 를 보낸 차례: 끝날 때 오는 error_during_execution 은 오류가 아니다
  lastAt?: number; // 마지막 차례가 끝난 시각(ms). 캐시가 살아 있는지 판단용
  key?: string;
  timer?: ReturnType<typeof setTimeout>;
  artifactCalls: Map<string, { name: string; input: Record<string, unknown> }>; // 아티팩트 게시 도구 호출(결과가 올 때까지)
}
// 차례가 끝났을 때 finish 가 읽는 결과(SDK 의 result 메시지 또는 세션이 끊겼을 때 만든 것).
interface Outcome {
  result?: string;
  subtype?: string;
  is_error?: boolean;
}
interface HubOptions {
  chats?: Chat[];
  save?: (all: Chat[]) => void;
  emit?: (event: keyof Events, data: Events[keyof Events]) => void;
  ask?: (chatId: string, req: AskRequest) => Promise<AskReply>;
  run?: typeof query;
  accounts?: Account[];
  log?: (entry: unknown) => void;
  order?: string[];
  saveOrder?: (names: string[]) => void;
  saveAccounts?: (list: { name: string; dir: string }[]) => void;
  saveImage?: (bytes: Buffer, mediaType: string) => string; // 저장하고 id 를 돌려준다
  artifacts?: ArtifactStore;
}

export class Hub {
  // chats: 저장된 채팅 배열, save(): 저장, emit(event, data): 화면에 알림, ask(chatId, req): 권한 질문 → {allow, always}
  // order: 계정 우선순위(첫째가 메인), saveOrder(order): 그 순서 저장
  chats: Chat[];
  save: (all: Chat[]) => void;
  emit: (event: keyof Events, data: Events[keyof Events]) => void;
  ask: NonNullable<HubOptions["ask"]>;
  run: typeof query;
  log: (entry: unknown) => void;
  saveOrder: (names: string[]) => void;
  saveAccounts: (list: { name: string; dir: string }[]) => void;
  saveImage: (bytes: Buffer, mediaType: string) => string;
  artifacts: ArtifactStore;
  accounts: Account[];
  limitedUntil: Record<string, number> = {}; // 계정 이름 → 풀리는 시각(ms)
  rt = new Map<string, Runtime>(); // 채팅 id → 실행 상태(저장 안 함)
  waiting = new Map<string, string>(); // 채팅 id → 그 채팅이 결과를 기다리는 상대 채팅 id
  commandCache = new Map<string, SlashInfo[]>(); // 계정 이름 → 슬래시 명령 목록(앱을 켠 동안 유지)

  // ask 를 안 주면 모든 권한 질문을 거부한다.
  constructor({ chats = [], save = () => {}, emit = () => {}, ask = async () => ({}), run = query, accounts = ACCOUNTS, log = () => {}, order = [], saveOrder = () => {}, saveAccounts = () => {}, saveImage = () => "", artifacts = NO_ARTIFACTS }: HubOptions) {
    this.chats = chats;
    for (const c of chats) c.model = knownModel(c.model); // 없어진 "auto" 로 저장된 채팅은 기본으로
    this.save = save;
    this.emit = emit;
    this.ask = ask;
    this.run = run;
    this.log = log;
    this.saveOrder = saveOrder;
    this.saveAccounts = saveAccounts;
    this.saveImage = saveImage;
    this.artifacts = artifacts;
    const rank = (a: Account) => (order.includes(a.name) ? order.indexOf(a.name) : order.length);
    this.accounts = accounts.map((a) => ({ ...a, id: accountId(a.dir), plan: accountPlan(a.dir) })).sort((a, b) => rank(a) - rank(b));
  }

  // 이름으로 계정을 찾는다. 채팅이 가리키는 계정이라 없으면 코드 오류다.
  account(name: string): Account {
    const a = this.accounts.find((x) => x.name === name);
    if (!a) throw new Error(`no account ${name}`);
    return a;
  }

  // 같은 이메일로 로그인된 폴더가 여럿이면 앞의 하나만 보인다. 다른 계정으로 다시 로그인하면 다시 보인다.
  shown(): Account[] {
    return this.accounts.filter((a, i) => !a.id || this.accounts.findIndex((b) => b.id === a.id) === i);
  }

  accountStatus(now = Date.now()): AccountStatus[] {
    return this.shown().map((a) => ({ name: a.name, id: label(a), plan: a.plan, loggedIn: !!a.id, limitedUntil: this.isLimited(a.name, now) ? this.limitedUntil[a.name] : null }));
  }

  // 계정 우선순위를 바꾼다. 첫째가 메인. 진행 중인 채팅은 다음 메시지부터 따라간다.
  setOrder(names: string[]) {
    this.accounts.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
    this.saveOrder(this.accounts.map((a) => a.name));
    this.emit("accounts", this.accountStatus());
  }

  isLimited(name: string, now = Date.now()): boolean {
    return this.limitedUntil[name] > now;
  }

  // 우선순위대로 보고 한도 안 걸린 첫 계정.
  pickAccount(now = Date.now()): Account | null {
    return this.accounts.find((a) => !this.isLimited(a.name, now)) ?? null;
  }

  // 이 채팅이 쓸 계정: 고정한 계정이 있으면 그 계정만(한도면 null → 풀릴 때까지 대기), 없으면 우선순위 자동 선택.
  pickFor(chat: Chat, now = Date.now()): Account | null {
    const pinned = chat.pin ? this.accounts.find((a) => a.name === chat.pin) : undefined;
    if (pinned) return this.isLimited(pinned.name, now) ? null : pinned;
    return this.pickAccount(now);
  }

  // 채팅의 계정을 고정한다(""/null 이면 자동). 다음 메시지부터 적용된다.
  setAccount(chatId: string, name: string | null) {
    this.edit(chatId, (chat) => (chat.pin = this.accounts.some((a) => a.name === name) ? name : null));
  }

  rename(chatId: string, title: string) {
    this.edit(chatId, (chat) => (chat.title = String(title ?? "").trim().slice(0, 80)));
  }

  setArchived(chatId: string, on: boolean) {
    this.edit(chatId, (chat) => (chat.archived = on || undefined));
  }

  // 채팅을 찾아 fn 으로 고치고 저장·알림. 없으면 아무것도 안 한다.
  edit(chatId: string, fn: (chat: Chat) => unknown): Chat | undefined {
    const chat = this.find(chatId);
    if (!chat) return;
    fn(chat);
    this.changed(chat);
    return chat;
  }

  // 채팅의 모델·노력 설정. 다음 메시지부터 적용된다.
  setOptions(chatId: string, { model, effort }: { model: string; effort: string }) {
    this.edit(chatId, (chat) => Object.assign(chat, { model, effort }));
  }

  // 권한 모드. 살아있는 세션에는 바로 적용하고, 없으면 다음 세션 시작 때 적용된다.
  async setPermissionMode(chatId: string, mode: PermissionMode) {
    mode = safeMode(mode);
    const chat = this.edit(chatId, (c) => (c.permissionMode = mode));
    if (chat) await this.runtime(chat).q?.setPermissionMode(mode);
  }

  find(nameOrId: string): Chat | undefined {
    return this.chats.find((c) => c.id === nameOrId) ?? this.chats.find((c) => c.name === nameOrId);
  }

  // 이름은 위임 대상을 가리키는 열쇠라 겹치지 않게 뒤에 번호를 붙인다.
  uniqueName(base: string): string {
    let name = base;
    for (let i = 2; this.chats.some((c) => c.name === name); i++) name = `${base} ${i}`;
    return name;
  }

  // model·effort·pin·permissionMode 를 주면(같은 폴더에서 새 채팅을 열 때) 그대로 물려받는다.
  create({ name, cwd, model = "", effort = "", pin = null, permissionMode = "default" }: { name?: string; cwd: string; model?: string; effort?: string; pin?: string | null; permissionMode?: PermissionMode }): Chat {
    pin = this.accounts.some((a) => a.name === pin) ? pin : null; // 지워진 계정은 자동으로
    const chat: Chat = { id: crypto.randomUUID(), name: this.uniqueName(name || path.basename(cwd)), title: "", pin, cwd, account: (this.pickFor({ pin } as Chat) ?? this.accounts[0]).name, sessionId: null, model: knownModel(model), effort, permissionMode: safeMode(permissionMode), messages: [], todos: [] };
    this.chats.push(chat);
    this.changed(chat);
    return chat;
  }

  remove(chatId: string) {
    this.rt.get(chatId)?.q?.close();
    this.rt.delete(chatId);
    this.chats = this.chats.filter((c) => c.id !== chatId);
    this.save(this.chats);
    this.emit("removed", chatId);
  }

  changed(chat: Chat) {
    this.save(this.chats);
    this.emit("chat", chat);
  }

  // base64 이미지들을 저장하고 id 만 모은다(저장 안 된 건 뺀다).
  saveImages(imgs: [data: string, mediaType: string][]): string[] {
    return imgs.map(([data, type]) => this.saveImage(Buffer.from(data, "base64"), type)).filter(Boolean);
  }

  note(chat: Chat, msg: Message) {
    msg.at ??= Date.now();
    chat.messages.push(msg);
    this.changed(chat);
  }

  // /model·/effort·/rename 은 CLI 안에서만 바뀌어 Hub 설정과 어긋나므로 Hub 설정을 바꾼다. 모르는 값이면 null(그대로 CLI 로 보낸다).
  hubCommand(chat: Chat, body: string): string | null {
    // /clear(별칭 /reset·/new): CLI 처럼 화면을 비우고 새 세션으로 시작한다. 이전 세션 파일은 디스크에 남는다.
    if (/^\/(clear|reset|new)\s*$/.test(body.trim())) {
      const rt = this.runtime(chat);
      if (rt.current || rt.queue.length) {
        const text = "작업 중에는 /clear 를 쓸 수 없다. 먼저 중단해라.";
        this.note(chat, { role: "notice", text, level: "warning" });
        return text;
      }
      rt.q?.close();
      rt.q = null;
      this.dropTasks(chat);
      Object.assign(chat, { sessionId: null, messages: [], todos: [], lastCost: undefined });
      this.changed(chat);
      return "";
    }
    const [, cmd, arg = ""] = /^\/(model|effort|rename)\s+(.+)$/s.exec(body.trim()) ?? [];
    const v = arg.trim();
    const model = MODELS.find((m) => m.id === (v === "default" ? "" : v));
    let text: string;
    if (cmd === "model" && model) {
      this.setOptions(chat.id, { model: model.id, effort: chat.effort ?? "" });
      text = `모델을 ${model.label} 로 바꿨다. 다음 메시지부터 적용된다.`;
    } else if (cmd === "effort" && EFFORTS.includes(v)) {
      this.setOptions(chat.id, { model: chat.model ?? "", effort: v });
      text = `노력 수준을 ${v} 로 바꿨다. 다음 메시지부터 적용된다.`;
    } else if (cmd === "rename" && v) {
      this.rename(chat.id, v);
      text = `제목을 "${chat.title}" 로 바꿨다.`;
    } else return null;
    this.note(chat, { role: "user", text: body.trim() });
    this.note(chat, { role: "notice", text, level: "info" });
    return text;
  }

  // 채팅에 메시지를 넣고, 그 차례의 최종 답변 텍스트로 끝나는 Promise. 작업 중이면 대기열에 두었다가 차례가 시작될 때 기록에 넣는다.
  // front: 지금 차례를 중단하고 큐 맨 앞에 넣는다.
  send(chatId: string, body: string, from: string | null = null, images: ImageIn[] = [], front = false): Promise<string> {
    const chat = this.find(chatId);
    if (!chat) return Promise.reject(new Error(`no chat ${chatId}`));
    const handled = from ? null : this.hubCommand(chat, body);
    if (handled !== null) return Promise.resolve(handled);
    const sender = from ? this.find(from) : undefined;
    // 제목을 안 정했으면 첫 메시지 첫 줄로.
    if (!chat.title && !chat.messages.some((m) => m.role === "user")) chat.title = body.trim().split("\n")[0].slice(0, 40);
    const saved = this.saveImages(images.map((i) => [i.data, i.mediaType]));
    const prompt = sender ? `[from ${sender.name}] ${body}` : body;
    return new Promise((resolve) => {
      const rt = this.runtime(chat);
      const turn: Turn = { id: crypto.randomUUID(), prompt, images, resolve, body, from: sender?.name ?? null, saved };
      // CLI 처럼 도는 차례에는 바로 끼워 넣는다(priority 'next'): 모델이 다음 도구 결과 뒤에 읽고, 결과는 그 차례 하나로 온다.
      if (!front && rt.current && rt.q) {
        (rt.current.merged ??= []).push(turn);
        rt.pending.push(turn);
        rt.give?.(contentOf(turn), "next");
        return this.live(chat);
      }
      if (front) rt.queue.unshift(turn);
      else rt.queue.push(turn);
      if (front && rt.current) this.interrupt(rt);
      this.pump(chat);
      this.live(chat);
    });
  }

  // 대기 중인 메시지를 취소한다. 그 send 는 빈 문자열로 끝난다.
  cancelQueued(chatId: string, turnId: string) {
    const chat = this.find(chatId);
    const rt = this.rt.get(chatId);
    const i = rt?.queue.findIndex((t) => t.id === turnId) ?? -1;
    if (!chat || !rt || i < 0) return;
    rt.queue.splice(i, 1)[0].resolve("");
    this.live(chat);
  }

  // 대기 중인 메시지를 맨 앞으로 올리고 지금 차례를 중단해 바로 보낸다(Ctrl+Enter).
  sendQueuedNow(chatId: string, turnId: string) {
    const chat = this.find(chatId);
    const rt = this.rt.get(chatId);
    const i = rt?.queue.findIndex((t) => t.id === turnId) ?? -1;
    if (!chat || !rt) return;
    // 이미 끼워 넣은 메시지: 도는 차례만 끊는다. 끊겨도 SDK 큐의 메시지는 남아 다음 차례로 돈다(finish 가 이어받는다).
    if (i < 0) return void (rt.pending.some((t) => t.id === turnId) && rt.current && this.interrupt(rt));
    rt.queue.unshift(...rt.queue.splice(i, 1));
    if (rt.current) this.interrupt(rt);
    this.pump(chat);
    this.live(chat);
  }

  stop(chatId: string) {
    const rt = this.rt.get(chatId);
    // 백그라운드 작업은 지우지 않는다: CLI 처럼 interrupt 는 차례만 멈추고 셸·에이전트는 계속 돈다(끝나면 task_notification 이 온다).
    if (rt?.current) this.interrupt(rt);
  }

  interrupt(rt: Runtime) {
    rt.interrupted = true;
    rt.q?.interrupt().catch(() => {});
  }

  // 채팅 하나의 대기열과 백그라운드 작업(화면이 새로고침돼도 다시 받을 수 있게 따로 뽑는다).
  liveInfo(chat: Chat): LiveInfo {
    const rt = this.rt.get(chat.id);
    const show = (t: Turn, sent?: true) => ({ id: t.id, text: t.body!, from: t.from ?? null, ...(t.saved?.length ? { images: t.saved } : {}), ...(sent ? { sent } : {}) });
    const queue = [...(rt?.pending ?? []).map((t) => show(t, true)), ...(rt?.queue ?? []).filter((t) => t.body !== undefined).map((t) => show(t))];
    const tasks = [...(rt?.tasks.values() ?? [])].filter((t) => t.bg).map(({ id, kind, label, since }) => ({ id, kind, label, since }));
    return { id: chat.id, queue, tasks };
  }

  // 화면에 대기열과 백그라운드 작업 상태를 알린다.
  live(chat: Chat) {
    this.runtime(chat);
    this.emit("live", this.liveInfo(chat));
  }

  // 세션이 끝나거나 중단되면 백그라운드 작업 상태를 비운다.
  dropTasks(chat: Chat) {
    const rt = this.runtime(chat);
    if (!rt.tasks.size) return;
    rt.tasks.clear();
    this.live(chat);
  }

  runtime(chat: Chat): Runtime {
    let rt = this.rt.get(chat.id);
    if (!rt) this.rt.set(chat.id, (rt = { queue: [], pending: [], tasks: new Map(), current: null, q: null, give: null, limited: null, artifactCalls: new Map() }));
    return rt;
  }

  // 이전 차례가 끝났을 때만 다음 메시지를 SDK에 넣는다 → 요청과 결과가 1:1.
  pump(chat: Chat) {
    const rt = this.runtime(chat);
    if (rt.current || !rt.queue.length) return;
    // 매 차례 우선순위가 가장 높은 쓸 수 있는 계정으로: 한도에 걸렸으면 다음 계정으로, 메인이 풀리면 메인으로 돌아온다.
    const best = this.pickFor(chat);
    if (!best) return this.retryLater(chat);
    // 캐시는 계정마다 따로라 옮기면 대화 전체를 다시 읽는다. 지금 계정을 쓸 수 있고 캐시가 살아 있으면(마지막 차례 뒤 5분 안) 그대로 둔다.
    const warm = !chat.pin && !this.isLimited(chat.account) && this.accounts.some((a) => a.name === chat.account) && Date.now() - (rt.lastAt ?? 0) < CACHE_TTL;
    if (best.name !== chat.account && !warm) this.moveTo(chat, best);
    // 모델·노력이 바뀌었으면 같은 대화를 새 설정으로 다시 띄운다.
    if (rt.q && rt.key !== modelOptions(chat).key) {
      rt.q.close();
      rt.q = null;
      this.dropTasks(chat);
    }
    if (!rt.q) this.start(chat);
    const turn = rt.queue.shift()!;
    rt.current = turn;
    // 사용자 메시지는 차례가 시작될 때 기록에 들어간다(내부 계속 프롬프트는 body 가 없어 건너뛴다).
    if (turn.body !== undefined) this.note(chat, { role: "user", text: turn.body, from: turn.from, ...(turn.saved?.length ? { images: turn.saved } : {}) });
    this.live(chat);
    // 이미지가 있으면 글자 블록 뒤에 이미지 블록을 붙인다.
    rt.give?.(contentOf(turn));
    this.emit("busy", { id: chat.id, busy: true });
  }

  retryLater(chat: Chat) {
    // 고정한 계정이면 그 계정이 풀리는 시각까지, 자동이면 가장 먼저 풀리는 계정까지 기다린다.
    const pinned = chat.pin && this.isLimited(chat.pin) ? chat.pin : null;
    const at = pinned ? this.limitedUntil[pinned] : Math.min(...Object.values(this.limitedUntil));
    const why = pinned ? `고정한 계정 ${pinned} 이 한도에 걸렸다.` : "모든 계정이 한도에 걸렸다.";
    this.note(chat, { role: "system", text: `${why} ${new Date(at).toLocaleTimeString()} 에 자동으로 다시 시작한다.` });
    clearTimeout(this.runtime(chat).timer);
    this.runtime(chat).timer = setTimeout(() => this.pump(chat), Math.max(at - Date.now(), 1000) + 5000);
  }

  // 세션을 다른 계정으로 옮긴다. 다음 pump 에서 새 계정으로 resume.
  moveTo(chat: Chat, next: Account) {
    const rt = this.runtime(chat);
    const from = this.account(chat.account);
    // 먼저 닫아서 대화 파일 끝까지 써진 뒤에 복사한다.
    rt.q?.close();
    rt.q = null;
    this.dropTasks(chat);
    if (chat.sessionId && !copySession(from.dir, next.dir, chat.cwd, chat.sessionId)) chat.sessionId = null;
    this.note(chat, { role: "system", text: `계정 전환 ${label(from)} → ${label(next)}` });
    chat.account = next.name;
    this.changed(chat);
  }

  start(chat: Chat) {
    const rt = this.runtime(chat);
    const account = this.account(chat.account);
    const { opts, key } = modelOptions(chat);
    rt.key = key;
    const plugins = extraPlugins(account, this.accounts);
    let wake: ((m: SDKUserMessage) => void) | null = null;
    const inbox: SDKUserMessage[] = [];
    rt.give = (content, priority) => {
      const m: SDKUserMessage = { type: "user", message: { role: "user", content }, parent_tool_use_id: null, ...(priority ? { priority } : {}) };
      if (wake) {
        wake(m);
        wake = null;
      } else inbox.push(m);
    };
    async function* input(): AsyncGenerator<SDKUserMessage> {
      for (;;) yield inbox.shift() ?? (await new Promise<SDKUserMessage>((r) => (wake = r)));
    }
    const q = this.run({
      prompt: input(),
      options: {
        ...opts,
        pathToClaudeCodeExecutable: cliPath(),
        cwd: chat.cwd,
        permissionMode: safeMode(chat.permissionMode),
        env: envFor(account),
        resume: chat.sessionId ?? undefined,
        settingSources: ["user", "project", "local"],
        promptSuggestions: true, // 차례마다 다음 프롬프트 예측(result 뒤에 prompt_suggestion 으로 온다)
        ...(plugins.length ? { plugins } : {}),
        // snapshot:true — 첫 요청 때 시스템 프롬프트를 기록해 계속 같은 걸 보낸다. 앞부분이 바뀌지 않아 캐시가 안 깨진다(채팅 이름을 바꿔도 이 대화에는 반영 안 됨).
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          snapshot: true,
          append: `이 채팅은 Claude Hub 의 "${chat.name}" 채팅이다. 다른 채팅에 일을 맡길 때는 mcp__hub__list_sessions 와 mcp__hub__send_to_session 을 쓴다.`,
        },
        mcpServers: { hub: this.hubTools(chat) },
        allowedTools: ["mcp__hub__list_sessions", "mcp__hub__send_to_session"],
        canUseTool: (toolName, input, { suggestions }) => this.permission(chat, toolName, input, suggestions),
      },
    });
    rt.q = q;
    this.consume(chat, q);
  }

  async permission(chat: Chat, toolName: string, input: Record<string, unknown>, suggestions?: PermissionUpdate[]): Promise<PermissionResult> {
    // 선택형 질문: 화면이 {answers: {질문: 답}} 을 돌려주면 그 답을 도구 입력에 실어 허용한다.
    if (toolName === "AskUserQuestion") {
      const r = await this.ask(chat.id, { toolName, input });
      if (!r?.answers) return { behavior: "deny", message: "사용자가 질문에 답하지 않았다." };
      return { behavior: "allow", updatedInput: { ...input, answers: r.answers } };
    }
    // 플랜 끝: 화면이 고른 구현 모드로 채팅과 세션의 권한 모드를 바꾸며 허용한다.
    if (toolName === "ExitPlanMode") {
      const r = await this.ask(chat.id, { toolName, input });
      if (!r?.allow) return { behavior: "deny", message: "사용자가 계획을 더 다듬기를 원한다." };
      const mode = safeMode(r.mode ?? "default");
      chat.permissionMode = mode;
      this.changed(chat);
      return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] };
    }
    const { allow, always } = await this.ask(chat.id, { toolName, input, canAlways: !!suggestions?.length });
    if (!allow) return { behavior: "deny", message: "사용자가 거부했다." };
    return { behavior: "allow", updatedInput: input, ...(always && suggestions ? { updatedPermissions: suggestions } : {}) };
  }

  async consume(chat: Chat, q: Query) {
    const rt = this.runtime(chat);
    try {
      for await (const m of q) {
        if (rt.q !== q) return; // 계정이 바뀌어 버려진 세션
        const reset = limitResetAt(m);
        if (reset) rt.limited = reset;
        // 실제 한도 메시지 모양을 나중에 확인할 수 있게 남긴다.
        if (m.type === "rate_limit_event" || (m.type === "result" && m.is_error)) this.log({ at: Date.now(), account: chat.account, m });
        if (m.type === "system" && m.subtype === "init" && chat.sessionId !== m.session_id) {
          chat.sessionId = m.session_id;
          this.changed(chat);
        }
        this.record(chat, m);
        if (m.type === "user" && !m.parent_tool_use_id) this.deliver(chat); // 도구 결과가 돌아왔다 = 끼워 넣은 메시지가 모델에 닿는 자리
        // 대기열의 다음 차례가 이미 시작됐으면 늦게 온 제안은 버린다.
        if (m.type === "prompt_suggestion" && !rt.current && m.suggestion.trim()) this.emit("suggest", { id: chat.id, text: m.suggestion.trim() });
        if (m.type === "result") {
          this.summarize(chat, m);
          this.finish(chat, m);
        }
      }
      if (rt.q === q) this.ended(chat, "세션이 끝났다");
    } catch (e) {
      if (rt.q === q) this.ended(chat, `세션 오류: ${errMsg(e)}`);
    }
  }

  // SDK 메시지 하나를 채팅 기록으로. 모르는 종류는 버리고, 아는 종류만 구조를 붙여 남긴다.
  record(chat: Chat, m: SDKMessage) {
    if (m.type === "assistant" && !m.parent_tool_use_id) {
      for (const b of m.message.content) {
        if (b.type === "text" && b.text.trim()) {
          // /usage·/context 같은 로컬 명령의 출력은 model 이 "<synthetic>" 인 가짜 답변으로 온다. 채팅에 남기지 않고 팝업으로.
          const cmd = /^\/(\S+)/.exec(this.rt.get(chat.id)?.current?.prompt ?? "")?.[1];
          if (cmd && m.message.model === "<synthetic>") this.emit("output", { id: chat.id, title: `/${cmd}`, text: b.text });
          else this.note(chat, { role: "assistant", text: b.text, account: chat.account });
        }
        else if (b.type === "thinking" && b.thinking?.trim()) this.note(chat, { role: "thinking", text: b.thinking, account: chat.account });
        else if (b.type === "tool_use") this.toolUse(chat, b.id, b.name, (b.input ?? {}) as Record<string, unknown>);
      }
    } else if (m.type === "user" && !m.parent_tool_use_id && Array.isArray(m.message.content)) {
      for (const b of m.message.content) if (b.type === "tool_result") this.toolResult(chat, b);
    } else if (m.type === "system") {
      // 서브에이전트·셸 작업의 시작과 끝(백그라운드로 도는 것을 상태줄에 보이려고).
      if (m.subtype === "task_started" && !m.ambient) {
        const label = m.subagent_type ? `${m.description} (${m.subagent_type})` : m.description;
        this.runtime(chat).tasks.set(m.task_id, { id: m.task_id, kind: m.task_type === "local_agent" ? "agent" : "shell", label, since: Date.now(), bg: !!m.is_backgrounded });
        this.live(chat);
      } else if (m.subtype === "task_updated") {
        const t = this.runtime(chat).tasks.get(m.task_id);
        const end = m.patch.status && !["pending", "running", "paused"].includes(m.patch.status);
        if (end) this.runtime(chat).tasks.delete(m.task_id);
        else if (t && m.patch.is_backgrounded !== undefined) t.bg = m.patch.is_backgrounded;
        if (end || t) this.live(chat);
      } else if (m.subtype === "task_notification") {
        if (this.runtime(chat).tasks.delete(m.task_id)) this.live(chat);
      }
      // 훅·알림 같은 터미널 쪽 안내. 종류를 가리지 않고 한 줄로 보여 준다(새 종류가 생겨도 최소한 보이게).
      if (m.subtype === "informational") this.note(chat, { role: "notice", text: m.content, level: m.level });
      else if (m.subtype === "notification" && m.priority !== "low") this.note(chat, { role: "notice", text: m.text, level: m.priority === "medium" ? "notice" : "warning" });
      else if (m.subtype === "hook_response" && m.outcome !== "success") this.note(chat, { role: "notice", text: `훅 ${m.hook_name} ${m.outcome === "error" ? "실패" : "취소됨"}: ${(m.stderr || m.output).trim().slice(0, 300)}`, level: "warning" });
      // compact(/compact 또는 자동): 시작·실패·끝. 끝나면 줄어든 토큰 수를 보인다.
      else if (m.subtype === "status" && m.status === "compacting") this.note(chat, { role: "notice", text: "대화를 요약하는 중…", level: "info" });
      else if (m.subtype === "status" && m.compact_result === "failed") this.note(chat, { role: "notice", text: `대화 요약 실패: ${m.compact_error ?? "이유 모름"}`, level: "warning" });
      else if (m.subtype === "compact_boundary") {
        const { trigger, pre_tokens, post_tokens } = m.compact_metadata;
        const k = (n: number) => `${Math.round(n / 1000)}k`;
        this.note(chat, { role: "notice", text: `대화를 요약했다(${trigger === "auto" ? "자동" : "수동"}): ${k(pre_tokens)}${post_tokens != null ? ` → ${k(post_tokens)}` : ""} 토큰`, level: "info" });
      }
    } else if (m.type === "conversation_reset") {
      this.note(chat, { role: "notice", text: "새 대화를 시작했다. 위 내용은 Claude 가 더는 기억하지 않는다.", level: "info" });
    }
  }

  // 도구 호출을 기록한다. 저장이 커지지 않게 긴 입력 값은 잘라 둔다(아티팩트 게시용 원본은 따로 잠깐 쥔다).
  toolUse(chat: Chat, id: string, name: string, input: Record<string, unknown>) {
    if (name === "TodoWrite" && Array.isArray(input.todos)) {
      chat.todos = input.todos.flatMap((t: Partial<TodoItem>) => (t && typeof t.content === "string" ? [{ content: t.content, status: t.status ?? "pending", ...(t.activeForm ? { activeForm: t.activeForm } : {}) }] : []));
      return this.changed(chat);
    }
    if (ARTIFACT_PUBLISH.test(name)) this.runtime(chat).artifactCalls.set(id, { name, input });
    const clipped = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" && v.length > 8000 ? `${v.slice(0, 8000)}…` : v]));
    this.note(chat, { role: "tool", text: `${name} ${JSON.stringify(clipped).slice(0, 300)}`, tool: { id, name, input: clipped } });
  }

  // 도구 결과를 그 호출 카드에 붙인다. 아티팩트 게시면 아티팩트 카드도 만든다.
  toolResult(chat: Chat, b: { tool_use_id: string; content?: unknown; is_error?: boolean }) {
    const blocks = Array.isArray(b.content) ? (b.content as { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[]) : [];
    const texts = typeof b.content === "string" ? [b.content] : blocks.flatMap((x) => (x.type === "text" && x.text ? [x.text] : []));
    const images = this.saveImages(blocks.flatMap((x) => (x.type === "image" && x.source?.type === "base64" ? [[x.source.data, x.source.media_type] as [string, string]] : [])));
    const card = [...chat.messages].reverse().find((x) => x.tool?.id === b.tool_use_id);
    if (card?.tool) {
      card.tool.result = { text: texts.join("\n").slice(0, 4000), isError: !!b.is_error, ...(images.length ? { images } : {}) };
      this.changed(chat);
    }
    const call = this.runtime(chat).artifactCalls.get(b.tool_use_id);
    this.runtime(chat).artifactCalls.delete(b.tool_use_id);
    if (!b.is_error) this.artifactCard(chat, texts, call);
  }

  // 게시 결과(JSON 의 slug·url)나 결과 속 claude.ai/artifact 링크로 아티팩트 카드를 만들거나 갱신한다.
  artifactCard(chat: Chat, texts: string[], call?: { name: string; input: Record<string, unknown> }) {
    let info: Omit<ArtifactInfo, "preview"> | null = null;
    for (const t of texts) {
      try {
        const j = JSON.parse(t);
        if (typeof j?.slug === "string" && typeof j.url === "string") info = { slug: j.slug, title: String(j.title ?? ""), url: j.url, version: String(j.version ?? "") };
      } catch {}
      if (info) break;
    }
    if (!info) {
      const link = /https:\/\/claude\.ai\/artifact\/([\w-]+)/.exec(texts.join("\n"));
      if (link) info = { slug: link[1], title: "", url: link[0], version: "" };
    }
    if (!info || !/^[\w-]+$/.test(info.slug)) return;
    if (call) this.storeArtifact(info.slug, call);
    const art: ArtifactInfo = { ...info, preview: this.artifacts.read(info.slug, "index.html") !== null };
    const old = chat.messages.find((x) => x.artifact?.slug === art.slug);
    if (old) {
      Object.assign(old, { text: art.title || old.text, artifact: { ...art, title: art.title || old.artifact?.title || "" } });
      this.changed(chat);
    } else this.note(chat, { role: "artifact", text: art.title || art.url, artifact: art });
  }

  // 게시한 내용을 앱 데이터에 복사해 둔다. 실패해도 채팅은 그대로(미리보기만 없음).
  storeArtifact(slug: string, call: { name: string; input: Record<string, unknown> }) {
    const { name, input } = call;
    try {
      if (name.endsWith("publish_version") && typeof input.content === "string") this.artifacts.write(slug, "index.html", input.content);
      else if (name.endsWith("publish_files") && Array.isArray(input.files)) {
        for (const f of input.files as { as?: string; path?: string }[]) {
          if (!f.as || !f.path || fs.statSync(f.path).size > 20 * 1024 * 1024) continue;
          this.artifacts.write(slug, f.as, fs.readFileSync(f.path));
        }
      } else if (name.endsWith("edit_version") && Array.isArray(input.edits)) {
        const rel = typeof input.path === "string" ? input.path : "index.html";
        let doc = this.artifacts.read(slug, rel);
        if (doc === null) return; // 이 앱이 만들지 않은 아티팩트: 복사본이 없다
        for (const e of input.edits as { old_text: string; new_text: string }[]) {
          if (doc.split(e.old_text).length !== 2) return; // 서버는 정확히 1회일 때만 적용한다. 어긋나면 낡은 복사본을 두지 않는다
          doc = doc.replace(e.old_text, () => e.new_text);
        }
        this.artifacts.write(slug, rel, doc);
      }
    } catch {}
  }

  // 차례가 끝나면 소요 시간·토큰·비용 한 줄. 한도로 끊긴 차례(곧 이어서 다시 돎)는 남기지 않는다.
  summarize(chat: Chat, m: SDKMessage) {
    if (m.type !== "result" || this.runtime(chat).limited) return;
    const u = m.usage;
    // total_cost_usd 는 세션 누적값이라 이전 값과의 차이가 이번 차례 비용이다.
    const prev = chat.lastCost ?? (chat.messages.some((x) => x.role === "turn") ? null : 0);
    chat.lastCost = m.total_cost_usd;
    const turn = { ms: m.duration_ms, inTokens: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0), outTokens: u?.output_tokens ?? 0, costUsd: prev === null ? null : Math.max(0, m.total_cost_usd - prev) };
    this.note(chat, { role: "turn", text: `${Math.round(turn.ms / 1000)}초`, turn, account: chat.account });
  }

  // 세션 프로세스가 끝났으면 버리고, 진행 중이던 요청은 오류로 끝낸다. 다음 메시지에서 resume 으로 새로 띄운다.
  ended(chat: Chat, why: string) {
    const rt = this.runtime(chat);
    rt.q = null;
    this.dropTasks(chat);
    if (!rt.current) return;
    this.note(chat, { role: "system", text: why });
    this.finish(chat, { result: `(${why})` });
  }

  // 끼워 넣은 메시지가 모델에 닿았다고 보고 대기 줄에서 기록으로 옮긴다.
  deliver(chat: Chat) {
    const rt = this.runtime(chat);
    if (!rt.pending.length) return;
    for (const t of rt.pending.splice(0)) this.note(chat, { role: "user", text: t.body!, from: t.from, ...(t.saved?.length ? { images: t.saved } : {}) });
    this.live(chat);
  }

  finish(chat: Chat, m: Outcome) {
    const rt = this.runtime(chat);
    const interrupted = rt.interrupted;
    // 끊긴 차례에서 아직 모델에 안 닿은 끼워 넣기 메시지는 SDK 큐에 남아 바로 다음 차례가 된다.
    const carry = interrupted ? rt.pending.splice(0) : [];
    this.deliver(chat);
    const item = rt.current;
    rt.current = null;
    rt.interrupted = false;
    rt.lastAt = Date.now();
    if (rt.limited) {
      this.limitedUntil[chat.account] = rt.limited;
      rt.limited = null;
      this.emit("accounts", this.accountStatus());
      rt.queue.unshift(...carry);
      if (item) rt.queue.unshift({ id: crypto.randomUUID(), prompt: CONTINUE, resolve: (r) => [item, ...(item.merged ?? [])].forEach((t) => t.resolve(r)) });
      const next = this.pickFor(chat);
      if (next) this.moveTo(chat, next);
      else {
        rt.q?.close();
        rt.q = null;
        this.dropTasks(chat);
      }
    } else {
      if (m.is_error && !interrupted) this.note(chat, { role: "system", text: `오류: ${m.result ?? m.subtype}` });
      for (const t of [item, ...(item?.merged ?? [])]) if (t && !carry.includes(t)) t.resolve(m.result ?? `(${m.subtype})`);
      if (carry.length) {
        const [first, ...rest] = carry;
        first.merged = rest;
        rt.pending = [];
        rt.current = first;
        for (const t of carry) this.note(chat, { role: "user", text: t.body!, from: t.from, ...(t.saved?.length ? { images: t.saved } : {}) });
        this.live(chat);
        return void this.emit("busy", { id: chat.id, busy: true });
      }
    }
    this.emit("busy", { id: chat.id, busy: false });
    this.pump(chat);
  }

  hubTools(chat: Chat): McpSdkServerConfigWithInstance {
    return createSdkMcpServer({
      name: "hub",
      tools: [
        tool("list_sessions", "List the other chats in Claude Hub (name, folder, busy).", {}, async () =>
          text(
            this.chats
              .filter((c) => c.id !== chat.id)
              .map((c) => `${c.name}${c.title ? ` (${c.title})` : ""} | id ${c.id} | ${c.cwd} | ${this.rt.get(c.id)?.current ? "busy" : "idle"}`)
              .join("\n") || "(다른 채팅 없음)",
          ),
        ),
        tool(
          "send_to_session",
          "Give a task or message to another Claude Hub chat. Waits until that chat finishes the turn and returns its final reply, so continue your own work with it.",
          { target: z.string().describe("chat name or id"), message: z.string() },
          async ({ target, message }) => text(await this.delegate(chat, target, message)),
        ),
      ],
    });
  }

  // chat 이 target 채팅에 일을 맡기고 그 최종 답변을 받는다.
  async delegate(chat: Chat, target: string, message: string): Promise<string> {
    const t = this.find(target);
    if (!t) return `"${target}" 채팅이 없다. list_sessions 로 이름을 확인해라.`;
    if (t.id === chat.id) return "자기 자신에게는 보낼 수 없다.";
    if (makesCycle(this.waiting, chat.id, t.id)) return `"${t.name}" 은 지금 이 채팅의 답을 기다리는 중이라 보내면 서로 멈춘다. 직접 답해라.`;
    this.waiting.set(chat.id, t.id);
    try {
      return await this.send(t.id, message, chat.id);
    } finally {
      this.waiting.delete(chat.id);
    }
  }

  // 입력창의 "/" 목록: 그 채팅이 쓰는 계정의 명령·스킬과 설명. 떠 있는 세션이 있으면 그걸로, 없으면 빈 세션을 잠깐 띄워 묻는다.
  async commands(chatId: string): Promise<SlashInfo[]> {
    const chat = this.find(chatId);
    if (!chat) return [];
    const live = this.rt.get(chat.id)?.q;
    const hit = this.commandCache.get(chat.account);
    if (hit && !live) return hit;
    const list = await (live ? live.supportedCommands() : this.probe(chat.account, (q) => q.supportedCommands()));
    const out = list.map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint }));
    this.commandCache.set(chat.account, out);
    return out;
  }

  // 메시지를 보내지 않는 빈 세션을 그 계정으로 띄운다. 닫는 건 부른 쪽 몫.
  // bare: 설정·플러그인·MCP 서버를 안 읽는다. 안 그러면 조회 한 번마다 MCP 서버(blender·earshot 등)가 통째로 떠서 PC 전체가 버벅인다.
  private openProbe(name: string, bare = false): Query {
    const account = this.account(name);
    return this.run({
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await new Promise(() => {});
      })(),
      options: { cwd: os.homedir(), pathToClaudeCodeExecutable: cliPath(), env: envFor(account), ...(bare ? { settingSources: [], strictMcpConfig: true, mcpServers: {} } : { settingSources: ["user", "project", "local"] }) },
    });
  }

  // 빈 세션을 그 계정으로 잠깐 띄워 fn(q) 를 돌리고 닫는다.
  async probe<T>(name: string, fn: (q: Query) => Promise<T>): Promise<T> {
    const q = this.openProbe(name);
    try {
      return await fn(q);
    } finally {
      q.close();
    }
  }

  // 사용량용 상시 세션: 조회마다 CLI 를 새로 띄우면 1초 넘게 걸려서 계정마다 하나를 열어 두고 재사용한다(재사용하면 0.3초, CLI 안 캐시가 살아 있으면 즉시).
  // shortcut: 앱이 꺼질 때까지 계정당 빈 CLI 프로세스 하나가 남는다. 부담이 되면 한동안 안 쓸 때 닫게.
  private warmProbes = new Map<string, Query>();
  private async warmProbe<T>(name: string, fn: (q: Query) => Promise<T>): Promise<T> {
    let q = this.warmProbes.get(name);
    if (!q) this.warmProbes.set(name, (q = this.openProbe(name, true)));
    try {
      return await fn(q);
    } catch (e) {
      // 로그인이 바뀌었거나 프로세스가 죽었을 수 있다: 버리고 다음 조회 때 새로 띄운다.
      if (this.warmProbes.get(name) === q) this.warmProbes.delete(name);
      q.close();
      throw e;
    }
  }

  // 계정의 MCP 서버 상태. 연결이 끝날 때까지(최대 30초) 기다린다.
  mcpStatus(name: string, { tries = 30, wait = 1000 } = {}): Promise<McpServerStatus[]> {
    return this.probe(name, async (q) => {
      let st: Awaited<ReturnType<Query["mcpServerStatus"]>> = [];
      for (let i = 0; i < tries; i++) {
        st = await q.mcpServerStatus();
        if (!st.some((s) => s.status === "pending")) break;
        await new Promise((r) => setTimeout(r, wait));
      }
      return st.map((s) => ({ name: s.name, status: s.status, error: s.error ? String(s.error) : null }));
    });
  }

  // 계정별 플랜 사용량: 5시간·7일(·모델별) 창의 사용 %와 풀리는 시각. 못 가져오면 그 계정은 {error}.
  // shortcut: SDK 의 실험 API(usage_EXPERIMENTAL...). 모양이 바뀌면 여기만 고친다.
  // name 을 주면 그 계정 하나만(화면이 계정마다 따로 불러, 느린 계정 하나가 나머지를 붙잡지 않게).
  async usage(name?: string): Promise<Usage[]> {
    const one = async (a: Account): Promise<Usage> => {
      try {
        const u = await this.warmProbe(a.name, (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
        const plan = u.subscription_type ?? undefined;
        if (!u.rate_limits) return { name: a.name, plan, windows: [] };
        const r = u.rate_limits;
        const rows: [string, { utilization: number | null; resets_at: string | null } | null | undefined][] = [
          ["5시간", r.five_hour],
          ["7일", r.seven_day],
          ["7일 Opus", r.seven_day_opus],
          ["7일 Sonnet", r.seven_day_sonnet],
          ...(r.model_scoped ?? []).map((m): [string, typeof m] => [`7일 ${m.display_name}`, m]),
        ];
        const windows: UsageWindow[] = [];
        for (const [label, w] of rows) if (w && w.utilization != null) windows.push({ label, pct: w.utilization, resetsAt: w.resets_at ? Date.parse(w.resets_at) : null, spanMs: (label === "5시간" ? 5 : 7 * 24) * 3600_000 });
        return { name: a.name, plan, windows };
      } catch (e) {
        return { name: a.name, error: errMsg(e) };
      }
    };
    return Promise.all(this.shown().filter((a) => !name || a.name === name).map(one));
  }

  // claude 명령을 그 계정 폴더로 실행한다(브라우저 OAuth 가 뜬다). 결과는 Claude Code 가 계정 폴더에 저장한다.
  runCli(account: Account, args: string[], cli = cliPath()): Promise<CliResult> {
    return new Promise((resolve) => {
      let out = "";
      const p = spawn(cli, args, { env: envFor(account), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const timer = setTimeout(() => p.kill(), 300_000); // 5분 안에 승인 안 하면 포기
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("error", (e) => (clearTimeout(timer), resolve({ ok: false, output: e.message })));
      p.on("close", (code) => (clearTimeout(timer), resolve({ ok: code === 0, output: out.trim().slice(-800) })));
    });
  }

  async mcpLogin(name: string, server: string, cli?: string): Promise<CliResult> {
    const r = await this.runCli(this.account(name), ["mcp", "login", server], cli);
    // 그 계정으로 돌고 있는 채팅은 다시 띄우지 않고 서버만 다시 연결한다.
    if (r.ok) for (const c of this.chats) if (c.account === name) this.rt.get(c.id)?.q?.reconnectMcpServer(server).catch(() => {});
    return r;
  }

  // 새 계정을 목록 끝에 넣고 저장한다. dir 을 안 주면 ~/.claude-<name>.
  addAccount(name: string, dir?: string | null) {
    name = String(name ?? "").trim();
    if (!/^[\w-]+$/.test(name)) throw new Error("이름은 영문·숫자·_·- 만 쓸 수 있다.");
    if (this.accounts.some((a) => a.name === name)) throw new Error(`"${name}" 계정이 이미 있다.`);
    dir = path.resolve(dir?.trim() || path.join(os.homedir(), `.claude-${name}`));
    if (this.accounts.some((a) => path.resolve(a.dir).toLowerCase() === dir.toLowerCase())) throw new Error("이미 등록된 폴더다.");
    this.accounts.push({ name, dir, id: accountId(dir), plan: accountPlan(dir), added: true });
    this.saveAccounts(this.accounts.filter((a) => a.added).map(({ name, dir }) => ({ name, dir })));
    this.emit("accounts", this.accountStatus());
  }

  // 그 계정으로 로그인(`claude auth login`). 끝나면 ID 를 다시 읽는다.
  async loginAccount(name: string, cli?: string): Promise<CliResult> {
    const account = this.account(name);
    fs.mkdirSync(account.dir, { recursive: true });
    const r = await this.runCli(account, ["auth", "login"], cli);
    this.warmProbes.get(name)?.close(); // 옛 로그인으로 뜬 사용량 세션은 버린다
    this.warmProbes.delete(name);
    account.id = accountId(account.dir);
    account.plan = accountPlan(account.dir);
    this.emit("accounts", this.accountStatus());
    return r;
  }
}
