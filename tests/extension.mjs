import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export default async function probe(pi) {
	const entry = new URL("../dist/startup/wire.js", import.meta.url);
	const { registerMenu, wire } = await import(entry.href);
	const home = process.env.HOME;
	registerMenu(pi, async (cwd, signal, live) => {
		const { request, edit, longModel, holdRead, expectedProject } = JSON.parse(
			readFileSync(`${home}/view.json`, "utf8"),
		);
		// Hold the initial read until Esc so even a fast disk cannot skip its frame.
		if (holdRead)
			return new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), {
					once: true,
				});
			});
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
					live,
				)
			: edit
				? wire(
						fixtureFacts(
							cwd,
							expectedProject
								? { ...process.env, EXPECTED_PROJECT: expectedProject }
								: process.env,
						),
						fixtureModels,
						live,
					)
				: wire(undefined, undefined, live);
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
	pi.on("session_start", (_event, ctx) => {
		// Ignored input need not repaint. Signal a completed event loop turn so a
		// delayed standalone Escape cannot race the next PTY resize.
		ctx.ui.onTerminalInput((data) => {
			if (process.stdout.columns < 38 || process.stdout.rows < 16) {
				setImmediate(() => writeFileSync(`${home}/paused-input`, data));
			}
		});
		writeFileSync(`${home}/ready`, ctx.sessionManager.getSessionId());
	});
}
