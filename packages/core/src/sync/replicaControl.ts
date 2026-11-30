import type { LocalFolderReplica } from "./replicaIndex.js";
import { CaseCollisionError, type CaseCollisionPair } from "./pathCaseCollisions.js";

export interface ReplicaState {
  phase: "idle" | "scanning" | "syncing" | "pausing" | "paused" | "resuming" | "error" | "closing" | "closed";
  error?: string;
  /** Persists after a retry until a successful receive or explicit resolution. */
  caseCollision?: CaseCollisionPair[];
}

/** Stop new work immediately; let already admitted storage operations finish safely. */
export function createReplicaController(replica: LocalFolderReplica, settings?: {
  paused?: boolean;
  savePaused?: (paused: boolean) => Promise<void>;
  onCommittedChange?: (source: "local" | "received") => void;
}) {
  let paused = settings?.paused ?? false;
  let stopped = false;
  let closeTask: Promise<void> | undefined;
  let error: string | undefined;
  let collision: CaseCollisionPair[] | undefined;
  let transition: Promise<void> | undefined;
  let transitionTarget: boolean | undefined;
  const active = new Map<symbol, "scanning" | "syncing">();
  const listeners = new Set<(state: ReplicaState) => void>();
  const drained = new Set<() => void>();
  const committed = (source: "local" | "received") => {
    try { settings?.onCommittedChange?.(source); }
    catch { /* A notification failure must not change already-committed storage work. */ }
  };
  const getState = (): ReplicaState => ({
    phase: stopped ? (active.size || transition ? "closing" : "closed") : transition && transitionTarget === false ? "resuming" : paused ? (active.size || transition ? "pausing" : "paused") :
      active.size ? ([...active.values()].includes("syncing") ? "syncing" : "scanning") :
        error ? "error" : "idle",
    ...(error ? { error } : {}),
    ...(collision ? { caseCollision: collision } : {}),
  });
  const notify = () => {
    for (const listener of listeners) {
      // Presentation failures must not change the outcome of committed storage work.
      try { listener(getState()); } catch { /* Other subscribers still receive the state. */ }
    }
  };
  const run = async <T>(phase: "scanning" | "syncing", operation: () => Promise<T>,
    clearCollision = false): Promise<T> => {
    if (stopped) throw new Error("Folder replica is closed.");
    if (paused) throw new Error("Folder synchronization is paused.");
    const token = Symbol();
    active.set(token, phase);
    notify();
    try {
      const result = await operation();
      error = undefined;
      if (clearCollision) collision = undefined;
      return result;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      if (failure instanceof CaseCollisionError) collision = failure.collisions;
      throw failure;
    } finally {
      active.delete(token);
      if (!active.size) {
        for (const resolve of drained) resolve();
        drained.clear();
      }
      notify();
    }
  };
  const persist = (value: boolean, drained: Promise<void>) => {
    const operation = Promise.all([drained, Promise.resolve().then(() => settings?.savePaused?.(value))]).then(() => {
      paused = value;
      if (!value) error = undefined;
    }, failure => {
      error = failure instanceof Error ? failure.message : String(failure);
      throw failure;
    });
    transition = operation;
    transitionTarget = value;
    const finish = () => { transition = undefined; transitionTarget = undefined; notify(); };
    void operation.then(finish, finish);
    notify();
    return operation;
  };
  return {
    scan: () => run("scanning", replica.scan),
    ...(replica.hasPendingPublication ? {
      hasPendingPublication: () => run("scanning", replica.hasPendingPublication!),
      hasPendingPublicationWhilePaused: () => replica.hasPendingPublication!(),
    } : {}),
    readBlock: ((...args) => run("syncing", () => replica.readBlock(...args))) as LocalFolderReplica["readBlock"],
    ...(replica.publishedFiles ? {
      publishedFiles: () => run("scanning", replica.publishedFiles!),
      publishedFilesWhilePaused: () => replica.publishedFiles!(),
    } : {}),
    ...(replica.readCapturedBlock ? {
      readCapturedBlock: ((...args) => run("syncing", () => replica.readCapturedBlock!(...args))) as NonNullable<LocalFolderReplica["readCapturedBlock"]>,
    } : {}),
    ...(replica.receive ? { receive: ((...args) => run("syncing", async () => {
      const changed = await replica.receive!(...args);
      if (changed) committed("received");
      return changed;
    }, true)) as NonNullable<LocalFolderReplica["receive"]> } : {}),
    ...(replica.rehydrateCachedFile ? { rehydrateCachedFile: ((...args) => run("syncing", async () => {
      const restored = await replica.rehydrateCachedFile!(...args);
      if (restored) committed("received");
      return restored;
    }, true)) as NonNullable<LocalFolderReplica["rehydrateCachedFile"]> } : {}),
    ...(replica.edit ? { edit: ((...args) => run("syncing", async () => {
      const result = await replica.edit!(...args);
      committed("local");
      return result;
    })) as NonNullable<LocalFolderReplica["edit"]> } : {}),
    ...(replica.evictCachedFile ? { evictCachedFile: ((...args) => run("syncing", async () => {
      const evicted = await replica.evictCachedFile!(...args);
      if (evicted) committed("local");
      return evicted;
    })) as NonNullable<LocalFolderReplica["evictCachedFile"]> } : {}),
    isPaused: () => paused || stopped,
    close: () => {
      if (closeTask) return closeTask;
      stopped = true;
      const completion = active.size ? new Promise<void>(resolve => drained.add(resolve)) : Promise.resolve();
      closeTask = Promise.allSettled([completion, transition]).then(() => { notify(); });
      notify();
      return closeTask;
    },
    getState,
    subscribe: (listener: (state: ReplicaState) => void) => {
      listeners.add(listener);
      listener(getState());
      return () => { listeners.delete(listener); };
    },
    pause: (): Promise<void> => {
      if (stopped) throw new Error("Folder replica is closed.");
      if (transition) {
        if (transitionTarget) return transition;
        throw new Error("Folder synchronization is still resuming.");
      }
      paused = true;
      const completion = active.size ? new Promise<void>(resolve => drained.add(resolve)) : Promise.resolve();
      return persist(true, completion);
    },
    resume: () => {
      if (stopped) throw new Error("Folder replica is closed.");
      if (transition || (paused && active.size)) throw new Error("Folder synchronization is still pausing.");
      return persist(false, Promise.resolve());
    },
  };
}
