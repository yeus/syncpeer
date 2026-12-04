import fs from "node:fs";
import { externalApiSkipReason, externalPeerSkipReason } from "./external-test-gate.ts";
import {
  nodeScript,
  runTestSuite,
  tsxScript,
  type TestSuitePhase,
} from "./test-suite-runner.ts";

const remoteApiUrl = (): string | undefined =>
  process.env.SYNCPEER_SYNCTHING_API_URL?.trim() ||
  process.env.SYNCTHING_API_URL?.trim();

const main = async (): Promise<void> => {
  const requireExternal = process.env.SYNCPEER_REQUIRE_EXTERNAL_CHECKS === "1";
  const localArgs = process.env.SYNCPEER_DIAGNOSTICS_KEEP === "1" ? ["--keep"] : [];
  const apiUrl = remoteApiUrl();
  const quicFlags = process.allowedNodeEnvironmentFlags.has("--experimental-quic")
    ? ["--experimental-quic"] : [];
  const phases: TestSuitePhase[] = [
    {
      name: "Build core diagnostics target",
      command: process.platform === "win32" ? "npm.cmd" : "npm",
      args: ["run", "build:core"],
    },
    {
      name: "CLI help and build",
      command: process.platform === "win32" ? "npm.cmd" : "npm",
      args: ["run", "build:cli"],
    },
    {
      name: "CLI help command",
      command: process.execPath,
      args: ["packages/cli/dist/main.js", "--help"],
    },
    {
      ...nodeScript("scripts/test-cli-build-info.ts"),
      name: "CLI build information diagnostics",
    },
    {
      name: "Node QUIC runtime preflight",
      command: process.execPath,
      args: [...quicFlags, "--experimental-strip-types", "scripts/test-node-quic-runtime.ts"],
    },
    {
      name: "Node QUIC Syncthing integration",
      command: process.execPath,
      args: [...quicFlags, "--experimental-strip-types", "scripts/test-node-quic-integration.ts"],
    },
    {
      ...nodeScript("scripts/test-core-diagnostics.ts"),
      name: "Core protocol, session, and runtime diagnostics",
    },
    {
      name: "Sensitive identifier scanner unit tests",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-sensitive-identifiers.ts"],
    },
    {
      name: "GitHub Actions log download unit tests",
      command: process.execPath,
      args: [
        "--test",
        "scripts/test-build-configuration.mjs",
        "scripts/test-security-dependencies.mjs",
        "scripts/test-download-ci-logs.mjs",
      ],
    },
    {
      name: "Android release signer and artifact packaging regressions",
      command: process.execPath,
      args: ["--test", "scripts/test-android-signing.mjs"],
    },
    {
      name: "Incremental block reuse diagnostics",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-block-reuse.ts"],
    },
    {
      name: "Syncpeer peer TLS interoperability",
      command: process.execPath,
      // Socket-heavy peer test files share timing-sensitive handshakes. Keep files isolated;
      // the tests within each file still exercise concurrent peer connections.
      args: ["--experimental-strip-types", "--test", "--test-concurrency=1", "scripts/test-peer-session-manager.ts", "scripts/test-incoming-peer-service.ts", "scripts/test-android-peer-targets.ts", "scripts/test-syncpeer-peers.ts"],
    },
    {
      name: "Standard Syncthing relay pairing and peer transport",
      command: process.execPath,
      // Local Syncthing relay instances have overlapping process/socket lifetimes.
      // Keep test files isolated; the explicit concurrent-invitation test still stresses parallel peers.
      args: ["--experimental-strip-types", "--test", "--test-concurrency=1", "scripts/test-relay-service.ts", "scripts/test-automatic-relay.ts", "scripts/test-native-discovery.ts", "scripts/test-document-runtime-port.ts", "scripts/test-relay-retry.ts", "scripts/test-relay-sync.ts"],
    },
    {
      name: "Connection performance state and latency budget regressions",
      command: process.execPath,
      args: ["--test", "scripts/test-connection-performance.mjs"],
    },
    {
      // Permanent release regression gate: stale LAN paths, dead global discovery,
      // blocked QUIC, and crowded global advertisements use real TLS/BEP peers.
      ...tsxScript("scripts/test-discovery-budgets.ts"),
      name: "Connection discovery, dial limits, and multipath resilience regressions",
    },
    {
      name: "Durable folder replica indexes",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-replica-index.ts", "scripts/test-sqlite-metadata.ts", "scripts/test-replica-receive-concurrency.ts", "scripts/test-replica-pending-batch.ts", "scripts/test-node-replica-pending-batch.ts"],
    },
    {
      name: "Folder replica pause and status controls",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-replica-control.ts", "scripts/test-folder-registry.ts", "scripts/test-document-filesystem.ts", "scripts/test-document-drafts.ts", "scripts/test-document-cache.ts", "scripts/test-encrypted-scratch.ts", "scripts/test-discovered-folder-registration.ts", "scripts/test-document-runtime.mjs"],
    },
    {
      name: "Shared replica storage ownership",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-replica-storage.ts", "scripts/test-replica-file-source.ts", "scripts/test-replica-writable-file.ts"],
    },
    {
      name: "Large-folder metadata baseline",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-metadata-benchmark.ts"],
    },
    {
      name: "Android speed harness output parser",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-android-speed-parser.ts"],
    },
    {
      name: "Direct-connection sync throughput and network shaping",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-slow-network-proxy.ts", "scripts/test-sync-benchmark.ts"],
    },
    {
      name: "Storage backend migration",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-folder-migration.ts", "scripts/test-folder-conversion.ts"],
    },
    {
      name: "Folder network and power policy",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-folder-policy.ts"],
    },
    {
      name: "Native directory replica backend",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-directory-replica.ts"],
    },
    {
      name: "Encrypted filesystem format",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-encrypted-filesystem.ts", "scripts/test-native-filesystem.ts", "scripts/test-replica-persistence.ts", "scripts/test-encrypted-replica.ts", "scripts/test-credential-vault.ts", "scripts/test-personal-space.ts", "scripts/test-personal-space-sharing.ts", "scripts/test-personal-space-changes.ts", "scripts/test-personal-space-pairing.ts", "scripts/test-personal-space-pairing-transport.ts", "scripts/test-browser-pairing.ts", "scripts/test-personal-space-settings.ts"],
    },
    {
      name: "Whole-folder retention safety",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-folder-retention.ts"],
    },
    {
      name: "Tauri document sink recovery",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-tauri-download-sink.ts"],
    },
    {
      name: "Native cache range unit tests",
      command: "cargo",
      args: ["test", "--lib", "--manifest-path", "packages/tauri-shell/src-tauri/Cargo.toml", "cache_ranges"],
    },
    {
      name: "Native selected-folder storage",
      command: "cargo",
      args: ["test", "--lib", "--manifest-path", "packages/tauri-shell/src-tauri/Cargo.toml"],
    },
    {
      name: "Android document replacement unit tests",
      command: "bash",
      args: ["packages/tauri-shell/src-tauri/gen/android/gradlew", "-p",
        "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android",
        "testDebugUnitTest", "--no-daemon"],
      skipReason: () => (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT)
        && fs.existsSync("packages/tauri-shell/src-tauri/gen/android/gradlew")
        && fs.existsSync("packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/settings.gradle")
        ? undefined : "Android SDK or standalone plugin Gradle project is not configured",
    },
    {
      name: "Folder synchronization diagnostics",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-folder-sync.ts"],
    },
    {
      name: "Connection lifecycle diagnostics",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-connection-management.ts"],
    },
    {
      name: "Android service protocol and transfer framing diagnostics",
      command: process.execPath,
      args: [
        "--import", "tsx/esm", "--test",
        "scripts/test-base64.ts",
        "scripts/test-service-protocol.ts",
        "scripts/test-frp-rpc.ts",
        "scripts/test-service-session-rpc.ts",
        "scripts/test-service-remote-commands.ts",
        "scripts/test-service-download-bridge.ts",
        "scripts/test-service-upload-bridge.ts",
        "scripts/test-service-remote-fs.ts",
        "scripts/test-connected-session-confirmation.ts",
        "scripts/test-background-sync-policy.ts",
        "scripts/test-session-peer-status.ts",
      ],
    },
    {
      name: "Android service-owned transfer jobs and staging",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test",
        "scripts/test-service-transfer-jobs.ts", "scripts/test-service-upload-staging.ts", "scripts/test-service-transfer-scheduler.ts"],
    },
    {
      name: "Application connection status diagnostics",
      command: process.execPath,
      args: [
        "--import", "tsx/esm", "--test",
        "scripts/test-connection-status.ts",
        "scripts/test-browser-compatibility.ts",
      ],
    },
    {
      name: "Transfer notification diagnostics",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-transfer-notifications.ts"],
    },
    {
      ...tsxScript("scripts/test-transfer-runtime.ts"),
      name: "Application transfer runtime diagnostics",
    },
    {
      name: "Android native transfer UI and process recovery",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test",
        "scripts/test-service-transfer-ui.ts", "scripts/test-service-transfer-recovery.ts"],
    },
    {
      name: "Favorite selection policy",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-favorite-selection.ts"],
    },
    {
      name: "Application theme and icon diagnostics",
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        "--test",
        "scripts/test-app-theme.ts",
        "scripts/test-icon-theme.ts",
      ],
    },
    {
      name: "Application connection notice diagnostics",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-connection-notices.ts"],
    },
    {
      name: "Application local storage recovery diagnostics",
      command: process.execPath,
      args: [
        "--experimental-strip-types",
        "--test",
        "scripts/test-app-storage-errors.ts",
        "scripts/test-app-local-reset.ts",
      ],
    },
    {
      name: "Application state merge diagnostics",
      command: process.execPath,
      args: [
        "--import",
        "tsx/esm",
        "--test",
        "scripts/test-app-state.ts",
        "scripts/test-app-connection-settings.ts",
        "scripts/test-direct-peer-connection.ts",
        "scripts/test-app-diagnostics.ts",
        "scripts/test-peer-connectivity-probes.ts",
        "scripts/test-encrypted-ui-state.ts",
        "scripts/test-latest-distinct-task.ts",
        "scripts/test-session-logs.ts",
        "scripts/test-log-file-android.ts",
        "scripts/test-owned-devices-cache.ts",
        "scripts/test-directory-side-effects.ts",
      ],
    },
    {
      name: "Android diagnostic log persistence and refresh coalescing",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test",
        "scripts/test-session-log-persistence.ts", "scripts/test-connection-refresh-coalescing.ts"],
    },
    {
      name: "Application navigation history diagnostics",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test", "scripts/test-app-navigation.ts"],
    },
    {
      name: "Session directory navigation diagnostics",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test", "scripts/test-session-store-navigation.ts",
        "scripts/test-session-index-flow.ts"],
    },
    {
      name: "Favorite synchronization policy diagnostics",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test", "scripts/test-favorite-sync-policies.ts"],
    },
    {
      name: "Favorite synchronization decision diagnostics",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test", "scripts/test-favorite-sync-plan.ts"],
    },
    {
      name: "Service-owned favorite synchronization diagnostics",
      command: process.execPath,
      args: ["--import", "tsx/esm", "--test", "scripts/test-service-favorite-sync.ts",
        "scripts/test-android-sync-telemetry.ts"],
    },
    {
      ...tsxScript("scripts/test-harness-diagnostics.ts"),
      name: "Test harness configuration diagnostics",
    },
    {
      ...nodeScript("scripts/release.mjs", ["--check"]),
      name: "Release metadata diagnostics",
    },
    {
      name: "Syncthing identity rotation diagnostics",
      command: "bash",
      args: ["scripts/test-rotate-syncthing-identity.sh"],
    },
    {
      ...nodeScript("scripts/test-local.ts", localArgs),
      name: "Local Syncthing integration diagnostics",
    },
    {
      ...nodeScript("scripts/test-folder-sync-integration.ts"),
      name: "Folder CLI publication and deletion integration",
    },
    {
      ...nodeScript("scripts/test-local.ts", ["--skip-encrypted", "--download-iterations", "8", ...localArgs]),
      name: "Local Syncthing repeated-download diagnostics",
    },
    {
      ...tsxScript("scripts/test-pim.ts"),
      name: "PIM model diagnostics",
    },
    {
      ...tsxScript("scripts/test-syncthing-pim-stub.ts"),
      name: "Syncthing PIM layout diagnostics",
    },
    {
      ...tsxScript("scripts/test-syncthing-approval.ts"),
      name: "Syncthing approval API diagnostics",
    },
    {
      ...tsxScript("scripts/test-syncthing-approval-integration.ts"),
      name: "Syncthing approval integration diagnostics",
    },
    {
      ...nodeScript("scripts/test-node-local-discovery-selftest.ts"),
      name: "Node local-discovery packet diagnostics",
    },
    {
      ...nodeScript("scripts/test-node-local-discovery.ts", [
        "--once",
        "--timeout-ms",
        "1200",
        "--idle-log-ms",
        "1200",
      ]),
      name: "Node local-discovery scan diagnostics",
    },
    {
      ...tsxScript("scripts/test-lan-discovery.ts"),
      name: "Delayed LAN discovery diagnostics",
    },
    {
      ...tsxScript("scripts/test-lan-firewall.ts"),
      name: "NixOS firewall helper diagnostics",
    },
    {
      ...nodeScript("scripts/test-tauri-local-discovery.ts"),
      name: "Tauri native discovery diagnostics",
    },
    {
      name: "External peer opt-in safety",
      command: process.execPath,
      args: ["--experimental-strip-types", "--test", "scripts/test-external-test-gate.ts"],
    },
    {
      ...nodeScript("scripts/test-dev-cli.ts"),
      name: "Remote CLI diagnostics",
      skipReason: () => externalPeerSkipReason(process.env),
      required: requireExternal,
    },
    {
      ...nodeScript("scripts/test-syncthing-client-diagnostics.ts", [
        "--api-url",
        apiUrl ?? "",
      ]),
      name: "Syncthing REST API diagnostics",
      skipReason: () => externalApiSkipReason(process.env, apiUrl),
      required: requireExternal,
    },
  ];
  const exitCode = await runTestSuite({
    name: "headless",
    reportPath: ".tmp/syncpeer-test-reports/headless-report.json",
    phases,
  });
  process.exitCode = exitCode;
};

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
