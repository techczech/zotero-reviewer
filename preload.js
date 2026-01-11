const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("zoteroReviewer", {
  getConfig: () => ipcRenderer.invoke("config:get"),
  setConfig: (updates) => ipcRenderer.invoke("config:set", updates),
  selectZoteroDir: () => ipcRenderer.invoke("config:selectZoteroDir"),
  listItems: () => ipcRenderer.invoke("zotero:listItems"),
  listItemsFiltered: (filters) => ipcRenderer.invoke("zotero:listItems", filters),
  listCollections: () => ipcRenderer.invoke("zotero:listCollections"),
  listAuthors: () => ipcRenderer.invoke("zotero:listAuthors"),
  listGeminiModels: () => ipcRenderer.invoke("gemini:listModels"),
  testGeminiKey: () => ipcRenderer.invoke("gemini:testKey"),
  cancelIndex: () => ipcRenderer.invoke("index:cancel"),
  cancelApi: () => ipcRenderer.invoke("api:cancel"),
  onIndexProgress: (handler) => ipcRenderer.on("index:progress", handler),
  offIndexProgress: (handler) => ipcRenderer.off("index:progress", handler),
  buildIndex: (itemIds, collectionId) =>
    ipcRenderer.invoke("index:build", { itemIds, collectionId }),
  summarizeItem: (itemId, title) =>
    ipcRenderer.invoke("item:summarize", { itemId, title }),
  askQuestion: (itemId, title, question) =>
    ipcRenderer.invoke("item:ask", { itemId, title, question }),
  compareItems: (left, right) =>
    ipcRenderer.invoke("item:compare", { left, right }),
});
