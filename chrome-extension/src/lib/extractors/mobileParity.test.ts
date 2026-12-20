// Runs the compiled WebView extractor exactly as the iOS app injects it (the
// signed script bundled in mobile-app/src/lib/extractorBundle.generated.ts, which
// webviewArtifact.test.ts checks is current) against the retailer fixtures.
// Without a protocol flag it runs as protocol 1 (apps before 1.4, the worker);
// the streaming tests at the bottom set `__toteExtractorProtocol = 2`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundledExtractor } from "../../../../mobile-app/src/lib/extractorBundle.generated";
import { retailerFixtures } from "./__fixtures__/retailers";

const originalLocation = window.location;

function loadPage(url: string, head: string, body: string) {
	const parsed = new URL(url);
	Object.defineProperty(window, "location", {
		configurable: true,
		writable: true,
		value: {
			href: parsed.href,
			hostname: parsed.hostname,
			pathname: parsed.pathname,
			search: parsed.search,
			origin: parsed.origin,
			protocol: parsed.protocol,
			host: parsed.host,
		},
	});
	document.head.innerHTML = head;
	document.body.innerHTML = body;
	for (const s of Array.from(document.head.querySelectorAll("script"))) {
		const copy = document.createElement("script");
		copy.type = s.type;
		copy.textContent = s.textContent;
		s.replaceWith(copy);
	}
}

type MobileMessage = {
	type: string;
	data?: Record<string, string | undefined>;
	error?: string;
};

function installBridge(): MobileMessage[] {
	const messages: MobileMessage[] = [];
	(window as unknown as { ReactNativeWebView: unknown }).ReactNativeWebView = {
		postMessage: (raw: string) => messages.push(JSON.parse(raw)),
	};
	return messages;
}

// Equivalent of the app's webViewRef.injectJavaScript(getExtractorScript()).
function inject() {
	new Function(bundledExtractor.script)();
}

function runMobileScript(): MobileMessage[] {
	const messages = installBridge();
	inject();
	return messages;
}

afterEach(() => {
	Object.defineProperty(window, "location", {
		configurable: true,
		writable: true,
		value: originalLocation,
	});
	document.head.innerHTML = "";
	document.body.innerHTML = "";
	const w = window as unknown as Record<string, unknown>;
	delete w.__toteExtractorWatch;
	delete w.__toteExtractorStream;
	delete w.__toteExtractorProtocol;
	// Drop the per-test readyState override; the prototype getter returns.
	delete (document as unknown as { readyState?: unknown }).readyState;
	vi.useRealTimers();
});

describe("mobile WebView extractor — retailer parity", () => {
	for (const fixture of retailerFixtures) {
		it(fixture.name, () => {
			loadPage(fixture.url, fixture.head, fixture.body);
			const [message] = runMobileScript();
			expect(message.type).toBe("METADATA_RESULT");
			expect(message.data?.title).toBe(fixture.expected.title);
			expect(message.data?.price).toBe(fixture.expected.price);
			expect(message.data?.imageUrl).toBe(fixture.expected.imageUrl);
		});
	}

	const targetBeforeHydration = () =>
		loadPage(
			"https://www.target.com/p/holiday-throw-wondershop/-/A-1014483528",
			`<meta property="og:image" content="https://target.scene7.com/is/image/Target/GUEST_f06ea356-6235-4a1a-8e64-4b5f21ec486d">`,
			`<h1 data-test="product-title">Holiday Candy Cane Throw - Wondershop™</h1><div id="price-slot"></div><div id="carousel"></div>`,
		);
	const renderPrice = () => {
		const slot = document.getElementById("price-slot");
		if (slot) slot.innerHTML = `<span data-test="product-price">$10.00</span>`;
	};

	it("reports Target's client-rendered price as soon as it appears", async () => {
		vi.useFakeTimers();
		targetBeforeHydration();
		const messages = runMobileScript();
		await vi.advanceTimersByTimeAsync(600);
		expect(messages).toHaveLength(0);

		// Hydration fetches the store price; the observer picks it up within
		// one check interval rather than waiting on a polling tick.
		renderPrice();
		await vi.advanceTimersByTimeAsync(150);
		expect(messages).toHaveLength(1);
		expect(messages[0].data?.price).toBe("10.00");

		// The timeout was cleared: no second, competing result.
		await vi.advanceTimersByTimeAsync(5000);
		expect(messages).toHaveLength(1);
	});

	it("is not starved by a carousel that mutates continuously", async () => {
		vi.useFakeTimers();
		targetBeforeHydration();
		const carousel = document.getElementById("carousel");
		let frame = 0;
		const spin = setInterval(() => {
			if (carousel) carousel.textContent = `slide ${frame++}`;
		}, 20);
		const messages = runMobileScript();
		await vi.advanceTimersByTimeAsync(500);
		renderPrice();
		await vi.advanceTimersByTimeAsync(150);
		clearInterval(spin);
		expect(messages).toHaveLength(1);
		expect(messages[0].data?.price).toBe("10.00");
	});

	it("gives up after 4s and reports what it has", async () => {
		vi.useFakeTimers();
		loadPage(
			"https://www.target.com/p/x/-/A-1",
			`<meta property="og:image" content="https://target.scene7.com/is/image/Target/GUEST_x">`,
			`<h1 data-test="product-title">Out of stock thing</h1>`,
		);
		const messages = runMobileScript();
		await vi.advanceTimersByTimeAsync(3900);
		expect(messages).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(100);
		expect(messages).toHaveLength(1);
		expect(messages[0].data?.title).toBe("Out of stock thing");
		expect(messages[0].data?.price).toBeUndefined();
	});

	it("a repeat onLoadEnd injection doesn't start a second watcher", async () => {
		vi.useFakeTimers();
		targetBeforeHydration();
		const messages = installBridge();
		inject();
		inject(); // onLoadEnd fired again for the same document
		renderPrice();
		await vi.advanceTimersByTimeAsync(5000);
		expect(messages).toHaveLength(1);
		expect(messages[0].data?.price).toBe("10.00");
	});

	it("re-extracts on a later injection once the first has reported", async () => {
		vi.useFakeTimers();
		const fixture = retailerFixtures[0];
		loadPage(fixture.url, fixture.head, fixture.body);
		const messages = installBridge();
		inject();
		inject(); // e.g. SPA navigation inside the same document
		expect(messages).toHaveLength(2);
	});

	it("reports immediately on non-retailer pages (no waiting)", () => {
		loadPage(
			"https://example.com/blog/post",
			`<meta property="og:title" content="A blog post">`,
			"<p>No product here</p>",
		);
		const messages = runMobileScript();
		expect(messages).toHaveLength(1);
		expect(messages[0].data?.title).toBe("A blog post");
	});
});

describe("mobile WebView extractor — protocol 2 streaming", () => {
	let readyState: DocumentReadyState = "loading";

	// The app injects at document start, before the DOM exists: control
	// readyState and fire the lifecycle events by hand.
	function documentStart() {
		readyState = "loading";
		Object.defineProperty(document, "readyState", {
			configurable: true,
			get: () => readyState,
		});
	}
	function domContentLoaded() {
		readyState = "interactive";
		document.dispatchEvent(new Event("DOMContentLoaded"));
	}
	function windowLoad() {
		readyState = "complete";
		window.dispatchEvent(new Event("load"));
	}

	// Equivalent of injectedJavaScriptBeforeContentLoaded in a 1.4+ app.
	function injectStreaming(): MobileMessage[] {
		const messages = installBridge();
		(window as unknown as { __toteExtractorProtocol: number })
			.__toteExtractorProtocol = 2;
		inject();
		return messages;
	}

	const types = (messages: MobileMessage[]) => messages.map((m) => m.type);

	const targetBeforeHydration = () =>
		loadPage(
			"https://www.target.com/p/holiday-throw-wondershop/-/A-1014483528",
			`<meta property="og:image" content="https://target.scene7.com/is/image/Target/GUEST_f06ea356-6235-4a1a-8e64-4b5f21ec486d">`,
			`<h1 data-test="product-title">Holiday Candy Cane Throw - Wondershop™</h1><div data-test="module-product-detail-price-v2"><div data-test="price-cdui"><div data-test="price-cdui-row" id="price-slot"></div></div></div><div id="carousel"></div>`,
		);
	const renderPrice = () => {
		const slot = document.getElementById("price-slot");
		if (slot)
			slot.innerHTML = `<div data-test="text-quill"><span data-test="text-quill-insert-0">$10.00</span></div>`;
	};

	it("streams title and image at DOMContentLoaded, then the final result when the price renders", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		expect(messages).toHaveLength(0);

		targetBeforeHydration();
		domContentLoaded();
		expect(types(messages)).toEqual(["METADATA_PARTIAL"]);
		expect(messages[0].data?.title).toBe(
			"Holiday Candy Cane Throw - Wondershop™",
		);
		expect(messages[0].data?.imageUrl).toContain("GUEST_f06ea356");
		expect(messages[0].data?.price).toBeUndefined();

		// The price arrives before window load (as on target.com): final at once.
		await vi.advanceTimersByTimeAsync(800);
		renderPrice();
		await vi.advanceTimersByTimeAsync(150);
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
		expect(messages[1].data?.price).toBe("10.00");

		windowLoad();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(messages).toHaveLength(2);
	});

	it("sends one result and no partials when everything is there at DOMContentLoaded", () => {
		const fixture = retailerFixtures[0];
		documentStart();
		const messages = injectStreaming();
		loadPage(fixture.url, fixture.head, fixture.body);
		domContentLoaded();
		expect(types(messages)).toEqual(["METADATA_RESULT"]);
		expect(messages[0].data?.price).toBe(fixture.expected.price);
	});

	it("on a retailer, waits 4s after load for the price, then reports what it has", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		targetBeforeHydration();
		domContentLoaded();
		windowLoad();
		await vi.advanceTimersByTimeAsync(3900);
		expect(types(messages)).toEqual(["METADATA_PARTIAL"]);
		await vi.advanceTimersByTimeAsync(100);
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
		expect(messages[1].data?.title).toBe(
			"Holiday Candy Cane Throw - Wondershop™",
		);
		expect(messages[1].data?.price).toBeUndefined();
	});

	it("on other sites, streams at DOMContentLoaded and finishes at window load", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		loadPage(
			"https://example.com/blog/post",
			`<meta property="og:title" content="A blog post">`,
			"<p>No product here</p>",
		);
		domContentLoaded();
		expect(types(messages)).toEqual(["METADATA_PARTIAL"]);
		await vi.advanceTimersByTimeAsync(2000);
		windowLoad();
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
		expect(messages[1].data?.title).toBe("A blog post");
	});

	it("posts a partial only when what the app shows changes", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		targetBeforeHydration();
		domContentLoaded();
		const carousel = document.getElementById("carousel");
		let frame = 0;
		const spin = setInterval(() => {
			if (carousel) carousel.textContent = `slide ${frame++}`;
		}, 20);
		await vi.advanceTimersByTimeAsync(1000);
		clearInterval(spin);
		expect(types(messages)).toEqual(["METADATA_PARTIAL"]);
		renderPrice();
		await vi.advanceTimersByTimeAsync(150);
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
	});

	it("reports what it has after 10s when the page never finishes loading", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		targetBeforeHydration();
		domContentLoaded();
		await vi.advanceTimersByTimeAsync(9900);
		expect(types(messages)).toEqual(["METADATA_PARTIAL"]);
		await vi.advanceTimersByTimeAsync(100);
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
	});

	it("still reports after 10s when DOMContentLoaded never fires", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		loadPage(
			"https://example.com/slow",
			`<meta property="og:title" content="Slow page">`,
			"",
		);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(types(messages)).toEqual(["METADATA_RESULT"]);
		expect(messages[0].data?.title).toBe("Slow page");
	});

	it("a repeat injection into the same document doesn't start a second run", async () => {
		vi.useFakeTimers();
		documentStart();
		const messages = injectStreaming();
		inject();
		targetBeforeHydration();
		domContentLoaded();
		renderPrice();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(types(messages)).toEqual(["METADATA_PARTIAL", "METADATA_RESULT"]);
	});
});
