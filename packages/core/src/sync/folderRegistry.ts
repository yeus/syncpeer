import type { createReplicaController, ReplicaState } from "./replicaControl.js";
import type { LocalFolderReplica } from "./replicaIndex.js";
import type { LocalReleaseRecord } from "./folderRetention.js";
import { CaseCollisionError } from "./pathCaseCollisions.js";

export interface FolderRegistration {
  id: string;
  label: string;
  /** Host-owned opaque private storage reference, not a password or a peer address. */
  storageId: string;
  /** Content backend. Absent keeps the encrypted virtual replica store. */
  storageBackend?: "virtual" | "native";
  /** Host-owned native directory root; native content lives here instead of the private store. */
  nativeRootId?: string;
  /** The user explicitly confirmed adopting files that were already in that directory. */
  adopted?: boolean;
  /** Explicit opt-in: this service is the cache owner for this folder. */
  downloads?: boolean;
  /** Kept for remote browsing, but excluded from automatic local-copy attachment. */
  browseOnly?: boolean;
  /** User created this root on the device; never interpret its absence from a peer as withdrawal. */
  createdLocally?: boolean;
}

export interface RegisteredFolderState extends FolderRegistration {
  phase: ReplicaState["phase"] | "opening";
  error?: string;
  caseCollision?: ReplicaState["caseCollision"];
}

export interface OpenedFolder {
  replica: ReturnType<typeof createReplicaController>;
  close: () => Promise<void>;
}

export const validateRegistrations = (values: FolderRegistration[]) => {
  if (!Array.isArray(values)) throw new Error("Invalid folder registrations.");
  const ids = new Set<string>(), roots = new Set<string>(), nativeRoots = new Set<string>();
  return values.map(value => {
    if (!value || [value.id, value.label, value.storageId].some(part => typeof part !== "string" || !part.trim() || part !== part.trim())) {
      throw new Error("Invalid folder registration.");
    }
    if (ids.has(value.id)) throw new Error("Folder is already registered.");
    if (roots.has(value.storageId)) throw new Error("Storage root is already registered.");
    if (value.storageBackend !== undefined && value.storageBackend !== "virtual" && value.storageBackend !== "native") {
      throw new Error("Invalid folder storage backend.");
    }
    const native = value.storageBackend === "native";
    if (native !== (value.nativeRootId !== undefined) ||
      native && (typeof value.nativeRootId !== "string" || !value.nativeRootId.trim() ||
        value.nativeRootId !== value.nativeRootId.trim() || value.nativeRootId === value.storageId)) {
      throw new Error("Invalid native folder root.");
    }
    if (native && nativeRoots.has(value.nativeRootId!)) throw new Error("Native folder root is already mapped.");
    ids.add(value.id); roots.add(value.storageId);
    if (native) nativeRoots.add(value.nativeRootId!);
    if (value.downloads !== undefined && typeof value.downloads !== "boolean" ||
       value.browseOnly !== undefined && typeof value.browseOnly !== "boolean" ||
       value.createdLocally !== undefined && typeof value.createdLocally !== "boolean" ||
       value.adopted !== undefined && typeof value.adopted !== "boolean" ||
      value.downloads && value.browseOnly) throw new Error("Invalid folder copy registration.");
    return { id: value.id, label: value.label, storageId: value.storageId,
       ...(native ? { storageBackend: "native" as const, nativeRootId: value.nativeRootId } : {}),
       ...(native && value.adopted === true ? { adopted: true } : {}),
       ...(value.downloads ? { downloads: true } : {}), ...(value.browseOnly ? { browseOnly: true } : {}),
       ...(value.createdLocally ? { createdLocally: true } : {}) };
  });
};

/** Copy-state changes never alter the folder identity, backend binding or origin. */
const copyRegistration = (
  folder: FolderRegistration,
  copy: { downloads?: boolean; browseOnly?: boolean },
): FolderRegistration => ({
  id: folder.id, label: folder.label, storageId: folder.storageId,
  ...(folder.storageBackend === "native"
    ? { storageBackend: "native" as const, nativeRootId: folder.nativeRootId } : {}),
  ...(folder.adopted === true ? { adopted: true } : {}),
  ...(copy.downloads ? { downloads: true } : {}),
  ...(copy.browseOnly ? { browseOnly: true } : {}),
  ...(folder.createdLocally ? { createdLocally: true } : {}),
});

/** One lifecycle owner per profile; persistence and unlocking stay at host boundaries. */
export function createFolderRegistry(dependencies: {
  load: () => Promise<FolderRegistration[]>;
  save: (folders: FolderRegistration[]) => Promise<void>;
  commitRelease?: (folders: FolderRegistration[], record: LocalReleaseRecord) => Promise<void>;
  open: (folder: FolderRegistration, signal: AbortSignal) => Promise<OpenedFolder>;
}) {
  const entries = new Map<string, { config: FolderRegistration; state: ReplicaState | { phase: "opening"; error?: string };
    opened?: OpenedFolder; unsubscribe?: () => void }>();
  const listeners = new Set<(folders: RegisteredFolderState[]) => void>();
  const shutdown = new AbortController();
  let initialized = false;
  let queue = Promise.resolve();
  let closeTask: Promise<void> | undefined;
  const getState = (): RegisteredFolderState[] => [...entries.values()].map(entry => ({ ...entry.config, ...entry.state }));
  const notify = () => {
    for (const listener of listeners) { try { listener(getState()); } catch { /* Rendering cannot invalidate storage work. */ } }
  };
  const enqueue = <T>(operation: () => Promise<T>) => {
    const task = queue.then(async () => {
      if (shutdown.signal.aborted) throw new Error("Folder registry is closed.");
      return operation();
    });
    queue = task.then(() => {}, () => {});
    return task;
  };
  const requireEntry = (id: string) => {
    if (!initialized) throw new Error("Folder registry is not initialized.");
    const entry = entries.get(id);
    if (!entry) throw new Error("Folder is not registered.");
    return entry;
  };
  const stopEntry = async (entry: ReturnType<typeof requireEntry>) => {
    if (!entry.opened) return;
    entry.unsubscribe?.(); entry.unsubscribe = undefined;
    entry.state = { phase: "closing" }; notify();
    try {
      await entry.opened.replica.close();
      await entry.opened.close();
      entry.opened = undefined;
      entry.state = { phase: "closed" }; notify();
    } catch (error) {
      entry.state = { phase: "error", error: error instanceof Error ? error.message : String(error) }; notify();
      throw error;
    }
  };
  const openEntry = async (id: string) => {
    const entry = requireEntry(id);
    if (entry.opened) {
      if (entry.opened.replica.getState().phase !== "closed") return;
      await stopEntry(entry);
    }
    entry.state = { phase: "opening" }; notify();
    try {
      const opened = await dependencies.open({ ...entry.config }, shutdown.signal);
      entry.opened = opened;
      if (shutdown.signal.aborted) { await stopEntry(entry); shutdown.signal.throwIfAborted(); }
      entry.unsubscribe = opened.replica.subscribe(state => { entry.state = state; notify(); });
    } catch (error) {
      entry.state = shutdown.signal.aborted && !entry.opened ? { phase: "closed" }
        : { phase: "error", error: error instanceof Error ? error.message : String(error),
          ...(error instanceof CaseCollisionError ? { caseCollision: error.collisions } : {}) };
      notify();
      throw error;
    }
  };
  return {
    getState,
    subscribe: (listener: (folders: RegisteredFolderState[]) => void) => {
      listeners.add(listener); listener(getState());
      return () => { listeners.delete(listener); };
    },
    initialize: () => enqueue(async () => {
      if (initialized) return;
      const configs = validateRegistrations(await dependencies.load());
      for (const config of configs) entries.set(config.id, { config, state: { phase: "closed" } });
      initialized = true; notify();
    }),
    add: (config: FolderRegistration, open = true) => enqueue(async () => {
      if (!initialized) throw new Error("Folder registry is not initialized.");
      const configs = validateRegistrations([...entries.values()].map(entry => entry.config).concat(config));
      const added = { ...configs.at(-1)! };
      await dependencies.save(configs);
      entries.set(added.id, { config: added, state: { phase: "closed" } }); notify();
      if (open) await openEntry(added.id);
    }),
    open: (id: string) => enqueue(() => openEntry(id)),
    attachDownloads: (id: string) => enqueue(async () => {
      const entry = requireEntry(id);
      const config = copyRegistration(entry.config, { downloads: true });
      await dependencies.save([...entries.values()].map(value => value === entry ? config : value.config));
      entry.config = config; notify();
    }),
    detachDownloads: (id: string) => enqueue(async () => {
      const entry = requireEntry(id);
      if (!entry.config.downloads) return;
      const config = copyRegistration(entry.config, {});
      await dependencies.save([...entries.values()].map(value => value === entry ? config : value.config));
      entry.config = config; notify();
    }),
    markBrowseOnly: (id: string) => enqueue(async () => {
      const entry = requireEntry(id);
      const config = copyRegistration(entry.config, { browseOnly: true });
      await dependencies.save([...entries.values()].map(value => value === entry ? config : value.config));
      entry.config = config; notify();
      await stopEntry(entry);
    }),
    commitBrowseOnlyRelease: (id: string, record: LocalReleaseRecord) => enqueue(async () => {
      const entry = requireEntry(id);
      if (!entry.config.downloads || !dependencies.commitRelease) {
        throw new Error("Local copy release is unavailable for this folder.");
      }
      const config = copyRegistration(entry.config, { browseOnly: true });
      await dependencies.commitRelease([...entries.values()].map(value => value === entry ? config : value.config), record);
      entry.config = config; notify();
      await stopEntry(entry);
    }),
    getReplica: (id: string): LocalFolderReplica | undefined => requireEntry(id).opened?.replica,
    pause: (id: string) => enqueue(async () => {
      const opened = requireEntry(id).opened;
      if (!opened) throw new Error("Folder is not open.");
      await opened.replica.pause();
    }),
    resume: (id: string) => enqueue(async () => {
      const opened = requireEntry(id).opened;
      if (!opened) throw new Error("Folder is not open.");
      await opened.replica.resume();
    }),
    /** Switch the content backend, persist it, then reopen; identity is unchanged. */
    rebind: (id: string, binding: { storageBackend?: "native"; nativeRootId?: string }) => enqueue(async () => {
      const entry = requireEntry(id);
      await stopEntry(entry);
      const configs = validateRegistrations([...entries.values()].map(value => value === entry
        ? { ...value.config, storageBackend: binding.storageBackend, nativeRootId: binding.nativeRootId }
        : value.config));
      await dependencies.save(configs);
      const next = configs.find(config => config.id === id)!;
      entry.config = next; notify();
      await openEntry(id);
    }),
    /** Forget configuration only; never delete local or remote data implicitly. */
    detach: (id: string) => enqueue(async () => {
      const entry = requireEntry(id);
      await stopEntry(entry);
      await dependencies.save([...entries.values()].filter(value => value !== entry).map(value => ({ ...value.config })));
      entries.delete(id); notify();
    }),
    close: () => {
      shutdown.abort();
      closeTask ??= (async () => {
        await queue;
        const results = await Promise.allSettled([...entries.values()].map(stopEntry));
        const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, "Some folder resources could not be closed.");
      })().catch(error => { closeTask = undefined; throw error; });
      return closeTask;
    },
  };
}
