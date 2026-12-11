import { app, BrowserWindow, ipcMain, dialog, shell, protocol } from "electron";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Hub, MODELS, EFFORTS, ACCOUNTS } from "./hub.ts";
import { ArtifactFiles, ImageFiles, mimeOf } from "./store.ts";
import type { Api, Ask, AskReply, AskRequest, Chat, Events } from "./types.ts";

// 아티팩트 미리보기용 주소: hub-artifact://a/<slug>/<경로>. 호스트는 대소문자가 바뀔 수 있어 고정값 a 를 쓰고 slug 는 경로에 둔다.
protocol.registerSchemesAsPrivileged([{ scheme: "hub-artifact", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// 아티팩트 본문(Claude 가 만든 HTML)에 거는 제한: 인라인 스크립트와 https 의 CDN 은 허용하되 밖으로 연결(fetch/XHR)은 막는다.
const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https: hub-artifact:",
  "style-src 'unsafe-inline' https: hub-artifact:",
  "img-src data: blob: https: hub-artifact:",
  "font-src data: https: hub-artifact:",
  "media-src data: blob: https: hub-artifact:",
  "connect-src 'none'",
  "frame-src 'none'",
  "sandbox allow-scripts allow-forms allow-popups",
].join("; ");

let win: BrowserWindow | null = null;
const asks = new Map<string, { req: Ask; resolve: (reply: AskReply) => void }>(); // 권한 질문 id → {req, resolve}
const emit = (event: keyof Events, data: Events[keyof Events]) => win?.webContents.send(event, data);
// 화면이 부르는 채널. 이름·인자·결과가 types.ts 의 Api 와 어긋나면 컴파일 오류가 난다.
const handle = <K extends keyof Api>(name: K, fn: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> | Promise<ReturnType<Api[K]>>) =>
  ipcMain.handle(name, (_, ...args) => fn(...(args as Parameters<Api[K]>)));

app.whenReady().then(() => {
  const file = path.join(app.getPath("userData"), "chats.json");
  const chats: Chat[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  // 임시 파일에 쓰고 이름을 바꿔서, 쓰다가 꺼져도 chats.json 이 깨지지 않게 한다.
  const save = (all: Chat[]) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
    fs.renameSync(`${file}.tmp`, file);
  };
  const ask = (chatId: string, req: AskRequest) =>
    new Promise<AskReply>((resolve) => {
      const id = crypto.randomUUID();
      const full: Ask = { id, chatId, ...req };
      asks.set(id, { req: full, resolve });
      emit("ask", full);
    });
  const logFile = path.join(app.getPath("userData"), "limits.log");
  const log = (entry: unknown) => fs.appendFile(logFile, `${JSON.stringify(entry)}\n`, () => {});
  const orderFile = path.join(app.getPath("userData"), "order.json");
  const order: string[] = fs.existsSync(orderFile) ? JSON.parse(fs.readFileSync(orderFile, "utf8")) : [];
  const saveOrder = (names: string[]) => fs.writeFileSync(orderFile, JSON.stringify(names));
  // 앱에서 추가한 계정은 코드의 ACCOUNTS 뒤에 붙는다.
  const accountsFile = path.join(app.getPath("userData"), "accounts.json");
  const added: { name: string; dir: string }[] = fs.existsSync(accountsFile) ? JSON.parse(fs.readFileSync(accountsFile, "utf8")) : [];
  const saveAccounts = (list: { name: string; dir: string }[]) => fs.writeFileSync(accountsFile, JSON.stringify(list));
  const artifacts = new ArtifactFiles(path.join(app.getPath("userData"), "artifacts"));
  const images = new ImageFiles(path.join(app.getPath("userData"), "images"));
  protocol.handle("hub-artifact", (req) => {
    const [, slug, ...rest] = decodeURIComponent(new URL(req.url).pathname).split("/");
    const file = artifacts.resolve(slug ?? "", rest.join("/") || "index.html");
    if (!file) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(fs.readFileSync(file)), { headers: { "Content-Type": mimeOf(file), "Content-Security-Policy": ARTIFACT_CSP, "Access-Control-Allow-Origin": "*" } });
  });
  const hub = new Hub({ chats, save, emit, ask, log, order, saveOrder, saveAccounts, saveImage: images.save, artifacts, accounts: [...ACCOUNTS, ...added.map((a) => ({ ...a, added: true }))] });

  handle("state", () => ({
    chats: hub.chats,
    accounts: hub.accountStatus(),
    busy: hub.chats.filter((c) => hub.rt.get(c.id)?.current).map((c) => c.id),
    asks: [...asks.values()].map((a) => a.req),
    models: MODELS.map(({ id, label }) => ({ id, label })),
    efforts: EFFORTS,
  }));
  handle("setOrder", (names) => hub.setOrder(names));
  // 입력 오류는 예외 대신 {error} 로 돌려줘서 화면이 그대로 보여 주게 한다.
  handle("addAccount", (name, dir) => {
    try {
      hub.addAccount(name, dir);
      return {};
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
  handle("loginAccount", (name) => hub.loginAccount(name));
  handle("usage", () => hub.usage());
  handle("mcpStatus", (account) => hub.mcpStatus(account));
  handle("mcpLogin", (account, server) => hub.mcpLogin(account, server));
  handle("setAccount", (id, name) => hub.setAccount(id, name));
  handle("rename", (id, title) => hub.rename(id, title));
  handle("setOptions", (id, opts) => hub.setOptions(id, opts));
  handle("setPermissionMode", (id, mode) => hub.setPermissionMode(id, mode));
  handle("pickFolder", async () => (await dialog.showOpenDialog(win!, { properties: ["openDirectory"] })).filePaths[0] ?? null);
  handle("create", (args) => hub.create(args));
  handle("send", (id, text, imgs) => void hub.send(id, text, null, imgs)); // 결과는 이벤트로 온다
  handle("image", (id) => images.dataUrl(id));
  handle("commands", (id) => hub.commands(id));
  handle("openAppWindow", (url) => openClaudeWeb(url));
  handle("stop", (id) => hub.stop(id));
  handle("remove", (id) => hub.remove(id));
  handle("answer", (id, answer) => {
    asks.get(id)?.resolve(answer);
    asks.delete(id);
  });

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "Claude Hub",
    backgroundColor: "#1b1b1a",
    webPreferences: { preload: path.join(import.meta.dirname, "preload.cjs") },
  });
  win.removeMenu();
  // 답변 속 링크는 앱 창이 아니라 기본 브라우저로 연다. file:// 등은 프로그램 실행이 될 수 있어 http(s) 만.
  const openWeb = (url: string) => /^https?:\/\//i.test(url) && shell.openExternal(url);
  win.webContents.setWindowOpenHandler(({ url }) => (openWeb(url), { action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => {
    e.preventDefault();
    openWeb(url);
  });
  win.loadFile("index.html");
});

// claude.ai 의 아티팩트를 앱 안 별도 창으로 연다. 세션(로그인)은 이 창 전용 저장소에 남고, claude.ai 밖으로는 못 나간다.
function openClaudeWeb(url: string) {
  if (new URL(url).hostname !== "claude.ai") return;
  const w = new BrowserWindow({ width: 1100, height: 800, title: "Claude", webPreferences: { partition: "persist:claude-web" } });
  w.removeMenu();
  const stay = (u: string) => new URL(u).hostname.endsWith("claude.ai") || new URL(u).hostname.endsWith("anthropic.com");
  const outside = (u: string) => /^https?:\/\//i.test(u) && shell.openExternal(u); // file: 같은 건 열지 않는다
  w.webContents.setWindowOpenHandler(({ url: u }) => (stay(u) || outside(u), { action: "deny" }));
  w.webContents.on("will-navigate", (e, u) => {
    if (stay(u)) return;
    e.preventDefault();
    outside(u);
  });
  w.loadURL(url);
}

app.on("window-all-closed", () => app.quit());
