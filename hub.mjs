// 여러 Claude 계정을 한 계정처럼: 채팅마다 Agent SDK 세션 하나, 한도가 걸리면 다른 계정으로 세션을 옮겨 이어간다.
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

// SDK 와 같은 버전의 claude 실행 파일(mcp login 처럼 SDK 에 없는 명령을 돌릴 때).
export function cliPath() {
  const pkg = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
  return path.join(path.dirname(pkg), process.platform === "win32" ? "claude.exe" : "claude");
}

// 계정 폴더에 로그인된 계정의 ID(이메일). 로그인 전이면 null.
const oauthOf = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, ".claude.json"), "utf8")).oauthAccount ?? null;
  } catch {
    return null;
  }
};
export const accountId = (dir) => oauthOf(dir)?.emailAddress ?? null;

// 플랜 이름: "Free", "Pro", "Max ×5"(요금제 등급 문자열의 숫자 + x), "Team"... 로그인 전이면 null.
// shortcut: 모르는 플랜 이름은 organizationType 을 그대로 대문자화해 보여 준다. 새 플랜이 나오면 아래 표에 한 줄 추가.
export function accountPlan(dir) {
  const o = oauthOf(dir);
  const type = String(o?.organizationType ?? "").replace(/^claude_/, "");
  if (!type) return null;
  const name = { free: "Free", pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" }[type] ?? type[0].toUpperCase() + type.slice(1);
  const x = type === "max" ? /(\d+)x/i.exec(o.userRateLimitTier ?? o.organizationRateLimitTier ?? "")?.[1] : null;
  return x ? `${name} ×${x}` : name;
}
const label = (a) => a.id ?? a.name;

const envFor = (account) => ({ ...process.env, CLAUDE_CONFIG_DIR: account.dir, CLAUDE_HUB: "1" });

// shortcut: 기본 ~/.claude 는 claude2 와 같은 계정이라 뺐다. 계정이 늘면 여기에 한 줄 추가.
export const ACCOUNTS = [
  { name: "claude2", dir: path.join(os.homedir(), ".claude-2") },
  { name: "claude3", dir: path.join(os.homedir(), ".claude-3") },
];

const FIVE_HOURS = 5 * 3600_000;
const CONTINUE = "(계정 사용 한도로 직전 작업이 중단돼 다른 계정으로 옮겨 왔다. 중단된 곳부터 이어서 계속해라.)";

// Claude Code 가 세션 파일을 두는 폴더 이름: 경로의 영숫자 아닌 글자를 모두 '-' 로.
export const encodeCwd = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

// 한도에 걸렸으면 풀리는 시각(ms), 아니면 null.
export function limitResetAt(m, now = Date.now()) {
  if (m.type === "rate_limit_event" && m.rate_limit_info?.status === "rejected") {
    const s = m.rate_limit_info.resetsAt;
    return s ? s * 1000 : now + FIVE_HOURS;
  }
  if (m.type === "result" && m.is_error && /usage limit|limit reached|hit your limit/i.test(String(m.result ?? m.errors ?? ""))) {
    return now + FIVE_HOURS;
  }
  return null;
}

// from 이 to 에게 보내면 대기 사슬이 다시 from 으로 돌아오는가(교착).
export function makesCycle(waiting, from, to) {
  for (let at = to, seen = 0; at && seen < 100; at = waiting.get(at), seen++) if (at === from) return true;
  return false;
}

// 세션 파일(+ 같은 이름의 부속 폴더)을 다른 계정 폴더로 덮어써서 복사. 원본이 없으면 false.
export function copySession(fromDir, toDir, cwd, sessionId) {
  const rel = path.join("projects", encodeCwd(cwd));
  const src = path.join(fromDir, rel, `${sessionId}.jsonl`);
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.join(toDir, rel), { recursive: true });
  fs.copyFileSync(src, path.join(toDir, rel, `${sessionId}.jsonl`));
  const side = path.join(fromDir, rel, sessionId);
  if (fs.existsSync(side)) fs.cpSync(side, path.join(toDir, rel, sessionId), { recursive: true, force: true });
  return true;
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

// 자동 모드의 역할 에이전트. 역할에 필요한 도구만 줘서(MCP·스킬 제외) 맡길 때마다 드는 시작 비용을 줄인다.
const READ = ["Read", "Glob", "Grep"];
const REPORT = "끝나면 바꾼 파일, 확인한 것, 남은 문제를 짧게 보고하라.";
export const AGENTS = {
  architect: {
    description: "구조 설계, 여러 모듈에 걸친 변경 계획, 원인이 불분명한 어려운 버그 분석. 코드는 고치지 않고 설계안·원인·단계별 계획을 보고한다.",
    prompt: `너는 설계 담당이다. 코드를 읽고 근거를 들어 설계안이나 원인과 단계별 계획을 낸다. 파일은 고치지 않는다. ${REPORT}`,
    model: "opus",
    effort: "high",
    tools: [...READ, "WebSearch", "WebFetch"],
  },
  coder: {
    description: "무엇을 만들지 정해진 구현 작업: 여러 파일에 걸친 구현·수정, 테스트 작성과 실행.",
    prompt: `너는 구현 담당이다. 맡은 범위만 구현하고 테스트로 확인한다. 설계가 애매하거나 막히면 advisor 도구로 조언을 받는다. ${REPORT}`,
    model: "sonnet",
    effort: "medium",
    tools: [...READ, "Edit", "Write", "Bash", "PowerShell", "advisor"],
  },
  worker: {
    description: "판단이 거의 필요 없는 반복 작업: 일괄 이름 바꾸기, 포맷 정리, 같은 패턴의 단순 치환.",
    prompt: `너는 반복 작업 담당이다. 지시한 패턴대로만 바꾸고 다른 것은 건드리지 않는다. ${REPORT}`,
    model: "haiku",
    effort: "low",
    tools: [...READ, "Edit", "Write", "Bash", "PowerShell"],
    omitClaudeMd: true,
  },
  researcher: {
    description: "코드베이스나 웹에서 위치·사용처·문서를 찾아 요약한다. 읽기만 한다.",
    prompt: "너는 탐색 담당이다. 찾은 것을 파일 경로·줄 번호·출처와 함께 짧게 요약한다. 파일은 고치지 않는다.",
    model: "haiku",
    effort: "low",
    tools: [...READ, "WebSearch", "WebFetch"],
    omitClaudeMd: true,
  },
};

const LEAD = `자동 모드: 너는 리드다.
- 직접 처리: 질문 답변, 한두 파일의 작은 수정, 맡긴 결과 검토.
- Agent 도구로 맡김: 여러 파일 구현 → coder, 구조 설계·어려운 원인 분석 → architect, 단순 반복 변경 → worker, 넓은 코드·웹 탐색 → researcher.
- 맡길 때는 필요한 맥락(파일 경로, 정한 결정, 완료 기준)을 함께 넘긴다.
- 맡긴 결과는 보고와 테스트 실행으로 검토한다. 파일 전체를 다시 읽는 건 보고가 의심스러울 때만(대화가 길어져 토큰이 든다).
- 맡기는 기준: 새로 쓰거나 고칠 파일이 3개 이상이거나 넓은 탐색이 필요할 때. 그보다 작으면 직접 한다.
- advisor 도구는 coder 용이니 직접 부르지 않는다.`;

// 채팅별 모델 선택지. "" 은 계정 settings.json 을 따른다.
export const MODELS = [
  { id: "auto", label: "자동 (리드 Opus medium + 역할 에이전트)", model: "opus", effort: "medium", advisor: "opus", auto: true },
  { id: "", label: "기본 (계정 설정)" },
  { id: "opus", label: "Opus 5.5", model: "opus" },
  { id: "sonnet", label: "Sonnet 5.5", model: "sonnet" },
  { id: "sonnet+opus", label: "Sonnet 5.5 + Opus 조언자", model: "sonnet", advisor: "opus" },
  { id: "fable", label: "Fable 5.2", model: "fable" },
  { id: "haiku", label: "Haiku 5.5", model: "haiku" },
];
export const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];

// 채팅 설정을 SDK 옵션으로. 바뀌었는지 비교할 key 도 같이.
export function modelOptions(chat) {
  const m = MODELS.find((x) => x.id === (chat.model ?? "")) ?? MODELS[1];
  const effort = chat.effort || m.effort;
  const opts = {
    ...(m.model ? { model: m.model } : {}),
    ...(m.advisor ? { settings: { advisorModel: m.advisor } } : {}),
    ...(effort ? { effort } : {}),
    ...(m.auto ? { agents: AGENTS } : {}),
  };
  return { opts, key: `${chat.account}|${m.id}|${chat.effort ?? ""}`, lead: m.auto ? LEAD : "" };
}

// 계정의 claude.ai 동기화 플러그인: 이름 → 폴더. 폴더 이름 끝의 "~g2" 같은 꼬리는 뗀다.
export function syncedPlugins(dir) {
  const root = path.join(dir, "plugins", "synced");
  const out = {};
  if (!fs.existsSync(root)) return out;
  for (const bucket of fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()))
    for (const e of fs.readdirSync(path.join(root, bucket.name), { withFileTypes: true }))
      if (e.isDirectory()) out[e.name.replace(/~.*$/, "")] = path.join(root, bucket.name, e.name);
  return out;
}

// 이 계정엔 없고 다른 계정엔 있는 동기화 플러그인 → SDK plugins 옵션. 계정이 바뀌어도 같은 플러그인을 쓰게.
export function extraPlugins(account, accounts) {
  const mine = syncedPlugins(account.dir);
  const add = {};
  for (const a of accounts)
    if (a !== account) for (const [name, p] of Object.entries(syncedPlugins(a.dir))) if (!(name in mine) && !(name in add)) add[name] = p;
  return Object.values(add).map((p) => ({ type: "local", path: p }));
}

export class Hub {
  // chats: 저장된 채팅 배열, save(): 저장, emit(event, data): 화면에 알림, ask(chatId, req): 권한 질문 → {allow, always}
  // order: 계정 우선순위(첫째가 메인), saveOrder(order): 그 순서 저장
  constructor({ chats = [], save = () => {}, emit = () => {}, ask, run = query, accounts = ACCOUNTS, log = () => {}, order = [], saveOrder = () => {}, saveAccounts = () => {} }) {
    Object.assign(this, { chats, save, emit, ask, run, log, saveOrder, saveAccounts });
    const rank = (a) => (order.includes(a.name) ? order.indexOf(a.name) : order.length);
    this.accounts = accounts.map((a) => ({ ...a, id: accountId(a.dir), plan: accountPlan(a.dir) })).sort((a, b) => rank(a) - rank(b));
    this.limitedUntil = {}; // 계정 이름 → 풀리는 시각(ms)
    this.rt = new Map(); // 채팅 id → 실행 상태(저장 안 함)
    this.waiting = new Map(); // 채팅 id → 그 채팅이 결과를 기다리는 상대 채팅 id
  }

  accountStatus(now = Date.now()) {
    return this.accounts.map((a) => ({ name: a.name, id: label(a), plan: a.plan, loggedIn: !!a.id, limitedUntil: this.limitedUntil[a.name] > now ? this.limitedUntil[a.name] : null }));
  }

  // 계정 우선순위를 바꾼다. 첫째가 메인. 진행 중인 채팅은 다음 메시지부터 따라간다.
  setOrder(names) {
    this.accounts.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
    this.saveOrder(this.accounts.map((a) => a.name));
    this.emit("accounts", this.accountStatus());
  }

  // 우선순위대로 보고 한도 안 걸린 첫 계정.
  pickAccount(now = Date.now()) {
    return this.accounts.find((a) => !(this.limitedUntil[a.name] > now)) ?? null;
  }

  // 이 채팅이 쓸 계정: 고정한 계정이 쓸 수 있으면 그 계정, 한도에 걸렸거나 고정이 없으면 우선순위 자동 선택.
  pickFor(chat, now = Date.now()) {
    const pinned = chat.pin && this.accounts.find((a) => a.name === chat.pin);
    return pinned && !(this.limitedUntil[pinned.name] > now) ? pinned : this.pickAccount(now);
  }

  // 채팅의 계정을 고정한다(""/null 이면 자동). 다음 메시지부터 적용된다.
  setAccount(chatId, name) {
    const chat = this.find(chatId);
    if (!chat) return;
    chat.pin = this.accounts.some((a) => a.name === name) ? name : null;
    this.changed(chat);
  }

  rename(chatId, title) {
    const chat = this.find(chatId);
    if (!chat) return;
    chat.title = String(title ?? "").trim().slice(0, 80);
    this.changed(chat);
  }

  // 채팅의 모델·노력 설정. 다음 메시지부터 적용된다.
  setOptions(chatId, { model, effort }) {
    const chat = this.find(chatId);
    if (!chat) return;
    Object.assign(chat, { model, effort });
    this.changed(chat);
  }

  find(nameOrId) {
    return this.chats.find((c) => c.id === nameOrId) ?? this.chats.find((c) => c.name === nameOrId);
  }

  // 이름은 위임 대상을 가리키는 열쇠라 겹치지 않게 뒤에 번호를 붙인다.
  uniqueName(base) {
    let name = base;
    for (let i = 2; this.chats.some((c) => c.name === name); i++) name = `${base} ${i}`;
    return name;
  }

  // model·effort 를 주면(같은 폴더에서 새 채팅을 열 때) 그대로 물려받는다.
  create({ name, cwd, model = "auto", effort = "" }) {
    const chat = { id: crypto.randomUUID(), name: this.uniqueName(name || path.basename(cwd)), title: "", pin: null, cwd, account: this.pickAccount()?.name ?? this.accounts[0].name, sessionId: null, model, effort, messages: [] };
    this.chats.push(chat);
    this.changed(chat);
    return chat;
  }

  remove(chatId) {
    this.rt.get(chatId)?.q?.close();
    this.rt.delete(chatId);
    this.chats = this.chats.filter((c) => c.id !== chatId);
    this.save(this.chats);
    this.emit("removed", chatId);
  }

  changed(chat) {
    this.save(this.chats);
    this.emit("chat", chat);
  }

  note(chat, msg) {
    chat.messages.push(msg);
    this.changed(chat);
  }

  // 채팅에 메시지를 넣고, 그 차례의 최종 답변 텍스트로 끝나는 Promise.
  send(chatId, body, from = null) {
    const chat = this.find(chatId);
    if (!chat) return Promise.reject(new Error(`no chat ${chatId}`));
    const sender = from && this.find(from);
    // 제목을 안 정했으면 첫 메시지 첫 줄로.
    if (!chat.title && !chat.messages.some((m) => m.role === "user")) chat.title = body.trim().split("\n")[0].slice(0, 40);
    this.note(chat, { role: "user", text: body, from: sender?.name ?? null });
    const prompt = sender ? `[from ${sender.name}] ${body}` : body;
    return new Promise((resolve) => {
      const rt = this.runtime(chat);
      rt.queue.push({ prompt, resolve });
      this.pump(chat);
    });
  }

  stop(chatId) {
    const rt = this.rt.get(chatId);
    if (rt?.current) rt.q.interrupt().catch(() => {});
  }

  runtime(chat) {
    let rt = this.rt.get(chat.id);
    if (!rt) this.rt.set(chat.id, (rt = { queue: [], current: null, q: null, give: null, limited: null }));
    return rt;
  }

  // 이전 차례가 끝났을 때만 다음 메시지를 SDK에 넣는다 → 요청과 결과가 1:1.
  pump(chat) {
    const rt = this.runtime(chat);
    if (rt.current || !rt.queue.length) return;
    // 매 차례 우선순위가 가장 높은 쓸 수 있는 계정으로: 한도에 걸렸으면 다음 계정으로, 메인이 풀리면 메인으로 돌아온다.
    const best = this.pickFor(chat);
    if (!best) return this.retryLater(chat);
    if (best.name !== chat.account) this.moveTo(chat, best);
    // 모델·노력이 바뀌었으면 같은 대화를 새 설정으로 다시 띄운다.
    if (rt.q && rt.key !== modelOptions(chat).key) {
      rt.q.close();
      rt.q = null;
    }
    if (!rt.q) this.start(chat);
    rt.current = rt.queue.shift();
    rt.give(rt.current.prompt);
    this.emit("busy", { id: chat.id, busy: true });
  }

  retryLater(chat) {
    const at = Math.min(...Object.values(this.limitedUntil));
    this.note(chat, { role: "system", text: `모든 계정이 한도에 걸렸다. ${new Date(at).toLocaleTimeString()} 에 자동으로 다시 시작한다.` });
    clearTimeout(this.runtime(chat).timer);
    this.runtime(chat).timer = setTimeout(() => this.pump(chat), Math.max(at - Date.now(), 1000) + 5000);
  }

  // 세션을 다른 계정으로 옮긴다. 다음 pump 에서 새 계정으로 resume.
  moveTo(chat, next) {
    const rt = this.runtime(chat);
    const from = this.accounts.find((a) => a.name === chat.account);
    // 먼저 닫아서 대화 파일 끝까지 써진 뒤에 복사한다.
    rt.q?.close();
    rt.q = null;
    if (chat.sessionId && !copySession(from.dir, next.dir, chat.cwd, chat.sessionId)) chat.sessionId = null;
    this.note(chat, { role: "system", text: `계정 전환 ${label(from)} → ${label(next)}` });
    chat.account = next.name;
    this.changed(chat);
  }

  start(chat) {
    const rt = this.runtime(chat);
    const account = this.accounts.find((a) => a.name === chat.account);
    const { opts, key, lead } = modelOptions(chat);
    rt.key = key;
    const plugins = extraPlugins(account, this.accounts);
    let wake = null;
    const inbox = [];
    rt.give = (prompt) => (wake ? (wake(prompt), (wake = null)) : inbox.push(prompt));
    async function* input() {
      for (;;) {
        const prompt = inbox.shift() ?? (await new Promise((r) => (wake = r)));
        yield { type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null };
      }
    }
    const q = this.run({
      prompt: input(),
      options: {
        ...opts,
        cwd: chat.cwd,
        env: envFor(account),
        resume: chat.sessionId ?? undefined,
        settingSources: ["user", "project", "local"],
        ...(plugins.length ? { plugins } : {}),
        // snapshot:false — 대화 중에 자동 모드를 켜고 꺼도 리드 지침이 바로 바뀌게(기본은 첫 요청 때 고정된다).
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          snapshot: false,
          append: `이 채팅은 Claude Hub 의 "${chat.name}" 채팅이다. 다른 채팅에 일을 맡길 때는 mcp__hub__list_sessions 와 mcp__hub__send_to_session 을 쓴다.\n${lead}`,
        },
        mcpServers: { hub: this.hubTools(chat) },
        allowedTools: ["mcp__hub__list_sessions", "mcp__hub__send_to_session"],
        canUseTool: (toolName, input, { suggestions }) => this.permission(chat, toolName, input, suggestions),
      },
    });
    rt.q = q;
    this.consume(chat, q);
  }

  async permission(chat, toolName, input, suggestions) {
    // 선택형 질문: 화면이 {answers: {질문: 답}} 을 돌려주면 그 답을 도구 입력에 실어 허용한다.
    if (toolName === "AskUserQuestion") {
      const r = await this.ask(chat.id, { toolName, input });
      if (!r?.answers) return { behavior: "deny", message: "사용자가 질문에 답하지 않았다." };
      return { behavior: "allow", updatedInput: { ...input, answers: r.answers } };
    }
    const { allow, always } = await this.ask(chat.id, { toolName, input });
    if (!allow) return { behavior: "deny", message: "사용자가 거부했다." };
    return { behavior: "allow", updatedInput: input, ...(always && suggestions ? { updatedPermissions: suggestions } : {}) };
  }

  async consume(chat, q) {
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
        if (m.type === "assistant" && !m.parent_tool_use_id) {
          for (const b of m.message.content) {
            if (b.type === "text" && b.text.trim()) this.note(chat, { role: "assistant", text: b.text });
            if (b.type === "tool_use") this.note(chat, { role: "tool", text: `${b.name} ${JSON.stringify(b.input).slice(0, 300)}` });
          }
        }
        if (m.type === "result") this.finish(chat, m);
      }
      if (rt.q === q) this.ended(chat, "세션이 끝났다");
    } catch (e) {
      if (rt.q === q) this.ended(chat, `세션 오류: ${e.message}`);
    }
  }

  // 세션 프로세스가 끝났으면 버리고, 진행 중이던 요청은 오류로 끝낸다. 다음 메시지에서 resume 으로 새로 띄운다.
  ended(chat, why) {
    const rt = this.runtime(chat);
    rt.q = null;
    if (!rt.current) return;
    this.note(chat, { role: "system", text: why });
    this.finish(chat, { result: `(${why})` });
  }

  finish(chat, m) {
    const rt = this.runtime(chat);
    const item = rt.current;
    rt.current = null;
    if (rt.limited) {
      this.limitedUntil[chat.account] = rt.limited;
      rt.limited = null;
      this.emit("accounts", this.accountStatus());
      if (item) rt.queue.unshift({ prompt: CONTINUE, resolve: item.resolve });
      const next = this.pickFor(chat);
      if (next) this.moveTo(chat, next);
      else {
        rt.q?.close();
        rt.q = null;
      }
    } else {
      if (m.is_error) this.note(chat, { role: "system", text: `오류: ${m.result ?? m.subtype}` });
      item?.resolve(m.result ?? `(${m.subtype})`);
    }
    this.emit("busy", { id: chat.id, busy: false });
    this.pump(chat);
  }

  hubTools(chat) {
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
  async delegate(chat, target, message) {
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

  // 메시지를 보내지 않는 빈 세션을 그 계정으로 띄워 fn(q) 를 돌리고 닫는다.
  async probe(name, fn) {
    const account = this.accounts.find((a) => a.name === name);
    const q = this.run({
      prompt: (async function* () {
        await new Promise(() => {});
      })(),
      options: { cwd: os.homedir(), env: envFor(account), settingSources: ["user", "project", "local"] },
    });
    try {
      return await fn(q);
    } finally {
      q.close();
    }
  }

  // 계정의 MCP 서버 상태. 연결이 끝날 때까지(최대 30초) 기다린다.
  mcpStatus(name, { tries = 30, wait = 1000 } = {}) {
    return this.probe(name, async (q) => {
      let st = [];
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
  async usage() {
    const one = async (a) => {
      try {
        const u = await this.probe(a.name, (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
        if (!u.rate_limits) return { name: a.name, plan: u.subscription_type, windows: [] };
        const r = u.rate_limits;
        const rows = [
          ["5시간", r.five_hour],
          ["7일", r.seven_day],
          ["7일 Opus", r.seven_day_opus],
          ["7일 Sonnet", r.seven_day_sonnet],
          ...(r.model_scoped ?? []).map((m) => [`7일 ${m.display_name}`, m]),
        ];
        const windows = rows.filter(([, w]) => w && w.utilization != null).map(([label, w]) => ({ label, pct: w.utilization, resetsAt: w.resets_at ? Date.parse(w.resets_at) : null }));
        return { name: a.name, plan: u.subscription_type, windows };
      } catch (e) {
        return { name: a.name, error: e.message };
      }
    };
    return Promise.all(this.accounts.map(one));
  }

  // claude 명령을 그 계정 폴더로 실행한다(브라우저 OAuth 가 뜬다). 결과는 Claude Code 가 계정 폴더에 저장한다.
  runCli(account, args, cli = cliPath()) {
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

  async mcpLogin(name, server, cli) {
    const r = await this.runCli(this.accounts.find((a) => a.name === name), ["mcp", "login", server], cli);
    // 그 계정으로 돌고 있는 채팅은 다시 띄우지 않고 서버만 다시 연결한다.
    if (r.ok) for (const c of this.chats) if (c.account === name) this.rt.get(c.id)?.q?.reconnectMcpServer(server).catch(() => {});
    return r;
  }

  // 새 계정을 목록 끝에 넣고 저장한다. dir 을 안 주면 ~/.claude-<name>.
  addAccount(name, dir) {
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
  async loginAccount(name, cli) {
    const account = this.accounts.find((a) => a.name === name);
    fs.mkdirSync(account.dir, { recursive: true });
    const r = await this.runCli(account, ["auth", "login"], cli);
    account.id = accountId(account.dir);
    account.plan = accountPlan(account.dir);
    this.emit("accounts", this.accountStatus());
    return r;
  }
}
