// @vitest-environment node
//
// The iOS app runs the compiled, signed copy of webview.ts, not the TypeScript
// source. Fail when the extractor changed but `pnpm extractor:release` wasn't run,
// so a fix can't land in the extension while devices keep the old script.
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs build script, no type declarations
import { check } from "../../../scripts/webview-extractor.mjs";

describe("WebView extractor artifact", () => {
	it("is current and correctly signed (run `pnpm extractor:release` if not)", async () => {
		expect(await check()).toEqual([]);
	}, 30_000);
});
