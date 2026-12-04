# Syncpeer 0.7.1 alpha evidence

Status: **alpha.1 was prepared for eleven 0.7.1 requirements. The twelfth requirement, `direct-sync-throughput-budget`, was added on 2026-12-04; it reopens alpha scope and requires alpha.2 before the release gate can be called complete.** On 2026-11-29 the eleventh requirement,
`native-case-collision-safety`, was planned under a design/approval gate, approved, implemented and verified. The
full feasible sandbox gate is green, including both KeePass2Android acceptance variants, the real-peer Android
conversion run and a real `/sdcard` case-collision refusal. External checks that need a physical phone, signing
keys, compatible desktop hosts or a real relay soak remain pending alpha acceptance.

Source state: implementation commit `1bfe3c8` and design-record commit `223c9cc`, plus this catalog/evidence
commit. The agent created these commits with the user's authorization; no tag, push or publication was performed.

## Requirement status

| Requirement | State | Evidence |
| --- | --- | --- |
| `native-local-folder-sync` | Implemented, device-verified (SAF and direct access) | `test-directory-replica.ts`, `test-document-filesystem.ts`, `cargo test --lib native_folders`, device smoke 11/11 (SAF + direct path, restart, no duplicate) |
| `native-folder-sync-safety` | Implemented, headless-verified | `test-directory-replica.ts` (bulk loss, unreadable root, missing remote entry, interrupted scan), adoption/preview tests, Rust adoption + overlapping-root tests |
| `folder-background-policy-overrides` | Implemented, headless-verified | `test-folder-policy.ts` (5 cases), `test-service-transfer-jobs.ts` (deferral + per-folder independence), settings UI test |
| `folder-storage-backend-migration` | Implemented, headless-verified | `test-folder-migration.ts` (9 cases incl. revoked destination, open document, finalize), two integration cases, settings UI test |
| `android-documents-provider-remote-only` | Implemented; device-verified roots/scope/URI, live-peer remote open headless-only | `test-document-filesystem.ts`, benchmark, device smoke, KeePass-run URI observation |
| `android-document-uri-keepass-display` | Implemented, device-verified (both acceptance variants pass) | `test-document-filesystem.ts` (identity, restart, Local-scope availability), device smoke, `test:android:peer:keepass` + interrupt variant |
| `android-alpha2-document-runtime-reliability` | Implemented, headless + restart-verified | locked-vault list/stat/snapshot errors, concurrent enumeration+snapshot test, provider failure translator (JVM tests), device restart checks |
| `android-alpha2-session-reliability` | Implemented, headless-verified (no device relay reproduction) | `test-relay-retry.ts` (6), `test-connection-management.ts` (57, incl. stale arbitration + single transition), plugin JVM tests |
| `android-alpha2-metadata-memory-performance` | Implemented baseline + device numbers, no bottleneck reproduced | `test-metadata-benchmark.ts`, concurrent browse test, device PSS/RSS and listing timings |
| `folder-existing-directory-conversion` | Implemented; headless + API 36 emulator/real-peer verified | `test-folder-conversion.ts` (22), `test-folder-migration.ts` (14), `test-directory-replica.ts` (16), settings UI, SAF picker + pre-populated folder conversion, conflict copy, two-way Syncthing peer sync, restart, cleanup, overlap, conversion-preview collision refusal and missing-root refusal |
| `native-case-collision-safety` | Implemented; headless + API 36 real-filesystem verified | `pathCaseCollisions.ts`; scan/receive fail-closed tests; capability tests; settings collision state; `test:android:peer:conversion` real `/sdcard` Photos/photos collision |
| `direct-sync-throughput-budget` | Implemented Node gate; Android harness present, device run failed to boot | `test-sync-benchmark.ts`, `test-slow-network-proxy.ts`, `test-replica-receive-concurrency.ts`, `test-service-transfer-scheduler.ts`, `test-service-favorite-sync.ts`, `test-app-diagnostics.ts`; Android/device speed harness present; API29 emulator exited before boot, not a pass |

## Existing-directory conversion (implemented 2026-11-29)

`folder-existing-directory-conversion` was planned under the catalog gate, approved, implemented and verified.
Folder settings can pick an already existing SAF directory, show a strictly read-only preview (identical,
conflict, upload, download, local-only, resurrect and unavailable counts), require explicit confirmation, then
pause the folder, copy remote-only and conflict-loser files through the existing migration writer/verifier,
rebind with rollback and resume native synchronization. The local file keeps the original path; the remote
conflict loser is preserved as a standard `.sync-conflict-*` copy. The old virtual copy remains until the
explicit cleanup action, and cleanup never deletes the selected directory.

Direct-path conversion is deliberately not offered in 0.7.1: the read-only preview cannot inspect an
uninitialized markerless direct backend. New native folders still support direct access. A post-rebind scan may
mint local versions for identical files (existing migration behavior), and MediaStore/gallery indexing remains
0.7.2 scope.

## Native case-collision safety (implemented 2026-11-29)

`native-case-collision-safety` is backend-aware: Android SAF/direct native roots are case-insensitive, the
private profile and encrypted virtual storage are case-sensitive, and desktop native roots—including the
CLI/Node `peer-folder` backend—are probed on first open. The app caches the probe; the CLI probes when a
`peer-folder` process opens the folder. Unknown or failed probes fall back to conservative case-insensitive checks with
a warning. One shared helper detects full-path and ancestor case-only collisions within and across remote, local
and index sets, including tombstones and generated conflict-copy destinations.

Scan refuses before index save, version creation or tombstones. Receive plans the batch and refuses before the
first write, rename, removal or index publication. The folder status keeps the collision after a failed attempt
until a successful receive; folder settings show the colliding paths and rename guidance. Case-sensitive
backends still allow `Photos/a.txt` and `photos/a.txt` to coexist. The decision record is
`docs/0.7.1-case-sensitivity-contract.md`.

Limits: comparison is lowercase equivalence, not full Unicode case folding; the desktop probe writes and removes
one temporary file on first open; there is no explicit capability override.

## Sandbox gate (run on this working tree)

| Check | Command | Result |
| --- | --- | --- |
| Headless suite | `npm run test:headless` | 64 passed, 0 failed, 2 skipped (external peers/API need opt-in). The new conversion tests run inside the storage-migration phase. The earlier timing-sensitive "Syncpeer peer TLS interoperability" flake did not reproduce in this run. |
| Folder conversion unit tests | `node --experimental-strip-types --test scripts/test-folder-conversion.ts` | 22 passed, 0 failed |
| Folder migration/conversion integration | `node --experimental-strip-types --test scripts/test-folder-migration.ts` / `test-directory-replica.ts` | 14 / 16 passed, 0 failed |
| Folder settings UI | `npm run test:settings-ui` | conversion preview/confirm/cancel/refusal and case-collision warning/guidance passed |
| Native case-collision tests | `node --experimental-strip-types --test scripts/test-directory-replica.ts` / `test-replica-control.ts` / `test-native-filesystem.ts`; node probe in `test-folder-sync.ts` | 16 / 12 / 10 passed, 0 failed; node probe passed |
| Replica index and document status | `node --experimental-strip-types --test scripts/test-replica-index.ts` / `test-document-filesystem.ts` | 26 / 46 passed, 0 failed; open-scan collision retained in status |
| Desktop case probe | `cargo test --lib native_folders` | 7 passed, 0 failed |
| Document visibility queue bypass | `node --experimental-strip-types --test scripts/test-document-filesystem.ts` | 50/50 passed; `setVisibleFolders` resolves while a slow `saveUiState` blocks the document queue |
| Direct-connection sync throughput | `node --experimental-strip-types --test scripts/test-slow-network-proxy.ts scripts/test-sync-benchmark.ts` | 6/6 runs per scenario passed; large 20 x 5 MiB ratio 0.94-0.95, first file 1.38-1.62 s, max gap 1.01-1.16 s; small 500 x 64 KiB ratio 1.23-1.52, first file 0.10-0.12 s, max gap 63-74 ms; all files SHA-256 verified |
| Replica receive concurrency and pending batch | `node --experimental-strip-types --test scripts/test-replica-receive-concurrency.ts scripts/test-replica-pending-batch.ts scripts/test-node-replica-pending-batch.ts` | 2/2, 2/2 and 1/1 passed; overlapping requests, one batch index save, durable SQLite pendingBatch write and clear |
| Service/favorite download concurrency | `node --experimental-strip-types --test scripts/test-service-transfer-scheduler.ts`; `node --import tsx/esm --test scripts/test-service-transfer-jobs.ts scripts/test-service-favorite-sync.ts` | 1/1 scheduler, 15/15 transfer jobs, 44/44 favorite sync passed |
| In-app sync speed diagnostic | `node --import tsx/esm --test scripts/test-app-diagnostics.ts` | 13/13 passed; `core.sync_speed` is manual, read-only and skipped without a session |
| Lint | `npm run lint` | clean |
| App typecheck | `npm run typecheck:app` | clean |
| Document runtime typecheck | `tsc --noEmit -p packages/tauri-shell/tsconfig.documents.json` | clean |
| Production build | `npm run build` | release binary built |
| Security scan | `npm run security:scan` | passed |
| Rust unit tests | `cargo test --lib native_folders` / `cargo test --lib replica_storage` | 6 / 18 passed |
| Android plugin unit tests | `./gradlew :tauri-plugin-syncpeer-android:testDebugUnitTest` | 57 passed, 0 failed |
| KeePass2Android peer acceptance | `npm run test:android:peer:keepass` and the `keepass-interrupt` variant | both passed |
| Android debug APK | `npm run build:android:e2e` | universal x86_64 debug APK built |
| Android device smoke | `SYNCPEER_ANDROID_SAF_FOLDER=1 node scripts/android-native-folder-smoke.mjs` | 11/11 checks; direct-path smoke was not rerun for this change |
| Android conversion + real-peer sync | `SYNCPEER_ANDROID_PEER_API=36 SYNCPEER_ANDROID_PEER_CONVERSION_ONLY=1 node --import tsx scripts/test-android-peer.ts` | passed: SAF picker, pre-populated folder, conflict copy, local/remote-only adoption, two-way Syncthing peer sync, restart, cleanup, overlap and missing-root refusal |
| Modern Android E2E smoke | `node scripts/test-android-e2e.mjs --expect-sdk 36 --modern-smoke` | passed |
| Peer interoperability | covered by the gate's local Syncthing diagnostics (`scripts/test-local.ts`, `scripts/test-folder-sync-integration.ts`) | passed |
| Desktop AppImage/Flatpak | not run | needs a compatible host |
| Physical phone / signed artifacts / relay soak | not run | pending alpha acceptance; not claimed as passing |
| Android case-collision refusal | API 36 real-peer conversion phase | passed before write; local differently-cased file retained; collision list surfaced |

Device smoke checks: encrypted folder round trip, two provider roots, Local-scoped listing, KeePass ids
keeping their folder, identical names never sharing an id, ids surviving restart, vault/content/ids
surviving restart, SAF picker + native folder round trip, native binding recorded. The native folder
wrote a real plaintext file at the selected SAF path with no duplicate copy in private storage.

## Direct-connection sync throughput (implemented 2026-12-04)

`direct-sync-throughput-budget` adds a measured transfer gate for direct peer sync. The Node regression
benchmark runs two real peers over TLS through a userspace 10 MiB/s, 30 ms one-way proxy, compares the
result with a plain HTTP fetch of the same synthetic tree through the same proxy, and verifies every file
by SHA-256. Transfer timing starts after the authenticated session and folder index, so it measures the
folder transfer rather than the TLS/BEP handshake or index exchange.

Node gate (the approved 20 x 5 MiB and 500 x 64 KiB workloads, 6/6 passing each on 2026-12-04):

| Workload | Ratio to fetch | First file | Max gap |
| --- | --- | --- | --- |
| 20 x 5 MiB | 0.94-0.95 | 1.38-1.62 s | 1.01-1.16 s |
| 500 x 64 KiB | 1.23-1.52 | 0.10-0.12 s | 63-74 ms |

The gate uses the full approved workloads; there is no separate ungated stress substitute. The large-file
pool starts three files with a 200 ms stagger so completions stay inside the 1.5 s gap while the link remains
occupied and the first file still arrives well inside 3 s.

A rejected transfer now withdraws the durable `pendingBatch` before rethrowing; completed files remain
published, but a failed local edit cannot be adopted from matching old bytes on the next scan. The SQLite
delta header comparison includes `pendingBatch`, so the pending intent is written and later cleared in the
production Node metadata backend; `scripts/test-node-replica-pending-batch.ts` covers that path (1/1).
Encrypted replica tests pass 6/6 three times and the full headless encrypted-filesystem phase passes 123/123.
The core receive path now downloads independent files concurrently with serialized commits, a targeted
`statEntry` lookup, delta SQLite index writes and a durable `pendingBatch` recovery record. The service
scheduler allows four concurrent downloads while uploads remain exclusive, and favorite sync overlaps up to
four candidates while preserving result order and manual-transfer yielding. `core.sync_speed` is a manual,
read-only in-app diagnostic (up to 20 remote files, 64 MiB cap) and is excluded from "run all".

The Android harness is `scripts/test-android-speed.ts --speed-benchmark` (`npm run test:android:speed`). It
wraps the existing Android + Syncthing real-peer transfer with a 20 MiB workload (the child honors
`SYNCPEER_E2E_LARGE_FILE_SIZE`) and reports the test-interval throughput, including setup, publication and
digest rather than a pure transfer rate; the parser is covered by `scripts/test-android-speed-parser.ts`.
The Node benchmark owns the synthetic-tree and HTTP-fetch comparison. On 2026-12-04 the API29 emulator
exited before booting, so no device numbers were recorded and the run is **not a pass**. The full 20 x 5 MiB + 500 x 64 KiB device
workload, its HTTP baseline and the 80% device gate remain alpha.2 acceptance.

The 65 s `setVisibleFolders` stall from the 2026-12-03 field log is addressed separately: provider
visibility only mutates an in-memory set, so it no longer waits on the serialized document queue. The
regression blocks the queue with a slow `saveUiState` and proves the setter resolves immediately
(`test-document-filesystem.ts`, 50/50). This removes the `setVisibleFolders` waits; the underlying long
queue holder, the 28 s listing and the 40 s storage idle remain unidentified, and `queue_wait` diagnostics
stay in place for the next field log.

## Alpha.2 working-tree automated gate (2026-12-04)

The feasible automated gate for the current alpha.2 working tree (revision `0f8cc81`, dirty) is green
after one in-scope compatibility fix. Evidence and every log are under `.tmp/alpha-gate-20261204T210225Z/`.
This is not a clean alpha revision and does not authorize a release.

| Area | Result |
| --- | --- |
| Lint, app/core/document typechecks, security scan, release metadata, diff/catalog | pass |
| Production build | pass |
| Full headless suite | 66 passed, 0 failed, 2 external opt-in skips |
| Settings UI and screenshots | pass; screenshots 3/3 |
| Rust `native_folders` / `replica_storage` | 7/7 and 23/23 |
| Android plugin JVM / debug APK | BUILD SUCCESSFUL (35/35 tasks forced) / universal debug APK built |
| KeePass core recovery | 5/5 passed with the Nix `keepassxc-cli` on PATH |
| Local Tauri E2E and private Secret Service | 3 passed, 0 failed, 3 opt-in skips |
| Packaged .deb build and acceptance | fresh-profile smoke, pairing/whole-folder replication and local reset pass |

The only observed code failure was `Kotlin-hosted document runtime code parses on legacy Android WebView`:
the queue diagnostic added `activeQueueOperation?.() ?? "none"` to the Kotlin inline command, which bypasses
the Chrome 69 transpilation. It was rewritten to an ES2018-compatible property lookup and `== null` fallback;
the document-runtime test passes 5/5 and the rerun headless suite is green. The initial E2E attempt failed
because the sandbox PATH lacked the Nix virtual-desktop/keyring tools; adding `xvfb-run`, `openbox`, `xprop`,
`xauth`, `gnome-keyring-daemon` and `dbus` made the private Secret Service and local Tauri E2E pass. The initial
KeePass recovery attempt failed only because `keepassxc-cli` was not on PATH; adding the Nix `keepassxc` 2.8.0
binary made all 5 recovery tests pass. The final static checks and production build were rerun on the current
tree (35 dirty paths, including `DocumentRuntimeService.kt`).

Android SAF/device smoke, conversion/KeePass peer acceptance, the Android speed benchmark, physical-phone
acceptance, signed artifacts, external/public-network checks and AppImage/Flatpak remain not run. The version
is still `0.7.1-alpha.1`; no alpha.2 artifact, checksums, clean revision or manual checklist exists.

## Known limitations

- Provider previews are bounded to 8 MiB and cached in the released folder's private store (32 entries,
  oldest evicted). The live remote-open path against a real peer is covered headlessly only.
- Existing-directory conversion is offered through the Android SAF picker. Direct-path conversion is not
  offered because preview is marker-free/read-only; new native folders still support direct access.
- Conversion preview hashes same-size candidates and refuses remote entries whose bytes are not already
  available in the virtual backend. It does not download during the preview. The post-rebind scan may mint
  local versions for identical files, which is existing migration behavior rather than content change.
- Conversion and normal scan/receive refuse remote/local paths that differ only by case, including ancestor
  components and generated `.sync-conflict-*` destinations. The comparison is lowercase equivalence, not full
  Unicode case folding. A desktop capability probe writes and removes one temporary file on first open; the CLI
  probes per `peer-folder` process, and there is no explicit capability override.
- MediaStore/gallery indexing of converted folders remains `android-native-media-integration` 0.7.2 scope.
- Backend migration keeps archived versions from the previous backend in the old storage data; the
  explicit finish step removes only the previous encrypted content and never a user-selected directory.
- Bulk deletion confirmation is enforced in core and surfaced as an error; there is no preview dialog.
- Metadata/memory work is baseline-only: no bottleneck was reproduced. Device numbers are 301 entries
  ~70 ms (83 ms p95), cold start 848-1019 ms, PSS 176 MB / RSS 306 MB in the single app process; UI and
  WebView cannot be measured separately. Physical-device profiling remains alpha acceptance.
- The alpha.2 log was not available, so its exact locked-runtime `IllegalStateException` was not reproduced;
  the reported list/snapshot paths now have explicit behavior and regression tests.
- Permission-revoke, unshare and interrupted-scan behavior is enforced in code and covered by headless
  tests, but not exercised on a device.
- The ~401 s `relayOpen` observation was not reproduced (no relay/live peer soak); what is proven is a
  bounded retry budget, attempt cancellation, stale-socket arbitration and single transition emission.

## Pending external acceptance (cannot be satisfied in this sandbox)

- Physical-phone installation, upgrade from 0.7.0, pairing, sustained synchronization and recovery.
- Android/device direct-sync speed benchmark (20 x 5 MiB + 500 x 64 KiB) and the 80% gate; the Node gate passes, the device harness exists but the API29 emulator exited before boot on 2026-12-04, so the device run is not a pass.
- Signed release artifacts, CI signing and packaging.
- AppImage runtime and Flatpak on compatible hosts.
- KeePass2Android open/save/reboot round trip on a physical phone; the emulator acceptance passes, but a
  real-device reboot is maintainer acceptance.
- Real relay and NAT behaviour, OEM power management and a multi-day soak.
- An independent security audit (unversioned future goal, never a substitute for AI assessment).

## KeePass URI investigation (resolved 2026-11-29)

The alpha.2 report showed a short URI. Investigation on the API 36 emulator:
the persisted document id is always the canonical folder-qualified id, same-name files in different folders keep
distinct ids, and ids survive restarts. The database served for
`content://dev.syncpeer.app.documents/document/local%2Fsyncpeer-lan-encrypted%2Fsyncpeer-acceptance.kdbx`
was pulled back through the document layer and `keepassxc-cli` opened it with the fixture password, proving the
content was valid. The provider's `openDocument` proxy path was probed the way KeePass2Android reads
(`openFileDescriptor` + `pread`) and returned the same bytes as the stream path.

The acceptance still failed until the real defect was found: `documentStat` never reported local availability for
files, so the Local provider scope refused every Local-scoped stat/open with "Document is not available on this
device" — exactly the URI KeePass preloads. Fixing availability reporting (and letting the runtime bridge carry fixed
failure codes instead of discarding every message) made `test:android:peer:keepass` and the interrupt variant pass.
`documentId.ts` was not changed; the short display is a last-path-segment rendering of the same canonical id.

## How to reproduce

```
npm run test:headless
npm run lint
npm run typecheck:app
npm run build
npm run security:scan
(cd packages/tauri-shell/src-tauri && cargo test --lib native_folders)
(cd packages/tauri-shell/src-tauri && cargo test --lib replica_storage)
node --experimental-strip-types --test scripts/test-folder-conversion.ts
node --experimental-strip-types --test scripts/test-folder-migration.ts
node --experimental-strip-types --test scripts/test-directory-replica.ts
npm run test:settings-ui
npm run build:android:e2e
SYNCPEER_ANDROID_SAF_FOLDER=1 node scripts/android-native-folder-smoke.mjs
node scripts/test-android-e2e.mjs --expect-sdk 36 --modern-smoke
SYNCPEER_ANDROID_PEER_API=36 SYNCPEER_ANDROID_PEER_CONVERSION_ONLY=1 node --import tsx scripts/test-android-peer.ts
SYNCPEER_ANDROID_PEER_KEEPASS_ONLY=1 npm run test:android:peer:keepass
npm run test:android:peer:keepass-interrupt
```

The device smoke test needs a booted emulator or device visible to `adb`. The local Tauri E2E and packaged
.deb acceptance also need the Nix dev-shell tools `xvfb-run`, `openbox`, `xprop`, `xauth`, `gnome-keyring-daemon`
and `dbus` on PATH when not already inside `nix develop`.

## Post-alpha.1 working-tree fixes (not tagged)

These fixes are on the working tree after the alpha.1 evidence commits; no tag, push or
publication was performed.

- **All files provider root.** The `Syncpeer (all files)` root now merges metadata-only
  remote entries into attached folders. Previously only browse-only folders used the remote
  source, so the root showed only locally indexed files. An offline peer falls back to the
  local index, and remote-only entries still open through the bounded preview cache.
- **Withdrawn empty registrations.** A registration that no currently authorized session
  offers and that has no live local files is hidden from the app's offline startup view and
  from both provider roots. Registrations are retained deliberately, not deleted, so a
  re-share restores the folder without losing credentials or identity; folders with local
  bytes remain available under withdrawn local copies.
- **KeePass persisted grant.** KeePass2Android's `AndroidContentStorage.OpenFileForRead`
  throws `DocumentAccessRevokedException` only for the Android `SecurityException` message
  "requires that you obtain access using ACTION_OPEN_DOCUMENT". KeePass calls
  `TakePersistableUriPermission` for content URIs received through `ACTION_VIEW`, but
  Syncpeer's Open with granted only temporary read permission. It now grants persistable read
  plus write for writable files; directories and remote-only files stay read-only. The system
  Files app can still deliver only that app's temporary grant, so KeePass's own Open database
  picker or Syncpeer's Open with is the durable path. Emulator reproduction on API 36: launching
  KeePass without a grant produced the exact SecurityException and
  `DocumentAccessRevokedException`; a temporary grant displayed the short
  `content://syncpeer-acceptance.kdbx` label, matching the reported first state, but
  force-stopping the editor, KeePass or Syncpeer did not reproduce the delayed loss. With the
  persistable flag KeePass logged `TakePersistableUriPermission` without error. The short
  `content://name` label is KeePass's `GetDisplayName` query; when the grant is lost the query
  throws and KeePass falls back to the full `ioc.Path`, so the URI only appears to change.
  Upstream research identifies the likely trigger: Android 16 revokes a SAF document grant when
  another app overwrites the file (GrapheneOS os-issue-tracker #7998), which is exactly what
  Syncthing/Syncpeer does. KeePass2Android issues #3306 and #3331 describe the same short-to-full
  URI and exception; PR #3344 is the durable fix using a persisted folder/tree grant and is still
  open, so current 1.15-r6 lacks it. A persistable document grant is necessary for the first open
  but cannot prevent the overwrite revocation. Provider-side auto-persist cannot substitute:
  AOSP requires the receiving app to call `takePersistableUriPermission` on an offered persistable
  exact/prefix grant. Native folders are not the recommended route.
- **Background provider start no longer crashes.** When Syncpeer was not running, a provider request
  from another app (for example KeePass reopening a recent database) cold-started it in the
  background. `DocumentRuntimeService.ensureForeground()` then called `startForeground`, Android 12+
  refused, and the exception escaped through a posted main-thread call and killed the app. The
  denial is now handled there: a sanitized `native.document.foreground_denied` event is recorded and
  the bound service keeps serving without foreground status. Other `IllegalStateException`s are still
  thrown. Limit: without foreground status Android may still kill the process under memory pressure.
- **Tree grant for Open with (implemented).** Open with sends a tree-based document URI plus a
  persistable prefix tree `ClipData`. The opt-in `test:android:peer:keepass-tree` probe now launches
  KeePass the way Open with does (grant on the intent) and passes with Syncpeer in the foreground and
  force-stopped in the background. Control: a temporary grant, like a file manager sends, is lost
  after KeePass restarts (the reported failure). Positive: the persisted tree grant reopens the
  database after a KeePass restart. The earlier "Loading database…" stall was a probe artifact (a
  background `Context.grantUriPermission` gave KeePass no usable grant), not the tree grant.
  Correction: Syncpeer's own provider does not revoke grants when a peer replaces a file, so the
  Android 16 overwrite revocation above does not apply to Syncpeer URIs; the persistable grant is
  what fixes the reported loss, and the tree grant's extra benefit there is not demonstrated.
- **Provider open-descriptor lifecycle.** `DocumentsProvider.shutdown()` no longer unbinds the
  runtime or stops the proxy I/O thread while another app holds an open document descriptor.
  Teardown is deferred until the last document is released. The KeePass source shows the
  delayed revocation above is a grant issue, so this is separate hardening rather than the
  confirmed cause.
- **Folder settings from the directory toolbar.** The folder settings action was only available on a folder
  row in the root list. It is now also the right-most action of the directory toolbar (after upload, open local,
  filter and the right-aligned list/grid group), so it stays reachable while browsing subfolders and opens the
  settings of the folder being browsed. Covered by the settings UI suite (toolbar placement, same line as
  filter, right edge, browsed folder id and path, presence at the folder root); device acceptance is pending.
- **Direct-path conversion for picker-refused folders.** Android 11+ refuses to grant a tree for the
  `Download` root, storage roots and `Android/data`/`Android/obb`, so "Use an existing local folder" could not
  reach a Downloads directory. Folder settings now offer an opt-in direct absolute path (all-files access,
  already declared for new native folders) next to the SAF picker. For a direct path the preview registers the
  directory read-only: `replica_storage.register_read_only` inspects a markerless directory, keeps no private
  metadata, refuses every write and never writes `.stfolder`; the confirmed conversion still opens it writable
  and adopts it. A SAF tree preview is unchanged and also performs no writes. Checked on this tree:
  `cargo test --lib` 82/82 (read-only registration, write refusal, no `.stfolder`), `test-folder-migration.ts`
  15/15 (markerless direct preview, no writes, adoption only on confirmation), `test-native-filesystem.ts` 11/11,
  `test-document-filesystem.ts` 48/48, `test-folder-conversion.ts` 22/22, `test-directory-replica.ts` 16/16,
  `npm run typecheck:app`, ESLint and the settings UI suite. The emulator conversion run and the full sandbox
  gate were not repeated for this addition. Cancelling now forgets the Android root mapping through
  `syncpeer_android_forget_native_folder`: the adapter previously always called the desktop forget command, so an
  Android SAF/direct mapping survived cancellation and a retry on the same directory was refused as overlapping.

Focused checks on this tree (API 36 emulator `emulator-5554`, sandbox, 2026-12-01, uncommitted
working tree): `scripts/test-document-filesystem.ts` 48/48, `scripts/test-app-state.ts` 49/49, app
typecheck, ESLint on the changed scripts, `security:scan` and `git diff --check` pass. Gradle
`testDebugUnitTest` for `DocumentTreeGrantTest`, `SafOpenWithPermissionsTest`,
`DocumentProviderLifecycleTest` and `DocumentProviderFailureMessagesTest` 17/17;
`connectedDebugAndroidTest` for `DocumentRuntimeServiceTest` 20/20.
`SYNCPEER_KEEPASS_TREE_STATE=background npm run test:android:peer:keepass-tree` passed (the
foreground-service denial was logged twice, no Syncpeer crash) and the foreground variant passed.
`npm run test:android:peer:keepass` failed once (after the emulator reboot the peer showed no
connection and the host edit never reached the provider; no crash or foreground denial in that
window) and passed on an immediate rerun, so that post-reboot step is intermittent and unexplained.
Earlier on this tree: `scripts/test-metadata-benchmark.ts` 1/1 and
`scripts/test-service-favorite-sync.ts` 38/38. The full sandbox gate and device acceptance were not
rerun; alpha.1 must not be treated as including these fixes.
