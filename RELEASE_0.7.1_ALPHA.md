# Syncpeer 0.7.1 alpha evidence

Status: **alpha.1 sandbox-ready for all eleven 0.7.1 requirements.** On 2026-11-29 the eleventh requirement,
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

The device smoke test needs a booted emulator or device visible to `adb`.
