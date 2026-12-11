const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hub", {
  call: (name, ...args) => ipcRenderer.invoke(name, ...args),
  on: (event, fn) => ipcRenderer.on(event, (_, data) => fn(data)),
});
