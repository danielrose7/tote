// Tote's native customizations, applied on every `expo prebuild` so they
// can't be silently dropped again (see scripts/ios-invariants.mjs, which
// verifies the result as an Xcode build phase).
//
//   1. Copy ios-overrides/** into ios/ (hand-maintained Info.plists, Swift,
//      entitlements). Same as `pnpm ios:sync-overrides`.
//   2. Xcode project: AppGroupModule in *both* targets' Compile Sources,
//      PrivacyInfo.xcprivacy in the app's resources, the drift-check build
//      phase on both targets, the signing team and app.json's version and
//      build number on both, and the share extension's deployment target
//      (expo-share-extension hardcodes 15.1; ClerkExpo needs 17).
//   3. Podfile: call plugins/podfile-post-install.rb from post_install.
//
// Must be listed FIRST in app.json's plugins: Expo runs mods from the last
// plugin to the first, and this has to run after expo-share-extension has
// created the ToteShareExtension target and written its files.
const fs = require('node:fs');
const path = require('node:path');
const {
  IOSConfig,
  withFinalizedMod,
  withPodfile,
  withXcodeProject,
} = require('expo/config-plugins');
const settings = require('./tote-native.json');

const unquote = (v) =>
  typeof v === 'string' ? v.replace(/^"(.*)"$/, '$1') : v;

// ── 1. ios-overrides ─────────────────────────────────────────────────────────

function copyTree(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(src, dest);
    else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }
}

// A finalized mod runs after every other mod has written its files (dangerous
// mods run *first*, so Info.plist and the share extension's Swift would be
// regenerated over the copies).
const withOverrides = (config) =>
  withFinalizedMod(config, [
    'ios',
    (config) => {
      const root = config.modRequest.projectRoot;
      copyTree(
        path.join(root, 'ios-overrides'),
        config.modRequest.platformProjectRoot,
      );
      return config;
    },
  ]);

// ── 2. Xcode project ─────────────────────────────────────────────────────────

function nativeTarget(project, name) {
  const section = project.pbxNativeTargetSection();
  const uuid = Object.keys(section).find(
    (k) => !k.endsWith('_comment') && unquote(section[k].name) === name,
  );
  if (!uuid)
    throw new Error(
      `withToteNative: target ${name} not found — is withToteNative listed first in app.json plugins?`,
    );
  return { uuid, target: section[uuid] };
}

function buildConfigurations(project, target) {
  const lists = project.pbxXCConfigurationList();
  const configs = project.pbxXCBuildConfigurationSection();
  return lists[target.buildConfigurationList].buildConfigurations.map(
    (c) => configs[c.value].buildSettings,
  );
}

function phaseOfType(project, target, isa) {
  const section = project.hash.project.objects[isa] ?? {};
  const ref = target.buildPhases.find((p) => section[p.value]);
  return ref ? section[ref.value] : null;
}

function fileRefFor(project, filepath) {
  const refs = project.pbxFileReferenceSection();
  return Object.keys(refs).find(
    (k) =>
      !k.endsWith('_comment') &&
      [filepath, path.basename(filepath)].includes(unquote(refs[k].path)),
  );
}

// Expo's helpers write literal `explicitFileType = undefined` and leave
// .xcprivacy as an unknown type; make the reference look like Xcode's own.
function tidyFileRef(project, filepath) {
  const ref = project.pbxFileReferenceSection()[fileRefFor(project, filepath)];
  for (const key of Object.keys(ref))
    if (ref[key] === undefined || ref[key] === 'undefined') delete ref[key];
  if (filepath.endsWith('.xcprivacy')) ref.lastKnownFileType = 'text.xml';
  ref.includeInIndex = 1;
}

/** Adds `filepath` to a target's phase, creating the file reference once. */
function linkFile(project, { filepath, targetUuid, isa, group }) {
  const target = project.pbxNativeTargetSection()[targetUuid];
  const phase = phaseOfType(project, target, isa);
  const basename = path.basename(filepath);
  if (phase.files.some((f) => f.comment === `${basename} in ${group}`)) return;

  let fileRef = fileRefFor(project, filepath);
  if (!fileRef) {
    const add =
      isa === 'PBXSourcesBuildPhase'
        ? IOSConfig.XcodeUtils.addBuildSourceFileToGroup
        : IOSConfig.XcodeUtils.addResourceFileToGroup;
    // Creates the reference *and* links it into `targetUuid` — done.
    add({
      filepath,
      groupName: 'Tote',
      project,
      targetUuid,
      isBuildFile: true,
    });
    tidyFileRef(project, filepath);
    return;
  }
  // The reference exists (linked to the other target); add a build file only.
  const file = { uuid: project.generateUuid(), fileRef, basename, group };
  project.addToPbxBuildFileSection(file);
  phase.files.push({ value: file.uuid, comment: `${basename} in ${group}` });
}

const CHECK_SCRIPT = `# Fail the build when ios/ has drifted from ios-overrides/, or prebuild dropped
# a native setting, so an Xcode build or App Store archive can never ship it.
# Xcode never runs 'pnpm ios', so nothing else guards this.
if [[ -f "$SRCROOT/.xcode.env" ]]; then
  source "$SRCROOT/.xcode.env"
fi
if [[ -f "$SRCROOT/.xcode.env.local" ]]; then
  source "$SRCROOT/.xcode.env.local"
fi
NODE_BINARY=\${NODE_BINARY:-node}

if ! "$NODE_BINARY" "$SRCROOT/../scripts/check-ios-overrides.mjs"; then
  echo "error: ios/ has drifted from ios-overrides/ or is missing native settings. Run 'pnpm ios:sync-overrides' (or 'pnpm ios:prebuild'), then build again." >&2
  exit 1
fi
`;

function ensureCheckPhase(project, { uuid, target }) {
  const name = settings.checkPhaseName;
  const shellSection = project.hash.project.objects.PBXShellScriptBuildPhase;
  const existing = target.buildPhases.find(
    (p) => unquote(shellSection[p.value]?.name) === name,
  );
  if (existing) return;
  const { uuid: phaseUuid } = project.addBuildPhase(
    [],
    'PBXShellScriptBuildPhase',
    name,
    uuid,
    { shellPath: '/bin/sh', shellScript: '', inputPaths: [], outputPaths: [] },
  );
  Object.assign(shellSection[phaseUuid], {
    alwaysOutOfDate: 1,
    shellPath: '/bin/sh',
    shellScript: JSON.stringify(CHECK_SCRIPT),
  });
  // addBuildPhase appends; run the check before anything is compiled.
  const ref = target.buildPhases.pop();
  target.buildPhases.unshift(ref);
}

const withXcodeSettings = (config) =>
  withXcodeProject(config, (config) => {
    const project = config.modResults;
    for (const name of settings.targets) {
      const t = nativeTarget(project, name);
      for (const filepath of settings.sharedSources)
        linkFile(project, {
          filepath,
          targetUuid: t.uuid,
          isa: 'PBXSourcesBuildPhase',
          group: 'Sources',
        });
      ensureCheckPhase(project, t);
      for (const build of buildConfigurations(project, t.target)) {
        build.DEVELOPMENT_TEAM = settings.teamId;
        // Both Info.plists (ios-overrides) read $(MARKETING_VERSION) and
        // $(CURRENT_PROJECT_VERSION); Expo's template leaves the app at 1.0.
        build.MARKETING_VERSION = config.version;
        build.CURRENT_PROJECT_VERSION = config.ios?.buildNumber ?? '1';
        if (name === 'ToteShareExtension')
          build.IPHONEOS_DEPLOYMENT_TARGET =
            settings.shareExtensionDeploymentTarget;
      }
    }
    linkFile(project, {
      filepath: 'Tote/PrivacyInfo.xcprivacy',
      targetUuid: nativeTarget(project, 'Tote').uuid,
      isa: 'PBXResourcesBuildPhase',
      group: 'Resources',
    });
    return config;
  });

// ── 3. Podfile ───────────────────────────────────────────────────────────────

const REQUIRE_LINE = "require_relative '../plugins/podfile-post-install'";
const CALL_LINE = '    tote_post_install(installer)';
const GENERATED_END = '# @generated end post-install-build-settings';

const withPodfileHooks = (config) =>
  withPodfile(config, (config) => {
    let src = config.modResults.contents;
    if (!src.includes(REQUIRE_LINE)) src = `${REQUIRE_LINE}\n${src}`;
    if (!src.includes(CALL_LINE.trim())) {
      if (!src.includes(GENERATED_END))
        throw new Error(
          `withToteNative: "${GENERATED_END}" not found in the Podfile; update the plugin.`,
        );
      src = src.replace(GENERATED_END, `${GENERATED_END}\n${CALL_LINE}`);
    }
    config.modResults.contents = src;
    return config;
  });

module.exports = (config) =>
  withPodfileHooks(withXcodeSettings(withOverrides(config)));
