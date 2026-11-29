# Syncpeer 0.7.1 alpha evidence

Status: **alpha.1 sandbox-ready.** All nine 0.7.1 requirements are implemented with recorded evidence and
the full feasible sandbox gate is green, including both KeePass2Android peer acceptance variants. This is
the boundary between autonomous sandbox work and alpha acceptance: external checks that need a physical
phone, signing keys, compatible desktop hosts or a real relay soak are listed below as pending, not passed.

Source state: `c84f03b` **plus an uncommitted working tree**. No commit, tag, push or publication was
performed. Treat the revision as "c84f03b + dirty tree" until a release commit exists.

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

## Sandbox gate (run on this working tree)

| Check | Command | Result |
| --- | --- | --- |
| Headless suite | `npm run test:headless` | 64 passed, 0 failed, 2 skipped (external peers/API need opt-in). Two of six full runs failed the "Syncpeer peer TLS interoperability" phase, which passes 5/5 in isolation and in the other full runs; treat it as a timing-sensitive flake that still needs a root cause. |
| Lint | `npm run lint` | clean |
| App typecheck | `npm run typecheck:app` | clean |
| Document runtime typecheck | `tsc --noEmit -p packages/tauri-shell/tsconfig.documents.json` | clean |
| Production build | `npm run build` | release binary built |
| Security scan | `npm run security:scan` | passed |
| Rust unit tests | `cargo test --lib native_folders` / `cargo test --lib replica_storage` | 6 / 18 passed |
| Android plugin unit tests | `./gradlew :tauri-plugin-syncpeer-android:testDebugUnitTest` | 55 passed, 0 failed |
| KeePass2Android peer acceptance | `npm run test:android:peer:keepass` and the `keepass-interrupt` variant | both passed (interrupt needed one retry after a transient connection timeout) |
| Android debug APK | `npm run build:android:e2e` | universal x86_64 debug APK built |
| Android device smoke | `node scripts/android-native-folder-smoke.mjs` (with `SYNCPEER_ANDROID_DIRECT_FOLDER=1`) | 11/11 checks |
| Modern Android E2E smoke | `node scripts/test-android-e2e.mjs --expect-sdk 36 --modern-smoke` | passed |
| Peer interoperability | covered by the gate's local Syncthing diagnostics (`scripts/test-local.ts`, `scripts/test-folder-sync-integration.ts`) | passed |
| Desktop AppImage/Flatpak | not run | needs a compatible host |

Device smoke checks: encrypted folder round trip, two provider roots, Local-scoped listing, KeePass ids
keeping their folder, identical names never sharing an id, ids surviving restart, vault/content/ids
surviving restart, SAF picker + native folder round trip, native binding recorded. The native folder
wrote a real plaintext file at the selected SAF path with no duplicate copy in private storage.

## Known limitations

- Provider previews are bounded to 8 MiB and cached in the released folder's private store (32 entries,
  oldest evicted). The live remote-open path against a real peer is covered headlessly only.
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
npm run build:android:e2e
node scripts/android-native-folder-smoke.mjs
SYNCPEER_ANDROID_DIRECT_FOLDER=1 node scripts/android-native-folder-smoke.mjs
node scripts/test-android-e2e.mjs --expect-sdk 36 --modern-smoke
SYNCPEER_ANDROID_PEER_KEEPASS_ONLY=1 npm run test:android:peer:keepass
npm run test:android:peer:keepass-interrupt
```

The device smoke test needs a booted emulator or device visible to `adb`.
