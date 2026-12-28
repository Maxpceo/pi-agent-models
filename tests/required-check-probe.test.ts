import { expect, test } from "vitest";

test("required check probe: count synthetic entries", () => {
	const entries = ["first", "second"];
	expect(entries).toHaveLength(3);
});
