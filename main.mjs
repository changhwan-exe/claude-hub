import { app, BrowserWindow, ipcMain, dialog, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Hub, MODELS, EFFORTS, ACCOUNTS } from "./hub.mjs";

let win = null;
const asks = new Map(); // 권한 질문 id → {req, resolve}
const emit = (event, data) => win?.webContents.send(event, data);

app.whenReady().then(() => {
  const file = path.join(app.getPath("userData"), "chats.json");
  const chats = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  // 임시 파일에 쓰고 이름을 바꿔서, 쓰다가 꺼져도 chats.json 이 깨지지 않게 한다.
  const save = (all) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
    fs.renameSync(`${file}.tmp`, file);
  };
  const ask = (chatId, req) =>
    new Promise((resolve) => {
      const id = crypto.randomUUID();
      const full = { id, chatId, ...req };
      asks.set(id, { req: full, resolve });
      emit("ask", full);
    });
  const logFile = path.join(app.getPath("userData"), "limits.log");
  const log = (entry) => fs.appendFile(logFile, `${JSON.stringify(entry)}\n`, () => {});
  const orderFile = path.join(app.getPath("userData"), "order.json");
  const order = fs.existsSync(orderFile) ? JSON.parse(fs.readFileSync(orderFile, "utf8")) : [];
  const saveOrder = (names) => fs.writeFileSync(orderFile, JSON.stringify(names));
  // 앱에서 추가한 계정은 코드의 ACCOUNTS 뒤에 붙는다.
  const accountsFile = path.join(app.getPath("userData"), "accounts.json");
  const added = fs.existsSync(accountsFile) ? JSON.parse(fs.readFileSync(accountsFile, "utf8")) : [];
  const saveAccounts = (list) => fs.writeFileSync(accountsFile, JSON.stringify(list));
  const hub = new Hub({ chats, save, emit, ask, log, order, saveOrder, saveAccounts, accounts: [...ACCOUNTS, ...added.map((a) => ({ ...a, added: true }))] });

  ipcMain.handle("state", () => ({
    chats: hub.chats,
    accounts: hub.accountStatus(),
    busy: hub.chats.filter((c) => hub.rt.get(c.id)?.current).map((c) => c.id),
    asks: [...asks.values()].map((a) => a.req),
    models: MODELS.map(({ id, label }) => ({ id, label })),
    efforts: EFFORTS,
  }));
  ipcMain.handle("setOrder", (_, names) => hub.setOrder(names));
  // 입력 오류는 예외 대신 {error} 로 돌려줘서 화면이 그대로 보여 주게 한다.
  ipcMain.handle("addAccount", (_, name, dir) => {
    try {
      hub.addAccount(name, dir);
      return {};
    } catch (e) {
      return { error: e.message };
    }
  });
  ipcMain.handle("loginAccount", (_, name) => hub.loginAccount(name));
  ipcMain.handle("usage", () => hub.usage());
  ipcMain.handle("mcpStatus", (_, account) => hub.mcpStatus(account));
  ipcMain.handle("mcpLogin", (_, account, server) => hub.mcpLogin(account, server));
  ipcMain.handle("setAccount", (_, id, name) => hub.setAccount(id, name));
  ipcMain.handle("rename", (_, id, title) => hub.rename(id, title));
  ipcMain.handle("setOptions", (_, id, opts) => hub.setOptions(id, opts));
  ipcMain.handle("pickFolder", async () => (await dialog.showOpenDialog(win, { properties: ["openDirectory"] })).filePaths[0] ?? null);
  ipcMain.handle("create", (_, args) => hub.create(args));
  ipcMain.handle("send", (_, id, text) => void hub.send(id, text)); // 결과는 이벤트로 온다
  ipcMain.handle("stop", (_, id) => hub.stop(id));
  ipcMain.handle("remove", (_, id) => hub.remove(id));
  ipcMain.handle("answer", (_, id, answer) => {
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
  const openWeb = (url) => /^https?:\/\//i.test(url) && shell.openExternal(url);
  win.webContents.setWindowOpenHandler(({ url }) => (openWeb(url), { action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => {
    e.preventDefault();
    openWeb(url);
  });
  win.loadFile("index.html");
});

app.on("window-all-closed", () => app.quit());
