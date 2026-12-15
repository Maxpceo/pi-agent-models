import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export default async function probe(pi) {
	const entry = new URL("../dist/startup/wire.js", import.meta.url);
	const { registerMenu, wire } = await import(entry.href);
	const home = process.env.HOME;
	registerMenu(pi, async (cwd) => {
		const { request, language } = JSON.parse(
			readFileSync(`${home}/view.json`, "utf8"),
		);
		const view = await wire().menu({ ...request, cwd }, language);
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
