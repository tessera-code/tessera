import { contextBridge, ipcRenderer } from "electron";
import { IpcChannel, type TesseraApi } from "../shared/ipc";

const api: TesseraApi = {
  app: {
    getInfo: () => ipcRenderer.invoke(IpcChannel.appGetInfo),
  },
};

contextBridge.exposeInMainWorld("tessera", api);
