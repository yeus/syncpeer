import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { profile } from "./android-emulator.mjs";
import { isAndroidProjectInitialized, ensureAndroidProjectInitialized, ensureAndroidBackupPolicy } from "./android-project-init.mjs";
import { webViewSelected } from "./test-android.mjs";
import { androidVersionCode } from "./android-version-code.mjs";

const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("Nix AppImage FHS build includes the compiler and linker", () => {
  const flake = fs.readFileSync("flake.nix", "utf8");
  const fhs = flake.match(/appimageFhs = pkgs\.buildFHSEnv \{[\s\S]*?targetPkgs = pkgs: with pkgs; \[([\s\S]*?)\];/)?.[1];
  assert.match(flake, /appimageFhs = pkgs\.buildFHSEnv \{\s*name = "syncpeer-appimage-fhs";\s*extraOutputsToInstall = \[ "dev" \];/);
  assert.ok(fhs, "AppImage FHS environment must be defined.");
  for (const tool of ["gcc", "binutils", "gnumake", "dbus", "perl", "file"]) {
    assert.ok(fhs.split(/\s+/).includes(tool), `FHS environment missing ${tool}`);
  }
  assert.match(flake, /PKG_CONFIG_PATH="\/usr\/lib\/pkgconfig:\/usr\/lib64\/pkgconfig:\/usr\/share\/pkgconfig/);
  assert.match(flake, /gtkPluginSource = pkgs\.fetchurl \{[\s\S]*?sha256-sPTLxoSgEDqWUfCVW2NerqAJazpmwPWiwqozeWA3UXE=/, "GTK bundler plugin must be revision-pinned.");
  assert.ok(flake.includes("else ID=nixos; fi"), "The GTK plugin must not require a working host /etc/os-release.");
  assert.ok(flake.includes('PATH=\\"$shim_dir:/usr/bin:/bin\\"'), "AppImage tooling must not scan inherited host PATH entries.");
  assert.match(flake, /stale_appdir="\$cargo_target_dir\/release\/bundle\/appimage\/Syncpeer\.AppDir"/, "A cached Cargo target must not retain failed AppImage staging permissions.");
});

test("Nix dev shell uses the Fenix Android toolchain instead of rustup", () => {
  const flake = fs.readFileSync("flake.nix", "utf8");
  assert.match(flake, /fenix = \{\s*url = "github:nix-community\/fenix";\s*inputs\.nixpkgs\.follows = "nixpkgs";\s*\};/);
  assert.match(flake, /rustToolchain = with fenix\.packages\.\$\{system\}; combine \[/);
  for (const target of [
    "aarch64-linux-android",
    "armv7-linux-androideabi",
    "i686-linux-android",
    "x86_64-linux-android",
  ]) {
    assert.ok(
      flake.includes(`targets.${target}.stable.rust-std`),
      `Fenix toolchain is missing the ${target} standard library.`,
    );
  }
  assert.doesNotMatch(flake, /\brustup\b/, "The dev shell must not depend on a mutable rustup toolchain.");
});

test("Android 0.7.0 supports API 26, 29 and 36 only", () => {
  assert.equal(json("packages/tauri-shell/src-tauri/tauri.conf.json").bundle.android.minSdkVersion, 26,
    "Tauri must regenerate an API-26 Android project rather than reverting to its API-24 default.");
  assert.match(profile("minimum").systemImage, /android-26/);
  assert.equal(profile("minimum").systemImage, "system-images;android-26;google_apis;x86_64");
  const flake = fs.readFileSync("flake.nix", "utf8");
  assert.match(flake, /minimumPlatformVersion = "26"/);
  assert.match(flake, /systemImageTypes = \[ "google_apis_playstore" "google_apis" \]/);
  assert.match(flake, /android\.minimumPlatformVersion/);
  assert.match(profile("compat").systemImage, /android-29/);
  assert.match(profile("modern").systemImage, /android-36/);
  assert.throws(() => profile("legacy"), /Unknown Android emulator profile/);
  const runner = fs.readFileSync("scripts/test-android.mjs", "utf8");
  assert.match(runner, /runProfile\("minimum"/);
  assert.doesNotMatch(runner, /runProfile\("legacy"/);
  for (const file of [
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/build.gradle.kts",
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/build.gradle.kts",
  ]) assert.match(fs.readFileSync(file, "utf8"), /minSdk = 26/);
});
test("Android versionCode is strictly ordered across alpha/beta/RC/stable and later patches", () => {
  const versions = [
    "0.7.0-alpha.1", "0.7.0-alpha.2", "0.7.0-beta.1",
    "0.7.0-rc.1", "0.7.0", "0.7.1-alpha.1", "0.7.1",
    "0.8.0-alpha.1", "0.8.0", "1.0.0",
  ];
  const codes = versions.map(androidVersionCode);
  assert.equal(androidVersionCode("0.7.0-alpha.2"), 700_002);
  assert.ok(codes.every((code, index) => index === 0 || code > codes[index - 1]));
  assert.ok(androidVersionCode("0.7.0-alpha.2") > 7_000,
    "Previously published alpha.1 used semver-only Tauri versionCode 7000");
  for (const invalid of ["0.7.0-alpha.30", "0.7.0-rc.0", "0.7.0-nightly.1", "0.100.0"]) {
    assert.throws(() => androidVersionCode(invalid));
  }
  const release = fs.readFileSync("scripts/release.mjs", "utf8");
  const workflow = fs.readFileSync(".github/workflows/release.yml", "utf8");
  assert.match(release, /tauriConfig\.bundle\.android\.versionCode = androidVersionCode\(version\)/);
  assert.match(workflow, /node scripts\/android-version-code\.mjs --check/);
});


test("every app page has Android edge-to-edge status bar clearance", () => {
  const app = fs.readFileSync("packages/app/src/App.svelte", "utf8");
  const root = app.indexOf('<div class="app-viewport" class:android-viewport={appInfo.runtimeSurface === "android-ui"}>');
  const end = app.indexOf("\n  </div>\n{/if}\n", root);
  assert.ok(root > 0 && end > root, "Main and standalone screens must share a single viewport.");
  for (const page of [
    '<div class="app-shell">', "<DiagnosticsPage", "<GeneralSettingsPage",
    "<FolderSettingsPage", "<NewFolderPage", "<VersionsPage", "<AboutPage",
  ]) {
    const offset = app.indexOf(page, root);
    assert.ok(offset > root && offset < end, `${page} must stay inside the shared safe-area viewport.`);
  }
  assert.match(app, /padding-top: max\(32px, env\(safe-area-inset-top\)\)/);
  assert.match(fs.readFileSync("packages/app/src/components/DeviceNameOnboarding.svelte", "utf8"),
    /padding: max\(2rem, env\(safe-area-inset-top\)\)/,
    "First-run onboarding must also clear the Android status bar.");
  assert.match(app, /\.app-shell\s*\{\s*height:\s*100%;/);
  assert.doesNotMatch(app.slice(app.indexOf(".app-shell {"), app.indexOf(".content {")),
    /padding-top:\s*env\(safe-area-inset-top\)/,
    "The main screen must not double-apply the status bar inset.");
});

test("Android minimum WebView build target stays Chrome 69 compatible", () => {
  assert.match(fs.readFileSync("packages/app/vite.config.ts", "utf8"), /target: "chrome69"/);
  const documentRuntime = fs.readFileSync("scripts/build-document-runtime.mjs", "utf8");
  assert.match(documentRuntime, /target: "chrome69"/);
  assert.match(documentRuntime, /window\.globalThis = window/);
  assert.match(fs.readFileSync("packages/app/index.html", "utf8"), /window\.globalThis = window/);
});

test("Android release validation can use isolated emulator names", () => {
  assert.equal(profile("minimum", "syncpeer-release").avdName, "syncpeer-release-api26");
  assert.equal(profile("compat", "syncpeer-release").avdName, "syncpeer-release-api29");
  assert.equal(profile("modern", "syncpeer-release").avdName, "syncpeer-release-api36-play");
  assert.throws(() => profile("minimum", "../other"), /AVD prefix/);
});

test("Android builds use one launcher and bootstrap generated files first", () => {
  const scripts = json("packages/tauri-shell/package.json").scripts;
  for (const name of ["preandroid:dev", "prebuild:android:dev", "prebuild:android:e2e", "prebuild:android:prod"]) {
    assert.equal(scripts[name], "npm run icons:ensure:android");
  }
  assert.equal(scripts["postandroid:init"], undefined);
});

const writeSyntheticAndroidProject = (android) => {
  for (const [name, content] of [
    ["app/src/main/AndroidManifest.xml", "<manifest />"],
    ["app/build.gradle.kts", "plugins {}"],
    ["app/src/main/java/dev/syncpeer/app/MainActivity.kt", "class MainActivity"],
    ["gradlew", "#!/bin/sh"],
  ]) {
    const file = path.join(android, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
};

test("Android init requires MainActivity and Gradle wrapper, not just signing directories", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-init-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const android = path.join(temp, "gen/android");
  const mainActivity = path.join(android, "app/src/main/java/dev/syncpeer/app/MainActivity.kt");
  assert.equal(isAndroidProjectInitialized(android), false);
  fs.mkdirSync(path.join(android, "app"), { recursive: true });
  fs.writeFileSync(path.join(android, "keystore.properties"), "synthetic signing data");
  assert.equal(isAndroidProjectInitialized(android), false);
  writeSyntheticAndroidProject(android);
  assert.equal(isAndroidProjectInitialized(android), true);
  fs.rmSync(mainActivity);
  assert.equal(isAndroidProjectInitialized(android), false);
  fs.writeFileSync(mainActivity, "class MainActivity");
  fs.rmSync(path.join(android, "gradlew"));
  assert.equal(isAndroidProjectInitialized(android), false);
});

test("partial Android init preserves existing files when regenerated", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-recovery-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const android = path.join(temp, "gen/android");
  fs.mkdirSync(path.join(android, "app"), { recursive: true });
  fs.writeFileSync(path.join(android, "custom.txt"), "user content");
  fs.writeFileSync(path.join(android, "keystore.properties"), "existing signing property");
  let calls = 0;
  const archive = ensureAndroidProjectInitialized(android, () => {
    calls += 1;
    assert.equal(fs.existsSync(android), false,
      "Tauri must initialize without an incomplete gen/android directory");
    writeSyntheticAndroidProject(android);
  });
  assert.equal(calls, 1);
  assert.equal(isAndroidProjectInitialized(android), true);
  assert.ok(archive);
  assert.equal(fs.readFileSync(path.join(archive, "custom.txt"), "utf8"), "user content");
  assert.equal(fs.readFileSync(path.join(archive, "keystore.properties"), "utf8"), "existing signing property");
  assert.equal(ensureAndroidProjectInitialized(android, () => { throw Error("Should not reinitialize"); }), null);
});

test("failed Android init restores the incomplete original without discarding new data", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-rollback-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const android = path.join(temp, "gen/android");
  fs.mkdirSync(android, { recursive: true });
  fs.writeFileSync(path.join(android, "custom.txt"), "keep me");
  assert.throws(() => ensureAndroidProjectInitialized(android, () => {
    fs.mkdirSync(android, { recursive: true });
    fs.writeFileSync(path.join(android, "partial-init.txt"), "new work");
    throw Error("Synthetic Tauri initialization failure");
  }), /Synthetic Tauri initialization failure/);
  assert.equal(fs.readFileSync(path.join(android, "custom.txt"), "utf8"), "keep me");
  const [backup] = fs.readdirSync(path.join(temp, "gen"))
    .filter(name => name.startsWith("android-incomplete-"));
  assert.ok(backup, "Failed init files must be preserved outside the restored original");
  assert.equal(fs.readFileSync(path.join(temp, "gen", backup, "failed-init/partial-init.txt"), "utf8"), "new work");
  assert.throws(() => ensureAndroidProjectInitialized(android, () => undefined), /did not generate a complete project/);
  assert.equal(fs.readFileSync(path.join(android, "custom.txt"), "utf8"), "keep me");
});

test("generated Android projects exclude Syncpeer data from backup and transfer", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-backup-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const android = path.join(temp, "gen/android");
  const manifestPath = path.join(android, "app/src/main/AndroidManifest.xml");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="fixture">
        <activity android:name=".MainActivity" />
    </application>
</manifest>
`);

  ensureAndroidBackupPolicy(android);
  const manifest = fs.readFileSync(manifestPath, "utf8");
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:dataExtractionRules="@xml\/syncpeer_backup_rules"/);
  const rules = fs.readFileSync(path.join(android, "app/src/main/res/xml/syncpeer_backup_rules.xml"), "utf8");
  assert.match(rules, /<cloud-backup>/);
  assert.match(rules, /<device-transfer>/);
  assert.match(rules, /<exclude domain="file" path="\." \/>/);

  ensureAndroidBackupPolicy(android);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), manifest, "The backup patch must be idempotent.");
});

test("Android bootstrap refuses to move a non-directory project path", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-android-file-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const android = path.join(temp, "android");
  fs.writeFileSync(android, "user file");
  assert.throws(() => ensureAndroidProjectInitialized(android, () => undefined), /Refusing to replace/);
  assert.equal(fs.readFileSync(android, "utf8"), "user file");
});

test("Android build hooks initialize before manifest patching and temporary signing files", () => {
  const scripts = json("packages/tauri-shell/package.json").scripts;
  for (const name of ["preandroid:dev", "prebuild:android:dev", "prebuild:android:e2e", "prebuild:android:prod"]) {
    assert.equal(scripts[name], "npm run icons:ensure:android");
  }
  const icons = fs.readFileSync("scripts/ensure-tauri-icons.mjs", "utf8");
  assert.match(icons, /ensureAndroidProjectInitialized\(androidRoot, \(\) =>/);
  const signing = fs.readFileSync("scripts/build-android-prod-with-secrets.sh", "utf8");
  const bootstrap = signing.indexOf("npm run icons:ensure:android");
  const signingFiles = signing.indexOf('create_gradle_keystore_properties "$path"');
  assert.ok(bootstrap >= 0 && signingFiles > bootstrap,
    "Generated Android project initialization must precede temporary signing properties.");
});

test("API 29 waits for the provisioned WebView to become current", () => {
  const version = "133.0.6943.137";
  assert.equal(webViewSelected("Current WebView package is null", version), false);
  assert.equal(webViewSelected(
    `Preferred WebView package (name, version): (com.google.android.webview, ${version})`, version), false);
  assert.equal(webViewSelected(
    `Current WebView package (name, version): (com.google.android.webview, ${version})`, version), true);
});

test("application builds compile the core workspace first", () => {
  const scripts = json("package.json").scripts;
  assert.equal(
    scripts["build:app"],
    "npm run build:core && npm run build -w @syncpeer/app",
  );
});

test("Tauri builds use the dependency-aware application build", () => {
  const configs = [
    [
      "packages/tauri-shell/src-tauri/tauri.conf.json",
      "npm --prefix ../.. run build:app",
    ],
    [
      "packages/tauri-shell/src-tauri/tauri.lan-e2e.conf.json",
      "npm --prefix ../.. run build:app -- -- --mode lan-e2e",
    ],
    [
      "packages/tauri-shell/src-tauri/tauri.android-e2e.conf.json",
      "npm --prefix ../.. run build:app -- -- --mode android-e2e",
    ],
  ];

  for (const [file, expected] of configs) {
    assert.equal(json(file).build.beforeBuildCommand, expected);
  }
});

test("mobile screenshot capture uses a browser fixture rather than packaged desktop UI", () => {
  const command = json("package.json").scripts.screenshots;
  assert.match(command, /playwright test --config screenshots\.config\.ts/);
  const config = fs.readFileSync("screenshots.config.ts", "utf8");
  assert.match(config, /width:\s*430,\s*height:\s*860/);
  assert.match(config, /screenshots\.html/);
  const spec = fs.readFileSync("tests/screenshots.spec.ts", "utf8");
  assert.ok(spec.includes("syncpeer-${screen}.png"));
  for (const name of ["devices", "folders", "sync"]) {
    assert.ok(spec.includes(`screen: "${name}"`));
  }
  assert.doesNotMatch(command, /tauri|deb|scrot/);
});

test("packaged pairing spec parses with the TypeScript loader before acceptance", () => {
  const require = createRequire(import.meta.resolve("tsx"));
  const { transformSync } = require("esbuild");
  const spec = fs.readFileSync("scripts/lan-test/packaged-pairing.spec.ts", "utf8");
  assert.doesNotThrow(() => transformSync(spec, {
    loader: "ts",
    sourcefile: "scripts/lan-test/packaged-pairing.spec.ts",
  }));
});
test("packaged pairing targets the joiner's actual password input", () => {
  const settings = fs.readFileSync("packages/app/src/GeneralSettingsPage.svelte", "utf8");
  const spec = fs.readFileSync("scripts/lan-test/packaged-pairing.spec.ts", "utf8");
  assert.match(settings,
    /<PasswordInput label="New local master password"[\s\S]*?testId="pairing-new-master-password"/);
  assert.ok(spec.includes("[data-testid='pairing-new-master-password']"),
    "The packaged pairing test must use the input's stable test ID.");
  assert.doesNotMatch(spec, /label\[contains\(\., 'New local master password'\)\]\/input/,
    "A PasswordInput renders its label and input as siblings, not nested elements.");
});

test("packaged pairing invitation uses the reliable WebKit DOM click", () => {
  const spec = fs.readFileSync("scripts/lan-test/packaged-pairing.spec.ts", "utf8");
  assert.match(spec, /await clickButtonByText\(owner, "Create pairing invitation"\)/);
  assert.doesNotMatch(spec, /await createInvitation\.click\(\)/);
});

test("packaged attachment waits for the folder-settings control, preserving failure diagnostics", () => {
  const spec = fs.readFileSync("scripts/lan-test/packaged-pairing.spec.ts", "utf8");
  const helper = spec.split("async function attachAndFavoriteSharedFolder(")[1]
    ?.split('describe("Two isolated packaged desktop apps"')[0];
  assert.ok(helper, "The packaged shared-folder helper must exist.");
  assert.match(helper, /\$\("\[data-testid='folder-settings-page'\]"\)\s*\.\$\("button=Reattach encrypted local storage"\)/);
  assert.match(helper, /await attach\.waitForExist\(/);
  assert.doesNotMatch(helper, /\/\/li\[\.\/span\[/,
    "FolderSettingsPage has no legacy li/span folder-name row.");
  assert.doesNotMatch(helper, /\[data-testid='tab-devices'\]/,
    "The Devices tab is not mounted while folder settings are displayed.");
});


test("packaged smoke follows device-name onboarding and optional Personal Space setup", () => {
  const smoke = fs.readFileSync("scripts/lan-test/release-smoke.spec.ts", "utf8");
  const profile = fs.readFileSync("scripts/lan-test/profile-setup.ts", "utf8");
  const helpers = fs.readFileSync("scripts/lan-test/ui-helpers.ts", "utf8");
  assert.match(smoke, /completeFirstRunDeviceName\(browser/);
  assert.doesNotMatch(smoke, /personal-space-onboarding/);
  assert.match(profile, /optional-personal-space-setup/);
  assert.match(helpers, /device-name-onboarding/);
});

test("mobile screenshot workflows run Playwright independently of desktop E2E", () => {
  const spec = fs.readFileSync("scripts/lan-test/packaged-pairing.spec.ts", "utf8");
  assert.match(spec, /spawnSync\("scrot", \["-u",/);
  assert.doesNotMatch(spec, /\.saveScreenshot\(/);
  for (const file of [".github/workflows/screenshots.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    assert.match(workflow, /mcr\.microsoft\.com\/playwright:/);
    assert.match(workflow, /npm run screenshots/);
    assert.doesNotMatch(workflow, /\n\s+scrot\s+\\/);
  }
  const readme = fs.readFileSync("README.md", "utf8");
  for (const name of ["devices", "folders", "sync"]) {
    assert.ok(readme.includes(`releases/latest/download/syncpeer-${name}.png`));
  }
});

test("desktop screenshot focus permission is limited to LAN E2E builds", () => {
  const root = "packages/tauri-shell/src-tauri";
  const permission = "core:window:allow-set-focus";
  const e2e = json(`${root}/tauri.lan-e2e.conf.json`);
  assert.ok(e2e.app.security.capabilities
    .flatMap(capability => capability.permissions).includes(permission));
  const production = json(`${root}/tauri.conf.json`);
  for (const capability of production.app.security.capabilities) {
    const permissions = typeof capability === "string"
      ? json(`${root}/capabilities/${capability}.json`).permissions
      : capability.permissions;
    assert.ok(!permissions.some(value =>
      (typeof value === "string" ? value : value.identifier) === permission),
    "Screenshot focus permission must remain outside production capabilities.");
  }
});

test("the virtual desktop uses software rendering, preserves target failures and stops its window manager", context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-virtual-desktop-test-"));
  const pidFile = path.join(root, "wm.pid");
  context.after(() => {
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, "utf8").trim()), "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, "openbox"),
    '#!/bin/sh\nprintf "%s\\n" "$$" > "$SYNCPEER_FAKE_WM_PID"\n' +
    "trap 'exit 0' TERM\nwhile :; do sleep 0.05; done\n", { mode: 0o700 });
  fs.writeFileSync(path.join(root, "xprop"),
    '#!/bin/sh\ntest -s "$SYNCPEER_FAKE_WM_PID" || exit 1\n' +
    'printf "%s\\n" "_NET_SUPPORTING_WM_CHECK(WINDOW): window id # 0x1234"\n',
    { mode: 0o700 });
  const result = spawnSync("bash", ["scripts/lan-test/virtual-desktop.sh",
    "--inside-xvfb", "sh", "-c", [
      'test "$WEBKIT_DISABLE_DMABUF_RENDERER" = 1 || exit 9',
      'test "$LIBGL_ALWAYS_SOFTWARE" = 1 || exit 9',
      'test "$GALLIUM_DRIVER" = llvmpipe || exit 9',
      "exit 7",
    ].join("\n")], {
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, SYNCPEER_FAKE_WM_PID: pidFile,
      WEBKIT_DISABLE_DMABUF_RENDERER: "0", LIBGL_ALWAYS_SOFTWARE: "0", GALLIUM_DRIVER: "synthetic-hardware" },
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 7, result.stderr);
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("screenshot CI uses a browser container, while desktop acceptance retains its window manager", () => {
  for (const file of [".github/workflows/screenshots.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    assert.match(workflow, /mcr\.microsoft\.com\/playwright:/);
    assert.doesNotMatch(workflow, /\n\s+openbox\s+\\/);
  }
  const shell = fs.readFileSync("flake.nix", "utf8");
  assert.match(shell, /\n\s+openbox\s*\n/);
  assert.match(shell, /\n\s+xorg\.xprop\s*\n/);
});

test("Android release setup uses tools available on standard runners", () => {
  const script = fs.readFileSync("scripts/build-android-prod-with-secrets.sh", "utf8");
  assert.doesNotMatch(script, /\brg\b/);
});

test("Android CI lets the project install its pinned SDK packages", () => {
  for (const file of [".github/workflows/android-build.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    const setup = workflow.match(/uses: android-actions\/setup-android@v3\n([\s\S]*?)(?=\n\s+- name:)/);
    assert.ok(setup, `${file} must configure the Android SDK action.`);
    assert.match(setup[1], /with:\n\s+packages: ""/,
      `${file} must skip the action's default SDK package install.`);
  }
});

test("Android CI isolates the pinned NDK from runner image upgrades", () => {
  for (const file of [".github/workflows/android-build.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    assert.match(workflow, /sdk_root="\$RUNNER_TEMP\/syncpeer-android-sdk"/,
      `${file} must use an isolated Android SDK root.`);
    assert.match(workflow, /sdkmanager --sdk_root="\$sdk_root"/,
      `${file} must install packages into the isolated SDK root.`);
    assert.match(workflow, /echo "ANDROID_HOME=\$sdk_root"/);
    assert.match(workflow, /echo "ANDROID_SDK_ROOT=\$sdk_root"/);
    assert.match(workflow, /echo "ANDROID_NDK_HOME=\$sdk_root\/ndk\/\$\{ANDROID_NDK_VERSION\}"/);
    assert.match(workflow, /echo "ANDROID_NDK_ROOT=\$sdk_root\/ndk\/\$\{ANDROID_NDK_VERSION\}"/);
    assert.match(workflow, /find "\$ANDROID_SDK_ROOT\/ndk".*wc -l.*-eq 1/,
      `${file} must reject accidental extra NDK versions in the isolated SDK.`);
  }
});
test("Android plugin JVM tests run from their own Gradle project", () => {
  const runner = fs.readFileSync("scripts/test-diagnostics.ts", "utf8");
  assert.match(runner, /"packages\/tauri-shell\/src-tauri\/plugins\/syncpeer-android\/android"/);
  assert.match(runner, /"testDebugUnitTest", "--no-daemon"/);
  assert.doesNotMatch(runner, /":tauri-plugin-syncpeer-android:testDebugUnitTest"/,
    "Generated Gradle module paths may be stale after a sandbox or checkout move.");
  const properties = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/gradle.properties", "utf8");
  assert.match(properties, /^android\.useAndroidX=true$/m);
});


test("release AppImage verifies its unchanged Type2 runtime before publishing", () => {
  const workflow = fs.readFileSync(".github/workflows/release.yml", "utf8");
  const build = workflow.indexOf("- name: Build AppImage");
  const verify = workflow.indexOf("- name: Verify intact AppImage runtime");
  const upload = workflow.indexOf("- name: Upload AppImage");
  assert.ok(build >= 0 && verify > build && upload > verify,
    "An AppImage runtime that cannot execute must block release uploads.");
  assert.match(workflow, /timeout 30s "\$\{images\[0\]\}" --appimage-version/);
});

test("Android CI configures OpenSSL's NDK ranlib alias", (t) => {
  for (const file of [".github/workflows/android-build.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    const verifyIndex = workflow.indexOf("- name: Verify pinned Android NDK");
    const configureIndex = workflow.indexOf("run: bash scripts/prepare-android-ndk-ranlib.sh");
    const buildStep = file.endsWith("release.yml")
      ? "- name: Build signed Android APK"
      : "- name: Build Android release APK";
    const buildIndex = workflow.indexOf(buildStep);
    assert.ok(verifyIndex >= 0 && configureIndex > verifyIndex && buildIndex > configureIndex,
      `${file} must configure the ranlib alias after NDK verification and before the Android build.`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "syncpeer-ndk-ranlib-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const ndkBin = path.join(tempRoot, "toolchains/llvm/prebuilt/linux-x86_64/bin");
  const githubPath = path.join(tempRoot, "github-path");
  fs.mkdirSync(ndkBin, { recursive: true });
  fs.writeFileSync(path.join(ndkBin, "llvm-ranlib"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(githubPath, "");

  const result = spawnSync("bash", ["scripts/prepare-android-ndk-ranlib.sh"], {
    encoding: "utf8",
    env: { ...process.env, ANDROID_NDK_HOME: tempRoot, GITHUB_PATH: githubPath },
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const alias = path.join(ndkBin, "aarch64-linux-android-ranlib");
  assert.equal(fs.realpathSync(alias), path.join(ndkBin, "llvm-ranlib"));
  assert.equal(fs.readFileSync(githubPath, "utf8"), `${ndkBin}\n`);
});


test("Android license acceptance tolerates producer SIGPIPE but preserves SDK failures", () => {
  for (const file of [".github/workflows/android-build.yml", ".github/workflows/release.yml"]) {
    const workflow = fs.readFileSync(file, "utf8");
    const acceptance = workflow.split("\n").find(line => line.includes("yes | sdkmanager"));
    assert.ok(acceptance, `${file} must accept licenses for the isolated SDK.`);
    for (const sdkStatus of [0, 42]) {
      const result = spawnSync("bash", ["-c", `
        set -euo pipefail
        sdk_root=synthetic-sdk
        sdkmanager() { head -n 1 >/dev/null; return ${sdkStatus}; }
        ${acceptance.trim()}
      `], { encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, sdkStatus,
        `${file} must report sdkmanager's status, independently of yes exiting on SIGPIPE.`);
    }
  }
});

test("Android compatibility testing has one explicit API 29 owner", () => {
  const flake = fs.readFileSync("flake.nix", "utf8");
  const scripts = json("package.json").scripts;
  assert.match(flake, /compatibilityPlatformVersion = "29"/);
  assert.equal(
    scripts["android:emulator:compat"],
    "node scripts/android-emulator.mjs start compat",
  );
  assert.equal(
    scripts["test:android:compat"],
    "npm run build:android:e2e && npm run android:install:e2e && node scripts/test-android-e2e.mjs --expect-sdk 29 --reboot",
  );
});

test("the combined Android workflow covers API 26, 29 and 36", () => {
  const scripts = json("package.json").scripts;
  const runner = fs.readFileSync("scripts/test-android.mjs", "utf8");
  assert.equal(scripts["test:android"], "node scripts/test-android.mjs");
  assert.match(runner, /build:android:e2e/);
  assert.match(runner, /compat/);
  assert.match(runner, /modern/);
  assert.match(runner, /minimum/);
  assert.doesNotMatch(runner, /runProfile\("legacy"/);
  assert.match(runner, /test-android-e2e\.mjs/);
  assert.match(runner, /--skip-network/);
  assert.match(runner, /uninstallIfPresent\("dev\.syncpeer\.app"\)/);
  assert.match(runner, /uninstallIfPresent\("dev\.syncpeer\.plugin\.android\.test"\)/);
  assert.match(runner, /dev\.syncpeer\.synthetic\.editor/);
  assert.match(runner, /editorProject, "assembleDebug"/);
});

test("Android session status listener commands are permitted in the Tauri capability", () => {
  const plugin = "packages/tauri-shell/src-tauri/plugins/syncpeer-android";
  const build = fs.readFileSync(plugin + "/build.rs", "utf8");
  const permissions = fs.readFileSync(plugin + "/permissions/default.toml", "utf8");
  const capability = JSON.parse(fs.readFileSync("packages/tauri-shell/src-tauri/capabilities/default.json", "utf8"));
  assert.match(build, /"registerListener"/);
  assert.match(build, /"removeListener"/);
  assert.match(permissions, /allow-registerListener/);
  assert.match(permissions, /allow-removeListener/);
  assert.ok(capability.permissions.includes("syncpeer-android:default"));
});

test("Android service exposes same-UID private session commands without opening a second peer", () => {
  const base = "packages/tauri-shell/src-tauri/plugins/syncpeer-android";
  const provider = fs.readFileSync(base + "/android/src/main/java/dev/syncpeer/plugin/android/SyncpeerDocumentsProvider.kt", "utf8");
  const plugin = fs.readFileSync(base + "/android/src/main/java/dev/syncpeer/plugin/android/SyncpeerAndroidPlugin.kt", "utf8");
  const mobile = fs.readFileSync(base + "/src/mobile.rs", "utf8");
  const app = fs.readFileSync("packages/tauri-shell/src-tauri/src/lib.rs", "utf8");
  assert.match(provider, /method != "syncpeerSessionCommand"/);
  assert.match(provider, /Binder.getCallingUid\(\) == context!!\.applicationInfo\.uid/);
  assert.match(provider, /owner\.sessionCommand\(request\)/);
  assert.match(plugin, /fun sessionCommand\(invoke: Invoke\)/);
  assert.match(mobile, /pub fn session_command\(/);
  assert.match(app, /async fn syncpeer_android_session_command\(/);
  assert.match(app, /\s+syncpeer_android_session_command,/);
});
test("Android visibility demotes the existing service without disconnecting its peer socket", () => {
  const path = "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt";
  const kotlin = fs.readFileSync(path, "utf8");
  const marker = 'if (input.optString("operation") == "uiVisible") {';
  const offset = kotlin.indexOf(marker);
  const uiVisible = offset < 0 ? null : kotlin.slice(offset, kotlin.indexOf("return result", offset));
  assert.ok(uiVisible, "Service must implement a native UI-visible lifecycle command.");
  assert.match(uiVisible, /stopForeground/);
  assert.doesNotMatch(uiVisible, /stopSession\(|disconnect/);
  const schedule = kotlin.slice(kotlin.indexOf("private fun scheduleBackgroundSession"), kotlin.indexOf("if (sessionRequest == request"));
  assert.ok(schedule);
  assert.match(schedule, /ensureForeground\(\)/);
});
test("Android session stop cannot report idle after a transport shutdown timeout", () => {
  const kotlin = fs.readFileSync("packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt", "utf8");
  const start = kotlin.indexOf("private fun stopSession(");
  const end = kotlin.indexOf("private fun ensureForeground()", start);
  const stop = kotlin.slice(start, end);
  assert.match(stop, /finishSessionStop\(generation, result, error\)/);
  assert.match(stop, /if \(error != null\)/);
  assert.match(stop, /result\.completeExceptionally/);
  assert.match(stop, /sessionPhase = "error"/);
  assert.match(stop, /sessionPhase = "idle"/);
});
test("Android metadata-only connections do not depend on an unlocked document vault", () => {
  const runtime = fs.readFileSync("packages/tauri-shell/src/document-runtime.ts", "utf8");
  assert.match(runtime, /private documentFoldersAvailable = async/);
  assert.match(runtime, /const sharedFolders = await this\.documentFoldersAvailable\(\)/);
  assert.match(runtime, /deferDiscoveredFolderRegistration\(this\.documents, eligible/);
  assert.match(runtime, /consentedDiscoveredFolders\(folders, options\.consentedFolderIds\)/);
  assert.doesNotMatch(runtime, /if \(await this\.documentFoldersAvailable\(\)\) \{\s*for \(const folder of folders\)/);
});

test("Android debug runtime reports bounded queue vs execution delays without payloads", () => {
  const service = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt", "utf8");
  assert.match(service, /SystemClock\.elapsedRealtime\(\)/);
  assert.match(service, /document\.runtime\.\$phase operation=\$safeOperation durationMs=\$durationMs/);
  assert.match(service, /ApplicationInfo\.FLAG_DEBUGGABLE/);
  assert.match(service, /diagnosticOperation\?\.takeIf/);
  const harness = fs.readFileSync("scripts/test-android-peer.ts", "utf8");
  assert.match(harness, /SYNCPEER_ANDROID_RUNTIME_PROFILE/);
  assert.match(harness, /document\\\.runtime/);
});

test("Android config refresh does not preemptively close the active peer listener", () => {
  const runtime = fs.readFileSync("packages/tauri-shell/src/document-runtime.ts", "utf8");
  const begin = runtime.indexOf("this.documents.onSessionConfigurationChange(() =>");
  const end = runtime.indexOf("  private createLifecycle()", begin);
  const callback = runtime.slice(begin, end);
  assert.ok(begin > 0 && end > begin);
  assert.match(callback, /this.lifecycle.ensureSession\(this.activeOptions\)/);
  assert.doesNotMatch(callback, /stopIncomingService\(/);
  assert.match(runtime, /this.incomingService.updateSessionHandlers\(sessionHandlers\)/);
});

test("Android pending connect becomes native-connected only after matching authenticated peer status", () => {
  const runtime = fs.readFileSync("packages/tauri-shell/src/document-runtime.ts", "utf8");
  const bridge = fs.readFileSync("packages/core/src/sync/serviceRemoteFs.ts", "utf8");
  const kotlin = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt", "utf8");
  assert.match(runtime, /remoteDeviceId: active && !active\.isClosed\(\) \? active\.remoteDeviceId : null/);
  assert.match(runtime, /core\.session\.connect\.confirmation_pending/);
  assert.match(runtime, /return \{ phase: "reconnecting" \}/);
  assert.match(bridge, /Android service stopped reporting connection progress/);
  assert.match(kotlin, /uiConnectExpectedPeer/);
  assert.match(kotlin, /verifiedPeer == uiConnectExpectedPeer/);
  assert.match(kotlin, /sessionPhase != "stopping"/);
  assert.match(kotlin, /sessionStarted = true/);
});

test("Android UI connect and disconnect update the service-owned session inventory", () => {
  const kotlin = fs.readFileSync("packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt", "utf8");
  const handler = kotlin.slice(kotlin.indexOf("fun sessionCommand(input:"), kotlin.indexOf("internal fun startBackgroundSession("));
  assert.match(handler, /operation == "disconnect"/);
  assert.match(handler, /stopSession\(persist = true\)/);
  assert.match(handler, /val authenticated = peerPhase == "connected"/);
  assert.match(handler, /uiConnectExpectedPeer == verifiedTransferPeerId/);
  assert.match(handler, /if \(phase == "connected" && authenticated\)/);
  assert.doesNotMatch(handler, /sessionStarted = phase == "connected"/);
  const peerStatus = kotlin.slice(kotlin.indexOf('if (request.optString("operation") == "sessionPeerStatus")'),
    kotlin.indexOf('if (request.optString("operation") == "pendingPeer")'));
  assert.match(peerStatus, /if \(phase != "connected" && sessionStarted\)/);
  assert.match(peerStatus, /sessionStarted = false/);
  assert.match(handler, /uiConnectPending/);
  assert.match(handler, /generation == uiConnectGeneration/);
  assert.match(handler, /sessionPhase =/);
});


test("disabling background persistence clears native handoff but preserves foreground peer", () => {
  const base = "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android";
  const service = fs.readFileSync(base + "/DocumentRuntimeService.kt", "utf8");
  const plugin = fs.readFileSync(base + "/SyncpeerAndroidPlugin.kt", "utf8");
  const scope = service.slice(service.indexOf("fun sessionCommand(input:"), service.indexOf("internal fun startBackgroundSession("));
  assert.match(scope, /operation == "disarmBackground"/);
  assert.match(scope, /backgroundSessions\.clear\(\)/);
  assert.doesNotMatch(scope.slice(scope.indexOf('operation == "disarmBackground"'),
    scope.indexOf('operation == "disconnect"')), /stopSession\(/);
  const bridge = plugin.slice(plugin.indexOf("fun sessionCommand(invoke:"), plugin.indexOf("fun releaseLocalCopy(invoke:"));
  assert.match(bridge, /backgroundSessionHandoff\.clear\(\)/);
});
test("Android loss of service binder during stop is not reported as a confirmed shutdown", () => {
  const plugin = fs.readFileSync("packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/SyncpeerAndroidPlugin.kt", "utf8");
  const stop = plugin.slice(plugin.indexOf("fun stopBackgroundSession(invoke:"), plugin.indexOf("fun updateTransferNotification(invoke:"));
  assert.match(stop, /override fun onServiceDisconnected/);
  assert.doesNotMatch(stop, /override fun onServiceDisconnected[^}]*finish\(null\)/s);
  assert.match(stop, /finish\("Background synchronization shutdown was not confirmed/);
});





test("the packaged desktop-to-Android gate requires an explicit disposable emulator", () => {
  const runner = fs.readFileSync("scripts/test-tauri-deb.mjs", "utf8");
  assert.match(runner, /SYNCPEER_ANDROID_SERIAL/);
  assert.match(runner, /SYNCPEER_ANDROID_RESET_EMULATOR/);
  assert.match(runner, /--cross-app-only/);
  assert.match(runner, /ro\.kernel\.qemu/);
  assert.match(runner, /packaged-android-pairing\.spec\.ts/);
  assert.match(runner, /SYNCPEER_LAN_MOCHA_TIMEOUT: "900000"/);
});

test("Android network tests cannot silently select a saved external peer", () => {
  const runner = fs.readFileSync("scripts/test-android-e2e.mjs", "utf8");
  assert.doesNotMatch(runner, /\.tmp\/syncpeer-dev-client\/server-device-id/);
});

test("remote CLI diagnostics require an explicit external peer", () => {
  const runner = fs.readFileSync("scripts/test-dev-cli.ts", "utf8");
  assert.doesNotMatch(runner, /server-device-id/);
  assert.match(runner, /externalPeerSkipReason/);
});

test("one-host Tauri tests skip public discovery probes", () => {
  const spec = fs.readFileSync("scripts/lan-test/spec.ts", "utf8");
  const smoke = spec.split('it("reports public discovery reachability')[1];
  assert.ok(smoke);
  assert.match(smoke, /SYNCPEER_LAN_SELF/);
  assert.match(smoke, /this\.skip\(\)/);
});

test("one-host QUIC uses an explicit direct endpoint", () => {
  const spec = fs.readFileSync("scripts/lan-test/spec.ts", "utf8");
  const quic = spec.split('it("connects to a real Syncthing QUIC listener')[1]
    ?.split('it("connects through official global discovery')[0];
  assert.ok(quic);
  assert.match(quic, /connect\(currentFixture, "direct", \{ quicOnly: true \}\)/);
  assert.doesNotMatch(quic, /connect\(currentFixture, "automatic"\)/);
});

test("large desktop cache checks avoid full-byte WebDriver exports", () => {
  const helper = fs.readFileSync("scripts/lan-test/ui-helpers.ts", "utf8");
  assert.match(helper, /__syncpeerDigestCachedFile/);
  assert.doesNotMatch(helper, /syncpeer_read_binary_file/);
  assert.doesNotMatch(helper, /__syncpeerReadCachedBytes/);
});

test("the synthetic document editor is a separate test-only APK", () => {
  const editorSettings = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/settings.gradle.kts",
    "utf8",
  );
  const manifest = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/src/main/AndroidManifest.xml",
    "utf8",
  );
  const editorBuild = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/build.gradle.kts",
    "utf8",
  );
  const editorProvider = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/src/main/java/dev/syncpeer/synthetic/editor/EditorCommandProvider.kt",
    "utf8",
  );
  const editorTheme = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/editor-test-app/src/main/res/values/styles.xml",
    "utf8",
  );
  assert.match(editorSettings, /rootProject\.name = "syncpeer-document-editor"/);
  assert.match(editorBuild, /applicationId = "dev\.syncpeer\.synthetic\.editor"/);
  assert.doesNotMatch(manifest, /android\.intent\.category\.LAUNCHER/);
  assert.match(manifest, /android:theme="@style\/SyntheticEditorGrantTheme"/);
  assert.match(editorTheme, /Theme\.Translucent\.NoTitleBar/);
  assert.doesNotMatch(manifest, /Theme\.NoDisplay/);
  assert.doesNotMatch(editorProvider, /readNBytes/);
});

test("generated Android project uses API 26 and excludes the synthetic editor and obsolete launcher", (t) => {
  const root = "packages/tauri-shell/src-tauri/gen/android";
  if (!fs.existsSync(root)) {
    t.skip("Android project has not been generated in this checkout");
    return;
  }
  assert.ok(isAndroidProjectInitialized(root), "A generated Android project must be complete.");
  const gradle = fs.readFileSync(path.join(root, "app/build.gradle.kts"), "utf8");
  assert.match(gradle, /minSdk = 26/);
  assert.doesNotMatch(gradle, /syncpeer-document-editor/);
  const manifest = fs.readFileSync(path.join(root, "app/src/main/AndroidManifest.xml"), "utf8");
  assert.doesNotMatch(manifest, /UnsupportedAndroidActivity|syncpeer_modern_activity/);
});

test("the combined Android workflow provisions WebView without Play Store interaction", () => {
  const runner = fs.readFileSync("scripts/test-android.mjs", "utf8");
  assert.match(runner, /captureWebViewFixture/);
  assert.match(runner, /installWebViewFixture/);
  assert.match(runner, /set-webview-implementation/);
  assert.match(runner, /\/product\/app\//);
  assert.match(runner, /TrichromeLibrary/);
  assert.match(runner, /WebViewGoogle/);
});

test("the Android runtime bridge permits concurrent network reads and writes", () => {
  const service = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/DocumentRuntimeService.kt",
    "utf8",
  );
  const transport = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/SessionNetworkTransport.kt",
    "utf8",
  );
  const nativeBridge = fs.readFileSync(
    "packages/tauri-shell/src-tauri/src/android_network.rs",
    "utf8",
  );
  const executor = fs.readFileSync(
    "packages/tauri-shell/src-tauri/plugins/syncpeer-android/android/src/main/java/dev/syncpeer/plugin/android/NetworkRequestExecutor.kt",
    "utf8",
  );
  assert.match(service, /networkWorker = createNetworkRequestExecutor\(\)/);
  assert.match(executor, /ThreadPoolExecutor\([\s\S]*?4, 24, 30L, TimeUnit.SECONDS, SynchronousQueue<Runnable>\(\)/);
  assert.match(executor, /allowCoreThreadTimeOut\(true\)/);
  assert.doesNotMatch(executor, /LinkedBlockingQueue/);
  assert.doesNotMatch(transport, /@Synchronized\s+fun execute/);
  assert.match(nativeBridge, /set_rust_field\([\s\S]*Arc::new\(AndroidNetwork/);
  assert.match(nativeBridge, /Arc::clone\(&network\)/);
});

test("modern Android uses only a focused service smoke test", () => {
  const scripts = json("package.json").scripts;
  assert.equal(
    scripts["android:emulator:modern"],
    "node scripts/android-emulator.mjs start modern",
  );
  assert.equal(
    scripts["test:android:modern-smoke"],
    "npm run build:android:e2e && npm run android:install:e2e && node scripts/test-android-e2e.mjs --modern-smoke",
  );
});

test("Android 10 runs compatibility checks instead of being skipped", () => {
  const script = fs.readFileSync("scripts/test-android-e2e.mjs", "utf8");
  assert.doesNotMatch(script, /Android E2E skipped: Android 14/);
  assert.match(script, /Expected Android API/);
  assert.match(script, /picker\.includes\("com\.android\.documentsui"\)/);
});

test("real-peer Android acceptance cannot skip a failed document runtime probe", () => {
  const runner = fs.readFileSync("scripts/test-android-peer.ts", "utf8");
  assert.doesNotMatch(runner, /JS_FEATURE_MESSAGE_PORTS required by the document runtime/);
  assert.match(runner, /throw new Error\("Android document runtime is unavailable/);
  for (const file of ["scripts/test-android-syncpeer-peers.ts", "scripts/test-tauri-deb.mjs"]) {
    assert.match(fs.readFileSync(file, "utf8"), /"install", "--no-streaming"/);
  }
});

test("Android automatic discovery E2E requires a real outgoing connection and remote index", () => {
  const runner = fs.readFileSync("scripts/test-android-peer.ts", "utf8");
  const phase = fs.readFileSync("scripts/test-android-e2e.mjs", "utf8");
  assert.match(runner, /SYNCPEER_ANDROID_PEER_DISCOVERY_MODE/);
  assert.match(runner, /const outboundOnly = approvalOnly \|\| switchApproval \|\| discoveryMode !== "direct"/);
  assert.match(runner, /discovery\.lookupCount\(\) === 0/);
  // Syncthing reports 56-character IDs with check digits, while the client
  // queries with normalized 52-character IDs. The fake server must compare
  // the same canonical form or silently respond 404 to valid peer lookups.
  assert.match(runner, /normalizeDeviceId\(peer\.remoteId\)/);
  // The test's HTTPS server lives on the parent event loop; a synchronous
  // child process would block every lookup and make discovery always time out.
  assert.match(runner, /const runPhase = async/);
  assert.match(runner, /spawn\(process\.execPath/);
  assert.match(runner, /await runPhase\("--peer-connect-smoke"/);
  assert.match(runner, /SYNCPEER_ANDROID_PEER_POWER_CUT_ONLY/);
  assert.match(runner, /await runPhase\("--peer-power-cut-setup"/);
  assert.match(runner, /"install",\s*"--no-streaming", "-r", apk\], \{ timeout: 360_000 \}/);
  assert.match(runner, /if \(requiresEditor\) install\(editorApk\)/);
  assert.match(runner, /acquirePeerE2ELock/);
  // Preserve real-device assertions while recovering transient emulator UI and
  // WebView debugger failures without making a pass out of an application error.
  assert.match(phase, /recoverEmulatorAnr/);
  assert.match(phase, /"forward", "tcp:0", target/);
  assert.match(phase, /"forward", "--remove", `tcp:\$\{port\}`/);
  assert.match(phase, /--peer-connect-smoke/);
  assert.match(phase, /await openAndroidFolder\(cdp, false, process\.env\.SYNCPEER_ANDROID_PEER_UNLOCK_ONLY === "1"\)/);
  assert.match(phase, /Automatic discovery E2E must not use a fixed host/);
  const scripts = JSON.parse(fs.readFileSync("package.json", "utf8")).scripts;
  assert.match(scripts["test:android:peer:approval"], /SYNCPEER_ANDROID_PEER_APPROVAL_ONLY=1/);
  assert.match(runner, /Unapproved Android pairing request arrived before any restart/);
  assert.match(runner, /Android connected after remote approval without restarting the app/);
  assert.match(scripts["test:android:peer:two-pending"], /SYNCPEER_ANDROID_PEER_SWITCH_APPROVAL=1/);
  assert.match(runner, /Peer B pairing request received while peer A is still unapproved/);
  assert.match(phase, /--peer-switch-approval/);
  assert.match(phase, /both unconfirmed peers remain visible/);
  assert.match(phase, /Android process restarted during the pending-peer switch/);
});
