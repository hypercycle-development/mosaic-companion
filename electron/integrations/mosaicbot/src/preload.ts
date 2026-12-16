import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("agent", {
  send: (text: string) =>
    ipcRenderer.invoke("agent:send", text),
  triggerHeartbeat: (agentId?: string) =>
    ipcRenderer.invoke("heartbeat:trigger", agentId),
  listSkills: () =>
    ipcRenderer.invoke("skills:list"),
  tasks: {
    enqueue: (input: { title: string; prompt: string; priority?: 0 | 1 | 2 | 3 }) =>
      ipcRenderer.invoke("tasks:enqueue", input),
  },
  onMessage: (cb: (msg: { to: string; text: string; channel: string }) => void) => {
    const handler = (
      _e: Electron.IpcRendererEvent,
      msg: { to: string; text: string; channel: string }
    ) => cb(msg);
    ipcRenderer.on("agent:message", handler);
    return () => {
      ipcRenderer.removeListener("agent:message", handler);
    };
  },
});

contextBridge.exposeInMainWorld("memory", {
  search: (query: string, opts?: { maxResults?: number; minScore?: number }) =>
    ipcRenderer.invoke("memory:search", query, opts),
  read: (relPath: string, from?: number, lines?: number) =>
    ipcRenderer.invoke("memory:read", relPath, from, lines),
  sync: () =>
    ipcRenderer.invoke("memory:sync"),
  status: () =>
    ipcRenderer.invoke("memory:status"),
});
