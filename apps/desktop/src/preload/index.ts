import { contextBridge, ipcRenderer } from "electron";
import { IpcChannel, type ExportProgress, type ImportProgress, type TesseraBridge, type TesseraEvents, type UpdateStatus } from "../shared/ipc";

// Every handler in main resolves to an IpcResult and never throws, so these
// just forward. The renderer unwraps results with `unwrapBridge`.
const api: TesseraBridge = {
  app: {
    getInfo: () => ipcRenderer.invoke(IpcChannel.appGetInfo),
  },
  updates: {
    status: () => ipcRenderer.invoke(IpcChannel.updatesStatus),
    check: () => ipcRenderer.invoke(IpcChannel.updatesCheck),
    setChannel: (channel) => ipcRenderer.invoke(IpcChannel.updatesSetChannel, channel),
    install: () => ipcRenderer.invoke(IpcChannel.updatesInstall),
  },
  licence: {
    status: () => ipcRenderer.invoke(IpcChannel.licenceStatus),
    install: (text) => ipcRenderer.invoke(IpcChannel.licenceInstall, text),
    remove: () => ipcRenderer.invoke(IpcChannel.licenceRemove),
    requirePaid: (connectionId, feature) => ipcRenderer.invoke(IpcChannel.licenceRequirePaid, connectionId, feature),
  },
  connections: {
    list: () => ipcRenderer.invoke(IpcChannel.connectionsList),
    create: (input) => ipcRenderer.invoke(IpcChannel.connectionsCreate, input),
    update: (id, patch) => ipcRenderer.invoke(IpcChannel.connectionsUpdate, id, patch),
    delete: (id) => ipcRenderer.invoke(IpcChannel.connectionsDelete, id),
    duplicate: (id) => ipcRenderer.invoke(IpcChannel.connectionsDuplicate, id),
  },
  files: {
    choose: (options) => ipcRenderer.invoke(IpcChannel.filesChoose, options),
    create: (options) => ipcRenderer.invoke(IpcChannel.filesCreate, options),
    saveImage: (fileName, data) => ipcRenderer.invoke(IpcChannel.filesSaveImage, fileName, data),
  },
  db: {
    engines: () => ipcRenderer.invoke(IpcChannel.dbEngines),
    testConnection: (input) => ipcRenderer.invoke(IpcChannel.dbTestConnection, input),
    open: (connectionId, password, sshPassword) => ipcRenderer.invoke(IpcChannel.dbOpen, connectionId, password, sshPassword),
    close: (connectionId) => ipcRenderer.invoke(IpcChannel.dbClose, connectionId),
    ping: (connectionId) => ipcRenderer.invoke(IpcChannel.dbPing, connectionId),
    listNamespaces: (connectionId, parent) => ipcRenderer.invoke(IpcChannel.dbListNamespaces, connectionId, parent),
    describe: (connectionId, target) => ipcRenderer.invoke(IpcChannel.dbDescribe, connectionId, target),
    read: (connectionId, target, options, requestId) =>
      ipcRenderer.invoke(IpcChannel.dbRead, connectionId, target, options, requestId),
    insert: (connectionId, target, records) => ipcRenderer.invoke(IpcChannel.dbInsert, connectionId, target, records),
    update: (connectionId, target, key, changes) =>
      ipcRenderer.invoke(IpcChannel.dbUpdate, connectionId, target, key, changes),
    delete: (connectionId, target, keys) => ipcRenderer.invoke(IpcChannel.dbDelete, connectionId, target, keys),
    runQuery: (connectionId, text, requestId, options) =>
      ipcRenderer.invoke(IpcChannel.dbRunQuery, connectionId, text, requestId, options),
    previewChanges: (connectionId, target, changes) => ipcRenderer.invoke(IpcChannel.dbPreviewChanges, connectionId, target, changes),
    applyChanges: (connectionId, target, changes) => ipcRenderer.invoke(IpcChannel.dbApplyChanges, connectionId, target, changes),
    getDocument: (connectionId, target, key) => ipcRenderer.invoke(IpcChannel.dbGetDocument, connectionId, target, key),
    replaceDocument: (connectionId, target, key, document) => ipcRenderer.invoke(IpcChannel.dbReplaceDocument, connectionId, target, key, document),
    insertDocument: (connectionId, target, document) => ipcRenderer.invoke(IpcChannel.dbInsertDocument, connectionId, target, document),
    getKey: (connectionId, target, key) => ipcRenderer.invoke(IpcChannel.dbGetKey, connectionId, target, key),
    putKey: (connectionId, target, key, entry) => ipcRenderer.invoke(IpcChannel.dbPutKey, connectionId, target, key, entry),
    cancel: (requestId) => ipcRenderer.invoke(IpcChannel.dbCancel, requestId),
    compareSchemas: (source, target) => ipcRenderer.invoke(IpcChannel.dbCompareSchemas, source, target),
  },
  exports: {
    start: (request) => ipcRenderer.invoke(IpcChannel.exportsStart, request),
    cancel: (requestId) => ipcRenderer.invoke(IpcChannel.exportsCancel, requestId),
    reveal: (path) => ipcRenderer.invoke(IpcChannel.exportsReveal, path),
  },
  imports: {
    choose: () => ipcRenderer.invoke(IpcChannel.importsChoose),
    preview: (fileId, options) => ipcRenderer.invoke(IpcChannel.importsPreview, fileId, options),
    start: (request) => ipcRenderer.invoke(IpcChannel.importsStart, request),
    cancel: (requestId) => ipcRenderer.invoke(IpcChannel.importsCancel, requestId),
  },
  ssh: {
    trustHostKey: (key) => ipcRenderer.invoke(IpcChannel.sshTrustHostKey, key),
  },
};

contextBridge.exposeInMainWorld("tessera", api);

/** Subscribes to one main → UI channel; the UI gets only the payload, never the IPC event. */
function listen<T extends unknown[]>(channel: string, listener: (...args: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...(args as T));
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const events: TesseraEvents = {
  onUpdateStatus: (listener) => listen<[UpdateStatus]>(IpcChannel.eventUpdateStatus, listener),
  onShowUpdates: (listener) => listen<[]>(IpcChannel.eventShowUpdates, listener),
  onExportProgress: (listener) => listen<[ExportProgress]>(IpcChannel.eventExportProgress, listener),
  onImportProgress: (listener) => listen<[ImportProgress]>(IpcChannel.eventImportProgress, listener),
};

contextBridge.exposeInMainWorld("tesseraEvents", events);
