// Native settings that live *inside* generated files (the pbxproj, the
// Podfile), where ios-overrides/ — which only replaces whole files — can't
// protect them. `expo prebuild` has silently dropped each of these before
// (most expensively AppGroupModule, which broke the share sheet from August
// to November 2026). plugins/withToteNative.js applies them on every prebuild;
// this checks the result, and runs as an Xcode build phase (before compiling) via
// check-ios-overrides.mjs, so a missing one fails the build instead of shipping.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
// The pbxproj parser Expo's config plugins use; resolved through expo so it
// works under pnpm without being a direct dependency.
const xcode = createRequire(
  createRequire(require.resolve('expo/package.json')).resolve(
    '@expo/config-plugins',
  ),
)('xcode');

// Shared with plugins/withToteNative.js, which applies these on prebuild.
const settings = require('../plugins/tote-native.json');
export const TEAM_ID = settings.teamId;
export const SHARE_EXTENSION_DEPLOYMENT_TARGET =
  settings.shareExtensionDeploymentTarget;
export const CHECK_PHASE_NAME = settings.checkPhaseName;
export const TARGETS = settings.targets;
export const SHARED_SOURCES = settings.sharedSources.map((p) =>
  path.basename(p),
);

// The plugin wires plugins/podfile-post-install.rb into the generated Podfile.
export const PODFILE_MARKERS = {
  'require of plugins/podfile-post-install.rb':
    "require_relative '../plugins/podfile-post-install'",
  'tote_post_install(installer) call': 'tote_post_install(installer)',
};

const unquote = (v) =>
  typeof v === 'string' ? v.replace(/^"(.*)"$/, '$1') : v;

function targetInfo(project, name) {
  const objects = project.hash.project.objects;
  const entry = Object.entries(objects.PBXNativeTarget).find(
    ([key, t]) => !key.endsWith('_comment') && unquote(t.name) === name,
  );
  if (!entry) return null;
  const [, target] = entry;
  const phases = target.buildPhases.map((p) => ({
    id: p.value,
    comment: p.comment,
  }));
  const phaseFiles = (isa) => {
    const phase = phases.find((p) => objects[isa]?.[p.id]);
    return phase
      ? objects[isa][phase.id].files.map((f) =>
          f.comment.replace(/ in \w+$/, ''),
        )
      : [];
  };
  const configs = objects.XCConfigurationList[
    target.buildConfigurationList
  ].buildConfigurations.map((c) => ({
    name: c.comment,
    settings: objects.XCBuildConfiguration[c.value].buildSettings,
  }));
  const indexOf = (pred) => phases.findIndex(pred);
  return {
    checkPhaseIndex: indexOf((p) => unquote(p.comment) === CHECK_PHASE_NAME),
    sourcesPhaseIndex: indexOf((p) => objects.PBXSourcesBuildPhase?.[p.id]),
    sources: phaseFiles('PBXSourcesBuildPhase'),
    resources: phaseFiles('PBXResourcesBuildPhase'),
    configs,
  };
}

/** Returns human-readable problems; empty when everything is in place. */
export function checkIosInvariants(appRoot) {
  const iosRoot = path.join(appRoot, 'ios');
  const appJson = JSON.parse(
    fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8'),
  ).expo;
  const problems = [];

  const project = xcode.project(
    path.join(iosRoot, 'Tote.xcodeproj/project.pbxproj'),
  );
  project.parseSync();

  for (const name of TARGETS) {
    const t = targetInfo(project, name);
    if (!t) {
      problems.push(`target ${name} is missing from the Xcode project`);
      continue;
    }
    // CocoaPods always moves its own manifest check to the front, so "first"
    // isn't achievable; what matters is that it runs before compiling.
    if (t.checkPhaseIndex === -1)
      problems.push(`${name}: build phase "${CHECK_PHASE_NAME}" is missing`);
    else if (t.checkPhaseIndex > t.sourcesPhaseIndex)
      problems.push(
        `${name}: "${CHECK_PHASE_NAME}" must run before Compile Sources`,
      );
    for (const file of SHARED_SOURCES)
      if (!t.sources.includes(file))
        problems.push(`${name}: ${file} is not in Compile Sources`);
    for (const { name: config, settings } of t.configs) {
      const where = `${name} (${config})`;
      if (unquote(settings.DEVELOPMENT_TEAM) !== TEAM_ID)
        problems.push(`${where}: DEVELOPMENT_TEAM should be ${TEAM_ID}`);
      if (unquote(settings.MARKETING_VERSION) !== appJson.version)
        problems.push(
          `${where}: MARKETING_VERSION should be ${appJson.version} (app.json version)`,
        );
      if (
        String(unquote(settings.CURRENT_PROJECT_VERSION)) !==
        String(appJson.ios.buildNumber)
      )
        problems.push(
          `${where}: CURRENT_PROJECT_VERSION should be ${appJson.ios.buildNumber} (app.json ios.buildNumber)`,
        );
      if (
        name === 'ToteShareExtension' &&
        unquote(settings.IPHONEOS_DEPLOYMENT_TARGET) !==
          SHARE_EXTENSION_DEPLOYMENT_TARGET
      )
        problems.push(
          `${where}: IPHONEOS_DEPLOYMENT_TARGET should be ${SHARE_EXTENSION_DEPLOYMENT_TARGET} (ClerkExpo needs 17)`,
        );
    }
    if (name === 'Tote' && !t.resources.includes('PrivacyInfo.xcprivacy'))
      problems.push(
        'Tote: PrivacyInfo.xcprivacy is not in Copy Bundle Resources',
      );
  }

  const podfile = fs.readFileSync(path.join(iosRoot, 'Podfile'), 'utf8');
  for (const [hook, marker] of Object.entries(PODFILE_MARKERS))
    if (!podfile.includes(marker))
      problems.push(`Podfile: post_install hook missing (${hook})`);

  if (!fs.existsSync(path.join(appRoot, 'index.share.js')))
    problems.push(
      "index.share.js is missing (expo-share-extension's Release entry file)",
    );

  return problems;
}
