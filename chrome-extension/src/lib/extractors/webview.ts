/**
 * Entry point for the iOS app's WebView extractor.
 *
 * `scripts/webview-extractor.mjs` compiles this file (and the extractor it
 * imports) into one self-contained script. The app injects that script into a
 * hidden WebView with `injectJavaScript()`; it posts its result back through
 * `window.ReactNativeWebView.postMessage`.
 *
 * The compiled script ships two ways: bundled in the app as the fallback
 * (`mobile-app/src/lib/extractorBundle.generated.ts`), and signed and hosted at
 * `https://tote.tools/extractor/v1.json`, which the app downloads so extractor
 * fixes reach devices without an App Store release. Extraction still runs on the
 * device: only the script is downloaded.
 *
 * The message format below is protocol 1. Changing it (or anything else the
 * app reads) needs a new protocol number — see WEBVIEW_PROTOCOL.
 */
import { extractMetadata } from "./index";
import { siteAdapterFor } from "./sites";
import type { ExtractedMetadata } from "./types";

type WebViewMessage =
	| { type: "METADATA_RESULT"; data: ExtractedMetadata }
	| { type: "METADATA_ERROR"; error: string };

type WatchState = { watching: boolean };

declare global {
	interface Window {
		ReactNativeWebView: { postMessage: (message: string) => void };
		__toteExtractorWatch?: WatchState;
	}
}

/**
 * Retailer pages (Amazon, Target, …) render price and image client-side after
 * load. Watch for up to WAIT_TIMEOUT_MS and report as soon as both exist.
 */
const WAIT_TIMEOUT_MS = 4000;
/** Throttle for re-extraction while the DOM is mutating. */
const CHECK_INTERVAL_MS = 100;

function post(message: WebViewMessage) {
	window.ReactNativeWebView.postMessage(JSON.stringify(message));
}

function isComplete(result: ExtractedMetadata): boolean {
	// Only retailer adapter pages are worth waiting on; everywhere else the
	// structured data is already in the server-rendered HTML.
	if (!siteAdapterFor(window.location.hostname)) return true;
	return Boolean(result.price && result.imageUrl);
}

function waitForContent(initial: ExtractedMetadata) {
	const state: WatchState = { watching: true };
	window.__toteExtractorWatch = state;
	let latest = initial;
	let pendingCheck: ReturnType<typeof setTimeout> | null = null;

	function stop() {
		state.watching = false;
		observer.disconnect();
		if (pendingCheck) clearTimeout(pendingCheck);
		clearTimeout(timeout);
	}

	function finish() {
		if (!state.watching) return;
		stop();
		post({ type: "METADATA_RESULT", data: latest });
	}

	function check() {
		pendingCheck = null;
		if (!state.watching) return;
		try {
			latest = extractMetadata();
			if (isComplete(latest)) finish();
		} catch (e) {
			stop();
			post({ type: "METADATA_ERROR", error: String(e) });
		}
	}

	const observer = new MutationObserver(() => {
		if (!pendingCheck) pendingCheck = setTimeout(check, CHECK_INTERVAL_MS);
	});
	observer.observe(document.documentElement, {
		childList: true,
		subtree: true,
		characterData: true,
		attributes: true,
		attributeFilter: [
			"src",
			"srcset",
			"content",
			"data-old-hires",
			"data-a-hires",
		],
	});
	const timeout = setTimeout(() => {
		check();
		finish();
	}, WAIT_TIMEOUT_MS);
}

function run() {
	try {
		// onLoadEnd can fire more than once for the same document (some redirects
		// and SPA routing), injecting this script again. Let the first watcher
		// report rather than starting a second one that posts a competing result.
		if (window.__toteExtractorWatch?.watching) return;

		const initial = extractMetadata();
		if (isComplete(initial)) {
			post({ type: "METADATA_RESULT", data: initial });
		} else {
			waitForContent(initial);
		}
	} catch (e) {
		post({ type: "METADATA_ERROR", error: String(e) });
	}
}

run();
