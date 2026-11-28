// code-analysis-disable lines -- Multi-peer integration scenario kept linear for readability.
import assert from "node:assert/strict";
import test from "node:test";
import { useTemporaryMetadataRoot } from "./node-storage-fixture.ts";

useTemporaryMetadataRoot();
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { computeDeviceId } from "../packages/core/dist/core/transport/node.js";
import { createNodeSyncpeerClient, createNodeHostAdapter, createNodeFolderSyncStorage, listenNodePeer,
  listenNodePeers } from "../packages/core/dist/node.js";
import { createSyncpeerCoreClient } from "../packages/core/dist/client.js";
import { createDocumentFilesystem } from "../packages/core/dist/sync/documentFilesystem.js";
import { createDocumentCache } from "../packages/core/dist/sync/documentCache.js";
import { dispatchDocumentCommand } from "../packages/core/dist/sync/documentCommands.js";
import { createSyncpeerBrowserClient } from "../packages/core/dist/ui/browserClient.js";
import { startIncomingPeerService } from "../packages/core/dist/sync/incomingPeerService.js";
import { ClusterConfig, FrameParser, MessageTypeValues, encodeMessageFrame, type BepIndex, type BepClusterConfig } from "../packages/core/dist/core/protocol/bep.js";
import type { SyncpeerSessionHandle } from "../packages/core/src/client.ts";
import { createNodeFolderReplica } from "../packages/core/dist/sync/nodeReplica.js";
import { randomBytes } from "node:crypto";
import { sha256 } from "@noble/hashes/sha2.js";
import { createCiphertextReplica, deriveUntrustedFolderCrypto, writeEncryptedDiskFile,
  loadCiphertextDiskMetadata, readCiphertextBlock, createOwnedDeviceIdentity,
  createOwnedRecoveryKit } from "@syncpeer/core/filesystem";
import { createLanFixture, generateSyncthingIdentity } from "./lan-test/syncthing.ts";
import { sameDeviceId } from "../packages/core/src/ui/helpers.ts";
import { memoryDocumentStorage, memoryReplicaStorage } from "./lan-test/replica-storage.ts";

async function createTestPeerIdentity(root: string, name: string) {
  const cert = path.join(root, `${name}.pem`);
  const key = path.join(root, `${name}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-days", "1", "-subj", "/CN=synthetic-peer", "-keyout", key, "-out", cert], { stdio: "ignore" });
  const certPem = await readFile(cert, "utf8");
  return { certPem, keyPem: await readFile(key, "utf8"), deviceId: computeDeviceId(new X509Certificate(certPem).raw) };
}

async function makeDocuments(profileId: string) {
  const { openStorage } = memoryDocumentStorage();
  return createDocumentFilesystem({ profileId, deviceCounterId: profileId === "a" ? "1" : "2",
    openStorage, profile: await openStorage("profile"), randomBytes,
    availableBytes: async () => 1024 * 1024 * 1024,
    rememberedSecret: { isDeviceUnlocked: async () => true, load: async () => null,
      save: async () => {}, remove: async () => {} } });
}

async function freeLocalPort() {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

test("a direct peer that completes TLS but never sends BEP hello times out", { timeout: 10000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-half-open-"));
  const sockets = new Set<TLSSocket>();
  let server: ReturnType<typeof createTlsServer> | undefined;
  try {
    const [local, remote] = await Promise.all([
      createTestPeerIdentity(root, "local"), createTestPeerIdentity(root, "remote"),
    ]);
    server = createTlsServer({ cert: remote.certPem, key: remote.keyPem,
      requestCert: true, rejectUnauthorized: false, ALPNProtocols: ["bep/1.0"] }, socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => server!.listen(0, "127.0.0.1", resolve).once("error", reject));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const outcome = await Promise.race([
      createNodeSyncpeerClient().openSession({ ...local, host: "127.0.0.1", port: address.port,
        expectedDeviceId: remote.deviceId, discoveryMode: "direct", timeoutMs: 300,
        deviceName: "synthetic-timeout-client" }).then(
        session => session.close().then(() => "unexpected-session"), error => String(error)),
      new Promise<string>(resolve => setTimeout(() => resolve("stalled"), 1500)),
    ]);
    assert.notEqual(outcome, "stalled", "The BEP handshake must respect the direct connection timeout.");
    assert.match(outcome, /timed out|timeout|cancelled/i);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server?.close(() => resolve()) ?? resolve());
    await rm(root, { recursive: true, force: true });
  }
});

test("paired peers synchronize the encrypted settings replica without exposing it as a document folder",
  { timeout: 15000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "syncpeer-settings-peer-"));
    const source = await makeDocuments("a"), target = await makeDocuments("b");
    let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
    let outgoing: SyncpeerSessionHandle | undefined, incoming: SyncpeerSessionHandle | undefined;
    try {
      const [a, b] = await Promise.all([createTestPeerIdentity(root, "a"), createTestPeerIdentity(root, "b")]);
      await source.initialize(); await target.initialize();
      const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
      await source.createVault("synthetic-settings-master", false, a.deviceId, kit.publicKey);
      const targetIdentity = await createOwnedDeviceIdentity(crypto.subtle, randomBytes, b.deviceId);
      const targetDevice = { id: targetIdentity.id, syncthingId: targetIdentity.syncthingId,
        state: targetIdentity.state, signingKey: targetIdentity.signingKey };
      await target.importPairingTransfer(await source.exportPairingTransfer(a.deviceId, targetDevice),
        targetIdentity, "synthetic-target-master", false);
      const [sourceFolder] = await source.sessionSharedFolders(b.deviceId);
      const [targetFolder] = await target.sessionSharedFolders(a.deviceId);
      assert.equal(sourceFolder.internal, true); assert.equal(targetFolder.id, sourceFolder.id);
      const change = { id: "change-one", deviceId: (await source.ownedDevices()).localDeviceId!,
        path: ["folders", "photos", "retention"], parents: [],
        value: { minimumCopies: 2, retentionRevision: 2, holders: [] } };
      await source.appendPersonalSpaceChange(change);
      const accepted = Promise.withResolvers<SyncpeerSessionHandle>();
      listener = await listenNodePeer({ ...a, host: "127.0.0.1", port: 0,
        expectedDeviceId: b.deviceId, sharedFolders: [sourceFolder], timeoutMs: 3000,
        replicaScanIntervalMs: 100, onSession: session => accepted.resolve(session) });
      outgoing = await createSyncpeerCoreClient(createNodeHostAdapter()).openSession({ ...b,
        host: "127.0.0.1", port: listener.port,
        expectedDeviceId: a.deviceId, deviceName: "settings-target", discoveryMode: "direct",
        timeoutMs: 3000, replicaScanIntervalMs: 100, sharedFolders: [targetFolder] });
      incoming = await accepted.promise;
      assert.equal(outgoing.remoteDeviceId, a.deviceId);
      assert.equal(incoming.remoteDeviceId, b.deviceId);
      assert.deepEqual(await outgoing.remoteFs.listFolders(), []);
      assert.deepEqual(await incoming.remoteFs.listFolders(), []);
      const deadline = Date.now() + 3000;
      let received = false;
      while (!received) {
        received = (await target.personalSpaceChanges()).some(item => item.id === change.id);
        assert.ok(Date.now() < deadline, "Hidden settings replica did not converge");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal((await target.personalSpaceChanges())[0]?.id, change.id);
      assert.equal((await target.sharedPersonalSpaceSettings()).settings?.folders.photos.minimumCopies, 2);
      await source.register({ id: "synthetic-shared-folder", label: "Synthetic shared folder",
        password: "synthetic-shared-folder-password" });
      let imported = false;
      const credentialDeadline = Date.now() + 3000;
      while (!imported) {
        imported = (await target.status()).folders.some(folder => folder.id === "synthetic-shared-folder");
        assert.ok(Date.now() < credentialDeadline, "Signed folder credential did not converge over the live settings replica");
        if (!imported) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await source.revokeOwnedDevice(targetIdentity.id);
      let revoked = false;
      while (!revoked) {
        revoked = (await target.ownedDevices()).devices.some(device =>
          device.id === targetIdentity.id && device.state === "revoked");
        assert.ok(Date.now() < deadline + 3000, "Trusted-device revocation did not converge");
        if (!revoked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await assert.rejects(target.exportPairingTransfer(b.deviceId, {
        id: "third-device", syncthingId: "THIRD", state: "active", signingKey: targetIdentity.signingKey,
      }), /no longer active/i);
    } finally {
      await outgoing?.close(); await incoming?.close(); await listener?.close();
      await source.close(); await target.close(); await rm(root, { recursive: true, force: true });
    }
  });

test("browser clients exchange a new approved folder credential through their selected settings replicas",
  { timeout: 20000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "syncpeer-browser-settings-"));
    const source = await makeDocuments("a"), target = await makeDocuments("b");
    let owner: ReturnType<typeof createSyncpeerBrowserClient> | undefined;
    let joiner: ReturnType<typeof createSyncpeerBrowserClient> | undefined;
    try {
      const [a, b] = await Promise.all([createTestPeerIdentity(root, "a"), createTestPeerIdentity(root, "b")]);
      await source.initialize(); await target.initialize();
      const kit = await createOwnedRecoveryKit(crypto.subtle, randomBytes, "synthetic-offline-kit-password");
      await source.createVault("synthetic-owner-master", false, a.deviceId, kit.publicKey);
      const identity = await createOwnedDeviceIdentity(crypto.subtle, randomBytes, b.deviceId);
      await target.importPairingTransfer(await source.exportPairingTransfer(a.deviceId, {
        id: identity.id, syncthingId: identity.syncthingId, state: identity.state,
        signingKey: identity.signingKey,
      }), identity, "synthetic-joiner-master", false);
      const adapter = createNodeHostAdapter();
      const selectedFolders: Array<{ internalCount: number }> = [];
      const documentAdapter = (documents: typeof source, identityRecord: typeof a) =>
        createDocumentCache({ enabled: () => true,
          request: async <T>(request: Record<string, unknown>) =>
            await dispatchDocumentCommand(documents, request) as T,
          legacy: { readDefaultIdentity: async () => identityRecord },
          openLegacySource: async () => { throw new Error("No legacy files in this fixture."); },
          show: async () => {} }).platformAdapter;
      owner = createSyncpeerBrowserClient({ hostAdapter: adapter,
        onLog: entry => {
          if (entry.event === "client.shared_folders.selected") {
            selectedFolders.push(entry.details as { internalCount: number });
          }
        }, platformAdapter: {
        ...documentAdapter(source, a),
        readDefaultIdentity: async () => a,
      } });
      joiner = createSyncpeerBrowserClient({ hostAdapter: adapter,
        onLog: entry => {
          if (entry.event === "client.shared_folders.selected") {
            selectedFolders.push(entry.details as { internalCount: number });
          }
        }, platformAdapter: {
        ...documentAdapter(target, b),
        readDefaultIdentity: async () => b,
      } });
      await target.rememberFolder({ id: "new-folder", label: "New folder" });
      await source.register({ id: "new-folder", label: "New folder", password: "synthetic-folder-password" });
      assert.equal((await source.sharedPersonalSpaceSettings()).settings?.folders["new-folder"]?.credential?.password,
        "synthetic-folder-password", "Source did not publish the signed folder credential before connection.");
      const [ownerPort, joinerPort] = await Promise.all([freeLocalPort(), freeLocalPort()]);
      const options = { host: "127.0.0.1", discoveryMode: "direct" as const,
        timeoutMs: 3000 };
      await Promise.allSettled([
        owner.connectAndSync({ ...options, port: joinerPort, listenPort: ownerPort,
          remoteId: b.deviceId, deviceName: "synthetic-owner" }),
        joiner.connectAndSync({ ...options, port: ownerPort, listenPort: joinerPort,
          remoteId: a.deviceId, deviceName: "synthetic-joiner" }),
      ]);
      assert.ok(selectedFolders.length >= 2 && selectedFolders.every(value => value.internalCount === 1),
        "Both browser-client sessions must select the hidden settings replica.");
      const deadline = Date.now() + 7000;
      let attached = false;
      while (!attached && Date.now() < deadline) {
        try {
          await target.attachDownloads("new-folder");
          attached = true;
        } catch (error) {
          assert.match(error instanceof Error ? error.message : String(error), /^Folder is not registered\.$/);
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
      assert.equal(attached, true,
        "Browser-client settings session did not materialize the new folder credential");
      assert.ok((await target.status()).folders.some(folder => folder.id === "new-folder" && folder.downloads));
    } finally {
      await owner?.disconnect(); await joiner?.disconnect();
      await source.close(); await target.close(); await rm(root, { recursive: true, force: true });
    }
  });

test("locked Syncpeer peers transfer ciphertext over TLS without folder keys", { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-locked-peers-"));
  const crypto = await deriveUntrustedFolderCrypto("fixture-folder", "synthetic-password");
  const folderIdentity = { folderId: crypto.folderId, passwordToken: crypto.passwordToken };
  const makeReplica = async (name: string) => {
    const { storage } = memoryReplicaStorage();
    let transaction = Promise.resolve();
    const replica = createCiphertextReplica(storage, { identity: folderIdentity,
      withLock: operation => {
        const task = transaction.then(operation);
        transaction = task.then(() => {}, () => {});
        return task;
      }, checkHealth: async () => {} });
    const content = new Uint8Array(1024).fill(name === "a" ? 3 : 7);
    let disk = new Uint8Array();
    const encrypted = await writeEncryptedDiskFile({ folderKey: crypto.folderKey, randomBytes,
      fileInfo: { name, type: 0, size: content.length, version: { counters: [{ id: "42", value: "1" }] },
        blocks: [{ offset: 0, size: content.length, hash: sha256(content) }] },
      source: { size: content.length, readRange: async (offset, size) => content.slice(offset, offset + size) },
      createSink: async (_info, size) => {
        disk = new Uint8Array(size);
        return { write: async (offset, chunk) => { disk.set(chunk, offset); }, commit: async () => {}, abort: async () => assert.fail() };
      } });
    const source = { size: disk.length, readRange: async (offset: number, size: number) => disk.slice(offset, offset + size) };
    const metadata = await loadCiphertextDiskMetadata(source, encrypted.name);
    await replica.receive(folderIdentity, encrypted, (offset, size, token) => readCiphertextBlock(source, metadata, offset, size, token));
    return { replica, encrypted, source, metadata };
  };
  let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
  let incoming: SyncpeerSessionHandle | undefined;
  let outgoing: SyncpeerSessionHandle | undefined;
  try {
    const [a, b] = await Promise.all([createTestPeerIdentity(root, "a"), createTestPeerIdentity(root, "b")]);
    const [localA, localB, update] = await Promise.all([makeReplica("a"), makeReplica("b"), makeReplica("c")]);
    crypto.folderKey.fill(0); // Neither session receives passwords or a folder key.
    const accepted = Promise.withResolvers<SyncpeerSessionHandle>();
    const shared = (replica: typeof localA.replica) => [{ id: folderIdentity.folderId, ciphertextReplica: replica,
      encryption: { mode: "ciphertext" as const, passwordToken: folderIdentity.passwordToken } }];
    listener = await listenNodePeer({ ...a, host: "127.0.0.1", port: 0, expectedDeviceId: b.deviceId,
      sharedFolders: shared(localA.replica), replicaScanIntervalMs: 100, timeoutMs: 3000,
      onSession: session => { incoming = session; accepted.resolve(session); } });
    let changeToken!: () => Promise<void>;
    const adapter = createNodeHostAdapter();
    const client = createSyncpeerCoreClient({ ...adapter, connectTls: async options => {
      const socket = await adapter.connectTls(options);
      let hello = true;
      const parser = new FrameParser((type, message) => {
        if (type !== MessageTypeValues.CLUSTER_CONFIG) return;
        const config = message as BepClusterConfig;
        changeToken = () => socket.write(encodeMessageFrame(type, ClusterConfig, { ...config,
          folders: config.folders!.map(folder => ({ ...folder, devices: folder.devices!.map(device => ({ ...device,
            encryption_password_token: new Uint8Array(folderIdentity.passwordToken.length),
          })) })),
        }, 0));
      });
      return { close: () => socket.close(), read: size => socket.read(size), peerCertificateDer: () => socket.peerCertificateDer(),
        write: async data => { if (hello) hello = false; else parser.feed(data); await socket.write(data); } };
    } });
    outgoing = await client.openSession({ ...b, host: "127.0.0.1", port: listener.port,
      expectedDeviceId: a.deviceId, discoveryMode: "direct", timeoutMs: 3000, replicaScanIntervalMs: 100, sharedFolders: shared(localB.replica) });
    incoming = await accepted.promise;
    const deadline = Date.now() + 3000;
    for (const [local, remote] of [[localA, localB], [localB, localA]]) {
      let versions = (await local.replica.snapshot()).versions;
      while (!Object.values(versions).some(version => version.info.name === remote.encrypted.name)) {
        assert.ok(Date.now() < deadline, "Locked peers must receive each other's ciphertext");
        await new Promise(resolve => setTimeout(resolve, 10));
        versions = (await local.replica.snapshot()).versions;
      }
      const [id] = Object.entries(versions).find(([, version]) => version.info.name === remote.encrypted.name)!;
      const block = remote.encrypted.blocks![0];
      assert.deepEqual(await local.replica.readBlock(id, 0, block.size, block.hash),
        await readCiphertextBlock(remote.source, remote.metadata, 0, block.size, block.hash));
    }
    await localA.replica.receive(folderIdentity, update.encrypted,
      (offset, size, token) => readCiphertextBlock(update.source, update.metadata, offset, size, token));
    const updateDeadline = Date.now() + 3000;
    while (!Object.values((await localB.replica.snapshot()).versions).some(version => version.info.name === update.encrypted.name)) {
      assert.ok(Date.now() < updateDeadline, "New ciphertext must propagate without reconnecting");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(incoming.isClosed(), false);
    assert.equal(outgoing.isClosed(), false);
    const historyBefore = (await localA.replica.snapshot()).sequence;
    await changeToken();
    const closure = await incoming.closed;
    assert.match(closure.message, /identity mismatch/);
    assert.equal((await localA.replica.snapshot()).sequence, historyBefore, "Token changes must not mutate accepted history");
  } finally {
    crypto.folderKey.fill(0);
    await outgoing?.close(); await incoming?.close(); await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("one listener accepts multiple approved Syncpeer peers concurrently", { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-multi-peer-"));
  let listener: Awaited<ReturnType<typeof listenNodePeers>> | undefined;
  const outgoing: SyncpeerSessionHandle[] = [];
  try {
    const [owner, phone, tablet] = await Promise.all([
      createTestPeerIdentity(root, "owner"), createTestPeerIdentity(root, "phone"),
      createTestPeerIdentity(root, "tablet"),
    ]);
    const accepted = Promise.withResolvers<void>();
    const incoming = new Map<string, SyncpeerSessionHandle>();
    listener = await listenNodePeers({ ...owner, host: "127.0.0.1", port: 0,
      approvedDeviceIds: [phone.deviceId, tablet.deviceId], sharedFolders: [], timeoutMs: 3000,
      onSession: (session, remoteDeviceId) => {
        incoming.set(remoteDeviceId, session);
        if (incoming.size === 2) accepted.resolve();
      } });
    outgoing.push(...await Promise.all([phone, tablet].map(peer => createNodeSyncpeerClient().openSession({
      ...peer, host: "127.0.0.1", port: listener!.port, expectedDeviceId: owner.deviceId,
      discoveryMode: "direct", sharedFolders: [], timeoutMs: 3000,
    }))));
    await accepted.promise;
    assert.equal(listener.activeSessions().length, 2);
    assert.deepEqual(new Set(listener.activeSessions().map(item => item.remoteDeviceId)),
      new Set([phone.deviceId.replaceAll("-", ""), tablet.deviceId.replaceAll("-", "")]));
  } finally {
    await Promise.allSettled(outgoing.map(session => session.close()));
    await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the LAN listener routes an unapproved certificate only to explicit pairing", { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-pairing-listener-"));
  const adapter = createNodeHostAdapter();
  let listener: Awaited<ReturnType<typeof startIncomingPeerService>> | undefined;
  let socket: Awaited<ReturnType<typeof adapter.connectTls>> | undefined;
  try {
    const [owner, joining] = await Promise.all([
      createTestPeerIdentity(root, "owner"), createTestPeerIdentity(root, "joining"),
    ]);
    const accepted = Promise.withResolvers<string>();
    listener = await startIncomingPeerService(adapter, {
      ...owner, host: "127.0.0.1", port: 0, localDeviceId: owner.deviceId, approvedDeviceIds: [],
      connectionOptions: () => assert.fail("Pairing must not enter the BEP session path"),
      onSession: () => assert.fail("Pairing must not create an approved BEP session"),
      onPairingSocket: async (_accepted, remoteDeviceId) => { accepted.resolve(remoteDeviceId); },
    });
    socket = await adapter.connectTls({ host: "127.0.0.1", port: listener.port,
      certPem: joining.certPem, keyPem: joining.keyPem, alpnProtocols: ["syncpeer-pairing/1"] });
    assert.equal(await accepted.promise, joining.deviceId.replaceAll("-", ""));
    assert.deepEqual(listener.activeSessions(), []);
  } finally {
    await socket?.close();
    await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a receiver advances the remote folder sequence when the peer publishes an index update", { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-index-sequence-"));
  let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
  let outgoing: SyncpeerSessionHandle | undefined;
  let incoming: SyncpeerSessionHandle | undefined;
  try {
    const [a, b] = await Promise.all([createTestPeerIdentity(root, "a"), createTestPeerIdentity(root, "b")]);
    const sharedFolders = [{ id: "fixture-folder", encryption: { mode: "plaintext" as const } }];
    const directoryA = path.join(root, "share-a");
    const directoryB = path.join(root, "share-b");
    await mkdir(directoryA);
    await mkdir(directoryB);
    await writeFile(path.join(directoryA, "before.txt"), "before");
    await writeFile(path.join(directoryB, "other.txt"), "other");
    const replicaA = await createNodeFolderReplica(directoryA, "1");
    const replicaB = await createNodeFolderReplica(directoryB, "2");
    let accept!: (session: SyncpeerSessionHandle) => void;
    const accepted = new Promise<SyncpeerSessionHandle>(resolve => { accept = resolve; });
    listener = await listenNodePeer({ ...a, host: "127.0.0.1", port: 0,
      expectedDeviceId: b.deviceId, deviceName: "fixture-a",
      sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: replicaA })),
      timeoutMs: 3000, replicaScanIntervalMs: 100, onSession: accept });
    outgoing = await createNodeSyncpeerClient().openSession({ ...b,
      host: "127.0.0.1", port: listener.port, expectedDeviceId: a.deviceId,
      deviceName: "fixture-b", sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: replicaB })),
      discoveryMode: "direct", timeoutMs: 3000, replicaScanIntervalMs: 100 });
    incoming = await accepted;
    const remoteSequence = async () => Number((await outgoing!.remoteFs.listFolderSyncStates?.() ?? [])
      .find(state => state.folderId === "fixture-folder")?.remoteMaxSequence ?? 0);
    const before = await remoteSequence();
    const updated = new TextEncoder().encode("changed");
    const current = (await replicaA.scan()).find(file => file.name === "before.txt")!;
    await replicaA.edit!({ method: "write", folderId: "fixture-folder", path: current.name,
      expectedVersion: current.version!, modifiedMs: Date.now(),
      source: { size: updated.length, readRange: async (offset, size) => updated.slice(offset, offset + size) } });
    const deadline = Date.now() + 5000;
    while (await readFile(path.join(directoryB, "before.txt"), "utf8").catch(() => null) !== "changed") {
      assert.ok(Date.now() < deadline, "Receiver did not apply the peer index update");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const after = await remoteSequence();
    assert.ok(after > before,
      `The receiver must advance the remote folder sequence after an index update (before=${before}, after=${after}).`);
  } finally {
    await outgoing?.close();
    await incoming?.close();
    await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const mode of ["plaintext", "encrypted"] as const) {
test(`two Syncpeer peers exchange ${mode} blocks over TLS without Syncthing`, { timeout: 20000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-peers-"));
  let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
  let outgoing: SyncpeerSessionHandle | undefined;
  let incoming: SyncpeerSessionHandle | undefined;
  try {
    const [a, b] = await Promise.all([createTestPeerIdentity(root, "a"), createTestPeerIdentity(root, "b")]);
    const sharedFolders = [{ id: "fixture-folder", encryption: mode === "plaintext"
      ? { mode } : { mode, password: "synthetic-folder-password" } }];
    const localReplica = async (name: string, counter: string) => {
      const directory = path.join(root, name);
      await mkdir(directory);
      await writeFile(path.join(directory, `persisted-${name}.txt`), name);
      await writeFile(path.join(directory, `multi-${name}.bin`), new Uint8Array(131075).map((_, i) => i % 251));
      return createNodeFolderReplica(directory, counter);
    };
    const replicaA = await localReplica("share-a", "1");
    const replicaB = await localReplica("share-b", "2");
    await replicaA?.pause();
    let accept!: (session: SyncpeerSessionHandle) => void;
    const accepted = new Promise<SyncpeerSessionHandle>(resolve => { accept = resolve; });
    listener = await listenNodePeer({ ...a, host: "127.0.0.1", port: 0,
      expectedDeviceId: b.deviceId, deviceName: "fixture-a", sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: replicaA })),
      timeoutMs: 3000, replicaScanIntervalMs: 100, onSession: accept });
    const adapter = createNodeHostAdapter();
    let repeatCluster: ((downgrade: boolean) => Promise<void>) | undefined;
    let captureIndex = false;
    let receiveIndex!: (index: BepIndex) => void;
    const incomingFrames = new FrameParser((type, message) => {
      if (type === MessageTypeValues.INDEX) receiveIndex(message as BepIndex);
    });
    const client = mode === "plaintext" ? createNodeSyncpeerClient() : createSyncpeerCoreClient({
      ...adapter,
      connectTls: async options => {
        const socket = await adapter.connectTls(options);
        let firstWrite = true;
        const sentFrames = new FrameParser((type, message) => {
          if (type === MessageTypeValues.CLUSTER_CONFIG) {
            const config = message as BepClusterConfig;
            repeatCluster = downgrade => socket.write(encodeMessageFrame(type, ClusterConfig, downgrade ? {
              ...config, folders: (config.folders ?? []).map(folder => ({ ...folder, type: 0,
                devices: (folder.devices ?? []).map(device => ({ ...device, encryption_password_token: new Uint8Array() })),
              })),
            } : { ...config }, 0));
          }
        });
        return {
          close: () => socket.close(),
          peerCertificateDer: () => socket.peerCertificateDer(),
          write: async data => {
            if (firstWrite) firstWrite = false; // The separate BEP Hello precedes framed messages.
            else sentFrames.feed(data);
            await socket.write(data);
          },
          read: async maxBytes => {
            const data = await socket.read(maxBytes);
            if (captureIndex) incomingFrames.feed(data);
            return data;
          },
        };
      },
    });
    outgoing = await client.openSession({ ...b,
      host: "127.0.0.1", port: listener.port, expectedDeviceId: a.deviceId,
      deviceName: "fixture-b", sharedFolders: sharedFolders.map(folder => ({ ...folder, replica: replicaB })), discoveryMode: "direct", timeoutMs: 3000, replicaScanIntervalMs: 100 });
    incoming = await accepted;
    assert.equal(incoming.isClosed(), false);
    assert.equal(outgoing.isClosed(), false);
    await replicaA?.resume();
    assert.equal((await incoming.remoteFs.listFolders())[0]?.id, "fixture-folder");
    assert.equal((await outgoing.remoteFs.listFolders())[0]?.id, "fixture-folder");
    await assert.rejects(incoming.remoteFs.writeFileFully("fixture-folder", ".stignore", new Uint8Array([1])), /internal|reserved/i);
    {
      const deadline = Date.now() + 3000;
      while (true) {
        const received = await Promise.all([
          readFile(path.join(root, "share-a", "persisted-share-b.txt"), "utf8").catch(() => null),
          readFile(path.join(root, "share-b", "persisted-share-a.txt"), "utf8").catch(() => null),
        ]);
        if (received[0] === "share-b" && received[1] === "share-a") break;
        assert.ok(Date.now() < deadline, "Both peers must persist the other's file");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      for (const [local, remote] of [["share-a", "share-b"], ["share-b", "share-a"]]) {
        const expected = new Uint8Array(131075).map((_, i) => i % 251);
        const deadline = Date.now() + 3000;
        while (true) {
          const actual = await readFile(path.join(root, local, `multi-${remote}.bin`)).catch(() => null);
          if (actual) { assert.deepEqual(new Uint8Array(actual), expected); break; }
          assert.ok(Date.now() < deadline, "Multi-block replica did not synchronize");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      const localEdit = new TextEncoder().encode("edited after connection");
      const beforeEdit = (await replicaA.scan()).find(file => file.name === "persisted-share-a.txt")!;
      await replicaA.edit!({ method: "write", folderId: "fixture-folder", path: beforeEdit.name,
        expectedVersion: beforeEdit.version!, modifiedMs: Date.now(),
        source: { size: localEdit.length, readRange: async (offset, size) => localEdit.slice(offset, offset + size) } });
      const updateDeadline = Date.now() + 3000;
      while (await readFile(path.join(root, "share-b", "persisted-share-a.txt"), "utf8") !== "edited after connection") {
        assert.ok(Date.now() < updateDeadline, "Local edits must synchronize without reconnecting");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await Promise.all([
        writeFile(path.join(root, "share-a", "concurrent.txt"), "edit from a"),
        writeFile(path.join(root, "share-b", "concurrent.txt"), "edit from b"),
      ]);
      const conflictDeadline = Date.now() + 4000;
      while (true) {
        const versions = await Promise.all(["share-a", "share-b"].map(async share => {
          const names = (await readdir(path.join(root, share))).filter(name => name === "concurrent.txt" || name.startsWith("concurrent.txt.sync-conflict-"));
          return Promise.all(names.map(name => readFile(path.join(root, share, name), "utf8")));
        }));
        if (versions.every(contents => contents.length === 2 && contents.includes("edit from a") && contents.includes("edit from b"))) break;
        assert.ok(Date.now() < conflictDeadline, "Concurrent edits must converge while preserving both versions");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const beforeDelete = (await replicaA.scan()).find(file => file.name === "persisted-share-a.txt")!;
      await replicaA.edit!({ method: "delete", folderId: "fixture-folder", path: beforeDelete.name,
        expectedVersion: beforeDelete.version!, modifiedMs: Date.now() });
      const deletionDeadline = Date.now() + 3000;
      while (await readFile(path.join(root, "share-b", "persisted-share-a.txt")).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      })) {
        assert.ok(Date.now() < deletionDeadline, "Remote deletion must propagate");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const versionStorage = await createNodeFolderSyncStorage(path.join(root, "share-b"));
      const versions = await versionStorage.listVersions("persisted-share-a.txt");
      assert.ok(versions.length > 0, "Deletion must preserve an archived version");
      const contents = await Promise.all(versions.map(version => readFile(path.join(root, "share-b", version.archivePath), "utf8")));
      assert.ok(contents.includes("edited after connection"));
      await versionStorage.restoreVersion(versions[contents.indexOf("edited after connection")].archivePath);
      const restoreDeadline = Date.now() + 3000;
      while (await readFile(path.join(root, "share-a", "persisted-share-a.txt"), "utf8").catch(() => null) !== "edited after connection") {
        assert.ok(Date.now() < restoreDeadline, "Restored versions must synchronize to the other peer");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await replicaA!.pause();
      await writeFile(path.join(root, "share-a", "paused-local.txt"), "local while paused");
      await writeFile(path.join(root, "share-b", "paused-remote.txt"), "remote while paused");
      await new Promise(resolve => setTimeout(resolve, 350));
      await assert.rejects(readFile(path.join(root, "share-b", "paused-local.txt")), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(root, "share-a", "paused-remote.txt")), { code: "ENOENT" });
      assert.equal(incoming.isClosed(), false, "Pausing a folder must not close the peer connection");
      await replicaA!.resume();
      const resumeDeadline = Date.now() + 3000;
      while (true) {
        const values = await Promise.all([
          readFile(path.join(root, "share-b", "paused-local.txt"), "utf8").catch(() => null),
          readFile(path.join(root, "share-a", "paused-remote.txt"), "utf8").catch(() => null),
        ]);
        if (values[0] === "local while paused" && values[1] === "remote while paused") break;
        assert.ok(Date.now() < resumeDeadline, "Resuming must reconcile changes in both directions");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    const fromA = new TextEncoder().encode("created by peer A");
    const fromB = new TextEncoder().encode("created by peer B");
    // Each publication has its own deadline; reusing an already-expiring
    // signal makes subsequent writes fail based on preceding work.
    const publication = () => ({ waitForRemote: true, signal: AbortSignal.timeout(3000) });
    await incoming.remoteFs.writeFileFully("fixture-folder", "from-a.txt", fromA, publication());
    await outgoing.remoteFs.writeFileFully("fixture-folder", "from-b.txt", fromB, publication());
    {
      assert.deepEqual(new Uint8Array(await readFile(path.join(root, "share-b", "from-a.txt"))), fromA);
      assert.deepEqual(new Uint8Array(await readFile(path.join(root, "share-a", "from-b.txt"))), fromB);
    }
    const waitForFile = async (session: SyncpeerSessionHandle, name: string) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await session.remoteFs.listFiles("fixture-folder")).some(file => file.path === name)) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail("Peer did not receive the published index.");
    };
    await waitForFile(outgoing, "from-a.txt");
    await waitForFile(incoming, "from-b.txt");
    assert.deepEqual(await outgoing.remoteFs.readFileFully("fixture-folder", "from-a.txt"), fromA);
    assert.deepEqual(await incoming.remoteFs.readFileFully("fixture-folder", "from-b.txt"), fromB);
    {
      const streamed = new Uint8Array(300 * 1024).map((_, index) => (index * 7) % 251);
      const streamReads: number[] = [];
      await incoming.remoteFs.writeFileStream("fixture-folder", "streamed.bin", {
        size: streamed.length,
        read: async (offset, size) => { streamReads.push(size); return streamed.slice(offset, offset + size); },
      }, publication());
      const streamDeadline = Date.now() + 3000;
      while (true) {
        const actual = await readFile(path.join(root, "share-b", "streamed.bin")).catch(() => null);
        if (actual) { assert.deepEqual(new Uint8Array(actual), streamed); break; }
        assert.ok(Date.now() < streamDeadline, "Streamed upload did not synchronize");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(streamReads.every(size => size <= 131072), "Upload source reads stay block-bounded");
    }
    if (mode === "encrypted") {
      assert.ok(repeatCluster);
      captureIndex = true;
      for (const downgrade of [false, true]) {
        const repeatedIndex = new Promise<BepIndex>(resolve => { receiveIndex = resolve; });
        await repeatCluster(downgrade);
        const index = await Promise.race([repeatedIndex, new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("Missing repeated encrypted index")), 3000);
          timer.unref();
        })]);
        assert.ok(index.files.length >= 2);
        assert.ok(index.files.every(file => file.encrypted?.length && !["from-a.txt", "from-b.txt"].includes(file.name)),
          "Repeated or downgraded cluster configuration must not publish plaintext metadata to an encrypted peer");
      }
    }
    await outgoing.close();
    await incoming.closed;
    assert.equal(incoming.isClosed(), true);
    await listener.close();
    listener = undefined;

    if (mode === "plaintext") {
      const connectionArgs = (name: string, remoteId: string) => ["packages/cli/dist/main.js",
        "--cert", path.join(root, `${name}.pem`), "--key", path.join(root, `${name}.key`), "--remote-id", remoteId, "--discovery-mode", "direct"];
      const server = spawn(process.execPath, [...connectionArgs("a", b.deviceId),
        "peer-folder", "fixture-folder", path.join(root, "share-a"), "--listen", "--listen-port", "0", "--scan-interval", "100"],
      { stdio: ["ignore", "pipe", "pipe"] });
      let client: ReturnType<typeof spawn> | undefined;
      const serverExit = new Promise(resolve => server.once("exit", resolve));
      let serverStderr = "";
      server.stderr.on("data", bytes => {
        serverStderr = (serverStderr + String(bytes)).slice(-2048);
      });
      const listenerError = (message: string) => new Error(`${message}${serverStderr ? `: ${serverStderr.trim()}` : ""}`);
      try {
        const port = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(listenerError("Standalone CLI listener did not start")), 8000);
          let output = "";
          server.stdout.on("data", bytes => {
            output += String(bytes);
            const match = output.match(/Peer listener ready: (\d+)/);
            if (match) { clearTimeout(timer); resolve(match[1]); }
          });
          server.once("error", error => { clearTimeout(timer); reject(error); });
          server.once("exit", code => { clearTimeout(timer); reject(listenerError(`Standalone CLI listener exited (${code})`)); });
        });
        client = spawn(process.execPath, [...connectionArgs("b", a.deviceId), "--port", port,
          "peer-folder", "fixture-folder", path.join(root, "share-b"), "--scan-interval", "100"], { stdio: "ignore" });
        await writeFile(path.join(root, "share-a", "cli-file.txt"), "from a standalone process");
        const deadline = Date.now() + 4000;
        while (await readFile(path.join(root, "share-b", "cli-file.txt"), "utf8").catch(() => null) !== "from a standalone process") {
          assert.ok(Date.now() < deadline, "Standalone processes did not synchronize");
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      } finally {
        const clientExit = client && client.exitCode === null ? new Promise(resolve => client!.once("exit", resolve)) : Promise.resolve();
        client?.kill("SIGTERM"); server.kill("SIGTERM");
        await Promise.all([serverExit, clientExit]);
      }
    }

    let rejection!: (error: unknown) => void;
    const rejected = new Promise<unknown>(resolve => { rejection = resolve; });
    listener = await listenNodePeer({ ...a, host: "127.0.0.1", port: 0,
      expectedDeviceId: b.deviceId, deviceName: "fixture-a", sharedFolders,
      timeoutMs: 1000, onSession: () => assert.fail("Unapproved identity was accepted"), onError: rejection });
    await assert.rejects(createNodeSyncpeerClient().openSession({ ...a,
      host: "127.0.0.1", port: listener.port, expectedDeviceId: a.deviceId,
      deviceName: "unapproved-fixture", discoveryMode: "direct", timeoutMs: 1000 }));
    assert.match(String(await rejected), /device ID mismatch/);
  } finally {
    await outgoing?.close();
    await incoming?.close();
    await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});
}

// Regression for short-lived Android foreground sessions browsing a Syncthing folder.
// A remote-only folder must not publish a phantom empty Index or rotate its identity.
test("remote-only folder reconnects do not publish empty indexes or rotate local IDs",
  { timeout: 15000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "syncpeer-index-reconnect-"));
    let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
    const accepted: SyncpeerSessionHandle[] = [];
    const advertisedIds: string[] = [];
    const publishedIndexes: BepIndex[] = [];
    try {
      const [source, browser] = await Promise.all([
        createTestPeerIdentity(root, "source"), createTestPeerIdentity(root, "browser"),
      ]);
      listener = await listenNodePeer({ ...source, host: "127.0.0.1", port: 0,
        expectedDeviceId: browser.deviceId, timeoutMs: 3000,
        sharedFolders: [{ id: "fixture-camera", encryption: { mode: "plaintext" } }],
        onSession: session => { accepted.push(session); },
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const adapter = createNodeHostAdapter();
        const client = createSyncpeerCoreClient({ ...adapter, connectTls: async options => {
          const socket = await adapter.connectTls(options);
          let firstWrite = true;
          const frames = new FrameParser((type, message) => {
            if (type === MessageTypeValues.CLUSTER_CONFIG) {
              const folder = (message as BepClusterConfig).folders?.find(item => item.id === "fixture-camera");
              assert.ok(folder, "Browser must acknowledge the remote folder in ClusterConfig");
              const local = folder.devices?.find(device => device.name === "synthetic-browser");
              assert.ok(local, "Browser identity must be present in the folder");
              advertisedIds.push(String(local.index_id ?? 0));
              assert.equal(Number(local.max_sequence ?? 0), 0,
                "Browse-only peers must not claim the source's sequence as their own");
            }
            if (type === MessageTypeValues.INDEX && (message as BepIndex).folder === "fixture-camera") {
              publishedIndexes.push(message as BepIndex);
            }
          });
          return { close: () => socket.close(), read: size => socket.read(size),
            peerCertificateDer: () => socket.peerCertificateDer(),
            write: async bytes => { if (firstWrite) firstWrite = false;
              else frames.feed(bytes); await socket.write(bytes); } };
        } });
        const session = await client.openSession({ ...browser, host: "127.0.0.1",
          port: listener.port, expectedDeviceId: source.deviceId,
          deviceName: "synthetic-browser", discoveryMode: "direct", timeoutMs: 3000 });
        try {
          assert.ok((await session.remoteFs.listFolders()).some(folder => folder.id === "fixture-camera"));
          await session.remoteFs.requestFolderIndex("fixture-camera");
        } finally { await session.close(); }
      }
      assert.equal(advertisedIds.length, 2);
      assert.equal(advertisedIds[0], advertisedIds[1],
        "Remote-only folder identity must survive reconnects");
      assert.equal(publishedIndexes.length, 0,
        "A browsing-only peer must not send a phantom Index to Syncthing");
    } finally {
      await Promise.allSettled(accepted.map(session => session.close()));
      await listener?.close();
      await rm(root, { recursive: true, force: true });
    }
  });


test("an incoming browse-only peer echoes offered folders after its initial empty cluster configuration",
  { timeout: 12000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "syncpeer-incoming-index-"));
    let listener: Awaited<ReturnType<typeof startIncomingPeerService>> | undefined;
    let outgoing: SyncpeerSessionHandle | undefined;
    let incoming: SyncpeerSessionHandle | undefined;
    try {
      const [source, browser] = await Promise.all([
        createTestPeerIdentity(root, "source"), createTestPeerIdentity(root, "browser"),
      ]);
      const events: string[] = [];
      let accept!: (session: SyncpeerSessionHandle) => void;
      const accepted = new Promise<SyncpeerSessionHandle>(resolve => { accept = resolve; });
      const adapter = createNodeHostAdapter();
      listener = await startIncomingPeerService({
        ...adapter, log: event => { events.push(event); },
      }, {
        host: "127.0.0.1", port: 0, certPem: browser.certPem, keyPem: browser.keyPem,
        localDeviceId: browser.deviceId, approvedDeviceIds: [source.deviceId],
        handshakeTimeoutMs: 3000,
        connectionOptions: (expectedDeviceId, endpoint) => ({
          ...browser, ...endpoint, expectedDeviceId, deviceName: "incoming-browser",
          timeoutMs: 3000, sharedFolders: [],
        }),
        onSession: accept,
      });
      outgoing = await createNodeSyncpeerClient().openSession({
        ...source, host: "127.0.0.1", port: listener.port,
        expectedDeviceId: browser.deviceId, deviceName: "synthetic-source",
        timeoutMs: 3000, discoveryMode: "direct",
        sharedFolders: [{ id: "fixture-camera", encryption: { mode: "plaintext" } }],
      });
      incoming = await accepted;
      assert.ok((await incoming.remoteFs.listFolders()).some(folder => folder.id === "fixture-camera"));
      assert.ok(events.includes("core.cluster.echo.send.done"),
        "The incoming browse-only peer must acknowledge offered folders, not just advertise an empty initial list");
    } finally {
      await outgoing?.close();
      await incoming?.close();
      await listener?.close();
      await rm(root, { recursive: true, force: true });
    }
  });

test("live authenticated folder withdrawal and re-share reconcile on the same TLS connection", { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-live-withdrawal-"));
  let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
  let sourceSession: SyncpeerSessionHandle | undefined;
  let browserSession: SyncpeerSessionHandle | undefined;
  try {
    const [source, browser] = await Promise.all([
      createTestPeerIdentity(root, "source"), createTestPeerIdentity(root, "browser"),
    ]);
    const accepted = Promise.withResolvers<SyncpeerSessionHandle>();
    listener = await listenNodePeer({
      ...browser, host: "127.0.0.1", port: 0,
      expectedDeviceId: source.deviceId, sharedFolders: [], timeoutMs: 3000,
      onSession: session => { browserSession = session; accepted.resolve(session); },
    });
    const adapter = createNodeHostAdapter();
    let initialConfig: BepClusterConfig | undefined;
    let sendConfig: ((config: BepClusterConfig) => Promise<void>) | undefined;
    const sourceClient = createSyncpeerCoreClient({ ...adapter, connectTls: async options => {
      const socket = await adapter.connectTls(options);
      let hello = true;
      const parser = new FrameParser((type, message) => {
        if (type === MessageTypeValues.CLUSTER_CONFIG &&
          (message as BepClusterConfig).folders?.some(folder => folder.id === "shared-folder")) {
          initialConfig = message as BepClusterConfig;
        }
      });
      sendConfig = config => socket.write(encodeMessageFrame(
        MessageTypeValues.CLUSTER_CONFIG, ClusterConfig, config, 0));
      return {
        close: () => socket.close(), read: size => socket.read(size),
        peerCertificateDer: () => socket.peerCertificateDer(),
        write: async bytes => { if (hello) hello = false; else parser.feed(bytes); await socket.write(bytes); },
      };
    } });
    sourceSession = await sourceClient.openSession({
      ...source, host: "127.0.0.1", port: listener.port,
      expectedDeviceId: browser.deviceId, discoveryMode: "direct", timeoutMs: 3000,
      sharedFolders: [{ id: "shared-folder", encryption: { mode: "plaintext" } }],
    });
    browserSession = await accepted.promise;
    assert.ok(initialConfig?.folders?.some(folder => folder.id === "shared-folder"));
    assert.deepEqual((await browserSession.remoteFs.listFolders()).map(folder => folder.id), ["shared-folder"]);

    // Syncthing's Secondary ClusterConfig is a connection-ready notification,
    // not a replacement for the primary folder advertisement.
    await sendConfig!({ secondary: true, folders: [] });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual((await browserSession.remoteFs.listFolders()).map(folder => folder.id), ["shared-folder"]);

    await sendConfig!({ folders: [] });
    const waitForFolders = async (expected: string[]) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const ids = (await browserSession!.remoteFs.listFolders()).map(folder => folder.id);
        if (JSON.stringify(ids) === JSON.stringify(expected)) return;
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.deepEqual((await browserSession!.remoteFs.listFolders()).map(folder => folder.id), expected);
    };
    await waitForFolders([]);
    assert.equal(browserSession.isClosed(), false, "Withdrawal must not close the authenticated socket");
    await sendConfig!(initialConfig!);
    await waitForFolders(["shared-folder"]);
    assert.equal(browserSession.isClosed(), false, "Re-sharing must work without reconnecting");
  } finally {
    await sourceSession?.close();
    await browserSession?.close();
    await listener?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("real Syncthing removes and re-offers a folder across live configuration changes", { timeout: 60000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "syncpeer-syncthing-unshare-"));
  let fixture: Awaited<ReturnType<typeof createLanFixture>> | undefined;
  let session: SyncpeerSessionHandle | undefined;
  try {
    const identity = generateSyncthingIdentity(path.join(root, "browser"));
    const peer = { deviceId: identity.deviceId, certPem: await readFile(identity.certPath, "utf8"),
      keyPem: await readFile(identity.keyPath, "utf8") };
    fixture = await createLanFixture({
      root: path.join(root, "syncthing-fixture"), serverHost: "127.0.0.1",
      trustedDeviceId: peer.deviceId, mode: "direct", publicNetwork: false, includeBlob: false,
    });
    const open = () => createNodeSyncpeerClient().openSession({
      ...peer, host: "127.0.0.1", port: fixture!.fixture.directPort,
      expectedDeviceId: fixture!.fixture.remoteDeviceId, discoveryMode: "direct", timeoutMs: 8000,
    });
    const api = async (method: "GET" | "POST", pathname: string, body?: unknown) => {
      const response = await fetch(fixture!.syncGuiUrl + pathname, {
        method,
        headers: { "X-API-Key": fixture!.apiKey, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.ok, true, `Syncthing API ${method} ${pathname}: ${response.status}`);
      const text = await response.text();
      return text ? JSON.parse(text) as Record<string, unknown> : {};
    };
    const folderId = fixture.fixture.folderId;
    const pathName = "/rest/config/folders/" + encodeURIComponent(folderId);
    const original = await api("GET", pathName);
    const devices = original.devices as Array<{ deviceID: string }>;
    assert.ok(devices.some(device => sameDeviceId(device.deviceID, peer.deviceId)));
    session = await open();
    assert.ok((await session.remoteFs.listFolders()).some(folder => folder.id === folderId));

    const waitFor = async (expected: boolean, limitMs = 6000) => {
      const deadline = Date.now() + limitMs;
      while (Date.now() < deadline) {
        if (session!.isClosed()) return !expected;
        const offered = (await session!.remoteFs.listFolders()).some(folder => folder.id === folderId);
        if (offered === expected) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return false;
    };
    await api("POST", "/rest/config/folders", {
      ...original, devices: devices.filter(device => !sameDeviceId(device.deviceID, peer.deviceId)),
    });
    assert.ok(await waitFor(false), "Syncthing must withdraw the folder or close the session on unshare");
    await api("POST", "/rest/config/folders", original);
    if (!await waitFor(true, 2500)) {
      await session.close();
      session = await open();
    }
    assert.ok((await session.remoteFs.listFolders()).some(folder => folder.id === folderId),
      "Syncthing must advertise the folder again after sharing is restored");
  } finally {
    await session?.close();
    await fixture?.stop();
    await rm(root, { recursive: true, force: true });
  }
});

// Regression for credentials arriving after the initial encrypted BEP index.
test("locked encrypted folders unlock from cached indexes without a reconnect",
  { timeout: 15000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "syncpeer-late-credential-"));
    let listener: Awaited<ReturnType<typeof listenNodePeer>> | undefined;
    let outgoing: SyncpeerSessionHandle | undefined;
    const accepted: SyncpeerSessionHandle[] = [];
    try {
      const [source, browser] = await Promise.all([
        createTestPeerIdentity(root, "source"), createTestPeerIdentity(root, "browser"),
      ]);
      const folderPassword = " synthetic-camera-password ";
      const directory = path.join(root, "encrypted-source");
      await mkdir(directory);
      await writeFile(path.join(directory, "camera-test.txt"), "synthetic-camera-content");
      const replica = await createNodeFolderReplica(directory, "1");
      listener = await listenNodePeer({ ...source, host: "127.0.0.1", port: 0,
        expectedDeviceId: browser.deviceId, timeoutMs: 3000,
        sharedFolders: [{ id: "fixture-camera", encryption: { mode: "encrypted",
          password: folderPassword }, replica }],
        onSession: session => { accepted.push(session); },
      });
      outgoing = await createNodeSyncpeerClient().openSession({ ...browser,
        host: "127.0.0.1", port: listener.port, expectedDeviceId: source.deviceId,
        discoveryMode: "direct", deviceName: "synthetic-browser", timeoutMs: 3000 });
      const deadline = Date.now() + 3000;
      while (!(await outgoing.remoteFs.listFolderSyncStates?.() ?? [])
        .some(folder => folder.folderId === "fixture-camera" && folder.indexReceived)) {
        assert.ok(Date.now() < deadline, "Encrypted index was not received");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal((await outgoing.remoteFs.listFolders())[0]?.needsPassword, true);
      await assert.rejects(outgoing.remoteFs.listFiles("fixture-camera"), /unavailable|locked/i);
      assert.ok(outgoing.updateFolderPasswords, "Session must support in-place credential hydration");
      await outgoing.updateFolderPasswords({ "fixture-camera": folderPassword });
      assert.equal((await outgoing.remoteFs.listFolders())[0]?.needsPassword, false);
      assert.deepEqual((await outgoing.remoteFs.listFiles("fixture-camera")).map(file => file.path),
        ["camera-test.txt"]);
      assert.equal(new TextDecoder().decode(await outgoing.remoteFs.readFileFully("fixture-camera", "camera-test.txt")),
        "synthetic-camera-content");
      // Whitespace is part of the encryption secret, not presentation formatting.
      await outgoing.updateFolderPasswords({ "fixture-camera": folderPassword.trim() });
      assert.equal((await outgoing.remoteFs.listFolders())[0]?.needsPassword, true,
        "Removing spaces from a password must not silently unlock the folder");
      await outgoing.updateFolderPasswords({ "fixture-camera": folderPassword });
      assert.equal((await outgoing.remoteFs.listFolders())[0]?.needsPassword, false);
      await outgoing.updateFolderPasswords({ "fixture-camera": "synthetic-wrong-password" });
      assert.equal((await outgoing.remoteFs.listFolders())[0]?.needsPassword, true);
      await outgoing.updateFolderPasswords({ "fixture-camera": folderPassword });
      assert.deepEqual((await outgoing.remoteFs.listFiles("fixture-camera")).map(file => file.path),
        ["camera-test.txt"], "Correcting a wrong password must replay retained encrypted metadata");
      await Promise.all([
        outgoing.updateFolderPasswords({ "fixture-camera": "synthetic-wrong-password" }),
        outgoing.updateFolderPasswords({ "fixture-camera": folderPassword }),
      ]);
      assert.deepEqual((await outgoing.remoteFs.listFiles("fixture-camera")).map(file => file.path),
        ["camera-test.txt"], "Overlapping credential changes must resolve in request order");
      assert.equal(outgoing.isClosed(), false, "Credential hydration must not tear down the TLS session");
    } finally {
      await outgoing?.close();
      await Promise.allSettled(accepted.map(session => session.close()));
      await listener?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
