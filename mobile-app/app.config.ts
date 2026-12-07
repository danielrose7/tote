import type { ConfigContext, ExpoConfig } from 'expo/config';

/**
 * app.json plus build-time values for libraries.
 *
 * Expo inlines `process.env.EXPO_PUBLIC_*` only into our own code, not into
 * node_modules. @clerk/expo's Google sign-in reads its client IDs from
 * `Constants.expoConfig.extra` (falling back to process.env, which is empty in
 * a release build), so they must be copied here. expo-constants evaluates this
 * file with `.env` loaded when it embeds the config during the Xcode build.
 */
const GOOGLE_KEYS = [
  'EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID',
  'EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID',
] as const;

export default ({ config }: ConfigContext): ExpoConfig => {
  const missing = GOOGLE_KEYS.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join(', ')}: Google sign-in would fail. Set them in mobile-app/.env (see .env.example).`,
    );
  }
  return {
    ...(config as ExpoConfig),
    extra: {
      ...config.extra,
      ...Object.fromEntries(GOOGLE_KEYS.map((key) => [key, process.env[key]])),
    },
  };
};
