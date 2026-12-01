import { contextBridge, ipcRenderer } from "electron";
import { IpcChannel, type TesseraApi } from "../shared/ipc";

const api: TesseraApi = {
  app: {
    getInfo: () => ipcRenderer.invoke(IpcChannel.appGetInfo),
  },
  connections: {
    list: () => ipcRenderer.invoke(IpcChannel.connectionsList),
    create: (input) => ipcRenderer.invoke(IpcChannel.connectionsCreate, input),
    update: (id, patch) => ipcRenderer.invoke(IpcChannel.connectionsUpdate, id, patch),
    delete: (id) => ipcRenderer.invoke(IpcChannel.connectionsDelete, id),
  },
};

contextBridge.exposeInMainWorld("tessera", api);
