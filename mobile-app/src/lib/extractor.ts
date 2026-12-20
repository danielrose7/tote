/**
 * The WebView extractor script, kept up to date without an App Store release.
 *
 * Extraction always runs on the device: the script is injected into a hidden
 * WebView. What can change remotely is the script itself. It's built from the
 * Chrome extension's extractor (chrome-extension/src/lib/extractors/webview.ts),
 * signed, and hosted at `${API_BASE}/extractor/v${PROTOCOL}.json`.
 *
 * - getStreamingExtractorScript() returns the best verified script we have (the
 *   newest of the copy bundled in the app and the last one downloaded), set up
 *   for protocol 2. Pass it as the WebView's injectedJavaScriptBeforeContentLoaded:
 *   it starts at document start and posts METADATA_PARTIAL updates as title,
 *   image and price appear, then one final METADATA_RESULT or METADATA_ERROR.
 *   Read messages with parseExtractorMessage().
 * - startExtractorUpdates() loads the cached download, then checks for a newer
 *   one on launch and whenever the app returns to the foreground (at most every
 *   REFRESH_INTERVAL_MS). The request carries nothing about the user.
 * - A downloaded script runs only if its Ed25519 signature verifies against the
 *   public key compiled into the app, it targets this app's protocol, and it is
 *   newer than what we already have. Anything else is ignored and the current
 *   script stays in use.
 */

import * as ed from '@noble/ed25519';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import { AppState } from 'react-native';
import { bundledExtractor } from './extractorBundle.generated';
import { EXTRACTOR_PUBLIC_KEY } from './extractorPublicKey';

/**
 * The script ↔ app message contract this build understands. 1.3.x apps speak
 * protocol 1 and fetch v1.json; the same script is published for both.
 */
const PROTOCOL = 2;
const API_BASE = process.env.EXPO_PUBLIC_APP_URL ?? 'https://tote.tools';
const MANIFEST_URL = `${API_BASE}/extractor/v${PROTOCOL}.json`;
const CACHE_KEY = `tote:extractor:v${PROTOCOL}`;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

type ExtractorPayload = {
  protocol: number;
  version: number;
  script: string;
  signature: string;
};

ed.hashes.sha512Async = async (message: Uint8Array) =>
  new Uint8Array(
    await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA512, message),
  );

let current: ExtractorPayload = bundledExtractor;
let lastRefreshAt = 0;
let refreshing: Promise<void> | null = null;
let started = false;

/** The script for `injectedJavaScriptBeforeContentLoaded`, in protocol-2 mode. */
export function getStreamingExtractorScript(): string {
  return `window.__toteExtractorProtocol = ${PROTOCOL};\n${current.script}`;
}

/** The fields of an extraction the app reads. */
export type ExtractedMetadata = {
  url?: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  price?: string;
  currency?: string;
  brand?: string;
};

export type ExtractorMessage =
  /** More fields have appeared; another message follows. */
  | { type: 'METADATA_PARTIAL'; data: ExtractedMetadata }
  /** Final: no more messages for this page load. */
  | { type: 'METADATA_RESULT'; data: ExtractedMetadata }
  | { type: 'METADATA_ERROR'; error: string };

/** Parse a WebView message from the extractor; null for anything else. */
export function parseExtractorMessage(raw: string): ExtractorMessage | null {
  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return null; // Not JSON: some other script on the page posted it.
  }
  const m = msg as { type?: unknown; data?: unknown; error?: unknown } | null;
  if (!m || typeof m !== 'object') return null;
  if (
    (m.type === 'METADATA_PARTIAL' || m.type === 'METADATA_RESULT') &&
    m.data &&
    typeof m.data === 'object'
  ) {
    return { type: m.type, data: m.data as ExtractedMetadata };
  }
  if (m.type === 'METADATA_ERROR') {
    return { type: 'METADATA_ERROR', error: String(m.error) };
  }
  return null;
}

/** Version of the script in use (for diagnostics). */
export function getExtractorVersion(): number {
  return current.version;
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function isPayload(value: unknown): value is ExtractorPayload {
  const v = value as Partial<ExtractorPayload> | null;
  return (
    !!v &&
    typeof v.protocol === 'number' &&
    typeof v.version === 'number' &&
    typeof v.script === 'string' &&
    typeof v.signature === 'string'
  );
}

/** Must match signedMessage() in chrome-extension/scripts/webview-extractor.mjs. */
async function verify(payload: ExtractorPayload): Promise<boolean> {
  const message = new TextEncoder().encode(
    `tote-extractor\n${payload.protocol}\n${payload.version}\n${payload.script}`,
  );
  try {
    return await ed.verifyAsync(
      base64ToBytes(payload.signature),
      message,
      base64ToBytes(EXTRACTOR_PUBLIC_KEY),
    );
  } catch (error) {
    console.warn('[extractor] signature check failed:', error);
    return false;
  }
}

/** Adopt `candidate` if it's valid and newer than the script in use. */
async function adopt(candidate: unknown, source: string): Promise<boolean> {
  if (!isPayload(candidate)) {
    console.warn(`[extractor] ignoring malformed ${source} payload`);
    return false;
  }
  if (candidate.protocol !== PROTOCOL) return false;
  if (candidate.version <= current.version) return false;
  if (!(await verify(candidate))) {
    console.warn(
      `[extractor] ignoring ${source} v${candidate.version}: bad signature`,
    );
    return false;
  }
  current = candidate;
  return true;
}

async function loadCached() {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    if (raw) await adopt(JSON.parse(raw), 'cached');
  } catch (error) {
    console.warn('[extractor] could not read cached script:', error);
  }
}

/**
 * Check for a newer script. Failures (offline, server error, bad signature)
 * leave the current script in place; there is nothing for the user to act on,
 * so they're logged rather than shown.
 */
export function refreshExtractor(force = false): Promise<void> {
  if (refreshing) return refreshing;
  if (!force && Date.now() - lastRefreshAt < REFRESH_INTERVAL_MS) {
    return Promise.resolve();
  }
  refreshing = (async () => {
    try {
      const response = await fetch(MANIFEST_URL, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        console.warn(
          `[extractor] update check failed: HTTP ${response.status}`,
        );
        return;
      }
      lastRefreshAt = Date.now();
      const payload: unknown = await response.json();
      if (await adopt(payload, 'downloaded')) {
        await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(current));
        console.log(`[extractor] updated to v${current.version}`);
      }
    } catch (error) {
      console.warn('[extractor] update check failed:', error);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Call once at app start. */
export function startExtractorUpdates() {
  if (started) return;
  started = true;
  void loadCached().then(() => refreshExtractor(true));
  AppState.addEventListener('change', (next) => {
    if (next === 'active') void refreshExtractor();
  });
}
