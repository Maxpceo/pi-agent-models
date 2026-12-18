import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export default async function probe(pi) {
	const entry = new URL("../dist/startup/wire.js", import.meta.url);
	const { registerMenu, wire } = await import(entry.href);
	const home = process.env.HOME;
	registerMenu(pi, async (cwd, signal) => {
		const { request, edit, longModel } = JSON.parse(
			readFileSync(`${home}/view.json`, "utf8"),
		);
		const { fixtureFacts, fixtureModels, mockFacts } = await import(
			"./facts.ts"
		);
		const app = longModel
			? wire(
					(actions, target) =>
						mockFacts({
							model:
								actions.model.action === "send"
									? actions.model.value
									: "demo/alpha",
							thinking: "off",
						})(actions, target),
					async () => [longModel],
				)
			: edit
				? wire(fixtureFacts(cwd, process.env), fixtureModels)
				: wire();
		const view = await app.menu({ ...request, cwd }, undefined, signal);
		writeFileSync(
			`${home}/menu-build`,
			JSON.stringify({
				path: fileURLToPath(entry),
				version: view.response.packageVersion,
			}),
		);
		return view;
	});
	pi.registerCommand("sample-state", {
		handler: async (_args, ctx) => {
			writeFileSync(
				`${home}/state`,
				JSON.stringify([
					ctx.model.provider,
					ctx.model.id,
					pi.getThinkingLevel(),
				]),
			);
		},
	});
	pi.on("session_start", () => {
		writeFileSync(`${home}/ready`, "1");
	});
}
