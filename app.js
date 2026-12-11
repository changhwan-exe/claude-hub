const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 답변 속 raw HTML 은 글자로 보여 준다(스크립트·이벤트 속성 차단).
marked.use({ renderer: { html: ({ text }) => esc(text) } });

const S = { chats: new Map(), busy: new Set(), asks: new Map(), accounts: [], cur: null };

async function init() {
  const st = await hub.call("state");
  st.chats.forEach((c) => S.chats.set(c.id, c));
  st.busy.forEach((id) => S.busy.add(id));
  st.asks.forEach((a) => S.asks.set(a.id, a));
  S.accounts = st.accounts;
  $("model").innerHTML = st.models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join("");
  $("effort").innerHTML = st.efforts.map((e) => `<option value="${e}">노력: ${e || "기본"}</option>`).join("");
  renderList();
  renderAccounts();
}

hub.on("chat", (c) => {
  S.chats.set(c.id, c);
  renderList();
  if (c.id === S.cur) renderMsgs(), renderMeta();
});
hub.on("removed", (id) => {
  S.chats.delete(id);
  if (S.cur === id) select(null);
  renderList();
});
hub.on("busy", ({ id, busy }) => {
  busy ? S.busy.add(id) : S.busy.delete(id);
  renderList();
  if (id === S.cur) renderComposer();
});
hub.on("accounts", (a) => {
  S.accounts = a;
  renderAccounts();
});
hub.on("ask", (a) => {
  S.asks.set(a.id, a);
  if (a.chatId === S.cur) renderMsgs();
  renderList();
});

function renderList() {
  $("list").innerHTML = [...S.chats.values()]
    .map((c) => {
      const waiting = [...S.asks.values()].some((a) => a.chatId === c.id);
      return `<div class="chat ${c.id === S.cur ? "on" : ""}" data-id="${c.id}" tabindex="0" role="button">
        <span class="name">${waiting ? "⚠ " : ""}${esc(c.name)}</span>${S.busy.has(c.id) ? '<span class="dot" title="작업 중"></span>' : "<span></span>"}
        <span class="cwd" title="${esc(c.cwd)}">${esc(c.cwd)}</span></div>`;
    })
    .join("");
}

function renderAccounts() {
  $("accList").innerHTML = S.accounts
    .map((a, i) => {
      const st = a.limitedUntil ? `한도 · ${new Date(a.limitedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} 풀림` : "사용 가능";
      const rank = i === 0 ? '<span class="main">메인</span>' : `<button data-up="${i}" aria-label="${esc(a.id)} 우선순위 올리기" title="우선순위 올리기">↑</button>`;
      const login = a.loggedIn ? "" : `<button data-login="${esc(a.name)}" title="이 계정으로 로그인 (브라우저가 열립니다)">로그인</button>`;
      return `<div class="acc">${rank}<span class="id" title="${esc(a.id)}">${esc(a.id)}</span><span class="st ${a.limitedUntil ? "limited" : ""}">${st}</span>${login}
        <button data-mcp="${esc(a.name)}" title="이 계정의 MCP 연결 상태와 로그인">MCP</button><button data-limit="${esc(a.name)}" title="개발용: 이 계정을 1분 동안 한도로 표시해 전환을 시험">한도 시험</button></div>`;
    })
    .join("");
}

function renderMsgs() {
  const c = S.chats.get(S.cur);
  const box = $("msgs");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const msgs = c.messages.map((m) => {
    if (m.role === "user") return `<div class="m user">${m.from ? `<span class="from">${esc(m.from)} 채팅이 보냄</span>` : ""}<div class="b">${esc(m.text)}</div></div>`;
    if (m.role === "assistant") return `<div class="m assistant">${marked.parse(m.text)}</div>`;
    return `<div class="m ${m.role}" title="${esc(m.text)}">${esc(m.text)}</div>`;
  });
  const asks = [...S.asks.values()]
    .filter((a) => a.chatId === S.cur)
    .map(
      (a) => `<div class="ask" role="group" aria-label="도구 승인"><b>${esc(a.toolName)}</b> 실행을 허용할까요?
        <pre>${esc(JSON.stringify(a.input, null, 2))}</pre>
        <div class="row"><button data-ask="${a.id}" data-allow="1">허용</button><button data-ask="${a.id}" data-allow="1" data-always="1">항상 허용</button><button data-ask="${a.id}">거부</button></div></div>`,
    );
  box.innerHTML = msgs.join("") + asks.join("");
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// 지금 이 채팅이 어느 계정에서 도는지 + 폴더.
function renderMeta() {
  const c = S.chats.get(S.cur);
  if (c) $("meta").textContent = `${S.accounts.find((a) => a.name === c.account)?.id ?? c.account} · ${c.cwd}`;
}

function renderComposer() {
  const busy = S.busy.has(S.cur);
  $("stop").hidden = !busy;
}

function select(id) {
  S.cur = id;
  const c = S.chats.get(id);
  $("empty").hidden = !!c;
  for (const el of ["msgs", "composer"]) $(el).hidden = !c;
  document.querySelector("header").hidden = !c;
  renderList();
  if (!c) return;
  $("title").textContent = c.name;
  $("model").value = c.model ?? "";
  $("effort").value = c.effort ?? "";
  renderMeta();
  renderMsgs();
  renderComposer();
  $("msgs").scrollTop = $("msgs").scrollHeight;
  $("input").focus();
}

$("new").onclick = async () => {
  const cwd = await hub.call("pickFolder");
  if (!cwd) return;
  const c = await hub.call("create", { cwd });
  S.chats.set(c.id, c);
  select(c.id);
};

$("list").onclick = (e) => {
  const el = e.target.closest(".chat");
  if (el) select(el.dataset.id);
};
$("list").onkeydown = (e) => {
  if (e.key === "Enter" && e.target.classList.contains("chat")) select(e.target.dataset.id);
};

$("accList").onclick = (e) => {
  const { limit, up, mcp, login } = e.target.dataset;
  if (limit) hub.call("forceLimit", limit);
  if (login) {
    e.target.disabled = true;
    e.target.textContent = "브라우저에서 승인하세요…";
    hub.call("loginAccount", login).then((r) => r.ok || alert(`로그인 실패\n${r.output}`));
  }
  if (mcp) openMcp(mcp);
  if (up) {
    const names = S.accounts.map((a) => a.name);
    const i = +up;
    [names[i - 1], names[i]] = [names[i], names[i - 1]];
    hub.call("setOrder", names);
  }
};
$("addAcc").onclick = () => {
  $("addErr").hidden = true;
  $("addForm").reset();
  $("addDlg").showModal();
  $("addName").focus();
};
$("addForm").onsubmit = async (e) => {
  e.preventDefault();
  const r = await hub.call("addAccount", $("addName").value, $("addDir").value);
  if (r.error) {
    $("addErr").textContent = r.error;
    $("addErr").hidden = false;
    return;
  }
  $("addDlg").close();
  // 추가한 계정은 바로 로그인까지 이어 준다. 목록에 나타난 뒤 그 계정의 로그인 버튼을 누른 것과 같다.
  hub.call("loginAccount", $("addName").value.trim()).then((l) => l.ok || alert(`로그인 실패\n${l.output}`));
};
$("addCancel").onclick = () => $("addDlg").close();

const MCP_STATUS = { connected: "연결됨", "needs-auth": "로그인 필요", failed: "실패", pending: "연결 중", disabled: "꺼짐" };

async function openMcp(account) {
  $("mcpTitle").textContent = `${account} 의 MCP`;
  $("mcpOut").hidden = true;
  $("mcpList").innerHTML = "<p class='hint'>연결 상태 확인 중… (최대 30초)</p>";
  $("mcp").dataset.account = account;
  if (!$("mcp").open) $("mcp").showModal();
  const list = await hub.call("mcpStatus", account);
  $("mcpList").innerHTML =
    list
      .map(
        (s) => `<div class="srv"><span class="n" title="${esc(s.error ?? s.name)}">${esc(s.name)}</span>
        <span class="s ${s.status === "connected" ? "" : "bad"}">${MCP_STATUS[s.status] ?? esc(s.status)}</span>
        ${s.status === "needs-auth" || s.status === "failed" ? `<button data-login="${esc(s.name)}">로그인</button>` : ""}</div>`,
      )
      .join("") || "<p class='hint'>MCP 서버가 없습니다.</p>";
}

$("mcpList").onclick = async (e) => {
  const server = e.target.dataset.login;
  if (!server) return;
  const account = $("mcp").dataset.account;
  e.target.disabled = true;
  e.target.textContent = "브라우저에서 승인하세요…";
  const r = await hub.call("mcpLogin", account, server);
  $("mcpOut").hidden = false;
  $("mcpOut").textContent = `${r.ok ? "로그인 완료" : "로그인 실패"}: ${server}\n${r.output}`;
  openMcp(account);
};

const saveOptions =() => hub.call("setOptions", S.cur, { model: $("model").value, effort: $("effort").value });
$("model").onchange = saveOptions;
$("effort").onchange = saveOptions;

$("msgs").onclick = (e) => {
  const b = e.target.closest("[data-ask]");
  if (!b) return;
  hub.call("answer", b.dataset.ask, { allow: !!b.dataset.allow, always: !!b.dataset.always });
  S.asks.delete(b.dataset.ask);
  renderMsgs();
  renderList();
};

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("input").value.trim();
  if (!text || !S.cur) return;
  hub.call("send", S.cur, text);
  $("input").value = "";
  $("input").style.height = "";
};
$("input").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
};
$("input").oninput = (e) => {
  e.target.style.height = "";
  e.target.style.height = `${e.target.scrollHeight}px`;
};
$("stop").onclick = () => hub.call("stop", S.cur);
$("del").onclick = () => {
  const c = S.chats.get(S.cur);
  if (c && confirm(`"${c.name}" 채팅을 목록에서 지울까요? (대화 기록 파일은 계정 폴더에 남습니다)`)) hub.call("remove", c.id);
};

init();
