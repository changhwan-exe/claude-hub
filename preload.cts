const { contextBridge, ipcRenderer } = require("electron") as typeof import("electron");

// 샌드박스된 preload 는 CommonJS 라야 해서 .cts → preload.cjs 로 컴파일한다(`npm run build`).
contextBridge.exposeInMainWorld("hub", {
  call: (name: string, ...args: unknown[]) => ipcRenderer.invoke(name, ...args),
  on: (event: string, fn: (data: unknown) => void) => ipcRenderer.on(event, (_, data) => fn(data)),
});
