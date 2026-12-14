import { readFileSync, writeFileSync } from "node:fs";
import { registerMenu, wire } from "../dist/startup/wire.js";
export default function probe(pi) {
	const home = process.env.HOME;
	registerMenu(pi, (cwd) => {
		const { request, language } = JSON.parse(
			readFileSync(`${home}/view.json`, "utf8"),
		);
		return wire().menu({ ...request, cwd }, language);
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
