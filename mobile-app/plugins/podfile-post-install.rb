# Tote's own CocoaPods post_install steps. plugins/withToteNative.js wires this
# into the generated ios/Podfile on every `expo prebuild`:
#
#   require_relative '../plugins/podfile-post-install'
#   ...
#   tote_post_install(installer)   # inside post_install, after Expo's hooks
#
# scripts/ios-invariants.mjs fails the Xcode build if either line goes missing.

def tote_post_install(installer)
  installer.pods_project.targets.each do |target|
    target.build_configurations.each do |config|
      # Xcode's build-script sandboxing breaks some CocoaPods script build
      # phases (Hermes replacement, RN codegen) used here.
      config.build_settings['ENABLE_USER_SCRIPT_SANDBOXING'] = 'NO'

      # Xcode 27 rejects deployment targets below iOS 15 as a hard error, and
      # several pods (GoogleSignIn, SDWebImage, AppAuth, Promises, ...) still
      # declare 9.0–13.4. Raise those to 15.0; the app itself targets 17.0, so
      # this changes nothing about where it runs.
      current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
      if current && Gem::Version.new(current) < Gem::Version.new('15.0')
        config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'
      end

      # expo-sqlite vendors its own sqlite3.h (symbols renamed to exsqlite3_*)
      # as a *project* header, so it's on no search path. When Swift builds the
      # ExpoSQLite clang module, the umbrella's `#import "sqlite3.h"` then falls
      # through to the iOS SDK's sqlite3.h, and every exsqlite3_* call fails
      # with "cannot find in scope". Put the pod's own directory ahead of it.
      if target.name == 'ExpoSQLite'
        config.build_settings['HEADER_SEARCH_PATHS'] = '$(inherited) "${PODS_TARGET_SRCROOT}"'
      end
    end
  end

  installer.pods_project.save
end
