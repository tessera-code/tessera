import { randomUUID } from "node:crypto";
import { app, ipcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { IpcChannel, type AppInfo } from "../shared/ipc";
import type { AdapterRegistry } from "./adapters/registry";
import { changesConnection, passwordSchema, type ConnectionService } from "./connections/connection-service";
import { chooseFile, createFile, saveImage } from "./files";
import { isTrustedUrl, wrapHandler, type ArgsOf } from "./ipc-handler";
import {
  changeSetSchema,
  connectionIdSchema,
  connectionTestInputSchema,
  exportRequestSchema,
  importFileIdSchema,
  importFileOptionsSchema,
  importRequestSchema,
  licenceTextSchema,
  dataRecordSchema,
  exportedPathSchema,
  filePickerOptionsSchema,
  imageDataSchema,
  imageFileNameSchema,
  hostKeyInfoSchema,
  keyInputSchema,
  objectRefSchema,
  optionalRecordKeySchema,
  optionalRequestIdSchema,
  queryTextSchema,
  readOptionsSchema,
  recordKeySchema,
  recordKeysSchema,
  recordsSchema,
  requestIdSchema,
  runQueryOptionsSchema,
  schemaLocationSchema,
} from "./ipc-schemas";
import type { ExportService } from "./export/export-service";
import type { ImportService } from "./import/import-service";
import type { LicenceService } from "./licence/licence-service";
import type { SessionManager } from "./sessions/session-manager";
import type { KnownHosts } from "./storage/known-hosts";
import type { UpdateService } from "./updater";

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const devServerUrl = app.isPackaged ? undefined : process.env["ELECTRON_RENDERER_URL"];
  return isTrustedUrl(event.senderFrame?.url, devServerUrl);
}

/** Registers a validated handler (see `wrapHandler`) for `channel`. */
function handle<const S extends readonly z.ZodType[], R>(
  channel: string,
  schemas: S,
  handler: (...args: ArgsOf<S>) => R | Promise<R>,
): void {
  const wrapped = wrapHandler(schemas, handler);
  ipcMain.handle(channel, (event, ...raw: unknown[]) => wrapped(isTrustedSender(event), raw));
}

export interface IpcDependencies {
  connections: ConnectionService;
  sessions: SessionManager;
  registry: AdapterRegistry;
  updates: UpdateService;
  knownHosts: KnownHosts;
  exports: ExportService;
  imports: ImportService;
  licence: LicenceService;
}

export function registerIpc({ connections, sessions, registry, updates, knownHosts, exports, imports, licence }: IpcDependencies): void {
  const id = connectionIdSchema;
  const unchecked = z.unknown();

  handle(IpcChannel.appGetInfo, [], (): AppInfo => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron,
  }));

  // Updates from GitHub Releases (see updater.ts).
  handle(IpcChannel.updatesStatus, [], () => updates.status());
  handle(IpcChannel.updatesCheck, [], () => updates.check());
  handle(IpcChannel.updatesSetChannel, [z.enum(["stable", "beta"])], (channel) => updates.setChannel(channel));
  handle(IpcChannel.updatesInstall, [], () => updates.install());

  // The licence (see LicenceService and ADR 0002).
  handle(IpcChannel.licenceStatus, [], () => licence.status());
  handle(IpcChannel.licenceInstall, [licenceTextSchema], (text) => licence.install(text));
  handle(IpcChannel.licenceRemove, [], () => licence.remove());
  const paidUiFeatures = { "er-diagrams": "ER diagrams" } as const;
  handle(IpcChannel.licenceRequirePaid, [id, z.enum(Object.keys(paidUiFeatures) as [keyof typeof paidUiFeatures])], (connectionId, feature) =>
    sessions.requirePaid(connectionId, paidUiFeatures[feature]),
  );

  // Connections. Deleting one, or changing how it connects, closes its open
  // session, so the next open uses the new settings. Renaming doesn't.
  // ConnectionService validates its own input, so those arguments pass through as unknown.
  handle(IpcChannel.connectionsList, [], () => connections.list());
  handle(IpcChannel.connectionsCreate, [unchecked], (input) => connections.create(input));
  handle(IpcChannel.connectionsUpdate, [unchecked, unchecked], async (connectionId, patch) => {
    const updated = await connections.update(connectionId, patch);
    if (changesConnection(patch)) await sessions.close(updated.id);
    return updated;
  });
  handle(IpcChannel.connectionsDuplicate, [unchecked], (connectionId) => connections.duplicate(connectionId));
  handle(IpcChannel.connectionsDelete, [id], async (connectionId) => {
    await connections.delete(connectionId);
    await sessions.close(connectionId);
  });

  // Databases
  // File pickers for file connection fields (e.g. a SQLite database).
  handle(IpcChannel.filesChoose, [filePickerOptionsSchema], (options) => chooseFile(options));
  handle(IpcChannel.filesCreate, [filePickerOptionsSchema], (options) => createFile(options));
  handle(IpcChannel.filesSaveImage, [imageFileNameSchema, imageDataSchema], (fileName, data) => saveImage(fileName, data));

  handle(IpcChannel.dbEngines, [], () => registry.list());
  handle(IpcChannel.dbTestConnection, [connectionTestInputSchema], async (input) => {
    const saved = input.connectionId ? await connections.getConnectionWithSecret(input.connectionId) : undefined;
    const secret = input.password ?? saved?.secret;
    const sshSecret = input.sshPassword ?? saved?.sshSecret;
    const config = {
      id: input.connectionId ?? randomUUID(),
      name: saved?.config.name ?? "Connection test",
      engine: input.engine,
      options: input.options,
      ...(input.ssh ? { ssh: input.ssh } : {}),
      readOnly: true,
    };
    return sessions.test(config, secret, sshSecret);
  });
  handle(IpcChannel.dbOpen, [id, passwordSchema.optional(), passwordSchema.optional()], (connectionId, password, sshPassword) =>
    sessions.open(connectionId, password, sshPassword),
  );
  handle(IpcChannel.dbClose, [id], (connectionId) => sessions.close(connectionId));
  handle(IpcChannel.dbPing, [id], (connectionId) => sessions.ping(connectionId));
  handle(IpcChannel.dbListNamespaces, [id, objectRefSchema.optional()], (connectionId, parent) =>
    sessions.listNamespaces(connectionId, parent),
  );
  handle(IpcChannel.dbDescribe, [id, objectRefSchema], (connectionId, target) => sessions.describe(connectionId, target));
  handle(
    IpcChannel.dbRead,
    [id, objectRefSchema, readOptionsSchema, optionalRequestIdSchema],
    (connectionId, target, options, requestId) => sessions.read(connectionId, target, options, requestId),
  );
  handle(IpcChannel.dbInsert, [id, objectRefSchema, recordsSchema], (connectionId, target, records) =>
    sessions.insert(connectionId, target, records),
  );
  handle(
    IpcChannel.dbUpdate,
    [id, objectRefSchema, recordKeySchema, dataRecordSchema],
    (connectionId, target, key, changes) => sessions.update(connectionId, target, key, changes),
  );
  handle(IpcChannel.dbDelete, [id, objectRefSchema, recordKeysSchema], (connectionId, target, keys) =>
    sessions.delete(connectionId, target, keys),
  );
  handle(IpcChannel.dbRunQuery, [id, queryTextSchema, optionalRequestIdSchema, runQueryOptionsSchema], (connectionId, text, requestId, options) =>
    sessions.runQuery(connectionId, text, requestId, options?.confirmed === true),
  );
  handle(IpcChannel.dbPreviewChanges, [id, objectRefSchema, changeSetSchema], (connectionId, target, changes) =>
    sessions.previewChanges(connectionId, target, changes),
  );
  handle(IpcChannel.dbApplyChanges, [id, objectRefSchema, changeSetSchema], (connectionId, target, changes) =>
    sessions.applyChanges(connectionId, target, changes),
  );
  handle(IpcChannel.dbGetDocument, [id, objectRefSchema, recordKeySchema], (connectionId, target, key) => sessions.getDocument(connectionId, target, key));
  handle(IpcChannel.dbReplaceDocument, [id, objectRefSchema, recordKeySchema, dataRecordSchema], (connectionId, target, key, document) =>
    sessions.replaceDocument(connectionId, target, key, document),
  );
  handle(IpcChannel.dbInsertDocument, [id, objectRefSchema, dataRecordSchema], (connectionId, target, document) =>
    sessions.insertDocument(connectionId, target, document),
  );
  handle(IpcChannel.dbGetKey, [id, objectRefSchema, recordKeySchema], (connectionId, target, key) => sessions.getKey(connectionId, target, key));
  handle(IpcChannel.dbPutKey, [id, objectRefSchema, optionalRecordKeySchema, keyInputSchema], (connectionId, target, key, entry) =>
    sessions.putKey(connectionId, target, key, entry),
  );
  handle(IpcChannel.dbCancel, [requestIdSchema], (requestId) => sessions.cancel(requestId));
  handle(IpcChannel.dbCompareSchemas, [schemaLocationSchema, schemaLocationSchema], (source, target) => sessions.compareSchemas(source, target));

  // Exports (see ExportService).
  handle(IpcChannel.exportsStart, [exportRequestSchema], (request) => exports.start(request));
  handle(IpcChannel.exportsCancel, [requestIdSchema], (requestId) => exports.cancel(requestId));
  handle(IpcChannel.exportsReveal, [exportedPathSchema], (path) => exports.reveal(path));

  // Imports (see ImportService).
  handle(IpcChannel.importsChoose, [], () => imports.choose());
  handle(IpcChannel.importsPreview, [importFileIdSchema, importFileOptionsSchema], (fileId, options) => imports.preview(fileId, options));
  handle(IpcChannel.importsStart, [importRequestSchema], (request) => imports.start(request));
  handle(IpcChannel.importsCancel, [requestIdSchema], (requestId) => imports.cancel(requestId));

  // SSH: trusting a host key the user checked (see KnownHosts).
  handle(IpcChannel.sshTrustHostKey, [hostKeyInfoSchema], (key) => knownHosts.trust(key));
}
