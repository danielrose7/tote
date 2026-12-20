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
 * `https://tote.tools/extractor/v<protocol>.json`, which the app downloads so extractor
 * fixes reach devices without an App Store release. Extraction still runs on the
 * device: only the script is downloaded.
 *
 * One script serves two message protocols. The same script is signed into
 * v1.json and v2.json; which protocol it speaks depends on whether the app set
 * `window.__toteExtractorProtocol` before injecting it:
 *
 * - Protocol 1 (no flag; apps before 1.4 and the Cloudflare worker): injected
 *   on load end, posts exactly one METADATA_RESULT or METADATA_ERROR. Apps on
 *   protocol 1 treat the first message as final, so this mode never posts
 *   anything else.
 * - Protocol 2 (`__toteExtractorProtocol = 2`): injected at document start
 *   (injectedJavaScriptBeforeContentLoaded). Posts METADATA_PARTIAL whenever
 *   title, image or price changes, then one final METADATA_RESULT (or
 *   METADATA_ERROR). See runStreaming().
 *
 * Changing either contract needs a new protocol number in
 * scripts/webview-extractor.mjs and mobile-app/src/lib/extractor.ts.
 */
import { extractMetadata } from "./index";
import { siteAdapterFor } from "./sites";
import type { ExtractedMetadata } from "./types";

type WebViewMessage =
	| { type: "METADATA_RESULT"; data: ExtractedMetadata }
	| { type: "METADATA_PARTIAL"; data: ExtractedMetadata }
	| { type: "METADATA_ERROR"; error: string };

type WatchState = { watching: boolean };

declare global {
	interface Window {
		ReactNativeWebView: { postMessage: (message: string) => void };
		__toteExtractorWatch?: WatchState;
		__toteExtractorStream?: WatchState;
		__toteExtractorProtocol?: number;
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

// ── Protocol 2: streaming ────────────────────────────────────────────────

/** Hard cap from injection (document start) to the final result. */
const STREAM_MAX_MS = 10_000;
/** Throttle for re-extraction and partial updates while the DOM mutates. */
const STREAM_CHECK_INTERVAL_MS = 150;

function hasEverything(result: ExtractedMetadata): boolean {
	return Boolean(result.title && result.imageUrl && result.price);
}

// What the app shows while extracting; a partial is posted when this changes.
function fingerprint(result: ExtractedMetadata): string {
	return JSON.stringify([
		result.title,
		result.imageUrl,
		result.price,
		result.currency,
	]);
}

/**
 * Starts at document start and reports as the page fills in:
 *
 * - METADATA_PARTIAL from DOMContentLoaded on, whenever title, image, price or
 *   currency changes (at most every STREAM_CHECK_INTERVAL_MS).
 * - One METADATA_RESULT at the first of: title, image and price all found;
 *   window load on non-retailer pages (as protocol 1 does today); WAIT_TIMEOUT_MS
 *   after load on retailer pages, whose price renders client-side; or
 *   STREAM_MAX_MS after injection, so a page that never finishes loading still
 *   reports what it has.
 */
function runStreaming() {
	// One run per document. WKWebView re-runs document-start scripts on every
	// navigation, which gets a fresh window, so this only guards repeat
	// injections into the same document.
	if (window.__toteExtractorStream) return;
	const state: WatchState = { watching: true };
	window.__toteExtractorStream = state;

	let latest: ExtractedMetadata | null = null;
	let lastPosted = "";
	let observer: MutationObserver | null = null;
	let pendingCheck: ReturnType<typeof setTimeout> | null = null;
	let afterLoadTimeout: ReturnType<typeof setTimeout> | null = null;
	const maxTimeout = setTimeout(() => {
		check();
		finish();
	}, STREAM_MAX_MS);

	function stop() {
		state.watching = false;
		observer?.disconnect();
		if (pendingCheck) clearTimeout(pendingCheck);
		if (afterLoadTimeout) clearTimeout(afterLoadTimeout);
		clearTimeout(maxTimeout);
		document.removeEventListener("DOMContentLoaded", start);
		window.removeEventListener("load", onLoad);
	}

	function fail(e: unknown) {
		if (!state.watching) return;
		stop();
		post({ type: "METADATA_ERROR", error: String(e) });
	}

	function finish() {
		if (!state.watching) return;
		try {
			// Nothing extracted yet (the page never reached DOMContentLoaded
			// before the cap): report whatever the DOM has now.
			const data = latest ?? extractMetadata();
			stop();
			post({ type: "METADATA_RESULT", data });
		} catch (e) {
			fail(e);
		}
	}

	function check() {
		pendingCheck = null;
		if (!state.watching || document.readyState === "loading") return;
		try {
			latest = extractMetadata();
		} catch (e) {
			fail(e);
			return;
		}
		if (hasEverything(latest)) {
			finish();
			return;
		}
		const print = fingerprint(latest);
		if (print !== lastPosted) {
			lastPosted = print;
			post({ type: "METADATA_PARTIAL", data: latest });
		}
	}

	function scheduleCheck() {
		if (!pendingCheck && state.watching)
			pendingCheck = setTimeout(check, STREAM_CHECK_INTERVAL_MS);
	}

	function start() {
		if (!state.watching || observer) return;
		observer = new MutationObserver(scheduleCheck);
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
		check();
	}

	function onLoad() {
		if (!state.watching) return;
		if (!siteAdapterFor(window.location.hostname)) {
			// Final now; skip the partial a check() would post just before it.
			try {
				latest = extractMetadata();
			} catch (e) {
				fail(e);
				return;
			}
			finish();
			return;
		}
		start();
		check();
		if (!state.watching) return;
		afterLoadTimeout = setTimeout(() => {
			check();
			finish();
		}, WAIT_TIMEOUT_MS);
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", start);
	} else {
		start();
	}
	if (document.readyState === "complete") onLoad();
	else window.addEventListener("load", onLoad);
}

// ── Protocol 1 ───────────────────────────────────────────────────────────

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

try {
	if ((window.__toteExtractorProtocol ?? 1) >= 2) runStreaming();
	else run();
} catch (e) {
	post({ type: "METADATA_ERROR", error: String(e) });
}
