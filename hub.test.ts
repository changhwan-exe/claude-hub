import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Hub, discoverAccounts, accountId, accountPlan, encodeCwd, limitResetAt, makesCycle, copySession, modelOptions, syncedPlugins, extraPlugins, chatMarkdown } from "./hub.ts";
import type { AskReply, Chat } from "./types.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));

// 가짜 SDK 는 진짜 메시지 모양을 다 갖추지 않으므로, 타입이 요구하는 자리에서만 여기서 한 번 캐스팅한다.
type Msg = Record<string, unknown>;
type Reply = (account: string, prompt: string) => AsyncIterable<Msg>;
type FakeArgs = { prompt: AsyncIterable<SDKUserMessage>; options: { env: Record<string, string>; resume?: string; cwd: string } };
type FakeQuery = AsyncGenerator<Msg> & { interrupt?: () => Promise<void>; close?: () => void };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asRun = (f: (args: any) => unknown) => f as unknown as typeof query;
const asMsg = (m: Msg) => m as unknown as SDKMessage;

test("encodeCwd matches Claude Code folder names", () => {
  assert.equal(encodeCwd("C:\\Users\\me\\Documents\\001_personal_projects\\claude-hub"), "C--Users-me-Documents-001-personal-projects-claude-hub");
});

test("limitResetAt", () => {
  assert.equal(limitResetAt(asMsg({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 100 } })), 100_000);
  assert.equal(limitResetAt(asMsg({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 100 } })), null);
  assert.equal(limitResetAt(asMsg({ type: "result", is_error: true, result: "Claude AI usage limit reached" }), 0), 5 * 3600_000);
  assert.equal(limitResetAt(asMsg({ type: "result", is_error: false, result: "usage limit is a topic" })), null);
});

test("makesCycle", () => {
  const w = new Map([["B", "A"]]); // B 가 A 를 기다리는 중
  assert.equal(makesCycle(w, "A", "B"), true);
  assert.equal(makesCycle(w, "C", "B"), false);
});

test("copySession copies jsonl and side folder, overwriting", () => {
  const [a, b, cwd] = [tmp(), tmp(), "C:\\x"];
  const dir = path.join(a, "projects", encodeCwd(cwd));
  fs.mkdirSync(path.join(dir, "s1"), { recursive: true });
  fs.writeFileSync(path.join(dir, "s1.jsonl"), "new");
  fs.writeFileSync(path.join(dir, "s1", "t.txt"), "x");
  fs.mkdirSync(path.join(b, "projects", encodeCwd(cwd)), { recursive: true });
  fs.writeFileSync(path.join(b, "projects", encodeCwd(cwd), "s1.jsonl"), "old");
  assert.equal(copySession(a, b, cwd, "s1"), true);
  assert.equal(fs.readFileSync(path.join(b, "projects", encodeCwd(cwd), "s1.jsonl"), "utf8"), "new");
  assert.ok(fs.existsSync(path.join(b, "projects", encodeCwd(cwd), "s1", "t.txt")));
  assert.equal(copySession(a, b, cwd, "nope"), false);
});

// 가짜 SDK: 입력마다 reply(account, prompt) 가 돌려준 메시지들을 내보낸다. 세션 파일도 흉내 낸다.
function fakeRun(reply: Reply, log: { account: string; resume: string | null }[]) {
  return asRun(({ prompt, options }: FakeArgs) => {
    const dir = options.env.CLAUDE_CONFIG_DIR;
    const account = path.basename(dir);
    const sid = options.resume ?? "s1";
    log.push({ account, resume: options.resume ?? null });
    const file = path.join(dir, "projects", encodeCwd(options.cwd), `${sid}.jsonl`);
    const gen: FakeQuery = (async function* () {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, "");
      yield { type: "system", subtype: "init", session_id: sid };
      for await (const u of prompt) {
        const content = String(u.message.content);
        fs.appendFileSync(file, `${account}:${content}\n`);
        if (u.priority === "next") continue; // 진짜 SDK 는 도는 차례에 합친다: 따로 답도 결과도 없다
        yield* reply(account, content);
      }
    })();
    gen.interrupt = async () => {};
    gen.close = () => void gen.return(undefined);
    return gen;
  });
}

const done = (r: string): Msg[] => [{ type: "assistant", message: { content: [{ type: "text", text: r }] } }, { type: "result", is_error: false, result: r }];

function makeHub(reply: Reply) {
  const log: { account: string; resume: string | null }[] = [];
  const accounts = [{ name: "a1", dir: path.join(tmp(), "a1") }, { name: "a2", dir: path.join(tmp(), "a2") }];
  const hub = new Hub({ run: fakeRun(reply, log), accounts, ask: async () => ({ allow: true }) });
  return { hub, log, accounts };
}

test("compact and /clear show notices", async () => {
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "/compact") {
      yield { type: "system", subtype: "status", status: "compacting" };
      yield { type: "system", subtype: "status", status: null, compact_result: "success" };
      yield { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 35025, post_tokens: 13832 } };
    } else if (p === "/clear") yield { type: "conversation_reset", new_conversation_id: "s2" };
    else yield { type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "boom" };
    yield { type: "result", is_error: false, result: "" };
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  const notices = () => c.messages.filter((m) => m.role === "notice").map((m) => m.text);
  await hub.send(c.id, "/compact");
  assert.deepEqual(notices(), ["대화를 요약하는 중…", "대화를 요약했다(수동): 35k → 14k 토큰"]);
  await hub.send(c.id, "/clear");
  assert.match(notices()[2], /새 대화를 시작했다/);
  await hub.send(c.id, "x");
  assert.equal(notices()[3], "대화 요약 실패: boom");
});

test("/model, /effort, /rename change Hub settings without reaching the CLI; unknown values pass through", async () => {
  const sent: string[] = [];
  const { hub } = makeHub(async function* (_acc, p) { sent.push(p); yield* done(`re:${p}`); });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.match(await hub.send(c.id, "/model sonnet"), /Sonnet/);
  assert.equal(await hub.send(c.id, "/effort high").then(() => c.effort), "high");
  await hub.send(c.id, "/rename  새 제목 ");
  assert.deepEqual([c.model, c.title], ["sonnet", "새 제목"]);
  await hub.send(c.id, "/model default");
  assert.equal(c.model, "");
  assert.deepEqual(sent, []);
  assert.equal(await hub.send(c.id, "/model nope"), "re:/model nope");
  assert.deepEqual(sent, ["/model nope"]);
});

test("a message sent mid-turn is folded into the running turn and resolves with its result", async () => {
  const { hub } = makeHub(async function* (_acc, p) { yield* done(`re:${p}`); });
  const c = hub.create({ name: "A", cwd: tmp() });
  const [r1, r2] = await Promise.all([hub.send(c.id, "one"), hub.send(c.id, "two")]);
  assert.deepEqual([r1, r2], ["re:one", "re:one"]);
  assert.deepEqual(c.messages.filter((m) => m.role === "user").map((m) => m.text), ["one", "two"]);
  assert.equal(await hub.send(c.id, "three"), "re:three"); // 쉬는 중에 보내면 새 차례
});

test("a turn stopped with Esc ends without an error note; a real error still notes", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "one") await gate;
    yield { type: "result", is_error: true, subtype: "error_during_execution" };
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  const errors = () => c.messages.filter((m) => m.role === "system" && m.text.startsWith("오류")).length;
  const r1 = hub.send(c.id, "one");
  hub.stop(c.id);
  release();
  await r1;
  assert.equal(errors(), 0);
  await hub.send(c.id, "two");
  assert.equal(errors(), 1);
});

test("mid-turn messages show in the queue (not cancelable) until they reach the model; cancel resolves empty; sendNow goes first and interrupts", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "one") await gate;
    yield* done(`re:${p}`);
  });
  const lives: { queue: { text: string; sent?: true }[] }[] = [];
  hub.emit = (ev, data) => ev === "live" && lives.push(data as never);
  const c = hub.create({ name: "A", cwd: tmp() });
  const users = () => c.messages.filter((m) => m.role === "user").map((m) => m.text);
  const r1 = hub.send(c.id, "one");
  const r2 = hub.send(c.id, "two");
  const r3 = hub.send(c.id, "three");
  assert.deepEqual(users(), ["one"]); // 끼워 넣은 둘·셋은 아직 모델에 안 닿았다
  assert.deepEqual(lives.at(-1)!.queue.map((q) => [q.text, q.sent]), [["two", true], ["three", true]]);
  hub.cancelQueued(c.id, hub.liveInfo(c).queue[0].id); // 이미 보낸 건 취소할 수 없다
  assert.equal(hub.liveInfo(c).queue.length, 2);
  let interrupted = 0;
  hub.rt.get(c.id)!.q!.interrupt = async () => void interrupted++;
  const r4 = hub.send(c.id, "now", null, [], true);
  assert.equal(interrupted, 1);
  assert.deepEqual(hub.rt.get(c.id)!.queue.map((t) => t.body), ["now"]);
  const r5 = hub.send(c.id, "drop", null, [], true);
  hub.cancelQueued(c.id, hub.rt.get(c.id)!.queue[0].id);
  assert.equal(await r5, "");
  release();
  assert.equal(await r1, "re:one"); // 새 메시지가 차례를 끊었으니 끼워 넣은 둘·셋은 다음 차례로 이어진다
  assert.equal(hub.rt.get(c.id)!.current?.body, "two");
  hub.finish(c, { result: "re:two" });
  assert.deepEqual(await Promise.all([r2, r3, r4]), ["re:two", "re:two", "re:now"]);
  assert.deepEqual(users(), ["one", "two", "three", "now"]);
  assert.deepEqual(lives.at(-1)!.queue, []);
});

test("Ctrl+Enter on a mid-turn message interrupts the turn and the message carries over as the next turn", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "one") await gate;
    yield* done(`re:${p}`);
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  const r1 = hub.send(c.id, "one");
  const r2 = hub.send(c.id, "two"); // 끼워 넣음
  let interrupted = 0;
  hub.rt.get(c.id)!.q!.interrupt = async () => void interrupted++;
  hub.sendQueuedNow(c.id, hub.liveInfo(c).queue[0].id);
  assert.equal(interrupted, 1);
  release();
  assert.equal(await r1, "re:one"); // 끊긴 차례는 two 를 데려가지 않는다
  const rt = hub.rt.get(c.id)!;
  assert.equal(rt.current?.body, "two"); // two 가 새 차례, 작업 중 표시도 유지
  assert.deepEqual(hub.liveInfo(c).queue, []);
  assert.deepEqual(c.messages.filter((m) => m.role === "user").map((m) => m.text), ["one", "two"]);
  hub.finish(c, { result: "re:two" });
  assert.equal(await r2, "re:two");
});

test("sendQueuedNow moves a queued message to the front and interrupts the running turn", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "one") await gate;
    yield* done(`re:${p}`);
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  const r1 = hub.send(c.id, "one");
  let interrupted = 0;
  hub.rt.get(c.id)!.q!.interrupt = async () => void interrupted++;
  const ra = hub.send(c.id, "a", null, [], true);
  const rb = hub.send(c.id, "b", null, [], true); // 큐: b, a
  assert.deepEqual(hub.rt.get(c.id)!.queue.map((t) => t.body), ["b", "a"]);
  hub.sendQueuedNow(c.id, hub.rt.get(c.id)!.queue[1].id); // a 를 지금
  assert.equal(interrupted, 3);
  assert.deepEqual(hub.rt.get(c.id)!.queue.map((t) => t.body), ["a", "b"]);
  release();
  assert.deepEqual(await Promise.all([r1, ra, rb]), ["re:one", "re:a", "re:b"]);
  assert.deepEqual(c.messages.filter((m) => m.role === "user").map((m) => m.text), ["one", "a", "b"]);
});

test("local command output (synthetic reply to a / prompt) goes to a popup, not the chat", async () => {
  const text = "Current session: 45% used\nCurrent week: 25% used";
  const { hub } = makeHub(async function* (_acc, p) {
    const model = p.startsWith("/") ? "<synthetic>" : "claude-x"; // /usage 는 합성 메시지로 온다
    yield { type: "assistant", message: { model, content: [{ type: "text", text }] } };
    yield { type: "result", is_error: false, result: text };
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  const popups: { title: string; text: string }[] = [];
  hub.emit = (ev, data) => ev === "output" && popups.push(data as never);
  await hub.send(c.id, "/usage");
  assert.deepEqual(popups.map((p) => [p.title, p.text]), [["/usage", text]]);
  assert.equal(c.messages.filter((m) => m.role === "assistant").length, 0);
  await hub.send(c.id, "평범한 질문"); // 일반 답변은 그대로 채팅에
  assert.equal(popups.length, 1);
  assert.equal(c.messages.filter((m) => m.role === "assistant").length, 1);
});

test("liveInfo gives the queue back after a screen reload (state snapshot)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { hub } = makeHub(async function* (_acc, p) {
    if (p === "one") await gate;
    yield* done(`re:${p}`);
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.deepEqual(hub.liveInfo(c), { id: c.id, queue: [], tasks: [] });
  const r1 = hub.send(c.id, "one");
  const r2 = hub.send(c.id, "two");
  assert.deepEqual(hub.liveInfo(c).queue.map((q) => q.text), ["two"]); // 화면을 새로 읽어도 대기 중인 "two" 를 다시 받는다
  release();
  await Promise.all([r1, r2]);
  assert.deepEqual(hub.liveInfo(c).queue, []);
});

test("task_started/notification track background tasks; foreground ones stay hidden", () => {
  const { hub } = makeHub(async function* (acc) { yield* done(acc); });
  const c = hub.create({ name: "A", cwd: tmp() });
  const lives: { tasks: { label: string }[] }[] = [];
  hub.emit = (ev, data) => ev === "live" && lives.push(data as never);
  hub.record(c, asMsg({ type: "system", subtype: "task_started", task_id: "t1", description: "서버", task_type: "local_bash", is_backgrounded: true }));
  hub.record(c, asMsg({ type: "system", subtype: "task_started", task_id: "t2", description: "탐색", subagent_type: "researcher", task_type: "local_agent", is_backgrounded: false }));
  assert.deepEqual(lives.at(-1)!.tasks.map((t) => t.label), ["서버"]);
  hub.record(c, asMsg({ type: "system", subtype: "task_updated", task_id: "t2", patch: { is_backgrounded: true } }));
  assert.deepEqual(lives.at(-1)!.tasks.map((t) => t.label), ["서버", "탐색 (researcher)"]);
  hub.record(c, asMsg({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed" }));
  assert.deepEqual(lives.at(-1)!.tasks.map((t) => t.label), ["탐색 (researcher)"]);
  hub.stop(c.id); // 중단해도 백그라운드 작업은 남는다
  assert.deepEqual(lives.at(-1)!.tasks.map((t) => t.label), ["탐색 (researcher)"]);
  hub.ended(c, "세션이 끝났다"); // 세션이 닫히면 비운다
  assert.deepEqual(lives.at(-1)!.tasks, []);
});

test("limit on one account moves the session to the other and continues", async () => {
  const { hub, log, accounts } = makeHub(async function* (acc, p) {
    if (acc === "a1") {
      yield { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Date.now() / 1000 + 3600 } };
      yield { type: "result", is_error: true, result: "limit" };
    } else yield* done(`a2 got: ${p}`);
  });
  const cwd = tmp();
  const c = hub.create({ name: "A", cwd });
  assert.equal(c.account, "a1");
  const r = await hub.send(c.id, "work");
  assert.match(r, /a2 got: \(계정 사용 한도/);
  assert.equal(c.account, "a2");
  assert.deepEqual(log, [{ account: "a1", resume: null }, { account: "a2", resume: "s1" }]);
  // a1 에서 쓰인 대화가 a2 로 복사돼 이어졌다.
  const moved = fs.readFileSync(path.join(accounts[1].dir, "projects", encodeCwd(cwd), "s1.jsonl"), "utf8");
  assert.match(moved, /^a1:work\na2:/);
  assert.ok(hub.accountStatus()[0].limitedUntil);
});

test("delegate: A waits for B's reply; cycles and unknown targets are refused", async () => {
  const { hub } = makeHub(async function* (_acc, p) { yield* done(`ok to ${p}`); });
  const a = hub.create({ name: "A", cwd: tmp() });
  const b = hub.create({ name: "B", cwd: tmp() });
  assert.equal(await hub.delegate(a, "B", "count files"), "ok to [from A] count files");
  assert.equal(b.messages[0].from, "A");
  assert.equal(hub.waiting.size, 0);
  hub.waiting.set(b.id, a.id); // B 가 A 를 기다리는 중
  assert.match(await hub.delegate(a, "B", "x"), /서로 멈춘다/);
  assert.match(await hub.delegate(a, "Z", "x"), /없다/);
});

test("two chats on the same folder get distinct names and can delegate", async () => {
  const { hub } = makeHub(async function* (_acc, p) { yield* done(`ok to ${p}`); });
  const cwd = path.join(tmp(), "proj");
  const a = hub.create({ cwd });
  const b = hub.create({ cwd });
  assert.deepEqual([a.name, b.name], ["proj", "proj 2"]);
  assert.equal(await hub.delegate(a, "proj 2", "hi"), "ok to [from proj] hi");
  assert.equal(await hub.delegate(b, a.id, "hi"), "ok to [from proj 2] hi");
});

test("a session that ends without a result fails that request and restarts on the next", async () => {
  let starts = 0;
  const run = asRun(({ prompt }: FakeArgs) => {
    const first = starts++ === 0;
    const gen: FakeQuery = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      for await (const u of prompt) {
        if (first) return; // 프로세스가 결과 없이 끝남
        yield* done(`re:${u.message.content}`);
      }
    })();
    gen.interrupt = async () => {};
    gen.close = () => void gen.return(undefined);
    return gen;
  });
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }] });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.match(await hub.send(c.id, "one"), /세션이 끝났다/);
  assert.equal(await hub.send(c.id, "two"), "re:two");
  assert.equal(starts, 2);
});

test("accounts follow priority: main first, next when limited, back to main once the cache has gone cold", async () => {
  const { hub, log } = makeHub(async function* (acc) { yield* done(acc); });
  hub.setOrder(["a2", "a1"]); // a2 가 메인
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.equal(c.account, "a2");
  assert.equal(await hub.send(c.id, "x"), "a2");
  hub.limitedUntil.a2 = Date.now() + 60_000; // 메인 한도 걸림
  assert.equal(await hub.send(c.id, "y"), "a1");
  hub.limitedUntil.a2 = 0; // 메인 한도 풀림
  assert.equal(await hub.send(c.id, "z"), "a1"); // 캐시가 살아 있으면 지금 계정 유지
  hub.runtime(c).lastAt = Date.now() - 6 * 60_000; // 5분 넘게 쉼
  assert.equal(await hub.send(c.id, "w"), "a2");
  assert.deepEqual(log.map((l) => l.account), ["a2", "a1", "a2"]); // 같은 계정에 머문 "z" 는 세션을 다시 띄우지 않는다
});

test("changing model/effort restarts the same session with the new options", async () => {
  const seen: object[] = [];
  const { hub } = makeHub(async function* () { yield* done("ok"); });
  const run = hub.run;
  hub.run = asRun((args: Parameters<typeof query>[0]) => (seen.push({ model: args.options?.model, effort: args.options?.effort, advisor: (args.options?.settings as { advisorModel?: string } | undefined)?.advisorModel, resume: args.options?.resume ?? null }), run(args)));
  const c = hub.create({ name: "A", cwd: tmp() });
  await hub.send(c.id, "one");
  await hub.send(c.id, "two"); // 설정 그대로면 다시 띄우지 않는다
  hub.setOptions(c.id, { model: "sonnet+opus", effort: "low" });
  await hub.send(c.id, "three");
  assert.deepEqual(seen, [
    { model: undefined, effort: undefined, advisor: undefined, resume: null }, // 새 채팅 기본은 계정 설정
    { model: "sonnet", effort: "low", advisor: "opus", resume: "s1" },
  ]);
});

test("permissionMode is passed at start and setPermissionMode saves + updates the live query", async () => {
  const seen: unknown[] = [];
  const set: string[] = [];
  const { hub } = makeHub(async function* () { yield* done("ok"); });
  const run = hub.run;
  hub.run = asRun((args: Parameters<typeof query>[0]) => {
    seen.push(args.options?.permissionMode);
    const q = run(args) as unknown as { setPermissionMode: (m: string) => Promise<void> };
    q.setPermissionMode = async (m) => void set.push(m);
    return q;
  });
  const c = hub.create({ name: "A", cwd: tmp() });
  await hub.setPermissionMode(c.id, "plan"); // 세션 전: 저장만
  await hub.send(c.id, "one");
  await hub.setPermissionMode(c.id, "acceptEdits");
  assert.deepEqual(seen, ["plan"]);
  assert.deepEqual(set, ["acceptEdits"]);
  assert.equal(c.permissionMode, "acceptEdits");

  // 예전에 저장된 bypassPermissions 는 default 로 넘어가고 위험 허용 옵션은 없다
  let opts: Record<string, unknown> = {};
  const { hub: h2 } = makeHub(async function* () { yield* done("ok"); });
  const run2 = h2.run;
  h2.run = asRun((args: Parameters<typeof query>[0]) => ((opts = { ...args.options }), run2(args)));
  const old = h2.create({ name: "B", cwd: tmp() });
  old.permissionMode = "bypassPermissions";
  await h2.send(old.id, "x");
  assert.equal(opts.permissionMode, "default");
  assert.ok(!("allowDangerouslySkipPermissions" in opts));
});

test("mcpStatus waits until servers stop pending, then closes the probe session", async () => {
  let calls = 0;
  let closed = false;
  const run = asRun(() => ({
    mcpServerStatus: async () => (++calls < 3 ? [{ name: "x", status: "pending" }] : [{ name: "x", status: "needs-auth" }]),
    close: () => (closed = true),
  }));
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }] });
  assert.deepEqual(await hub.mcpStatus("a1", { wait: 1 }), [{ name: "x", status: "needs-auth", error: null }]);
  assert.equal(calls, 3);
  assert.ok(closed);
});

test("mcpLogin runs the real CLI and reports failure for an unknown server", async () => {
  const hub = new Hub({ accounts: [{ name: "a1", dir: tmp() }] });
  const r = await hub.mcpLogin("a1", "no-such-server");
  assert.equal(r.ok, false);
  assert.match(r.output, /no-such-server/);
});

test("removed auto mode: unknown or old model ids fall back to account settings, also for saved chats", () => {
  assert.deepEqual(modelOptions({ account: "a1", model: "auto", effort: "" }).opts, {});
  assert.equal(modelOptions({ account: "a1", model: "opus", effort: "high" }).opts.effort, "high");
  assert.deepEqual(modelOptions({ account: "a1" }).opts, {}); // model 필드가 없는 예전 채팅
  const saved = { id: "x", name: "A", title: "", pin: null, cwd: tmp(), account: "a1", sessionId: null, model: "auto", effort: "", messages: [], todos: [] } as unknown as Chat;
  new Hub({ chats: [saved], accounts: [{ name: "a1", dir: tmp() }] });
  assert.equal(saved.model, "");
});

test("extraPlugins loads synced plugins the account lacks, from the other account", () => {
  const mk = (dir: string, names: string[]) => names.forEach((n) => fs.mkdirSync(path.join(dir, "plugins", "synced", "bucket", n), { recursive: true }));
  const a = { name: "a", dir: tmp() };
  const b = { name: "b", dir: tmp() };
  mk(a.dir, ["unity", "budget~g2", "exam"]);
  mk(b.dir, ["exam"]);
  assert.deepEqual(Object.keys(syncedPlugins(a.dir)).sort(), ["budget", "exam", "unity"]);
  assert.deepEqual(extraPlugins(b, [a, b]).map((p) => path.basename(p.path)).sort(), ["budget~g2", "unity"]);
  assert.deepEqual(extraPlugins(a, [a, b]), []);
});

test("account ID is the logged-in email, falling back to the name; addAccount validates and saves", () => {
  const dir = tmp();
  assert.equal(accountId(dir), null);
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" } }));
  assert.equal(accountId(dir), "me@example.com");

  let saved: unknown;
  const hub = new Hub({ accounts: [{ name: "a1", dir }, { name: "a2", dir: path.join(tmp(), "a2") }], saveAccounts: (l) => (saved = l) });
  assert.deepEqual(hub.accountStatus().map((a) => [a.id, a.loggedIn]), [["me@example.com", true], ["a2", false]]);

  const d3 = path.join(tmp(), "a3");
  hub.addAccount("a3", d3);
  assert.deepEqual(saved, [{ name: "a3", dir: d3 }]); // 코드의 기본 계정은 저장 대상이 아니다
  assert.equal(hub.accounts.at(-1)?.name, "a3");
  assert.throws(() => hub.addAccount("a3", path.join(tmp(), "x")), /이미 있다/);
  assert.throws(() => hub.addAccount("a4", d3), /이미 등록된 폴더/);
  assert.throws(() => hub.addAccount("bad name!"), /영문/);
});

test("AskUserQuestion: answers go into the tool input; an empty reply denies", async () => {
  const input = { questions: [{ question: "Q?", header: "h", options: [] }] };
  const mk = (reply: AskReply) => new Hub({ accounts: [{ name: "a1", dir: tmp() }], ask: async () => reply });
  const chat = { id: "c" } as Chat;
  assert.deepEqual(await mk({ answers: { "Q?": "A" } }).permission(chat, "AskUserQuestion", input), { behavior: "allow", updatedInput: { ...input, answers: { "Q?": "A" } } });
  assert.equal((await mk({}).permission(chat, "AskUserQuestion", input)).behavior, "deny");
});

test("ExitPlanMode: the chosen mode is applied on allow; deny keeps the mode", async () => {
  const input = { plan: "# p" };
  const mk = (reply: AskReply) => new Hub({ accounts: [{ name: "a1", dir: tmp() }], ask: async () => reply });
  const chat = { id: "c", permissionMode: "plan" } as Chat;
  assert.deepEqual(await mk({ allow: true, mode: "auto" }).permission(chat, "ExitPlanMode", input), { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode: "auto", destination: "session" }] });
  assert.equal(chat.permissionMode, "auto");
  chat.permissionMode = "plan";
  assert.equal((await mk({}).permission(chat, "ExitPlanMode", input)).behavior, "deny");
  assert.equal(chat.permissionMode, "plan");
});

test("usage maps plan windows per account and reports a failing account as {error}", async () => {
  const win = (utilization: number | null) => ({ utilization, resets_at: "2026-01-01T00:00:00Z" });
  const run = asRun(({ options }: FakeArgs) => ({
    close() {},
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      if (options.env.CLAUDE_CONFIG_DIR.endsWith("bad")) throw new Error("boom");
      return { subscription_type: "pro", rate_limits: { five_hour: win(13), seven_day: win(null), seven_day_opus: null } };
    },
  }));
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }, { name: "a2", dir: path.join(tmp(), "bad") }] });
  assert.deepEqual(await hub.usage(), [
    { name: "a1", plan: "pro", windows: [{ label: "5시간", pct: 13, resetsAt: Date.parse("2026-01-01T00:00:00Z"), spanMs: 5 * 3600_000 }] },
    { name: "a2", error: "boom" },
  ]);
});

test("accountPlan: plan name from the account folder, Max shows its multiplier", () => {
  const plan = (o: object | null) => {
    const dir = tmp();
    if (o) fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: o }));
    return accountPlan(dir);
  };
  assert.equal(plan(null), null); // 로그인 전
  assert.equal(plan({ organizationType: "claude_pro" }), "Pro");
  assert.equal(plan({ organizationType: "claude_free" }), "Free");
  assert.equal(plan({ organizationType: "claude_max", organizationRateLimitTier: "default_claude_max_5x" }), "Max ×5");
  assert.equal(plan({ organizationType: "claude_max", userRateLimitTier: "default_claude_max_20x" }), "Max ×20");
  assert.equal(plan({ organizationType: "claude_max" }), "Max");
  assert.equal(plan({ organizationType: "claude_team" }), "Team");
});

test("pinned account is used only by itself: waits when limited instead of falling back", async () => {
  const { hub } = makeHub(async function* (acc) { yield* done(acc); });
  const c = hub.create({ name: "A", cwd: tmp() }); // 자동 = 우선순위 첫째(a1)
  hub.setAccount(c.id, "a2");
  assert.equal(await hub.send(c.id, "x"), "a2");
  hub.limitedUntil.a2 = Date.now() + 60_000;
  assert.equal(hub.pickFor(c), null); // 고정한 계정이 한도 → 다른 계정으로 안 넘어가고 대기
  hub.limitedUntil.a2 = 0;
  assert.equal(await hub.send(c.id, "z"), "a2"); // 풀리면 고정한 계정으로 복귀
  hub.setAccount(c.id, "");
  assert.equal(await hub.send(c.id, "w"), "a2"); // 고정을 풀어도 캐시가 살아 있으면 그대로
  hub.runtime(c).lastAt = 0;
  assert.equal(await hub.send(c.id, "v"), "a1"); // 식으면 우선순위대로
  hub.setAccount(c.id, "nope"); // 없는 계정은 자동으로
  assert.equal(c.pin, null);
});

test("title comes from the first message, rename wins, new chats inherit model and effort", async () => {
  const { hub } = makeHub(async function* (acc) { yield* done(acc); });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.equal(c.title, "");
  const t0 = Date.now();
  await hub.send(c.id, "첫 줄 제목\n둘째 줄");
  assert.equal(c.title, "첫 줄 제목");
  assert.ok(c.messages.every((m) => typeof m.at === "number" && m.at >= t0)); // 기록한 메시지마다 시각이 붙는다
  await hub.send(c.id, "다른 말");
  assert.equal(c.title, "첫 줄 제목");
  hub.rename(c.id, "  내 제목 ");
  assert.equal(c.title, "내 제목");
  const d = hub.create({ cwd: tmp(), model: "opus", effort: "high", pin: hub.accounts[1].name, permissionMode: "plan" });
  assert.equal(d.account, hub.accounts[1].name); // 고정 계정으로 바로 시작
  assert.deepEqual([d.model, d.effort, d.pin, d.permissionMode], ["opus", "high", hub.accounts[1].name, "plan"]);
  const e = hub.create({ cwd: tmp(), pin: "없는계정" });
  assert.deepEqual([e.model, e.effort, e.pin, e.permissionMode], ["", "", null, "default"]);
});

test("setArchived turns the flag on and off and saves", () => {
  const { hub } = makeHub(async function* (acc) { yield* done(acc); });
  const c = hub.create({ name: "A", cwd: tmp() });
  hub.setArchived(c.id, true);
  assert.equal(c.archived, true);
  hub.setArchived(c.id, false);
  assert.ok(!c.archived);
});

test("rich messages: tool result pairs with its call, TodoWrite fills todos, thinking/notice/hook/turn are recorded", async () => {
  let total = 0;
  const { hub } = makeHub(async function* () {
    yield { type: "assistant", message: { content: [
      { type: "thinking", thinking: "생각 중" },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "t2", name: "TodoWrite", input: { todos: [{ content: "a", status: "in_progress", activeForm: "doing a" }, { content: "b", status: "pending" }] } },
    ] } };
    yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "file.txt" }] }] } };
    yield { type: "system", subtype: "informational", content: "안내", level: "notice" };
    yield { type: "system", subtype: "notification", text: "잡음", priority: "low" };
    yield { type: "system", subtype: "hook_response", hook_name: "H", outcome: "error", output: "", stderr: "bad" };
    yield { type: "system", subtype: "hook_response", hook_name: "OK", outcome: "success", output: "긴 출력", stderr: "" };
    yield { type: "assistant", message: { content: [{ type: "text", text: "끝" }] } };
    total += 0.5; // 세션 누적 비용
    yield { type: "result", is_error: false, result: "끝", duration_ms: 2400, total_cost_usd: total, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 7 } };
  });
  const c = hub.create({ cwd: tmp() });
  await hub.send(c.id, "go");
  assert.equal(c.messages.find((m) => m.tool)?.tool?.result?.text, "file.txt");
  assert.deepEqual(c.todos, [{ content: "a", status: "in_progress", activeForm: "doing a" }, { content: "b", status: "pending" }]);
  assert.ok(!c.messages.some((m) => m.tool?.name === "TodoWrite")); // 할 일은 카드로 안 남긴다
  assert.deepEqual(c.messages.filter((m) => m.role === "thinking" || m.role === "notice").map((m) => [m.role, m.text]), [["thinking", "생각 중"], ["notice", "안내"], ["notice", "훅 H 실패: bad"]]);
  assert.deepEqual(c.messages.find((m) => m.role === "turn")?.turn, { ms: 2400, inTokens: 100, outTokens: 7, costUsd: 0.5 });
  assert.equal(c.messages.find((m) => m.role === "assistant")?.account, "a1");
  await hub.send(c.id, "again"); // 누적 1.0 → 이번 차례 0.5
  assert.equal(c.messages.filter((m) => m.role === "turn").at(-1)?.turn?.costUsd, 0.5);
});

test("images are saved by id and sent to the SDK as image blocks after the text", async () => {
  const seen: unknown[] = [];
  const run = asRun(({ prompt }: FakeArgs) => {
    const gen: FakeQuery = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      for await (const u of prompt) {
        seen.push(u.message.content);
        yield* done("ok");
      }
    })();
    gen.interrupt = async () => {};
    gen.close = () => void gen.return(undefined);
    return gen;
  });
  const saved: string[] = [];
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }], saveImage: (b, t) => (saved.push(`${t}:${b.length}`), `img${saved.length}`) });
  const c = hub.create({ cwd: tmp() });
  await hub.send(c.id, "look", null, [{ mediaType: "image/png", data: Buffer.from("abc").toString("base64") }]);
  assert.deepEqual(saved, ["image/png:3"]);
  assert.deepEqual(c.messages[0].images, ["img1"]);
  assert.deepEqual(seen[0], [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } }]);
  await hub.send(c.id, "plain");
  assert.equal(seen[1], "plain"); // 이미지가 없으면 그냥 글자
});

test("artifact cards: publish stores a copy, edit patches it, same slug updates the card, links and failures", () => {
  const files = new Map<string, string | Buffer>();
  const artifacts = { write: (s: string, r: string, d: string | Buffer) => void files.set(`${s}/${r}`, d), read: (s: string, r: string) => (files.has(`${s}/${r}`) ? String(files.get(`${s}/${r}`)) : null) };
  const hub = new Hub({ accounts: [{ name: "a1", dir: tmp() }], artifacts });
  const c = hub.create({ cwd: tmp() });
  const res = (version: string) => [JSON.stringify({ slug: "abc-123", title: "T", url: "https://claude.ai/artifact/XYZ", version }), "안내 글"].map((text) => ({ type: "text", text }));
  const cards = () => c.messages.filter((m) => m.artifact);

  hub.toolUse(c, "p1", "mcp__claude-artifacts__publish_version", { content: "<h1>hi</h1>" });
  hub.toolResult(c, { tool_use_id: "p1", content: res("v1") });
  assert.equal(files.get("abc-123/index.html"), "<h1>hi</h1>");
  assert.deepEqual(cards().map((m) => [m.artifact?.slug, m.artifact?.version, m.artifact?.preview]), [["abc-123", "v1", true]]);

  hub.toolUse(c, "e1", "mcp__claude-artifacts__edit_version", { edits: [{ old_text: "hi", new_text: "yo" }] });
  hub.toolResult(c, { tool_use_id: "e1", content: res("v2") });
  assert.equal(files.get("abc-123/index.html"), "<h1>yo</h1>");
  assert.deepEqual(cards().map((m) => m.artifact?.version), ["v2"]); // 새 카드가 아니라 갱신

  hub.toolUse(c, "e2", "mcp__claude-artifacts__edit_version", { edits: [{ old_text: "없는 글", new_text: "x" }] });
  hub.toolResult(c, { tool_use_id: "e2", content: res("v3") });
  assert.equal(files.get("abc-123/index.html"), "<h1>yo</h1>"); // 어긋난 수정은 복사본을 건드리지 않는다

  const dir = tmp();
  fs.writeFileSync(path.join(dir, "i.html"), "<link rel=stylesheet href=a/b.css>");
  fs.writeFileSync(path.join(dir, "b.css"), "p{}");
  hub.toolUse(c, "f1", "mcp__claude-artifacts__publish_files", { files: [{ as: "index.html", path: path.join(dir, "i.html") }, { as: "a/b.css", path: path.join(dir, "b.css") }] });
  hub.toolResult(c, { tool_use_id: "f1", content: [{ type: "text", text: JSON.stringify({ slug: "files-1", title: "F", url: "https://claude.ai/artifact/F1" }) }] });
  assert.equal(files.get("files-1/a/b.css")?.toString(), "p{}");

  hub.toolUse(c, "x1", "mcp__other__thing", {}); // 모르는 도구라도 결과에 링크가 있으면 링크 카드
  hub.toolResult(c, { tool_use_id: "x1", content: "만들었다 https://claude.ai/artifact/QQQ 끝" });
  assert.deepEqual(cards().map((m) => [m.artifact?.slug, m.artifact?.preview]), [["abc-123", true], ["files-1", true], ["QQQ", false]]);

  hub.toolUse(c, "bad", "mcp__claude-artifacts__publish_version", { content: "x" });
  hub.toolResult(c, { tool_use_id: "bad", content: res("v9"), is_error: true });
  assert.equal(cards().length, 3); // 실패한 게시는 카드를 만들지 않는다
  hub.toolUse(c, "evil", "mcp__claude-artifacts__publish_version", { content: "x" });
  hub.toolResult(c, { tool_use_id: "evil", content: [{ type: "text", text: JSON.stringify({ slug: "../x", url: "https://claude.ai/artifact/E" }) }] });
  assert.equal(cards().length, 3); // 경로로 쓸 수 없는 slug 는 거부
});

test("edit: changes a found chat and saves, ignores an unknown id", () => {
  const { hub } = makeHub(async function* (acc) { yield* done(acc); });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.equal(hub.edit(c.id, (x) => (x.title = "t")), c);
  assert.equal(c.title, "t");
  assert.equal(hub.edit("없음", () => assert.fail("must not run")), undefined);
});

test("discoverAccounts finds .claude folders and names them without dots and dashes", () => {
  const home = tmp();
  assert.deepEqual(discoverAccounts(home), [{ name: "claude", dir: path.join(home, ".claude") }]);
  for (const d of [".claude-3", ".claude-2", ".claude", ".config", ".claude-bridge", ".claude-worktrees"]) fs.mkdirSync(path.join(home, d));
  fs.writeFileSync(path.join(home, ".claude-4"), "file");
  assert.deepEqual(discoverAccounts(home).map((a) => a.name), ["claude", "claude2", "claude3"]);
});

test("folders logged into the same email show once; a different login shows again", () => {
  const login = (dir: string, email: string) => fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: email } }));
  const [d1, d2, d3] = [tmp(), tmp(), path.join(tmp(), "none")];
  login(d1, "me@example.com");
  login(d2, "me@example.com");
  const hub = new Hub({ accounts: [{ name: "a1", dir: d1 }, { name: "a2", dir: d2 }, { name: "a3", dir: d3 }] });
  assert.deepEqual(hub.accountStatus().map((a) => a.name), ["a1", "a3"]);
  hub.accounts[1].id = "other@example.com";
  assert.deepEqual(hub.accountStatus().map((a) => a.name), ["a1", "a2", "a3"]);
});

test("chatMarkdown: speaker headings only on change, tools as one line, thinking and turn summaries left out", () => {
  const chat = {
    title: "제목", name: "n", cwd: "C:\\p",
    messages: [
      { role: "user", text: "질문" },
      { role: "thinking", text: "속생각" },
      { role: "assistant", text: "답 1" },
      { role: "tool", text: "Read", tool: { id: "1", name: "Read", input: {}, result: { text: "", isError: true } } },
      { role: "assistant", text: "답 2" },
      { role: "turn", text: "3초" },
      { role: "system", text: "계정 전환" },
      { role: "user", text: "일", from: "B" },
    ],
  } as unknown as Chat;
  assert.equal(chatMarkdown(chat), ["# 제목", "", "폴더: `C:\\p`", "", "## 나", "", "질문", "", "## Claude", "", "답 1", "", "> 도구 `Read` (실패)", "", "답 2", "", "*계정 전환*", "", "## B 채팅", "", "일", ""].join("\n"));
});

test("prompt_suggestion reaches the screen only when the chat is idle", async () => {
  const { hub } = makeHub(async function* (_acc, p) {
    yield* done(`re:${p}`);
    yield { type: "prompt_suggestion", suggestion: ` next after ${p} ` };
  });
  const sugs: string[] = [];
  hub.emit = (ev, data) => ev === "suggest" && sugs.push((data as { text: string }).text);
  const c = hub.create({ name: "A", cwd: tmp() });
  await Promise.all([hub.send(c.id, "one"), hub.send(c.id, "two", null, [], true)]); // one 뒤에는 two 가 바로 시작돼 제안을 버린다
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(sugs, ["next after two"]);
});
