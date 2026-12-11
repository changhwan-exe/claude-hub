import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub, accountId, accountPlan, encodeCwd, limitResetAt, makesCycle, copySession, modelOptions, syncedPlugins, extraPlugins, AGENTS } from "./hub.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));

test("encodeCwd matches Claude Code folder names", () => {
  assert.equal(encodeCwd("C:\\Users\\me\\Documents\\001_personal_projects\\claude-hub"), "C--Users-me-Documents-001-personal-projects-claude-hub");
});

test("limitResetAt", () => {
  assert.equal(limitResetAt({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 100 } }), 100_000);
  assert.equal(limitResetAt({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 100 } }), null);
  assert.equal(limitResetAt({ type: "result", is_error: true, result: "Claude AI usage limit reached" }, 0), 5 * 3600_000);
  assert.equal(limitResetAt({ type: "result", is_error: false, result: "usage limit is a topic" }), null);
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
function fakeRun(reply, log) {
  return ({ prompt, options }) => {
    const dir = options.env.CLAUDE_CONFIG_DIR;
    const account = path.basename(dir);
    const sid = options.resume ?? "s1";
    log.push({ account, resume: options.resume ?? null });
    const file = path.join(dir, "projects", encodeCwd(options.cwd), `${sid}.jsonl`);
    const gen = (async function* () {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, "");
      yield { type: "system", subtype: "init", session_id: sid };
      for await (const u of prompt) {
        fs.appendFileSync(file, `${account}:${u.message.content}\n`);
        yield* reply(account, u.message.content);
      }
    })();
    gen.interrupt = async () => {};
    gen.close = () => void gen.return();
    return gen;
  };
}

const done = (r) => [{ type: "assistant", message: { content: [{ type: "text", text: r }] } }, { type: "result", is_error: false, result: r }];

function makeHub(reply) {
  const log = [];
  const accounts = [{ name: "a1", dir: path.join(tmp(), "a1") }, { name: "a2", dir: path.join(tmp(), "a2") }];
  const hub = new Hub({ run: fakeRun(reply, log), accounts, ask: async () => ({ allow: true }) });
  return { hub, log, accounts };
}

test("queued sends resolve 1:1 in order", async () => {
  const { hub } = makeHub(async function* (_acc, p) { yield* done(`re:${p}`); });
  const c = hub.create({ name: "A", cwd: tmp() });
  const [r1, r2] = await Promise.all([hub.send(c.id, "one"), hub.send(c.id, "two")]);
  assert.deepEqual([r1, r2], ["re:one", "re:two"]);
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
  const run = ({ prompt }) => {
    const first = starts++ === 0;
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "s1" };
      for await (const u of prompt) {
        if (first) return; // 프로세스가 결과 없이 끝남
        yield* done(`re:${u.message.content}`);
      }
    })();
    gen.interrupt = async () => {};
    gen.close = () => void gen.return();
    return gen;
  };
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }] });
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.match(await hub.send(c.id, "one"), /세션이 끝났다/);
  assert.equal(await hub.send(c.id, "two"), "re:two");
  assert.equal(starts, 2);
});

test("accounts follow priority: main first, next when limited, back to main when it frees", async () => {
  const { hub, log } = makeHub(async function* (acc) { yield* done(acc); });
  hub.setOrder(["a2", "a1"]); // a2 가 메인
  const c = hub.create({ name: "A", cwd: tmp() });
  assert.equal(c.account, "a2");
  assert.equal(await hub.send(c.id, "x"), "a2");
  hub.limitedUntil.a2 = Date.now() + 60_000; // 메인 한도 걸림
  assert.equal(await hub.send(c.id, "y"), "a1");
  hub.limitedUntil.a2 = 0; // 메인 한도 풀림
  assert.equal(await hub.send(c.id, "z"), "a2");
  assert.deepEqual(log.map((l) => l.account), ["a2", "a1", "a2"]);
});

test("changing model/effort restarts the same session with the new options", async () => {
  const seen = [];
  const { hub } = makeHub(async function* (acc) { yield* done("ok"); });
  const run = hub.run;
  hub.run = (args) => (seen.push({ model: args.options.model, effort: args.options.effort, advisor: args.options.settings?.advisorModel, resume: args.options.resume ?? null }), run(args));
  const c = hub.create({ name: "A", cwd: tmp() });
  await hub.send(c.id, "one");
  await hub.send(c.id, "two"); // 설정 그대로면 다시 띄우지 않는다
  hub.setOptions(c.id, { model: "sonnet+opus", effort: "low" });
  await hub.send(c.id, "three");
  assert.deepEqual(seen, [
    { model: "opus", effort: "medium", advisor: "opus", resume: null }, // 새 채팅 기본은 자동 모드
    { model: "sonnet", effort: "low", advisor: "opus", resume: "s1" },
  ]);
});

test("mcpStatus waits until servers stop pending, then closes the probe session", async () => {
  let calls = 0;
  let closed = false;
  const run = () => ({
    mcpServerStatus: async () => (++calls < 3 ? [{ name: "x", status: "pending" }] : [{ name: "x", status: "needs-auth" }]),
    close: () => (closed = true),
  });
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

test("auto mode: lead Opus medium with role agents; manual effort overrides; old chats keep account settings", () => {
  const auto = modelOptions({ account: "a1", model: "auto", effort: "" });
  assert.equal(auto.opts.model, "opus");
  assert.equal(auto.opts.effort, "medium");
  assert.equal(auto.opts.agents, AGENTS);
  assert.match(auto.lead, /리드/);
  assert.deepEqual(Object.fromEntries(Object.entries(AGENTS).map(([k, a]) => [k, `${a.model}/${a.effort}`])), {
    architect: "opus/high", coder: "sonnet/medium", worker: "haiku/low", researcher: "haiku/low",
  });
  assert.equal(modelOptions({ account: "a1", model: "auto", effort: "high" }).opts.effort, "high");
  const old = modelOptions({ account: "a1" }); // model 필드가 없는 예전 채팅
  assert.deepEqual([old.opts, old.lead], [{}, ""]);
});

test("extraPlugins loads synced plugins the account lacks, from the other account", () => {
  const mk = (dir, names) => names.forEach((n) => fs.mkdirSync(path.join(dir, "plugins", "synced", "bucket", n), { recursive: true }));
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

  let saved;
  const hub = new Hub({ accounts: [{ name: "a1", dir }, { name: "a2", dir: path.join(tmp(), "a2") }], saveAccounts: (l) => (saved = l) });
  assert.deepEqual(hub.accountStatus().map((a) => [a.id, a.loggedIn]), [["me@example.com", true], ["a2", false]]);

  const d3 = path.join(tmp(), "a3");
  hub.addAccount("a3", d3);
  assert.deepEqual(saved, [{ name: "a3", dir: d3 }]); // 코드의 기본 계정은 저장 대상이 아니다
  assert.equal(hub.accounts.at(-1).name, "a3");
  assert.throws(() => hub.addAccount("a3", path.join(tmp(), "x")), /이미 있다/);
  assert.throws(() => hub.addAccount("a4", d3), /이미 등록된 폴더/);
  assert.throws(() => hub.addAccount("bad name!"), /영문/);
});

test("AskUserQuestion: answers go into the tool input; an empty reply denies", async () => {
  const input = { questions: [{ question: "Q?", header: "h", options: [] }] };
  const mk = (reply) => new Hub({ accounts: [{ name: "a1", dir: tmp() }], ask: async () => reply });
  const chat = { id: "c" };
  assert.deepEqual(await mk({ answers: { "Q?": "A" } }).permission(chat, "AskUserQuestion", input), { behavior: "allow", updatedInput: { ...input, answers: { "Q?": "A" } } });
  assert.equal((await mk({}).permission(chat, "AskUserQuestion", input)).behavior, "deny");
});

test("usage maps plan windows per account and reports a failing account as {error}", async () => {
  const win = (utilization) => ({ utilization, resets_at: "2026-01-01T00:00:00Z" });
  const run = ({ options }) => ({
    close() {},
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
      if (options.env.CLAUDE_CONFIG_DIR.endsWith("bad")) throw new Error("boom");
      return { subscription_type: "pro", rate_limits: { five_hour: win(13), seven_day: win(null), seven_day_opus: null } };
    },
  });
  const hub = new Hub({ run, accounts: [{ name: "a1", dir: tmp() }, { name: "a2", dir: path.join(tmp(), "bad") }] });
  assert.deepEqual(await hub.usage(), [
    { name: "a1", plan: "pro", windows: [{ label: "5시간", pct: 13, resetsAt: Date.parse("2026-01-01T00:00:00Z") }] },
    { name: "a2", error: "boom" },
  ]);
});

test("accountPlan: plan name from the account folder, Max shows its multiplier", () => {
  const plan = (o) => {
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
