// Ed25519 public key that signs the hosted WebView extractor
// (https://tote.tools/extractor/v1.json). The app runs a downloaded script only if
// its signature verifies against this key. The private key is kept outside the
// repo; see chrome-extension/scripts/webview-extractor.mjs.
export const EXTRACTOR_PUBLIC_KEY =
  'yNIJ3319qZhNMjMnDfK0q9ETt1n+nFOtyGCKLkceAN0=';
