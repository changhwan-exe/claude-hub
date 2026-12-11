const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 답변 속 raw HTML 은 글자로 보여 준다(스크립트·이벤트 속성 차단).
marked.use({ renderer: { html: ({ text }) => esc(text) } });

// unread: 답이 왔는데 아직 안 본 채팅. usage: 계정 이름 → 플랜 사용량. picks: 질문 id → 질문 번호 → 고른 것.
const S = { chats: new Map(), busy: new Set(), asks: new Map(), accounts: [], cur: null, unread: new Set(), usage: new Map(), usageLoading: false, picks: {} };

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
  loadUsage();
  setInterval(loadUsage, 10 * 60_000);
}

async function loadUsage() {
  if (S.usageLoading) return;
  S.usageLoading = true;
  renderAccounts();
  try {
    S.usage = new Map((await hub.call("usage")).map((u) => [u.name, u]));
  } finally {
    S.usageLoading = false;
    renderAccounts();
  }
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
  // 끝났는데 그 채팅을 보고 있지 않으면 안 읽음. 한도로 곧바로 이어 시작하면(busy 다시 true) 취소.
  !busy && (id !== S.cur || !document.hasFocus()) ? S.unread.add(id) : S.unread.delete(id);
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
      const unread = S.unread.has(c.id);
      return `<div class="chat ${c.id === S.cur ? "on" : ""} ${unread ? "unread" : ""}" data-id="${c.id}" tabindex="0" role="button"${unread ? ' aria-label="안 읽은 답변 있음"' : ""}>
        <span class="name">${waiting ? "⚠ " : ""}${unread ? '<span class="new" aria-hidden="true">●</span> ' : ""}${esc(c.name)}</span>${S.busy.has(c.id) ? '<span class="dot" title="작업 중"></span>' : "<span></span>"}
        <span class="cwd" title="${esc(c.cwd)}">${esc(c.cwd)}</span></div>`;
    })
    .join("");
}

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
// 초기화 시각을 "오늘 14:45" / "내일 09:00" / "12/18 09:00" 로.
function when(ms) {
  const day = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  const d = new Date(ms);
  return `${day === 0 ? "오늘" : day === 1 ? "내일" : `${d.getMonth() + 1}/${d.getDate()}`} ${clock(ms)}`;
}

// 계정 카드 안의 사용량: 한도 창(5시간·7일…)마다 사용 %, 막대, 초기화 시각. 창이 둘이면 나란히.
function usageHtml(name) {
  const u = S.usage.get(name);
  if (!u) return `<p class="uhint">${S.usageLoading ? "사용량 확인 중…" : ""}</p>`;
  if (u.error) return `<p class="uhint" title="${esc(u.error)}">사용량을 가져오지 못했어요</p>`;
  if (!u.windows.length) return `<p class="uhint">플랜 한도 정보가 없어요 (API 키 계정 등)</p>`;
  return `<div class="uws">${u.windows
    .map((w) => {
      const pct = Math.round(w.pct);
      return `<div class="uw"><div class="uh"><span>${esc(w.label)}</span><b class="${pct >= 80 ? "hot" : ""}">${pct}%</b></div>
        <span class="bar" role="meter" aria-label="${esc(w.label)} 사용량" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i class="${pct >= 80 ? "hot" : ""}" style="width:${Math.min(pct, 100)}%"></i></span>
        ${w.resetsAt ? `<div class="rs">${when(w.resetsAt)} 초기화</div>` : ""}</div>`;
    })
    .join("")}</div>`;
}

// 사이드바의 메인 계정 한 줄: ID, 플랜(한도에 걸렸으면 표시). 사용량은 펼쳤을 때만 보인다.
function renderMainAccount() {
  const m = S.accounts[0];
  if (!m) return ($("accMain").textContent = "계정 없음");
  $("accMain").innerHTML = `<span class="lab">메인</span><span class="id">${esc(m.id)}</span>${m.plan ? `<span class="plan">${esc(m.plan)}</span>` : ""}${m.limitedUntil ? '<span class="lim">한도</span>' : ""}<span class="caret" aria-hidden="true">▴</span>`;
}

const togglePop = (open) => {
  $("accPop").hidden = !open;
  $("accMain").setAttribute("aria-expanded", String(open));
};
$("accMain").onclick = () => togglePop($("accPop").hidden);
document.addEventListener("click", (e) => $("accounts").contains(e.target) || togglePop(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("accPop").hidden) (togglePop(false), $("accMain").focus());
});

$("theme").value = localStorage.getItem("theme") || "claude";
$("theme").onchange = (e) => {
  document.documentElement.dataset.theme = e.target.value;
  localStorage.setItem("theme", e.target.value);
};

function renderAccounts() {
  renderMainAccount();
  $("refreshUse").disabled = S.usageLoading;
  $("accList").innerHTML = S.accounts
    .map((a, i) => {
      const st = a.limitedUntil ? `<span class="stt limited">한도에 걸림 · ${clock(a.limitedUntil)} 에 풀림</span>` : '<span class="stt">사용 가능</span>';
      const login = a.loggedIn ? "" : `<button data-login="${esc(a.name)}">로그인</button>`;
      const toMain = i === 0 ? "" : `<button data-main="${esc(a.name)}" title="이 계정을 먼저 쓰도록 메인으로 지정">메인으로</button>`;
      return `<div class="acard ${i === 0 ? "ismain" : ""}">
        <div class="ah">${i === 0 ? '<span class="lab">메인</span>' : ""}<span class="id" title="${esc(a.id)}">${esc(a.id)}</span>${a.plan ? `<span class="plan">${esc(a.plan)}</span>` : ""}</div>
        <div class="as">${st}<span class="acts">${login}${toMain}</span></div>
        ${usageHtml(a.name)}</div>`;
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
    .map((a) => (a.toolName === "AskUserQuestion" ? questionHtml(a) : toolAskHtml(a)));
  box.innerHTML = msgs.join("") + asks.join("");
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// 질문마다 고른 것(S.picks) → {질문: 답}. 하나라도 비었으면 null.
function qAnswers(a) {
  const out = {};
  for (const [qi, q] of a.input.questions.entries()) {
    const p = S.picks[a.id]?.[qi];
    const parts = [...(p?.sel ?? []), ...(p?.otherOn && p.other.trim() ? [p.other.trim()] : [])];
    if (!parts.length) return null;
    out[q.question] = parts.join(", ");
  }
  return out;
}

// Claude 가 묻는 선택형 질문 카드: 보기 + 직접 입력(기타).
function questionHtml(a) {
  const qs = a.input.questions
    .map((q, qi) => {
      const p = S.picks[a.id]?.[qi];
      const type = q.multiSelect ? "checkbox" : "radio";
      const name = `q${a.id}-${qi}`;
      const opts = q.options
        .map(
          (o) => `<label class="opt"><input type="${type}" name="${name}" data-opt value="${esc(o.label)}" ${p?.sel.includes(o.label) ? "checked" : ""}>
            <span><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ""}</span></label>`,
        )
        .join("");
      return `<fieldset data-qid="${a.id}" data-qi="${qi}"><legend><span class="chip">${esc(q.header)}</span> ${esc(q.question)}</legend>${opts}
        <label class="opt other"><input type="${type}" name="${name}" data-otheron ${p?.otherOn ? "checked" : ""}>
          <b>기타</b><input type="text" data-other aria-label="직접 입력" placeholder="직접 입력" value="${esc(p?.other ?? "")}"></label></fieldset>`;
    })
    .join("");
  const ready = !!qAnswers(a);
  return `<div class="ask q" role="group" aria-label="질문">${qs}
    <div class="row"><button data-qsubmit="${a.id}" ${ready ? "" : "disabled"}>답변 보내기</button><button data-qskip="${a.id}">건너뛰기</button><span class="hint" data-qhint ${ready ? "hidden" : ""}>모든 질문에 답하면 보낼 수 있어요</span></div></div>`;
}

function toolAskHtml(a) {
  return `<div class="ask" role="group" aria-label="도구 승인"><b>${esc(a.toolName)}</b> 실행을 허용할까요?
        <pre>${esc(JSON.stringify(a.input, null, 2))}</pre>
        <div class="row"><button data-ask="${a.id}" data-allow="1">허용</button><button data-ask="${a.id}" data-allow="1" data-always="1">항상 허용</button><button data-ask="${a.id}">거부</button></div></div>`;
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

// 창으로 돌아오면 보고 있던 채팅은 읽은 것으로.
window.onfocus = () => S.unread.delete(S.cur) && renderList();

function select(id) {
  S.cur = id;
  S.unread.delete(id);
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

$("refreshUse").onclick = loadUsage;
$("accList").onclick = (e) => {
  const { main, login } = e.target.dataset;
  if (login) {
    e.target.disabled = true;
    e.target.textContent = "브라우저에서 승인하세요…";
    hub.call("loginAccount", login).then((r) => r.ok || alert(`로그인 실패\n${r.output}`));
  }
  if (main) hub.call("setOrder", [main, ...S.accounts.map((a) => a.name).filter((n) => n !== main)]);
};
$("addAcc").onclick = () => {
  togglePop(false);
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

const needsLogin = (st) => st === "needs-auth" || st === "failed";

// 설정 > MCP: 서버(행) × 계정(열) 연결 상태 표. 상태는 계정마다 병렬로 조회해 오는 대로 채운다.
async function loadMcp() {
  const mine = (S.mcp = { cells: new Map(), loading: true, busy: S.mcp?.busy ?? false });
  renderMcp();
  await Promise.all(
    S.accounts.map(async (a) => {
      mine.cells.set(a.name, await hub.call("mcpStatus", a.name).then((l) => new Map(l.map((s) => [s.name, s.status])), () => null));
      if (S.mcp === mine) renderMcp();
    }),
  );
  mine.loading = false;
  if (S.mcp === mine) renderMcp();
}

function renderMcp() {
  const { cells, loading, busy } = S.mcp;
  const servers = [...new Set([...cells.values()].flatMap((m) => [...(m?.keys() ?? [])]))].sort();
  const todo = servers.filter((s) => S.accounts.some((a) => needsLogin(cells.get(a.name)?.get(s))));
  $("mcpAll").disabled = busy || !todo.length;
  const head = `<tr><th scope="col">서버</th>${S.accounts.map((a) => `<th scope="col" title="${esc(a.id)}">${esc(a.id)}</th>`).join("")}<th></th></tr>`;
  const rows = servers.map((s) => {
    const tds = S.accounts.map((a) => {
      const m = cells.get(a.name);
      if (m === undefined) return '<td class="hint">확인 중…</td>';
      if (m === null) return '<td class="bad">조회 실패</td>';
      const st = m.get(s);
      return st === undefined ? '<td class="hint">—</td>' : `<td class="${st === "connected" ? "ok" : "bad"}">${MCP_STATUS[st] ?? esc(st)}</td>`;
    });
    return `<tr><th scope="row">${esc(s)}</th>${tds.join("")}<td>${todo.includes(s) ? `<button data-connect="${esc(s)}" ${busy ? "disabled" : ""}>연결</button>` : ""}</td></tr>`;
  });
  $("mcpTable").innerHTML = servers.length || !loading ? `<table>${head}${rows.join("")}</table>` : '<p class="hint">연결 상태 확인 중… (최대 30초)</p>';
}

// server("*" = 전부)가 로그인 필요한 계정마다 차례로 로그인한다. 브라우저 승인이 계정 수만큼 뜬다. 실패하면 거기서 멈춘다.
async function connect(server) {
  const jobs = S.accounts.flatMap((a) => [...(S.mcp.cells.get(a.name) ?? [])].filter(([s, st]) => (server === "*" || s === server) && needsLogin(st)).map(([s]) => [a, s]));
  S.mcp.busy = true;
  renderMcp();
  const out = $("mcpOut");
  out.hidden = false;
  out.textContent = "";
  for (const [a, s] of jobs) {
    out.textContent += `${a.id} · ${s}: 브라우저에서 승인하세요…\n`;
    const r = await hub.call("mcpLogin", a.name, s);
    out.textContent += `${r.ok ? "로그인 완료" : "로그인 실패"}\n${r.ok ? "" : `${r.output}\n`}`;
    if (!r.ok) break;
  }
  S.mcp.busy = false;
  loadMcp();
}

$("openSettings").onclick = () => {
  togglePop(false);
  $("mcpOut").hidden = true;
  $("settings").showModal();
  loadMcp();
};
$("mcpAll").onclick = () => connect("*");
$("mcpTable").onclick = (e) => e.target.dataset.connect && connect(e.target.dataset.connect);

const saveOptions =() => hub.call("setOptions", S.cur, { model: $("model").value, effort: $("effort").value });
$("model").onchange = saveOptions;
$("effort").onchange = saveOptions;

// 선택형 질문 카드: 고른 것을 S.picks 에 담고, 모든 질문에 답이 있어야 보내기가 켜진다.
const qpick = (e) => {
  const fs = e.target.closest("fieldset[data-qid]");
  if (!fs) return;
  const other = fs.querySelector("[data-other]");
  if (e.target === other && other.value) fs.querySelector("[data-otheron]").checked = true; // 라디오면 보기 선택이 풀린다
  const id = fs.dataset.qid;
  (S.picks[id] ??= {})[fs.dataset.qi] = {
    sel: [...fs.querySelectorAll("[data-opt]:checked")].map((i) => i.value),
    otherOn: fs.querySelector("[data-otheron]").checked,
    other: other.value,
  };
  const ready = !!qAnswers(S.asks.get(id));
  fs.closest(".ask").querySelector("[data-qsubmit]").disabled = !ready;
  fs.closest(".ask").querySelector("[data-qhint]").hidden = ready;
};
$("msgs").onchange = qpick;
$("msgs").oninput = qpick;

$("msgs").onclick = (e) => {
  const { qsubmit, qskip } = e.target.dataset;
  if (qsubmit || qskip) {
    const id = qsubmit || qskip;
    const answers = qsubmit && qAnswers(S.asks.get(id));
    if (qsubmit && !answers) return;
    hub.call("answer", id, answers ? { answers } : {}); // {} → 건너뜀(거부)
    S.asks.delete(id);
    delete S.picks[id];
    renderMsgs();
    renderList();
    return;
  }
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
