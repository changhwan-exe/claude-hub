// 화면 스크립트. 전역 hub(preload)와 marked 는 globals.d.ts 에 선언돼 있다. `npm run build` 가 app.js 로 컴파일한다.
type Chat = import("./types.ts").Chat;
type Ask = import("./types.ts").Ask;
type AccountStatus = import("./types.ts").AccountStatus;
type Usage = import("./types.ts").Usage;
type Message = import("./types.ts").Message;
type ToolInfo = import("./types.ts").ToolInfo;
type SlashInfo = import("./types.ts").SlashInfo;
type PermissionMode = import("@anthropic-ai/claude-agent-sdk").PermissionMode;

// id 가 아는 요소면 그 요소 타입을, 모르면 HTMLElement 를 돌려준다. index.html 의 id 와 같이 고칠 것.
interface Els {
  new: HTMLButtonElement;
  newHere: HTMLButtonElement;
  del: HTMLButtonElement;
  refreshUse: HTMLButtonElement;
  addAcc: HTMLButtonElement;
  addCancel: HTMLButtonElement;
  openSettings: HTMLButtonElement;
  accMain: HTMLButtonElement;
  mcpAll: HTMLButtonElement;
  stop: HTMLButtonElement;
  title: HTMLInputElement;
  search: HTMLInputElement;
  findq: HTMLInputElement;
  addName: HTMLInputElement;
  addDir: HTMLInputElement;
  input: HTMLTextAreaElement;
  acct: HTMLSelectElement;
  model: HTMLSelectElement;
  effort: HTMLSelectElement;
  perm: HTMLSelectElement;
  theme: HTMLSelectElement;
  composer: HTMLFormElement;
  addForm: HTMLFormElement;
  settings: HTMLDialogElement;
  addDlg: HTMLDialogElement;
  lightbox: HTMLDialogElement;
  zoom: HTMLDialogElement;
  out: HTMLDialogElement;
  zoomFrame: HTMLIFrameElement;
  zoomClose: HTMLButtonElement;
  attachBtn: HTMLButtonElement;
  toBottom: HTMLButtonElement;
  file: HTMLInputElement;
}
const $ = <K extends string>(id: K) => document.getElementById(id) as K extends keyof Els ? Els[K] : HTMLElement;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 답변 속 raw HTML 은 글자로 보여 준다(스크립트·이벤트 속성 차단).
// 코드 블록은 문법 색(hljs, 색은 테마 변수)과 복사 버튼을 붙인다.
marked.use({
  breaks: true, // 한 줄 바꿈도 줄바꿈으로(/usage 같은 명령 출력이 한 덩어리로 뭉개지지 않게)
  renderer: {
    html: ({ text }) => esc(text),
    code: ({ text, lang }) => {
      const l = (lang ?? "").split(/\s/)[0];
      const body = l && hljs.getLanguage(l) ? hljs.highlight(text, { language: l, ignoreIllegals: true }).value : esc(text);
      return `<div class="code"><div class="ch"><span>${esc(l || "code")}</span><button type="button" class="copy" data-copy aria-label="코드 복사">복사</button></div><pre><code class="hljs">${body}</code></pre></div>`;
    },
  },
});

// 입력창에 붙여 둔 이미지(보내기 전). data 는 base64, url 은 미리보기용 data URL.
interface Attach {
  mediaType: string;
  data: string;
  url: string;
}
// 선택형 질문(AskUserQuestion 의 입력)과, 질문마다 고른 것.
interface Question {
  question: string;
  header: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}
interface Picked {
  sel: string[];
  otherOn: boolean;
  other: string;
}
// MCP 표: 계정 이름 → (서버 이름 → 상태). 조회 중이면 칸이 없고, 실패하면 null.
interface McpState {
  cells: Map<string, Map<string, string> | null>;
  loading: boolean;
  busy: boolean;
}

// unread: 답이 왔는데 아직 안 본 채팅. usage: 계정 이름 → 플랜 사용량. picks: 질문 id → 질문 번호 → 고른 것.
const S: {
  chats: Map<string, Chat>;
  busy: Set<string>;
  asks: Map<string, Ask>;
  accounts: AccountStatus[];
  cur: string | null;
  unread: Set<string>;
  usage: Map<string, Usage>;
  usageLoading: boolean;
  picks: Record<string, Record<string, Picked>>;
  qstep: Record<string, number>; // 질문 id → 지금 보이는 질문 번호
  collapsed: Set<string>;
  attach: Attach[];
  cmds: Map<string, SlashInfo[]>; // 채팅 id → "/" 명령 목록
  drafts: Record<string, string>; // 채팅 id → 보내지 않은 입력 글(메인이 파일로 보관)
  mcp?: McpState;
} = { drafts: {}, chats: new Map(), busy: new Set(), asks: new Map(), accounts: [], cur: null, unread: new Set(), usage: new Map(), usageLoading: false, picks: {}, qstep: {}, collapsed: new Set<string>(JSON.parse(localStorage.getItem("collapsed") || "[]")), attach: [], cmds: new Map() };

const optionsHtml = (rows: [value: string, label: string][]) => rows.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
const chatTitle = (c: Chat) => c.title || c.name;
const curChat = (): Chat | undefined => (S.cur ? S.chats.get(S.cur) : undefined);
const questionsOf = (a: Ask) => a.input.questions as Question[];

async function init() {
  const st = await hub.call("state");
  st.chats.forEach((c) => S.chats.set(c.id, c));
  st.busy.forEach((id) => (S.busy.add(id), busySince.set(id, Date.now())));
  st.asks.forEach((a) => S.asks.set(a.id, a));
  st.lives.forEach((l) => live.set(l.id, l)); // Ctrl+R 로 화면만 다시 읽어도 대기 메시지·백그라운드 작업이 남아 있게
  S.accounts = st.accounts;
  S.drafts = st.drafts;
  $("model").innerHTML = optionsHtml(st.models.map((m) => [m.id, m.label]));
  $("perm").innerHTML = optionsHtml(PERMS);
  $("effort").innerHTML = optionsHtml(st.efforts.map((e) => [e, `노력: ${e || "기본"}`]));
  renderList();
  renderAccounts();
  loadUsage();
}

async function loadUsage() {
  if (S.usageLoading) return;
  S.usageLoading = true;
  renderAccounts();
  try {
    // 스켈레톤을 깔아 둔 채 모든 계정이 끝나길 기다렸다가 한 번에 그린다(하나씩 채우면 화면이 계속 바뀐다). 이전 값이 있으면 그동안 그대로 둔다.
    const all = await Promise.all(S.accounts.map(async (a) => (await hub.call("usage", a.name))[0]));
    for (const u of all) if (u) S.usage.set(u.name, u);
  } finally {
    S.usageLoading = false;
    renderAccounts();
  }
}

hub.on("chat", (c) => {
  S.chats.set(c.id, c);
  renderList();
  if (c.id === S.cur) renderMsgs(), renderMeta(), ($("perm").value = permOf(c)), renderLive(); // 권한을 먼저 맞춰야 상태줄이 그 값을 보인다
});
hub.on("removed", (id) => {
  S.chats.delete(id);
  S.unread.delete(id);
  delete S.drafts[id];
  if (S.cur === id) select(null);
  renderList();
});
const busySince = new Map<string, number>(); // 채팅 id → 작업을 시작한 시각(경과 시간 표시용)
hub.on("busy", ({ id, busy }) => {
  busy ? S.busy.add(id) : S.busy.delete(id);
  busy ? busySince.has(id) || busySince.set(id, Date.now()) : (busySince.delete(id), stopping.delete(id));
  if (busy) suggestions.delete(id); // 새 차례가 시작되면 지난 제안은 낡았다
  // 끝났는데 그 채팅을 보고 있지 않으면 안 읽음. 한도로 곧바로 이어 시작하면(busy 다시 true) 취소.
  !busy && (id !== S.cur || !document.hasFocus()) ? S.unread.add(id) : S.unread.delete(id);
  renderList();
  if (id === S.cur) renderComposer(), renderMsgs();
});
hub.on("output", ({ title, text }) => {
  $("outTitle").textContent = title;
  $("outText").textContent = text;
  if (!$("out").open) $("out").showModal();
});
$("outClose").onclick = () => $("out").close();
hub.on("accounts", (a) => {
  S.accounts = a;
  renderAccounts();
});
hub.on("ask", (a) => {
  S.asks.set(a.id, a);
  if (a.chatId === S.cur) renderMsgs();
  renderList();
});

const folderName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
const isWaiting = (c: Chat) => [...S.asks.values()].some((a) => a.chatId === c.id);

// 목록 한 줄에 보일 마지막 대화(내가 한 말이면 "나: ").
function lastLine(c: Chat) {
  for (let i = c.messages.length - 1; i >= 0; i--) {
    const m = c.messages[i];
    if (m.role === "user" || m.role === "assistant") return `${m.role === "user" ? "나: " : ""}${m.text.replace(/\s+/g, " ").slice(0, 60)}`;
  }
  return "새 채팅";
}

// 목록의 상태 표시. 모양만으로는 뜻을 알기 어려워 마우스를 올리면 글로 보이고, 화면 읽기 프로그램도 읽는다.
const WAIT_MARK = '<span class="wait" title="답을 기다리는 질문·승인이 있어요">⚠</span>';
const NEW_MARK = '<span class="new" title="안 읽은 답변이 있어요">●</span>';
const BUSY_MARK = '<span class="dot" title="작업 중"></span>';

// 마지막 활동 시각: 오늘이면 "14:05", 아니면 "12/3". 시각이 기록되기 전 메시지뿐이면 비운다.
// 정렬용 최근 활동 시각. 메시지 없는 새 채팅은 맨 위, 시각 기록 전 메시지뿐이면 맨 아래.
const activity = (c: Chat) => (c.messages.length ? (c.messages.findLast((m) => m.at)?.at ?? 0) : Infinity);

function lastAt(c: Chat) {
  const at = c.messages.findLast((m) => m.at)?.at;
  if (!at) return "";
  const d = new Date(at);
  const today = d.toDateString() === new Date().toDateString();
  return `<time title="${d.toLocaleString()}">${today ? clock(at) : `${d.getMonth() + 1}/${d.getDate()}`}</time>`;
}

function chatRow(c: Chat) {
  const unread = S.unread.has(c.id);
  const states = [isWaiting(c) && "질문 대기", unread && "안 읽은 답변", S.busy.has(c.id) && "작업 중"].filter(Boolean).join(", ");
  return `<div class="chat ${c.id === S.cur ? "on" : ""} ${unread ? "unread" : ""}" data-id="${c.id}" tabindex="0" role="button" aria-label="${esc(chatTitle(c))}${states ? ` (${states})` : ""}">
    <span class="name" title="${esc(chatTitle(c))}">${isWaiting(c) ? `${WAIT_MARK} ` : ""}${unread ? `${NEW_MARK} ` : ""}${esc(chatTitle(c))}</span>${S.busy.has(c.id) ? BUSY_MARK : "<span></span>"}
    <span class="sub"><span class="lt">${esc(lastLine(c))}</span>${lastAt(c)}</span></div>`;
}

// 채팅을 폴더(cwd) 단위로 묶어 보여 준다. 묶음은 접을 수 있고, 접힌 묶음 머리에 안 읽음·질문·작업 중 표시가 올라온다.
// 검색어가 제목·폴더·내가 한 말·답변 중 하나에 들어 있는 채팅(대소문자 무시).
function matches(c: Chat, q: string) {
  const has = (t: string) => t.toLowerCase().includes(q);
  return has(chatTitle(c)) || has(c.cwd) || c.messages.some((m) => (m.role === "user" || m.role === "assistant") && has(m.text));
}

const ARCHIVE = "\u0001archive"; // 경로에 못 쓰는 문자(NUL 은 HTML 속성에서 바뀌어 피함)
function renderList() {
  document.title = S.unread.size ? `(${S.unread.size}) Claude Hub` : "Claude Hub"; // 작업 표시줄에서도 안 읽은 채팅 수가 보이게
  const q = $("search").value.trim().toLowerCase();
  const groups = new Map<string, Chat[]>();
  const archived: Chat[] = [];
  const byRecent = [...S.chats.values()].sort((a, b) => activity(b) - activity(a)); // 묶음 순서도 가장 최근 채팅을 따른다
  for (const c of byRecent) if (!q || matches(c, q)) c.archived ? archived.push(c) : groups.set(c.cwd, [...(groups.get(c.cwd) ?? []), c]);
  if (q && !groups.size && !archived.length) return void ($("list").innerHTML = `<p class="none">찾는 채팅이 없어요: ${esc(q)}</p>`);
  const open = !!q || S.collapsed.has(ARCHIVE); // 보관함만 반대로: 키가 있으면 펼침(기본 접힘)
  $("list").innerHTML = [...groups]
    .map(([cwd, cs]) => {
      const closed = !q && S.collapsed.has(cwd); // 검색 중에는 접은 묶음도 펼쳐 보여 준다
      const flags = closed
        ? `${cs.some(isWaiting) ? WAIT_MARK : ""}${cs.some((c) => S.unread.has(c.id)) ? NEW_MARK : ""}${cs.some((c) => S.busy.has(c.id)) ? BUSY_MARK : ""}`
        : "";
      return `<div class="grp"><div class="gh">
        <button class="gt" data-fold="${esc(cwd)}" aria-expanded="${!closed}" title="${esc(cwd)}"><span class="caret" aria-hidden="true">▾</span><span class="fn">${esc(folderName(cwd))}</span>${flags}</button>
        <span class="gc" title="채팅 ${cs.length}개">${cs.length}</span>
        <button class="gplus" data-newin="${esc(cwd)}" aria-label="${esc(folderName(cwd))} 폴더에 새 채팅" title="이 폴더에 새 채팅">+</button></div>${closed ? "" : cs.map(chatRow).join("")}</div>`;
    })
    .join("") +
    (archived.length
      ? `<div class="grp"><div class="gh">
        <button class="gt" data-fold="${ARCHIVE}" aria-expanded="${open}"><span class="caret" aria-hidden="true">▾</span><span class="fn">보관함</span></button>
        <span class="gc" title="채팅 ${archived.length}개">${archived.length}</span></div>${open ? archived.map(chatRow).join("") : ""}</div>`
      : "");
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
// 초기화 시각을 "오늘 14:45" / "내일 09:00" / "12/18 09:00" 로.
// 한도는 풀리는 시각이 지나도 계정 목록이 다시 오지 않으니 지금 시각으로 다시 본다.
const limited = (a: { limitedUntil: number | null }) => (a.limitedUntil ?? 0) > Date.now();
function when(ms: number) {
  const day = Math.round((new Date(ms).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  const d = new Date(ms);
  return `${day === 0 ? "오늘" : day === 1 ? "내일" : `${d.getMonth() + 1}/${d.getDate()}`} ${clock(ms)}`;
}

// 초기화까지 남은 시간. 길면 큰 단위 두 개만: "2일 3시간" / "3시간 12분" / "12분 30초".
function left(ms: number) {
  const s = Math.floor((ms - Date.now()) / 1000);
  if (s <= 0) return "곧 초기화";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m}분` : `${m}분 ${s % 60}초`} 남음`;
}

// 창이 시작된 뒤 지난 시간: 5시간짜리는 "5시간 중 41분", 하루보다 긴 창은 "7일 중 6일째".
function windowAge(ms: number, span = 0) {
  const total = span ? (span >= 86400000 ? `${Math.round(span / 86400000)}일` : `${Math.round(span / 3600000)}시간`) + " 중 " : "";
  if (span >= 86400000 || (!span && ms >= 86400000)) return `${total}${Math.floor(ms / 86400000) + 1}일째`;
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return `${total}${h ? `${h}시간 ` : ""}${m}분`;
}

// 계정 카드 안의 사용량: 한도 창(5시간·7일…)마다 사용 %, 막대, 초기화 시각. 창이 둘이면 위아래로 쌓는다.
function usageHtml(name: string) {
  const u = S.usage.get(name);
  // 아직 값이 없으면 같은 모양의 뼈대(스켈레톤)를 깔아 두고, 값이 오면 그 자리에 채운다. 레이아웃이 안 튄다.
  if (!u) return `<div class="uws" aria-busy="true" aria-label="사용량 불러오는 중">${'<div class="uw sk"><div class="uh"><span></span><b></b></div><span class="bar"></span><div class="pace"></div></div>'.repeat(2)}</div>`;
  if ("error" in u) return `<p class="uhint" title="${esc(u.error)}">사용량을 가져오지 못했어요</p>`;
  if (!u.windows.length) return `<p class="uhint">플랜 한도 정보가 없어요 (API 키 계정 등)</p>`;
  return `<div class="uws">${u.windows
    .map((w) => {
      const pct = Math.round(w.pct);
      const tick = w.resetsAt ? Math.min(Math.max((Date.now() - (w.resetsAt - w.spanMs)) / w.spanMs, 0), 1) : null; // 지금이 창의 몇 % 지점인가
      const pace = tick === null ? "" : `<i class="tick" style="left:${tick * 100}%" title="${esc(windowAge(tick * w.spanMs))}"></i>`;
      return `<div class="uw"><div class="uh"><span>${esc(w.label)}${w.resetsAt ? `<span class="rs">${when(w.resetsAt)} 초기화 · <span data-reset="${w.resetsAt}">${left(w.resetsAt)}</span></span>` : ""}</span><b class="${pct >= 80 ? "hot" : ""}">${pct}%</b></div>
        <span class="bar" role="meter" aria-label="${esc(w.label)} 사용량" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i class="fill ${pct >= 80 ? "hot" : ""}" style="width:${Math.min(pct, 100)}%"></i>${pace}</span>${tick === null ? "" : `<div class="pace">현재: ${esc(windowAge(tick * w.spanMs, w.spanMs))}</div>`}</div>`;
    })
    .join("")}</div>`;
}

// 사이드바의 메인 계정 한 줄: ID, 플랜(한도에 걸렸으면 표시). 사용량은 펼쳤을 때만 보인다.
function renderMainAccount() {
  const m = S.accounts[0];
  if (!m) return ($("accMain").textContent = "계정 없음");
  $("accMain").innerHTML = `<span class="lab">메인</span><span class="id">${esc(m.id)}</span>${m.plan ? `<span class="plan">${esc(m.plan)}</span>` : ""}${limited(m) ? '<span class="lim">한도</span>' : ""}<span class="caret" aria-hidden="true">▴</span>`;
}

// 팝업이 열려 있는 동안만: 30초마다 사용량 새로고침, 1초마다 남은 시간 글자 갱신.
let popTimers: number[] = [];
const togglePop = (open: boolean) => {
  if (open === !$("accPop").hidden) return;
  popTimers.forEach(clearInterval);
  popTimers = [];
  if (open) {
    loadUsage();
    popTimers = [
      window.setInterval(loadUsage, 30_000),
      window.setInterval(() => document.querySelectorAll<HTMLElement>("[data-reset]").forEach((e) => (e.textContent = left(Number(e.dataset.reset)))), 1000),
    ];
  }
  $("accPop").hidden = !open;
  $("accMain").setAttribute("aria-expanded", String(open));
};
$("accMain").onclick = () => togglePop($("accPop").hidden === true);
// e.target 이 아니라 클릭 시점의 경로로 판단한다: 열면서 계정 단추를 다시 그리면 눌린 글자 요소가 DOM 에서 떨어져 나가 "밖을 눌렀다"로 읽혀 바로 닫혔다.
document.addEventListener("click", (e) => e.composedPath().includes($("accounts")) || togglePop(false));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("accPop").hidden) return void (togglePop(false), $("accMain").focus());
  // Esc 로 중단: 열린 대화상자·질문 카드, 다른 입력칸(제목·찾기·검색)이 먼저다. 슬래시 메뉴는 입력창이 stopPropagation 한다.
  const a = document.activeElement;
  const otherField = a instanceof HTMLElement && a !== $("input") && a.matches("input, textarea, select");
  const asking = [...S.asks.values()].some((x) => x.chatId === S.cur);
  if (!e.isComposing && S.cur && S.busy.has(S.cur) && !stopping.has(S.cur) && !otherField && !asking && !document.querySelector("dialog[open]")) stopCurrent();
});

$("theme").value = localStorage.getItem("theme") || "claude";
$("theme").onchange = () => {
  document.documentElement.dataset.theme = $("theme").value;
  localStorage.setItem("theme", $("theme").value);
};

function renderAccounts() {
  renderMainAccount();
  renderMeta(); // 머리글의 계정 선택지도 같이 갱신
  $("refreshUse").disabled = S.usageLoading;
  $("accList").innerHTML = S.accounts
    .map((a, i) => {
      const st = limited(a) ? `<span class="stt limited">한도에 걸림 · ${when(a.limitedUntil!)} 에 풀림</span>` : '<span class="stt">사용 가능</span>';
      const login = a.loggedIn ? "" : `<button data-login="${esc(a.name)}">로그인</button>`;
      const toMain = i === 0 ? "" : `<button data-main="${esc(a.name)}" title="이 계정을 먼저 쓰도록 메인으로 지정">메인으로</button>`;
      return `<div class="acard ${i === 0 ? "ismain" : ""}">
        <div class="ah">${i === 0 ? '<span class="lab">메인</span>' : ""}<span class="id" title="${esc(a.id)}">${esc(a.id)}</span>${a.plan ? `<span class="plan">${esc(a.plan)}</span>` : ""}</div>
        <div class="as">${st}<span class="acts">${login}${toMain}</span></div>
        ${usageHtml(a.name)}</div>`;
    })
    .join("");
}

// ---- 채팅 한 줄(메시지)을 html 한 덩어리로. 덩어리마다 요소 하나라서 바뀐 것만 갈아 끼울 수 있다 ----
const str = (v: unknown) => (typeof v === "string" ? v : "");

const imgsHtml = (ids: string[] | undefined, alt: string) => (ids?.length ? `<div class="imgs">${ids.map((id) => `<img data-img="${esc(id)}" alt="${alt}" tabindex="0">`).join("")}</div>` : "");

// 화면 갱신은 메시지가 하나 늘 때마다 채팅 전체를 다시 그린다. 답변 글은 한 번 기록되면 안 바뀌므로 마크다운·문법 색 결과를 글 기준으로 재사용한다.
const mdCache = new Map<string, string>();
function md(text: string) {
  let html = mdCache.get(text);
  if (html === undefined) {
    if (mdCache.size > 3000) mdCache.clear(); // shortcut: 넘치면 통째로 비운다. 아주 긴 채팅을 여럿 오가며 느려지면 LRU 로
    mdCache.set(text, (html = marked.parse(text)));
  }
  return html;
}

function msgHtml(m: Message, i: number): string {
  const imgs = imgsHtml(m.images, "첨부 이미지");
  switch (m.role) {
    case "user":
      return `<div class="m user"${m.at ? ` title="${when(m.at)}"` : ""}>${m.from ? `<span class="from">${esc(m.from)} 채팅이 보냄</span>` : ""}${imgs}<div class="b">${esc(m.text)}</div></div>`;
    case "assistant":
      return `<div class="m assistant">${md(m.text)}<button type="button" class="copymsg" data-copymsg="${i}" aria-label="답변 복사 (마크다운)">복사</button></div>`;
    case "tool":
      return toolHtml(m);
    case "thinking":
      return `<details class="m thinking"><summary>✻ 생각 (${m.text.length}자)</summary><div class="tx">${esc(m.text)}</div></details>`;
    case "notice":
      return `<div class="m notice ${m.level ?? "notice"}">${esc(m.text)}</div>`;
    case "turn":
      return turnHtml(m);
    case "artifact":
      return artifactHtml(m);
    default:
      return `<div class="m ${m.role}" title="${esc(m.text)}">${esc(m.text)}</div>`;
  }
}

// 지운 줄은 빨강 -, 추가한 줄은 초록 +. 앞뒤로 같은 줄은 한 줄씩만 맥락으로 둔다(줄 단위 비교, 라이브러리 없음).
function diffHtml(a: string, b: string) {
  const x = a.split("\n"), y = b.split("\n");
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const row = (c: string, l: string) => `<div class="${c}">${esc(l)}</div>`;
  const del = a === "" ? [] : x.slice(s, x.length - e);
  return `<div class="diff">${x.slice(Math.max(0, s - 1), s).map((l) => row("ctx", l)).join("")}${del.map((l) => row("del", l)).join("")}${y.slice(s, y.length - e).map((l) => row("add", l)).join("")}${x.slice(x.length - e, x.length - e + 1).map((l) => row("ctx", l)).join("")}</div>`;
}

// 도구별로 한 줄 요약(arg)과 펼쳤을 때 본문(body). 모르는 도구는 첫 글자 값 + 입력 JSON.
function toolParts(t: ToolInfo): { arg: string; body: string } {
  const i = t.input;
  switch (t.name) {
    case "Edit":
      return { arg: str(i.file_path), body: diffHtml(str(i.old_string), str(i.new_string)) };
    case "MultiEdit": {
      const edits = Array.isArray(i.edits) ? (i.edits as { old_string?: string; new_string?: string }[]) : [];
      return { arg: str(i.file_path), body: edits.map((e) => diffHtml(str(e.old_string), str(e.new_string))).join("") };
    }
    case "Write": {
      const lines = str(i.content).split("\n");
      return { arg: str(i.file_path), body: `<pre>${esc(lines.slice(0, 40).join("\n"))}${lines.length > 40 ? `\n… (${lines.length - 40}줄 더)` : ""}</pre>` };
    }
    case "Bash":
      return { arg: str(i.command).split("\n")[0], body: `<pre>$ ${esc(str(i.command))}</pre>` };
    case "Read": case "NotebookEdit":
      return { arg: str(i.file_path) || str(i.notebook_path), body: "" };
    case "Glob": case "Grep":
      return { arg: str(i.pattern) + (i.path ? `  in ${str(i.path)}` : ""), body: "" };
    case "WebFetch":
      return { arg: str(i.url), body: "" };
    case "WebSearch":
      return { arg: str(i.query), body: "" };
    default: {
      const first = Object.values(i).find((v) => typeof v === "string") as string | undefined;
      return { arg: (first ?? "").split("\n")[0], body: Object.keys(i).length ? `<pre>${esc(JSON.stringify(i, null, 2))}</pre>` : "" };
    }
  }
}

const toolLabel = (n: string) => (n.startsWith("mcp__") ? n.slice(5).replace("__", " · ") : n);

function toolHtml(m: Message): string {
  const t = m.tool;
  if (!t) return `<div class="m tool" title="${esc(m.text)}">${esc(m.text)}</div>`; // 옛 채팅: 한 줄 로그
  const r = t.result;
  const state = !r ? "run" : r.isError ? "err" : "ok";
  const { arg, body } = toolParts(t);
  // 고친 파일(Edit/Write)은 성공 메시지가 잡음이라 접어 두고, 실패는 항상 보인다.
  const quiet = !r?.isError && ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(t.name);
  const resImgs = imgsHtml(r?.images, "도구가 만든 이미지");
  const res = r && !quiet && (r.text || resImgs) ? `${r.text ? `<pre class="${r.isError ? "bad" : ""}">${esc(r.text)}</pre>` : ""}${resImgs}` : "";
  const label = { run: "실행 중", ok: "성공", err: "실패" }[state];
  return `<details class="m card ${state}" ${r?.isError ? "open" : ""}><summary><span class="st" role="img" aria-label="${label}">⏺</span><span class="tn">${esc(toolLabel(t.name))}</span><span class="arg" title="${esc(arg)}">${arg ? `(${esc(arg)})` : ""}</span></summary><div class="body">${body}${res}</div></details>`;
}

// 묶음 요약의 동사(# 자리에 개수). 모르는 도구는 "이름 #".
const VERBS: Record<string, string> = { Read: "파일 #개 읽음", Bash: "명령 #개 실행", Edit: "파일 #개 수정", MultiEdit: "파일 #개 수정", Write: "파일 #개 수정", NotebookEdit: "파일 #개 수정", Grep: "#번 검색", Glob: "#번 검색", WebSearch: "웹 #번 검색", WebFetch: "웹 페이지 #개 읽음", Agent: "에이전트 #개 실행", Task: "에이전트 #개 실행" };
const toolVerb = (n: string) => VERBS[n] ?? `${toolLabel(n)} #`;

// shortcut: 묶음에 도구가 늘면 통째로 다시 그려 안쪽에서 펼쳐 둔 줄은 접힌다. 거슬리면 patch 를 안쪽까지 재귀로.
function toolGroupHtml(ms: Message[]): string {
  const rs = ms.map((m) => m.tool!.result);
  const state = rs.some((r) => r?.isError) ? "err" : rs.some((r) => !r) ? "run" : "ok";
  const counts = new Map<string, number>();
  for (const m of ms) { const n = toolVerb(m.tool!.name); counts.set(n, (counts.get(n) ?? 0) + 1); }
  const kinds = [...counts].map(([n, k]) => n.replace("#", String(k))).join(", ");
  const label = { run: "실행 중", ok: "성공", err: "실패 있음" }[state];
  return `<details class="m tgroup ${state}" ${state === "err" ? "open" : ""}><summary><span class="st" role="img" aria-label="${label}">⏺</span><span class="tn">${esc(kinds)}${state === "run" ? " …" : ""}</span></summary><div class="inner">${ms.map(toolHtml).join("")}</div></details>`;
}

const tok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
// 차례가 끝날 때마다 소요 시간·토큰·비용·어느 계정이 답했는지 한 줄.
function turnHtml(m: Message): string {
  const t = m.turn;
  if (!t) return `<div class="m turn">${esc(m.text)}</div>`;
  const acc = S.accounts.find((x) => x.name === m.account);
  const hue = [...(m.account ?? "")].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  return `<div class="m turn">${m.at ? `<time title="${new Date(m.at).toLocaleString()}">${when(m.at)}</time>` : ""}<span>${t.ms >= 10000 ? Math.round(t.ms / 1000) : (t.ms / 1000).toFixed(1)}초</span><span>입력 ${tok(t.inTokens)} · 출력 ${tok(t.outTokens)}</span>${t.costUsd !== null ? `<span title="구독 계정은 API 요금으로 환산한 값이에요">≈$${t.costUsd.toFixed(2)}</span>` : ""}${m.account ? `<span class="acc"><i style="--c:hsl(${hue} 60% 55%)"></i>${esc(acc?.id ?? m.account)}</span>` : ""}</div>`;
}

// 앱이 복사해 둔 아티팩트는 hub-artifact:// 로 읽는다. 버전이 바뀌면 주소가 달라져서 다시 불러온다.
const artSrc = (a: { slug: string; version: string }) => `hub-artifact://a/${encodeURIComponent(a.slug)}/index.html?v=${encodeURIComponent(a.version)}`;

function artifactHtml(m: Message): string {
  const a = m.artifact;
  if (!a) return `<div class="m system">${esc(m.text)}</div>`;
  const title = a.title || "아티팩트";
  const acts = `<span class="act">${a.preview ? `<button type="button" data-art="zoom" data-slug="${esc(a.slug)}" data-v="${esc(a.version)}" data-title="${esc(title)}">크게 보기</button>` : ""}<a href="${esc(a.url)}" target="_blank" rel="noreferrer">claude.ai 에서 열기</a><button type="button" data-art="win" data-url="${esc(a.url)}" title="앱 안의 별도 창에서 claude.ai 로 열기 (처음엔 로그인 필요)">앱 안 창</button></span>`;
  const frame = a.preview
    ? `<iframe sandbox="allow-scripts allow-forms allow-popups" title="${esc(title)}" src="${artSrc(a)}"></iframe>`
    : `<p class="nopv">이 앱에는 이 아티팩트의 복사본이 없어서 여기서 미리 볼 수 없어요. 위 버튼으로 열어 보세요.</p>`;
  return `<div class="m art"><div class="ah"><b title="${esc(title)}">${esc(title)}</b>${acts}</div>${frame}</div>`;
}

// 저장된 이미지는 id 만 들고 있다. 필요할 때 메인에서 data URL 로 받아 채운다.
const imgCache = new Map<string, string>();
function loadImages(root: ParentNode) {
  root.querySelectorAll<HTMLImageElement>("img[data-img]:not([src])").forEach((img) => {
    const id = img.dataset.img!;
    const hit = imgCache.get(id);
    if (hit) return void (img.src = hit);
    hub.call("image", id).then((url) => {
      if (!url) return;
      imgCache.set(id, url);
      document.querySelectorAll<HTMLImageElement>("img[data-img]").forEach((i) => i.dataset.img === id && (i.src = url));
    });
  });
}

// 줄마다 html 이 같으면 건드리지 않는다. 그래서 새 메시지가 와도 앞의 아티팩트 미리보기(iframe)·펼친 카드·입력 중인 질문이 그대로 남는다.
function patch(box: HTMLElement, items: string[]) {
  items.forEach((html, i) => {
    const old = box.children[i] as HTMLElement | undefined;
    if (old?.dataset.h === html) return;
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const node = tpl.content.firstElementChild as HTMLElement;
    node.dataset.h = html;
    if (old instanceof HTMLDetailsElement && node instanceof HTMLDetailsElement && old.open) node.open = true; // 펼쳐 둔 카드는 유지
    old ? old.replaceWith(node) : box.append(node);
  });
  while (box.children.length > items.length) box.lastElementChild!.remove();
}

function renderMsgs() {
  const c = curChat();
  if (!c) return;
  const box = $("msgs");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const asks = [...S.asks.values()].filter((a) => a.chatId === S.cur).map((a) => (a.toolName === "AskUserQuestion" ? questionHtml(a) : a.toolName === "ExitPlanMode" ? planAskHtml(a) : toolAskHtml(a)));
  // 질문 카드의 "기타" 칸에 쓰는 중이면, 카드가 다시 그려져도 커서를 그 자리로 돌려놓는다.
  const typing = document.activeElement instanceof HTMLTextAreaElement && box.contains(document.activeElement) && document.activeElement.matches("[data-other]") ? document.activeElement : null;
  const fs = typing?.closest<HTMLElement>("fieldset[data-qid]");
  const caret = [typing?.selectionStart ?? 0, typing?.selectionEnd ?? 0] as const;
  const working = S.busy.has(c.id) ? ['<div class="m working" role="status"><span class="dot" aria-hidden="true"></span>작업 중 <span data-elapsed aria-hidden="true"></span></div>'] : [];
  // 연달아 쓴 도구(2개 이상)는 한 줄 묶음으로. 나머지는 원래 인덱스 그대로(복사 버튼이 씀).
  const items: string[] = [];
  for (let i = 0; i < c.messages.length; ) {
    let j = i;
    while (j < c.messages.length && c.messages[j].role === "tool" && c.messages[j].tool) j++;
    if (j - i >= 2) { items.push(toolGroupHtml(c.messages.slice(i, j))); i = j; }
    else { items.push(msgHtml(c.messages[i], i)); i++; }
  }
  patch(box, [...items, ...working, ...asks]);
  tickElapsed();
  if (typing && fs && !typing.isConnected) {
    const again = box.querySelector<HTMLTextAreaElement>(`fieldset[data-qid="${fs.dataset.qid}"][data-qi="${fs.dataset.qi}"] [data-other]`);
    again?.focus();
    again?.setSelectionRange(...caret);
  }
  loadImages(box);
  if (atBottom) box.scrollTop = box.scrollHeight;
  renderToBottom();
}

// "작업 중" 줄의 경과 시간. 줄 html 은 그대로 두고 숫자만 바꾼다(patch 가 갈아 끼우지 않게).
const elapsed = (t0: number) => {
  const s = Math.floor((Date.now() - t0) / 1000);
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
};
function tickElapsed() {
  document.querySelectorAll<HTMLElement>("#live [data-since]").forEach((e) => (e.textContent = elapsed(Number(e.dataset.since))));
  const el = $("msgs").querySelector<HTMLElement>("[data-elapsed]");
  const t0 = S.cur ? busySince.get(S.cur) : undefined;
  if (!el || !t0) return;
  el.textContent = elapsed(t0);
}
setInterval(tickElapsed, 1000);

// 입력창 위 상태줄: 지금 도는 서브에이전트·셸(결과 없는 도구 호출 + 백그라운드 작업)과 대기 중인 메시지.
const live = new Map<string, import("./types.ts").LiveInfo>();
hub.on("live", (l) => {
  live.set(l.id, l);
  if (l.id === S.cur) renderLive();
});
let liveHtml = "";
let queueHtml = "";
function renderLive() {
  const c = curChat();
  const l = c && live.get(c.id);
  const rows: string[] = [];
  const row = (kind: string, label: string, since: number) => rows.push(`<div>● ${kind}  ${esc(label)} · <span data-since="${since}"></span></div>`);
  if (c && S.busy.has(c.id)) {
    // 이번 차례(마지막 사용자 메시지 뒤)에 결과가 아직 없는 호출만. 중단돼 결과가 영영 없는 옛 호출은 거른다.
    for (const m of c.messages.slice(c.messages.findLastIndex((x) => x.role === "user") + 1)) {
      const t = m.tool;
      if (!t || t.result || !/^(Agent|Task|Bash|PowerShell)$/.test(t.name)) continue;
      const i = t.input;
      const agent = t.name === "Agent" || t.name === "Task";
      row(agent ? "Agent" : t.name, agent ? `${i.description ?? ""}${i.subagent_type ? ` (${i.subagent_type})` : ""}` : String(i.command ?? "").split("\n")[0], m.at ?? Date.now());
    }
  }
  for (const t of l?.tasks ?? []) row(t.kind === "agent" ? "Agent" : "백그라운드 셸", t.label, t.since);
  // 대기 메시지는 CLI·데스크톱 앱처럼 입력창 바로 위에.
  const queued = (l?.queue ?? []).map((q) => `<div class="q"><span class="qt">대기</span><span>&gt; ${q.from ? `[${esc(q.from)}] ` : ""}${esc(q.text.split("\n")[0])}${q.images?.length ? " 🖼" : ""}</span>${q.sent ? "" : `<button type="button" data-cancel="${esc(q.id)}" aria-label="대기 취소" title="대기 취소">×</button>`}</div>`).join("");
  // 맨 위 한 줄은 항상(CLI 입력창 아래 줄처럼): 쉴 때는 권한 모드, 작업 중이면 경과·백그라운드 수·단축키.
  const busy = !!c && S.busy.has(c.id);
  const bg = l?.tasks.length ?? 0;
  const perm = $("perm").selectedOptions[0]?.textContent ?? "";
  const foot = busy
    ? `<span class="on">● 작업 중 <span data-since="${busySince.get(c!.id) ?? Date.now()}"></span></span>${bg ? `<span>백그라운드 ${bg}</span>` : ""}<span>Esc 중단</span><span>Enter 대기열</span><span>Ctrl+Enter 바로 보내기</span>`
    : `<span>⏵ ${esc(perm)}</span>${bg ? `<span>백그라운드 ${bg}</span>` : ""}<span>Shift+Tab 모드 전환</span>`;
  const html = `<div class="foot">${foot}</div>${rows.join("")}`;
  $("live").hidden = !c;
  if (html !== liveHtml) $("live").innerHTML = liveHtml = html;
  $("queue").hidden = !c || !queued;
  if (queued !== queueHtml) $("queue").innerHTML = queueHtml = queued;
  tickElapsed();
}
$("queue").onclick = (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>("[data-cancel]")?.dataset.cancel;
  if (id && S.cur) hub.call("cancelQueued", S.cur, id);
};

// 맨 아래가 안 보일 때만 "맨 아래로". 이 채팅에 답을 기다리는 질문·승인이 있으면 그걸 알린다(아래에 붙어 있어 놓치기 쉽다).
function renderToBottom() {
  const box = $("msgs");
  const away = !box.hidden && box.scrollHeight - box.scrollTop - box.clientHeight >= 80;
  const asking = [...S.asks.values()].some((a) => a.chatId === S.cur);
  const btn = $("toBottom");
  btn.hidden = !away;
  btn.classList.toggle("ask", asking);
  btn.textContent = asking ? "⚠ 답을 기다리는 질문 ↓" : "↓ 맨 아래로";
}
$("msgs").onscroll = renderToBottom;
$("toBottom").onclick = () => $("msgs").scrollTo({ top: $("msgs").scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });

// Claude 의 할 일 목록: 채팅 위에 고정. 완료 ✓ · 진행 중 ▸ · 대기 ○.
function renderTodos() {
  const todos = curChat()?.todos ?? [];
  const box = $("todos");
  box.hidden = !todos.length;
  if (!todos.length) return;
  const open = box.querySelector("details")?.open ?? true;
  const done = todos.filter((t) => t.status === "completed").length;
  const li = (t: (typeof todos)[number]) => {
    const [cls, mark, word] = t.status === "completed" ? ["done", "✓", "완료"] : t.status === "in_progress" ? ["doing", "▸", "진행 중"] : ["", "○", "대기"];
    return `<li class="${cls}"><span aria-hidden="true">${mark}</span><span>${esc(t.status === "in_progress" && t.activeForm ? t.activeForm : t.content)}</span><span class="sr">(${word})</span></li>`;
  };
  box.innerHTML = `<details ${open ? "open" : ""}><summary>할 일 ${done}/${todos.length}</summary><ul>${todos.map(li).join("")}</ul></details>`;
}

// 메시지 안의 버튼·그림 클릭: 코드 복사, 이미지 확대, 아티팩트(크게 보기·앱 안 창). 처리했으면 true.
function richClick(t: HTMLElement): boolean {
  const copy = t.closest<HTMLElement>("[data-copy], [data-copymsg]");
  if (copy) {
    const i = copy.dataset.copymsg;
    const txt = i !== undefined ? (curChat()?.messages[Number(i)]?.text ?? "") : (copy.closest(".code")?.querySelector("code")?.textContent ?? "");
    navigator.clipboard.writeText(txt).then(() => {
      copy.textContent = "복사됨";
      setTimeout(() => (copy.textContent = "복사"), 1200);
    });
    return true;
  }
  const img = t.closest<HTMLImageElement>("img[data-img]");
  if (img?.src) {
    $("lightbox").querySelector("img")!.src = img.src;
    $("lightbox").showModal();
    return true;
  }
  const art = t.closest<HTMLElement>("[data-art]");
  if (art?.dataset.art === "zoom") {
    $("zoomTitle").textContent = art.dataset.title ?? "";
    $("zoomFrame").src = artSrc({ slug: art.dataset.slug!, version: art.dataset.v ?? "" });
    $("zoom").showModal();
    return true;
  }
  if (art?.dataset.art === "win" && art.dataset.url) {
    hub.call("openAppWindow", art.dataset.url);
    return true;
  }
  return false;
}
$("lightbox").onclick = () => $("lightbox").close();
$("zoomClose").onclick = () => $("zoom").close();
$("zoom").onclose = () => ($("zoomFrame").src = "about:blank"); // 닫으면 안의 스크립트도 멈춘다

// 질문 하나에 답이 있는지 / 지금 보이는 질문 번호.
function qOk(a: Ask, qi: number) {
  const p = S.picks[a.id]?.[qi];
  return !!(p?.sel.length || (p?.otherOn && p.other.trim()));
}
const qStep = (a: Ask) => S.qstep[a.id] ?? 0;

// 질문마다 고른 것(S.picks) → {질문: 답}. 하나라도 비었으면 null.
function qAnswers(a: Ask) {
  const out: Record<string, string> = {};
  for (const [qi, q] of questionsOf(a).entries()) {
    const p = S.picks[a.id]?.[qi];
    const parts = [...(p?.sel ?? []), ...(p?.otherOn && p.other.trim() ? [p.other.trim()] : [])];
    if (!parts.length) return null;
    out[q.question] = parts.join(", ");
  }
  return out;
}

// Claude 가 묻는 선택형 질문 카드: 보기 + 직접 입력(기타).
function questionHtml(a: Ask) {
  const qs = questionsOf(a)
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
      return `<fieldset data-qid="${a.id}" data-qi="${qi}" ${qi === qStep(a) ? "" : "hidden"}><legend><span class="chip">${esc(q.header)}</span> ${esc(q.question)}</legend>${opts}
        <label class="opt other"><input type="${type}" name="${name}" data-otheron ${p?.otherOn ? "checked" : ""}>
          <b>기타</b><textarea data-other rows="1" aria-label="직접 입력" placeholder="직접 입력">${esc(p?.other ?? "")}</textarea></label></fieldset>`;
    })
    .join("");
  const n = questionsOf(a).length;
  const step = qStep(a);
  const last = step === n - 1;
  const ready = last ? !!qAnswers(a) : qOk(a, step);
  return `<div class="ask q" role="group" aria-label="질문">${n > 1 ? `<div class="hint">질문 ${step + 1} / ${n}</div>` : ""}${qs}
    <div class="row">${step > 0 ? `<button data-qgo="${a.id}" data-dir="-1">이전</button>` : ""}${last ? `<button data-qsubmit="${a.id}" ${ready ? "" : "disabled"}>답변 보내기</button>` : `<button data-qgo="${a.id}" data-dir="1" ${ready ? "" : "disabled"}>다음</button>`}<button data-qskip="${a.id}">건너뛰기</button><span class="hint" data-qhint ${ready ? "hidden" : ""}>${last ? "모든 질문에 답하면 보낼 수 있어요" : "답을 고르면 다음으로 갈 수 있어요"}</span></div></div>`;
}

// 플랜 모드 끝: 계획을 보여 주고 어떤 모드로 구현할지 골라 승인한다.
function planAskHtml(a: Ask) {
  const b = (mode: string, label: string, cls = "") => `<button ${cls ? `class="${cls}" ` : ""}data-ask="${a.id}" data-allow="1" data-mode="${mode}">${label}</button>`;
  return `<div class="ask perm" role="group" aria-label="계획 승인"><div class="ph"><span class="chip">계획</span>이 계획으로 구현할까요?</div>
        <div class="m assistant">${marked.parse(String(a.input.plan ?? ""))}</div>
        <div class="row">${b("auto", "자동 모드로 구현", "primary")}${b("acceptEdits", "편집 자동 허용으로 구현")}${b("default", "매번 물으며 구현")}<button data-ask="${a.id}">계속 계획하기</button></div></div>`;
}

function toolAskHtml(a: Ask) {
  // 도구 카드와 같은 요약(Edit 는 diff, Bash 는 명령)으로 보여 준다. 날 JSON 은 모르는 도구일 때만.
  const { arg, body } = toolParts({ id: a.id, name: a.toolName, input: a.input });
  const label = toolLabel(a.toolName);
  return `<div class="ask perm" role="group" aria-label="${esc(label)} 실행 승인"><div class="ph"><span class="chip">승인 필요</span><b>${esc(label)}</b> 실행을 허용할까요?</div>
        ${arg ? `<div class="arg" title="${esc(arg)}">${esc(arg)}</div>` : ""}${body}
        <div class="row"><button class="primary" data-ask="${a.id}" data-allow="1">허용</button>${a.canAlways ? `<button data-ask="${a.id}" data-allow="1" data-always="1" title="같은 종류의 요청은 다시 묻지 않아요">항상 허용</button>` : ""}<button data-ask="${a.id}">거부</button></div></div>`;
}

// 지금 이 채팅이 어느 계정에서 도는지 + 폴더.
function renderMeta() {
  const c = curChat();
  if (!c) return;
  renderTodos();
  $("meta").textContent = c.cwd;
  $("meta").title = c.cwd;
  if (document.activeElement !== $("title")) $("title").value = chatTitle(c);
  // 계정: "자동"(우선순위대로, 한도에 걸리면 다음 계정)이거나 한 계정으로 고정. 고정한 계정이 한도에 걸리면 옮기지 않고 풀릴 때까지 기다린다.
  const now = S.accounts.find((a) => a.name === c.account);
  $("acct").innerHTML =
    `<option value="">자동 · 지금 ${esc(now?.id ?? c.account)}</option>` +
    S.accounts.map((a) => `<option value="${esc(a.name)}">${esc(a.id)}${limited(a) ? ` (한도 · ${when(a.limitedUntil!)} 풀림)` : ""}</option>`).join("");
  $("acct").value = c.pin ?? "";
}

const stopping = new Set<string>(); // 중단을 눌렀고 아직 멈추지 않은 채팅
// 다음 프롬프트 제안(CLI 처럼): 빈 입력창에 흐린 글씨로 보이고 Tab 으로 채운다.
const suggestions = new Map<string, string>();
const IDLE_HINT = $("input").placeholder;
hub.on("suggest", ({ id, text }) => {
  suggestions.set(id, text);
  if (id === S.cur) renderComposer();
});
function renderComposer() {
  const sug = S.cur && suggestions.get(S.cur);
  $("input").placeholder = sug ? `${sug}   (Tab 으로 채우기)` : IDLE_HINT;
  const busy = !!S.cur && S.busy.has(S.cur);
  $("stop").hidden = !busy;
  const asked = !!S.cur && stopping.has(S.cur);
  $("stop").disabled = asked;
  $("stop").title = asked ? "중단 중…" : "작업 중단 (Esc)";
  renderLive(); // 작업 중 안내(Enter 대기열 · Ctrl+Enter · Esc)는 입력창 아래 상태줄이 보여 준다
}

// 화면 아래 잠깐 뜨는 알림(작업을 막는 alert 대신). 누르면 바로 닫힌다. bad 면 경고색에 더 오래.
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string, bad = false) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.toggle("bad", bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 10_000 : 4000);
}
$("toast").onclick = () => ($("toast").hidden = true);
// 메인 프로세스 호출이 실패해도 조용히 묻히지 않게.
window.addEventListener("unhandledrejection", (e) => toast(`오류: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`, true));

// 창으로 돌아오면 보고 있던 채팅은 읽은 것으로.
window.onfocus = () => {
  if (S.cur && S.unread.delete(S.cur)) renderList();
};

function select(id: string | null) {
  if (id !== S.cur) {
    $("findbar").hidden = true;
    if (S.attach.length) {
      S.attach = []; // 다른 채팅으로 첨부가 딸려 가지 않게
      renderAttach();
    }
  }
  closeSlash();
  S.cur = id;
  if (id) S.unread.delete(id);
  const c = curChat();
  $("empty").hidden = !!c;
  for (const el of ["msgs", "composer", "live"]) $(el).hidden = !c;
  $("toBottom").hidden = true;
  document.querySelector("header")!.hidden = !c;
  $("todos").hidden = true; // 이 채팅에 할 일이 있으면 renderMeta 가 다시 보인다
  renderList();
  if (!c) return;
  $("title").value = chatTitle(c);
  $("model").value = c.model ?? "";
  $("effort").value = c.effort ?? "";
  $("perm").value = permOf(c);
  $("input").value = S.drafts[c.id] ?? ""; // 채팅마다 쓰다 만 글
  fitInput();
  renderMeta();
  renderMsgs();
  renderComposer();
  fitInput(); // 보이게 된 뒤라야 높이를 잴 수 있다
  $("msgs").scrollTop = $("msgs").scrollHeight;
  $("input").focus();
}

// 폴더에 새 채팅을 연다. like 채팅이 있으면 그 계정·모델·노력·권한 모드를 물려받는다.
async function newChat(cwd: string, like?: Chat) {
  const c = await hub.call("create", { cwd, model: like?.model, effort: like?.effort, pin: like?.pin, permissionMode: like?.permissionMode });
  S.chats.set(c.id, c);
  S.collapsed.delete(cwd);
  select(c.id);
}

$("new").onclick = async () => {
  const cwd = await hub.call("pickFolder");
  if (cwd) newChat(cwd);
};
$("newHere").onclick = () => {
  const c = curChat();
  if (c) newChat(c.cwd, c);
};

$("title").onchange = () => S.cur && hub.call("rename", S.cur, $("title").value);
$("title").onkeydown = (e) => {
  const c = curChat();
  if (e.key === "Escape" && c) $("title").value = chatTitle(c); // 되돌리고 나가기
  if (e.key === "Enter" || e.key === "Escape") $("title").blur();
};
$("acct").onchange = () => S.cur && hub.call("setAccount", S.cur, $("acct").value);

$("list").onclick = (e) => {
  const t = e.target as HTMLElement;
  const fold = t.closest<HTMLElement>("[data-fold]")?.dataset.fold;
  if (fold !== undefined) {
    S.collapsed.has(fold) ? S.collapsed.delete(fold) : S.collapsed.add(fold);
    localStorage.setItem("collapsed", JSON.stringify([...S.collapsed]));
    return renderList();
  }
  const cwd = t.closest<HTMLElement>("[data-newin]")?.dataset.newin;
  if (cwd) return newChat(cwd);
  const id = t.closest<HTMLElement>(".chat")?.dataset.id;
  if (id) select(id);
};
$("list").onkeydown = (e) => {
  const t = e.target as HTMLElement;
  if (e.key === "Enter" && t.classList.contains("chat") && t.dataset.id) select(t.dataset.id);
};

// 목록에 보이는 채팅 순서(접힌 묶음·검색에서 빠진 채팅은 없음).
const visibleChats = () => [...$("list").querySelectorAll<HTMLElement>(".chat")].map((el) => el.dataset.id!);

$("search").oninput = () => renderList();
$("search").onkeydown = (e) => {
  if (e.key === "Escape") {
    $("search").value = "";
    renderList();
    if (S.cur) $("input").focus();
  }
  if (e.key === "Enter") {
    const first = visibleChats()[0];
    if (first) select(first);
  }
};

// ---- 이 채팅에서 찾기(Ctrl+F). 찾은 곳을 선택하고 그 자리로 스크롤한다 ----
// window.find 는 비표준이지만 Chromium(Electron)에서 동작한다. 문서 전체(사이드바, 찾기 칸 자신)를 훑어서 대화 안에 걸릴 때까지 넘긴다.
const winFind = (q: string, back: boolean) => (window as unknown as { find(q: string, cs: boolean, back: boolean, wrap: boolean): boolean }).find(q, false, back, true);
function findIn(back = false) {
  const q = $("findq").value;
  $("findn").textContent = "";
  if (!q) return;
  for (let i = 0; i < 300; i++) {
    if (!winFind(q, back)) break;
    const n = getSelection()?.anchorNode;
    if (n && $("msgs").contains(n)) return void n.parentElement?.scrollIntoView({ block: "center" });
  }
  getSelection()?.removeAllRanges();
  $("findn").textContent = "없음";
}
function openFind() {
  if (!S.cur) return;
  $("findbar").hidden = false;
  $("findq").focus();
  $("findq").select();
}
function closeFind() {
  $("findbar").hidden = true;
  getSelection()?.removeAllRanges();
}
$("findq").oninput = () => {
  getSelection()?.collapse($("msgs"), 0); // 글자를 바꾸면 처음부터 다시 찾는다
  findIn();
};
$("findq").onkeydown = (e) => {
  if (e.key === "Enter" && !e.isComposing) findIn(e.shiftKey);
  if (e.key === "Escape") (closeFind(), $("input").focus());
};
$("findNext").onclick = () => findIn();
$("findPrev").onclick = () => findIn(true);
$("findClose").onclick = closeFind;

// 단축키: Ctrl+K 검색, Ctrl+N 이 폴더에 새 채팅, Ctrl+Shift+N 폴더 골라 새 채팅, Alt+↑↓ 목록의 이전·다음 채팅.
document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey && !e.altKey && k === "f") {
    e.preventDefault();
    openFind();
  } else if (e.ctrlKey && !e.altKey && k === "k") {
    e.preventDefault();
    $("search").focus();
    $("search").select();
  } else if (e.ctrlKey && !e.altKey && k === "n") {
    e.preventDefault();
    (e.shiftKey || !S.cur ? $("new") : $("newHere")).click();
  } else if (S.cur && e.target === document.body && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    $("input").focus(); // 대화를 읽다가(포커스 없음) 바로 치면 입력창으로. 이번 글자도 입력창에 들어간다
  } else if (e.altKey && !e.ctrlKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && !(e.target instanceof HTMLSelectElement)) {
    // 선택 상자에서 Alt+↓ 는 목록 열기라 건드리지 않는다
    const ids = visibleChats();
    if (!ids.length) return;
    e.preventDefault();
    const i = S.cur ? ids.indexOf(S.cur) : -1;
    select(ids[i < 0 ? 0 : (i + (e.key === "ArrowDown" ? 1 : ids.length - 1)) % ids.length]);
  }
});

const loginAccount = (name: string) => hub.call("loginAccount", name).then((r) => r.ok || toast(`로그인 실패\n${r.output}`, true));
$("refreshUse").onclick = loadUsage;
$("accList").onclick = (e) => {
  const t = e.target as HTMLButtonElement;
  const { main, login } = t.dataset;
  if (login) {
    t.disabled = true;
    t.textContent = "브라우저에서 승인하세요…";
    loginAccount(login);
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
  loginAccount($("addName").value.trim());
};
$("addCancel").onclick = () => $("addDlg").close();

const MCP_STATUS: Record<string, string> = { connected: "연결됨", "needs-auth": "로그인 필요", failed: "실패", pending: "연결 중", disabled: "꺼짐" };

const needsLogin = (st: string | undefined) => st === "needs-auth" || st === "failed";

// 설정 > MCP: 서버(행) × 계정(열) 연결 상태 표. 상태는 계정마다 병렬로 조회해 오는 대로 채운다.
async function loadMcp() {
  const mine: McpState = (S.mcp = { cells: new Map(), loading: true, busy: S.mcp?.busy ?? false });
  renderMcp();
  await Promise.all(
    S.accounts.map(async (a) => {
      mine.cells.set(
        a.name,
        await hub.call("mcpStatus", a.name).then(
          (l) => new Map(l.map((s): [string, string] => [s.name, s.status])),
          () => null,
        ),
      );
      if (S.mcp === mine) renderMcp();
    }),
  );
  mine.loading = false;
  if (S.mcp === mine) renderMcp();
}

function renderMcp() {
  if (!S.mcp) return;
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
async function connect(server: string) {
  const mcp = S.mcp;
  if (!mcp) return;
  const jobs = S.accounts.flatMap((a) =>
    [...(mcp.cells.get(a.name) ?? [])].filter(([s, st]) => (server === "*" || s === server) && needsLogin(st)).map(([s]): [AccountStatus, string] => [a, s]),
  );
  mcp.busy = true;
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
  mcp.busy = false;
  loadMcp();
}

$("openSettings").onclick = () => {
  togglePop(false);
  $("mcpOut").hidden = true;
  $("settings").showModal();
  loadMcp();
};
$("mcpAll").onclick = () => connect("*");
$("mcpTable").onclick = (e) => {
  const server = (e.target as HTMLElement).dataset.connect;
  if (server) connect(server);
};

const PERMS: [PermissionMode, string][] = [["default", "권한: 기본(매번 묻기)"], ["acceptEdits", "권한: 편집 자동 허용"], ["plan", "권한: 플랜 모드"], ["auto", "권한: 자동"]];
const PERM_CYCLE = ["default", "acceptEdits", "plan", "auto"];
const permOf = (c: Chat) => (PERM_CYCLE.includes(c.permissionMode ?? "") ? c.permissionMode! : "default"); // 목록에 없는 옛 값은 기본으로 보인다
const saveOptions = () => S.cur && hub.call("setOptions", S.cur, { model: $("model").value, effort: $("effort").value });
$("model").onchange = saveOptions;
$("effort").onchange = saveOptions;
const savePerm = () => (renderLive(), S.cur && hub.call("setPermissionMode", S.cur, $("perm").value as PermissionMode));
$("perm").onchange = savePerm;

// 선택형 질문 카드: 고른 것을 S.picks 에 담고, 모든 질문에 답이 있어야 보내기가 켜진다.
const qpick = (e: Event) => {
  const t = e.target as HTMLElement;
  const fs = t.closest<HTMLFieldSetElement>("fieldset[data-qid]");
  if (!fs) return;
  const other = fs.querySelector<HTMLTextAreaElement>("[data-other]")!;
  const otherOn = fs.querySelector<HTMLInputElement>("[data-otheron]")!;
  if (t === other && other.value) otherOn.checked = true; // 라디오면 보기 선택이 풀린다
  const id = fs.dataset.qid!;
  (S.picks[id] ??= {})[fs.dataset.qi!] = {
    sel: [...fs.querySelectorAll<HTMLInputElement>("[data-opt]:checked")].map((i) => i.value),
    otherOn: otherOn.checked,
    other: other.value,
  };
  const ask = S.asks.get(id);
  const last = !!ask && qStep(ask) === questionsOf(ask).length - 1;
  const ready = !!ask && (last ? !!qAnswers(ask) : qOk(ask, qStep(ask)));
  const card = fs.closest(".ask")!;
  card.querySelector<HTMLButtonElement>("[data-qsubmit], [data-qgo][data-dir='1']")!.disabled = !ready;
  card.querySelector<HTMLElement>("[data-qhint]")!.hidden = ready;
};
$("msgs").onchange = qpick;
$("msgs").oninput = qpick;

$("msgs").onclick = (e) => {
  const t = e.target as HTMLElement;
  if (richClick(t)) return;
  const { qsubmit, qskip, qgo } = t.dataset;
  const go = qgo && S.asks.get(qgo);
  if (go) {
    S.qstep[qgo] = qStep(go) + Number(t.dataset.dir);
    renderMsgs();
    return;
  }
  if (qsubmit || qskip) {
    const id = (qsubmit || qskip)!;
    const ask = S.asks.get(id);
    const answers = qsubmit && ask ? qAnswers(ask) : null;
    if (qsubmit && !answers) return;
    hub.call("answer", id, answers ? { answers } : {}); // {} → 건너뜀(거부)
    delete S.picks[id];
    delete S.qstep[id];
    return dropAsk(id);
  }
  const b = t.closest<HTMLElement>("[data-ask]");
  if (!b?.dataset.ask) return;
  hub.call("answer", b.dataset.ask, { allow: !!b.dataset.allow, always: !!b.dataset.always, mode: b.dataset.mode as PermissionMode | undefined });
  dropAsk(b.dataset.ask);
};
// 답한 질문은 목록에서 빼고 다시 그린다.
const dropAsk = (id: string) => {
  S.asks.delete(id);
  renderMsgs();
  renderList();
  $("input").focus(); // 답한 카드가 사라지며 포커스를 잃지 않게
};

// ---- 입력창: 이미지 첨부(붙여넣기·끌어다 놓기·버튼) ----
function renderAttach() {
  const box = $("attach");
  box.hidden = !S.attach.length;
  box.innerHTML = S.attach.map((a, i) => `<span class="th"><img src="${a.url}" alt="첨부 ${i + 1}"><button type="button" data-rm="${i}" aria-label="첨부 ${i + 1} 지우기">✕</button></span>`).join("");
}
async function addFiles(files: Iterable<File>) {
  for (const f of files) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
      toast(`${f.name || "이 파일"} 은 첨부할 수 없어요. 이미지(PNG·JPEG·GIF·WebP)만 보낼 수 있어요.`);
      continue;
    }
    if (S.attach.length >= 5) {
      toast("이미지는 한 번에 5장까지 보낼 수 있어요.");
      break;
    }
    if (f.size > 5 * 1024 * 1024) {
      toast(`${f.name || "이미지"} 가 5MB 를 넘어서 보낼 수 없어요.`);
      continue;
    }
    const url = await new Promise<string>((ok) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result));
      r.readAsDataURL(f);
    });
    S.attach.push({ mediaType: f.type, data: url.slice(url.indexOf(",") + 1), url });
  }
  renderAttach();
}
$("attachBtn").onclick = () => $("file").click();
$("file").onchange = () => {
  addFiles([...($("file").files ?? [])]);
  $("file").value = "";
};
$("attach").onclick = (e) => {
  const i = (e.target as HTMLElement).dataset.rm;
  if (i === undefined) return;
  S.attach.splice(Number(i), 1);
  renderAttach();
};
$("input").onpaste = (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
};
// 창 어디에 놓아도 파일이 열리지 않게(창이 그 파일로 넘어가 버리지 않게) 막는다. 폴더면 그 폴더에 새 채팅, 아니면 이미지 첨부.
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const dir = [...(e.dataTransfer?.items ?? [])].find((it) => it.webkitGetAsEntry()?.isDirectory)?.getAsFile();
  const cwd = dir && hub.pathOf(dir);
  if (cwd) return void newChat(cwd);
  if (S.cur) addFiles([...(e.dataTransfer?.files ?? [])]);
});

// ---- "/" 명령 목록: 이름·인자 힌트·설명. ↑↓ 고르기, Tab/Enter 채우기, Esc 닫기 ----
let slashItems: SlashInfo[] = [];
let slashSel = 0;
const slashTyping = (v: string) => /^\/[^\s]*$/.test(v);
function closeSlash() {
  slashItems = [];
  $("slash").hidden = true;
  $("input").removeAttribute("aria-activedescendant");
}
function renderSlash() {
  const box = $("slash");
  box.hidden = !slashItems.length;
  box.innerHTML = slashItems
    .map((c, i) => `<div class="it" role="option" id="sl${i}" data-i="${i}" aria-selected="${i === slashSel}"><span class="nm">/${esc(c.name)}${c.argumentHint ? ` <small>${esc(c.argumentHint)}</small>` : ""}</span><span class="ds">${esc(c.description)}</span></div>`)
    .join("");
  if (slashItems.length) $("input").setAttribute("aria-activedescendant", `sl${slashSel}`);
  box.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
}
async function updateSlash() {
  const chatId = S.cur;
  if (!chatId || !slashTyping($("input").value)) return closeSlash();
  let list = S.cmds.get(chatId);
  if (!list) {
    $("slash").hidden = false;
    $("slash").innerHTML = '<p class="hint pad">명령 목록을 불러오는 중…</p>';
    list = await hub.call("commands", chatId).catch(() => []);
    if (list.length) S.cmds.set(chatId, list);
    if (S.cur !== chatId || !slashTyping($("input").value)) return closeSlash();
  }
  const q = $("input").value.slice(1).toLowerCase();
  // 정확히 일치 > 앞부분 일치 > 포함. 같은 등급이면 이름이 짧은 것 먼저(/usage 가 /usage-credit 보다 위).
  const rank = (c: SlashInfo) => { const n = c.name.toLowerCase(); return n === q ? 2 : n.startsWith(q) ? 1 : 0; };
  slashItems = list.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => rank(b) - rank(a) || a.name.length - b.name.length).slice(0, 8);
  slashSel = Math.min(slashSel, Math.max(0, slashItems.length - 1));
  renderSlash();
}
function pickSlash(i: number) {
  const c = slashItems[i];
  if (!c) return;
  $("input").value = `/${c.name} `;
  saveDraft();
  closeSlash();
  $("input").focus();
}
$("slash").onmousedown = (e) => {
  e.preventDefault(); // 입력창의 포커스를 뺏지 않는다
  const it = (e.target as HTMLElement).closest<HTMLElement>(".it");
  if (it) pickSlash(Number(it.dataset.i));
};

let sendNow = false; // Ctrl/Cmd+Enter 로 제출했는가
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("input").value.trim();
  // 입력창이 비었는데 Ctrl+Enter 면 대기 중인 첫 메시지를 지금 보낸다(dequeue).
  const first = sendNow && !text && !S.attach.length && S.cur ? live.get(S.cur)?.queue[0] : undefined;
  if (first) return void hub.call("sendQueuedNow", S.cur!, first.id);
  if ((!text && !S.attach.length) || !S.cur) return;
  // /usage 는 CLI 처럼 대기열도 세션도 거치지 않고 바로: 왼쪽 프로필 팝업의 사용량을 연다. 하던 작업은 그대로 돈다.
  if (/^\/usage\s*$/.test(text) && !S.attach.length) {
    $("input").value = "";
    $("input").style.height = "";
    saveDraft();
    closeSlash();
    return togglePop(true);
  }
  if (suggestions.delete(S.cur)) renderComposer();
  hub.call(sendNow ? "sendNow" : "send", S.cur, text || "(이미지)", S.attach.map(({ mediaType, data }) => ({ mediaType, data })));
  S.attach = [];
  renderAttach();
  closeSlash();
  $("input").value = "";
  $("input").style.height = "";
  saveDraft();
};
$("input").onkeydown = (e) => {
  // Shift+Tab: 권한 모드 순환(CLI 처럼 4개)
  if (e.key === "Tab" && e.shiftKey && S.cur) {
    e.preventDefault();
    const i = PERM_CYCLE.indexOf($("perm").value);
    $("perm").value = PERM_CYCLE[(i + 1) % PERM_CYCLE.length]; // 순환 밖 모드(-1)면 default 로
    return void savePerm();
  }
  // Tab: 빈 입력창이면 다음 프롬프트 제안을 채운다(고쳐서 보내거나 Enter 로 그대로 보낸다).
  const sug = S.cur && suggestions.get(S.cur);
  if (e.key === "Tab" && !e.shiftKey && !$("input").value && sug) {
    e.preventDefault();
    $("input").value = sug;
    fitInput();
    saveDraft();
    return;
  }
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault();
    sendNow = true;
    $("composer").requestSubmit();
    sendNow = false;
    return;
  }
  if (slashItems.length && !$("slash").hidden) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      slashSel = (slashSel + (e.key === "ArrowDown" ? 1 : slashItems.length - 1)) % slashItems.length;
      return renderSlash();
    }
    if (e.key === "Escape") return e.stopPropagation(), closeSlash();
    // 이미 명령 이름을 다 쳤으면 Enter 는 보내기, 아니면 채우기
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.isComposing && $("input").value.trim() !== `/${slashItems[slashSel].name}`)) {
      e.preventDefault();
      return pickSlash(slashSel);
    }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
  // 빈 입력창에서 ↑: 이 채팅에서 내가 마지막으로 보낸 글을 다시 불러온다(고쳐 보내기용, CLI 처럼).
  if (e.key === "ArrowUp" && !$("input").value && !e.isComposing) {
    const last = curChat()?.messages.findLast((m) => m.role === "user" && !m.from && m.text !== "(이미지)");
    if (!last) return;
    e.preventDefault();
    $("input").value = last.text;
    fitInput();
    saveDraft();
  }
};
// 입력창 높이를 글 줄 수에 맞춘다(최대 높이는 CSS).
function fitInput() {
  $("input").style.height = "";
  if ($("input").value) $("input").style.height = `${$("input").scrollHeight + $("input").offsetHeight - $("input").clientHeight}px`; // 테두리만큼 더해야 한 줄일 때 스크롤이 안 생긴다
}
// 쓰는 글을 이 채팅 몫으로 보관한다(메인이 바로 파일에 쓴다).
function saveDraft() {
  if (!S.cur) return;
  const text = $("input").value;
  if ((S.drafts[S.cur] ?? "") === text) return;
  if (text) S.drafts[S.cur] = text;
  else delete S.drafts[S.cur];
  hub.call("saveDraft", S.cur, text);
}
$("input").oninput = () => {
  fitInput();
  saveDraft();
  slashSel = 0;
  updateSlash();
};
$("exportBtn").onclick = async () => {
  if (!S.cur) return;
  const file = await hub.call("exportChat", S.cur);
  if (file) toast(`저장했어요: ${file}`);
};
function stopCurrent() {
  if (!S.cur) return;
  const id = S.cur;
  stopping.add(id);
  renderComposer();
  hub.call("stop", id);
  setTimeout(() => stopping.delete(id) && renderComposer(), 10_000); // 10초 안에 안 멈추면 다시 누를 수 있게
}
$("stop").onclick = stopCurrent;
const confirmRemove = (c: Chat) => {
  if (confirm(`"${chatTitle(c)}" 채팅을 목록에서 지울까요? (대화 기록 파일은 계정 폴더에 남습니다)`)) hub.call("remove", c.id);
};
$("del").onclick = () => {
  const c = curChat();
  if (c) confirmRemove(c);
};
$("list").oncontextmenu = async (e) => {
  const c = S.chats.get((e.target as HTMLElement).closest<HTMLElement>(".chat")?.dataset.id ?? "");
  if (!c) return;
  e.preventDefault();
  const pick = await hub.call("chatMenu", !!c.archived);
  if (pick === "archive" || pick === "unarchive") hub.call("setArchived", c.id, pick === "archive");
  else if (pick === "delete") confirmRemove(c);
};

init();
