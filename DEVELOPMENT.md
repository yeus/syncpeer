# Syncpeer Development Philosophy

Syncpeer should be built as a core library with thin shells around it.
Humans and AI agents working in this repository should preserve that shape.

## Core Owns Product Logic

`@syncpeer/core` is the source of truth for protocol behavior, session state,
folder browsing, transfer behavior, PIM data handling, merge policy, and other
domain rules.

If a behavior must be shared by Svelte, CLI, Tauri, Android, tests, or future
frontends, it belongs in core first.

Core code should be framework-free. Use explicit inputs, returned values,
subscriptions, callbacks, and small state transitions instead of depending on
Svelte, Tauri, DOM APIs, or process globals.

## Shells Stay Thin

The Svelte app, CLI, and Tauri commands are shells around core.

They may:

- collect user input
- render state
- call core actions
- adapt platform APIs to core interfaces
- persist user settings and platform-specific data
- report logs and diagnostics

They should not:

- implement Syncthing protocol rules
- infer sync correctness from UI state
- directly own folder browsing state
- perform remote filesystem reads from components
- duplicate core merge, password, discovery, or transfer policy

## State Flow

State transitions should be explicit and testable in core.

For UI flows, prefer this shape:

1. Component dispatches an intent.
2. App action resolves platform/user settings and calls core.
3. Core updates session state.
4. App subscribes to core state and projects it into render state.
5. Component renders the projected state.

Components should not decide when a directory is stale, when to reload a folder,
which password applies to a remote folder, or whether a transfer should retry.

## Directory And Transfer Rules

Directory state belongs in core session state. It should include the selected
folder/path, entries, version key, status, request sequence, and last error.

Downloads and uploads should be modeled as core transfer behavior first. UI
progress indicators should render core transfer state, not implement transfer
logic.

## Passwords And Device Scope

Encrypted folder passwords are scoped by source device and folder ID.

The app may persist passwords, but active password resolution must produce an
explicit device-scoped map for core. Switching source devices while a folder is
open must invalidate or reload the current directory with the new password
context.


## Personal Space And Trust Boundaries

Owned-device trust is a separate layer from ordinary Syncthing peer approval.

The personal-space implementation belongs in core and must preserve these
properties across desktop and Android shells:

- pairing uses explicit short-lived invitations and matching confirmation codes,
- membership changes are signed and hash-chained,
- stable owned-device slots can rotate transport certificates without silently
  creating a new trusted device,
- revoked devices are excluded from future personal-space share targets,
- the hidden settings replica is never advertised as an ordinary external
  folder,
- approved encrypted-folder credentials propagate only through authenticated
  personal-space changes,
- conflicting local credentials fail closed rather than being overwritten.

The personal-space backup and offline recovery kit deliberately serve different
roles. The backup must not contain the private recovery signing key or ordinary
device identity keys.

## Storage And Encryption Boundaries

Do not describe all Syncpeer storage as having one encryption model.

- App-owned private state and Syncpeer-managed encrypted replicas follow the
  private vault/encrypted-replica policy.
- Remembered unlock material belongs in OS-protected secret storage.
- Android replica roots live in app-owned no-backup storage and are exposed to
  system editors through controlled document-provider boundaries.
- A normal user-selected Syncthing folder remains a normal plaintext filesystem
  folder unless the user explicitly uses an encrypted Syncpeer-managed replica.
- Unknown or unsupported private-storage formats fail closed and require an
  explicit reset; never infer that deleting data is safe.

## Connectivity Model

Connectivity policy belongs in core; native shells only provide the socket,
discovery, and relay adapters.

A normal connection may combine direct configured addresses, LAN discovery,
official Syncthing global discovery, direct TCP, and standard Syncthing relay
fallback. Relay-only operation must remain possible when direct connectivity is
unavailable.

Public discovery and relay infrastructure is external infrastructure. Tests that
contact it must be explicitly opted into; normal synthetic/local suites must not
contact public services accidentally.
## Testing Priorities

Test core behavior before shell behavior.

Prefer focused tests for:

- session state transitions
- directory stale/reload behavior
- password scoping
- transfer retry/progress behavior
- PIM merge and file layout behavior

Shell tests should verify wiring: that UI, CLI, or Tauri adapters call core with
the right inputs and render/report the resulting state.

## Implementation Style

Keep functions small and explicit. Prefer pure helpers for policy and reducers.
Use composition over inheritance. Avoid hidden globals and implicit watchers for
business logic.

When adding a feature, first ask:

> Can this be expressed as core library behavior plus a thin adapter?

If yes, implement it that way.

## Project Layout

- `packages/core`: framework-free Syncthing protocol, session, PIM, and shared domain logic
- `packages/cli`: command line shell over `@syncpeer/core`
- `packages/app`: Svelte frontend used by the Tauri shell
- `packages/tauri-shell`: Tauri host for desktop and Android native commands
- `scripts`: helper scripts for Android builds, diagnostics, and local testing
- `dist`: built artifacts copied to repository-level output paths

## Prerequisites

- Node.js and npm
- Rust toolchain for Tauri/native parts
- Android SDK/NDK and Java toolchain for Android builds

## Install Dependencies

```bash
npm install
```

## Build And Compile Targets

Build everything:

```bash
npm run build
```

Build CLI only:

```bash
npm run build:cli
```

Build app frontend only:

```bash
npm run build:app
```

Build Tauri shell without Linux packaging:

```bash
npm run build:tauri
```

Build desktop Linux bundles explicitly:

```bash
npm run build:tauri:bundle:appimage
npm run build:tauri:bundle:deb
npm run build:tauri:bundle:flatpak
```

AppImage builds keep the Cargo target cache under `.tmp/appimage-cache` so
native artifacts survive packaging retries, and remove stale AppDir staging
trees before rebuilding. Only the final AppImage is copied into the Tauri bundle
directory and `dist/`, so read-only Nix store files are not left in Cargo's
normal target directory.
On NixOS, use `nix run .#build-appimage` instead of the ordinary npm
AppImage command: the FHS environment provides the compiler/linker and
AppImage extraction/GTK staging needed for bundling without FUSE.


The Flatpak build uses the GNOME 50 runtime and SDK. In the Nix development
shell, the `flatpak` and `flatpak-builder` tools are available. The build
command automatically adds a user-level Flathub remote when needed and asks
`flatpak-builder` to install the runtime, SDK, and SDK extensions without
requiring `sudo`.

The resulting bundle is copied to `dist/Syncpeer_<version>_<arch>.flatpak`.

## CI Releases

GitHub Actions builds and publishes AppImage, Flatpak, and the signed Android
APK only when a version tag is pushed. The tag must exactly match the Tauri
version.

Release preparation must start from a clean committed tree. The preferred
sequence is:

```bash
node scripts/release.mjs --check
node scripts/release.mjs 0.7.0-alpha.1 --dry-run
# Only after the automated gate and explicit release authorization:
node scripts/release.mjs 0.7.0-alpha.1
```

The first command verifies that npm, Tauri, Cargo manifests and lockfiles all
agree on the current version. The dry run validates the requested semantic
version and tag availability without modifying the tree.

The real release command asks for explicit confirmation, updates all release
metadata and lockfiles, verifies consistency again, stages only release
metadata, creates the release commit, and creates the matching annotated tag.
It does **not** push automatically. At the end it prints the exact branch/tag
push command.

`npm run release` invokes the same script interactively when no version is
provided.

Older bare tags such as `0.3` are historical development tags; they do not
trigger the release workflow, which listens for tags beginning with `v`.

Tags with a pre-release suffix, such as `v0.6.0-rc.1`, are published as
GitHub pre-releases. Android release signing uses the configured GitHub Actions
secrets; the keystore must remain the same across releases.

### Alpha and release-candidate boundaries

Follow the canonical lifecycle in AGENTS.md and development_instructions.md:
development → numbered alpha → numbered release candidate → stable.

Before alpha, complete all feasible automated acceptance for the release scope:
focused tests, headless and E2E umbrellas, security-negative and static checks,
emulator coverage, production builds, packaging and applicable opt-in external
infrastructure checks. Record the tested revision, commands, results and skips.
A successful focused test does not replace the full release gate.

Prepare an identifiable installable alpha with checksums, source/dependency
revisions, setup instructions, known limitations and a manual checklist.
The maintainer accepts actual-device installation/upgrade, pairing, basic
synchronization, recovery and usability before rc.1. Fix defects and rerun
the relevant automated gates for each numbered alpha.

RCs are immutable candidates for sustained real-world validation: actual
networks/NAT/firewalls, interoperability, workloads, OEM power management and
lifecycle, and applicable store review. Stable requires maintainer acceptance
of the RC field evidence. Preparation alone authorizes no commit, tag or push.

To synchronize Android signing secrets from the host's Linux Secret Service to
GitHub Actions:

```bash
npm run sync:android:secrets -- yeus/syncpeer
```

The sync command checks that Secret Service is unlocked, validates the stored
keystore backup (or a local keystore if no backup exists), and asks for explicit
confirmation before changing Secret Service or GitHub secrets. It never
recreates an existing signing identity after a password or alias mismatch. If
both the local file and stored backup validate but differ in bytes, it stops
until you identify which signing certificate was used for published APKs.
Only when no signing entries or local keystore exist can you type `CREATE` to
make a new identity. A new key cannot update APKs signed with the old one.
The release build signs from a temporary keystore copy, checks both passwords
and the private-key alias before Gradle, and does not modify the local key or
Secret Service. A missing absolute path from an old computer is not rewritten
to a same-named file on the new computer; use the stored backup or explicitly
configure the correct path. You can run the synthetic signing checks with
`node scripts/test-android-signing.mjs`.

Release packaging checks the APK's Gradle package/version metadata and its
cryptographic signature before copying it to dist. The expected certificate
SHA-256 is pinned to the published v0.5.0 APK:
`936a1e27876644667e52b10d7e7e41b53ac39865ae09a2c7e25d5614664a0e59`.
A different signer is refused even when Android would accept a fresh install;
this protects upgrade compatibility. The synthetic upgrade fixture supplies an
explicit ephemeral override via `SYNCPEER_EXPECTED_ANDROID_CERT_SHA256`, permitted
only with a test-only build configuration and the x86_64 test target. Release
ARM64 packaging refuses a certificate override. A production signing-identity
migration would require a deliberate, reviewed change and documented effects
on already installed applications.

Run the release build from SyncPeer's own `nix develop` shell, which includes
JDK 17 `keytool`. The build and secret-sync commands check for `keytool`
before accessing signing secrets; a missing tool is reported as a shell setup
error rather than as a keystore password failure.

## Development Run Targets

Run desktop app in dev mode:

```bash
npm run dev
```

Run Android dev workflow:

```bash
npm run android:dev
```

## Android Build Helpers

- `npm run build:android:dev`
- `npm run build:android:prod`
- `npm run build:android:init`
- `npm run android:install:diagnose`
- `npm run icons:generate`
- `npm run icons:ensure:android`

Run the complete Android validation workflow with one command:

```bash
npm run test:android
```

It builds the Android E2E APK and runs the repository's compatibility matrix:
API 26 installation/startup coverage, API 29 compatibility/provider and
lifecycle checks, and API 36 service/transfer coverage. The workflow also
exercises the real-peer Android gates used for encrypted replicas and abrupt
runtime/process recovery where supported. It starts and stops repository-managed
emulators and cleans them up if a phase fails.

Optional WebView capabilities that are absent from an image are reported as
unsupported by the app and tested as such; the combined runner does not depend
on a separate remote development server. No Play Store account or manual update
is needed. Use these lower-level commands when debugging one profile manually:
```bash
npm run android:emulator:compat
npm run test:android:compat
npm run android:emulator:modern
npm run test:android:modern-smoke
```

### Document runtime device smoke test

`node scripts/android-native-folder-smoke.mjs` drives the real document runtime on a booted emulator or
device over the WebView DevTools protocol. It checks the encrypted folder round trip, provider roots,
restart persistence, and the exact content written. Set `SYNCPEER_ANDROID_SAF_FOLDER=1` to also open the
system directory picker, register a persisted SAF tree, and verify a plaintext file round trip. The
native part needs an interactive picker, so it is never enabled implicitly.

Evidence lives on the device only; delete `device-smoke-*` folders or clear app data before treating a
run as a fresh first-install acceptance.

### KeePass2Android SAF acceptance

Run the dedicated real-peer gate with a disposable x86_64 Android 36 emulator,
the Android E2E APK and synthetic editor APK built by the existing Android
workflow, and `keepassxc-cli` on the host PATH:

```bash
npm run test:android:peer:keepass
```

On NixOS, use `nix shell nixpkgs#keepassxc` from the Syncpeer development
shell if the CLI is not installed. The harness downloads the official
KeePass2Android Offline v1.15-r6 x86_64 APK and checks its pinned SHA-256.
Set `SYNCPEER_KEEPASS_APK` to reuse that exact APK and optionally
`SYNCPEER_KEEPASSXC_CLI` to select a CLI executable. The test never accepts
a personal database or physical device. It uses the OS file picker to grant
the real application access and validates host entries with KeePassXC, not
just file sizes or modification timestamps. The synthetic editor independently
hashes published SAF documents. The test requires bidirectional and offline
saves, a new host edit after Android reboot without reselecting the database,
a multi-block database with a deterministic 4 MiB attachment, and explicit
conflict preservation. It does not implement automatic KDBX merge.

The independent core recovery gate runs without Android:

```bash
npm run test:keepass:recovery
```

It checks four controlled interruptions: after truncate, during an incomplete
write, after all writes but before close, and after fsync. It restarts the
encrypted document runtime against the same backing storage and uses KeePassXC
to decrypt the resulting primary and recovered complete database (including
attachment contents). An interrupted uncommitted truncating replacement
preserves the previous nonempty primary and saves its acknowledged bytes
as a separate conflict copy, even without versioning or favorite selection.
A fully written draft without a publication request is still uncertain.
This is a core storage fault simulation. The separate packaged Android gate
uses a synthetic editor with a real open SAF file descriptor and force-stops
the document runtime before the writer can close:

```bash
npm run test:android:peer:keepass-interrupt
```

An editor process dying while the provider survives may cause Android to
deliver a normal descriptor release; SAF does not provide a reliable success
signal that distinguishes this from an intentional close. This fault model
is separate from a document-runtime crash and is not covered by these gates.

## Diagnostics and E2E Test Suites

The repository has two test umbrellas:

```bash
npm run test:headless
npm run test:e2e
```

`test:headless` runs the headless core/protocol checks, local Syncthing
integration, CLI checks, PIM checks, approval checks, discovery checks, the
NixOS firewall helper checks, native Tauri packet/range checks, and Android
document replacement unit tests when the Android SDK/project is available. It also runs
the remote CLI and Syncthing REST checks when the corresponding external
server/API is configured. Optional external checks are reported as skipped,
never silently omitted. Its report is written to
`.tmp/syncpeer-test-reports/headless-report.json`.

`test:e2e` runs the local Tauri workflows and, when a saved or configured
development server ID is available, the remote Tauri UI workflows. The remote
UI workflow includes a test that opens the app's Diagnostics page and runs all
diagnostics through the real UI. Set
`SYNCPEER_RUN_TWO_COMPUTER_E2E=1` to add the two-host LAN/internet harness.
Its report is written to `.tmp/syncpeer-test-reports/e2e-report.json`.

The local diagnostics harness creates isolated Syncthing homes, so it does
not use or modify a running development server. Preserve those temporary
homes for debugging with:

```bash
SYNCPEER_DIAGNOSTICS_KEEP=1 \
  npm run test:headless
```


### Packaged release acceptance

The packaged Linux/Android acceptance harness runs against a built `.deb` and,
when an Android emulator is supplied, the packaged Android APK:

```bash
npm run test:tauri:deb -- path/to/Syncpeer_<version>_amd64.deb
```

The desktop gate covers fresh protected-profile startup, isolated identities,
owned-device pairing with matching confirmation codes, and bidirectional
whole-folder synchronization. Use `--pairing-only`, `--reset-only`, or
`--smoke-only` for isolated Linux gates. Run packaging and Android acceptance
serially: concurrent core builds can replace shared output during a test.

With `SYNCPEER_ANDROID_SERIAL` configured, the same runner also exercises
packaged Android recovery and desktop-to-Android cross-app behavior. The
`--cross-app-only` option runs only the Android recovery/cross-app phase.

### Live public-network acceptance

Public Syncthing discovery and relay infrastructure is deliberately excluded
from default local tests. Run the opt-in acceptance check explicitly:

```bash
SYNCPEER_RUN_EXTERNAL_CHECKS=1 npm run test:public-network
```

This test creates ephemeral identities, disables local discovery candidates,
uses official Syncthing global discovery and the live relay pool, requires a
relay-only session, and verifies bidirectional encrypted convergence. It must
never reuse real user/device identities from logs.


### Generated screenshots

Syncpeer uses the packaged Tauri acceptance flow to generate representative
README/release screenshots:

```bash
npm run screenshots
```

The command rebuilds the repository's LAN-E2E `.deb`, runs the real packaged
desktop pairing/synchronization acceptance flow, and captures three stable
states:

- signed personal-space membership,
- encrypted-folder creation,
- converged bidirectional folder contents.

Generated PNGs live under `.screenshots/`. That directory is gitignored and
must never be committed.

`.github/workflows/screenshots.yml` runs the same command for pushes, pull
requests and manual CI runs, then uploads `screenshot-previews` as a
seven-day GitHub Actions artifact. These preview artifacts are intentionally
temporary.

Tagged releases run the screenshot capture again and publish the PNGs as GitHub
Release assets. Release assets are the durable copy: they remain available
until the corresponding GitHub Release is deleted. The README embeds those
release assets rather than repository files or temporary Actions artifacts.
The two suites are the supported test entry points. The long-running server
and client commands below are operational harness controls, not additional
test suites.

Every supported suite starts with the sensitive-identifier scan. The
standalone server/client harness commands invoke the same scan before they
start as well. Run it directly when reviewing a change:

```bash
npm run security:scan
node scripts/scan-sensitive-identifiers.mjs --verbose
node scripts/scan-sensitive-identifiers.mjs \
  --all --verbose
```

The default mode checks tracked files and non-ignored untracked files. It
reports redacted locations and fails on credential, token, private-key, or
non-fixture device/folder identifier findings. `--all` also audits ignored
logs and generated text; use `--strict` when warnings such as addresses and
local paths should fail the scan too.

## Local Syncthing Integration Harness

Download pinned Syncthing binary:

```bash
npm run download:syncthing
```

Run all headless diagnostics, including the local automated integration
harness:

```bash
npm run test:headless
```

## Long-Running Development Test Server

For iterative development against a real Syncthing peer, start the persistent
fixture server on one computer:

```bash
npm run test:server
```

The server immediately starts Syncthing, prints its stable device ID and local
Web UI address, and then waits for pending clients. It uses official global
discovery with the standard Syncthing relay fallback, so relay traffic does not
require an inbound firewall rule or the test coordinator. Its identity,
approved clients, fixture folders, and logs persist under
`.tmp/syncpeer-dev-server/` across restarts.

Approved clients live in `.tmp/syncpeer-dev-server/syncthing/config.xml`. To
clear every accepted client while keeping the server device ID, stop the server
and run:

```bash
npm run test:server:reset          # clear peers and exit
npm run test:server -- --reset     # clear peers, then start the server
```

The reset refuses to run while the server is still reachable and preserves
`cert.pem`/`key.pem`. Delete the whole `.tmp/syncpeer-dev-server/` directory to
rotate the server device ID as well.

On the development computer, run:

```bash
npm run test:client
```

Enter the printed server device ID on the first run. The client remembers it
under `.tmp/syncpeer-dev-client/` and prints its own persistent device ID while
attempting a normal Syncthing connection. The server terminal then shows the
pending ID. Compare it with the client output and enter `y` to approve it as a
trusted fixture client. Enter `u` only for a receive-encrypted test identity.
Unknown devices are never accepted automatically.

After approval, the client reconnects, browses the fixture, downloads and
verifies `hello.txt`, and uploads a test file. The server remains running for
later client builds until Ctrl-C. The Syncthing Web UI is optional and remains
bound to localhost.

To run the Tauri workflows against the same long-running server, keep the
server running and use one command on the client computer:

```bash
export SYNCPEER_DEV_SERVER_DEVICE_ID=...
export SYNCPEER_DEV_CLIENT_CONFIG_HOME=.tmp/syncpeer-e2e-new
npm run test:e2e
```

The local Tauri workflow is self-contained. The remote Tauri workflow checks
native discovery and relay commands, connection controls, reconnects, folder
browsing, cache downloads, a large download, an upload workflow, and the
complete in-app diagnostics catalog.

The self-contained workflow skips the LAN-discovery case because its fixture
server and client share one network namespace and therefore cannot both bind
Syncthing's fixed UDP discovery port. The two-host E2E workflow runs that case.

The approved client identity must be selected with
`SYNCPEER_DEV_CLIENT_CONFIG_HOME` when it is not the default CLI identity. The
remote CLI diagnostics, when enabled, write their detailed report to
`.tmp/syncpeer-dev-client/diagnostics/`. The long-running server remains a
separate process and is never started or stopped by either umbrella.

The shared diagnostics runner follows Taskyon's registry, metadata, progress,
timeout, structured-result, and abort conventions so the same diagnostics can
later be reused by a Taskyon Syncthing storage backend.

## Two-Computer LAN Harness

This harness runs a real Tauri Syncpeer client against an isolated Syncthing
fixture on another computer. Enter the flake development shell on both
computers first; it provides the GTK/WebKit runtime, `xvfb-run`, `openbox`,
and `xprop`. The local E2E umbrella uses `scripts/lan-test/virtual-desktop.sh`
to run Tauri under Xvfb with a window manager, which native window activation
requires even on a virtual display.

Keep both checkouts on compatible LAN protocol versions. They do not
need to use the same Git commit: the server checkout defines the Syncthing
fixture and test configuration, while the client checkout contains the
Syncpeer implementation under test. For automatic two-host mode, run the
E2E umbrella on both computers:

```bash
SYNCPEER_RUN_TWO_COMPUTER_E2E=1 \
  npm run test:e2e
```

Multicast discovery pairs the two processes and chooses one computer as the
Syncthing fixture server. The other builds the test-only Tauri binary and runs
the WebdriverIO suite. The coordinator and Syncthing fixture stay on the
fixture computer; the client receives fixture metadata and sends phase, action,
and result requests over the LAN. The data connection itself is a normal
Syncthing connection.

Each process keeps announcing and listening for up to 60 seconds when the
other process has not started yet, then settles for 2 seconds after finding a
compatible peer.

Use `SYNCPEER_LAN_PAIR=my-pair` when more than one pair is being tested on
the same network. The local equivalent is included in `npm run test:e2e`.
Set `SYNCPEER_E2E_KEEP=1` when preserving isolated Syncthing homes and logs
under `.tmp/syncpeer-lan/` is needed.

For a deliberate server-first run, use explicit roles. The server prints its
random Syncthing device ID; enter it at the client prompt. The client prints
its test identity and asks you to copy the Tauri app's `This Device` ID back to
the server prompt. The server then adds those IDs to its Syncthing config.
On the same LAN, no address variables are required:

On the server:

```bash
npm run test:lan:server
```

On the client:

```bash
npm run test:lan:client
```

On NixOS, the firewall-enabled variants temporarily open the ports needed by
the test and restore the declarative firewall configuration when the process
exits:

On the server:

```bash
npm run test:lan:server:firewall
```

On the client:

```bash
npm run test:lan:client:firewall
```

The server opens TCP `38378` for the coordinator, UDP `38377` for Syncpeer
role discovery, UDP `21027` for Syncthing LAN discovery, and the dynamically
allocated Syncthing data port. The client opens the two UDP discovery ports.
This uses `nixos-firewall-tool`; it requires suitable `sudo` access. Cleanup
uses its `reset` operation, so do not use this mode while you have other
manually added runtime firewall rules that must be preserved.

On the same LAN, multicast discovery finds the server automatically. For a
remote run, set `SYNCPEER_LAN_HOST` on the server and
`SYNCPEER_LAN_PEER` on the client as address overrides.

The test exercises direct TCP, Syncthing LAN discovery, official global
discovery, and the standard Syncthing relay pool. Global discovery uses
`https://discovery.syncthing.net/v2/`; the server and client device IDs are
generated per run and are never hard-coded.

For an internet/NAT run, the coordinator port (`38378` by default) still needs
to be reachable at `SYNCPEER_LAN_HOST`; Syncthing's device traffic can then
use global discovery, NAT traversal, or the relay pool.

The Tauri suite uses the embedded WebDriver by default. On Linux, if the
installed WebKitGTK runtime reports an unsupported JavaScript result, retry the
client with the external driver:

```bash
SYNCPEER_LAN_DRIVER=external \
  SYNCPEER_RUN_TWO_COMPUTER_E2E=1 \
  npm run test:e2e
```

That fallback installs `tauri-driver` through Cargo when needed and uses the
WebKitWebDriver supplied by the flake.

## CLI Quick Examples

```bash
npx tsx src/cli/main.ts --remote-id <device-id> list
npx tsx src/cli/main.ts --remote-id <device-id> tree <folder-id>
npx tsx src/cli/main.ts --remote-id <device-id> files <folder-id> [dir]
npx tsx src/cli/main.ts --remote-id <device-id> download <folder-id> some/file.txt ./out.txt
```

If `--cert`/`--key` are omitted, syncpeer uses persisted identity at:

- `~/.config/syncpeer/cli-node`
- or `$XDG_CONFIG_HOME/syncpeer/cli-node`
