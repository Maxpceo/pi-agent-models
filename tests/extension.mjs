import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export default async function probe(pi) {
	const entry = new URL("../dist/startup/wire.js", import.meta.url);
	const { registerMenu, wire } = await import(entry.href);
	const home = process.env.HOME;
	const generation = registerMenu(pi, async (cwd, signal, live) => {
		const { request, edit, models, longModel, holdRead, expectedProject } =
			JSON.parse(readFileSync(`${home}/view.json`, "utf8"));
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
						process.env.LAB_CMUX
							? async () => [
									"demo/alpha",
									"demo/beta",
									"demo/claude",
									"demo/gpt",
								]
							: models
								? async () => models
								: fixtureModels,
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
	// An unanswered split may still have started the task. Never repeat it blindly.
	let pending;
	pi.registerCommand("sample-launch", {
		async handler(mode, ctx) {
			const report = (result) =>
				writeFileSync(
					Number(process.env.LAB_REPORT),
					`${JSON.stringify(result)}\n`,
				);
			const key = "PI_AGENT_MODELS_SESSION_OVERLAY";
			const original = process.env[key];
			if (pending) {
				if (!pending.surface) return report({ blocked: true });
				const env = { ...process.env };
				delete env[key];
				const check = spawnSync(
					env.LAB_CMUX,
					[
						"--id-format",
						"both",
						"list-panes",
						"--workspace",
						env.CMUX_WORKSPACE_ID,
						"--json",
					],
					{ env, encoding: "utf8", timeout: 5000 },
				);
				if (
					check.status !== 0 ||
					JSON.parse(check.stdout).panes.some((p) =>
						p.surface_ids.includes(pending.surface),
					)
				)
					return report({ blocked: true });
				pending = undefined;
			}
			const live = generation();
			const { request, expectedProject } = JSON.parse(
				readFileSync(`${home}/view.json`, "utf8"),
			);
			const input = { ...request, cwd: ctx.cwd, role: "architect" };
			const env = {
				...process.env,
				EXPECTED_PROJECT: expectedProject,
				LAB_NODE: process.execPath,
				MODEL_CLI: fileURLToPath(new URL("./cli.mjs", import.meta.url)),
				MODEL_VERSION: JSON.parse(
					readFileSync(new URL("../package.json", import.meta.url), "utf8"),
				).version,
				LAB_CONTROL: mode === "control" ? "1" : "",
				LAB_LOST: mode === "lost" ? "1" : "",
			};
			delete env[key];
			const { fixtureFacts } = await import("./facts.ts");
			const app = wire(fixtureFacts(ctx.cwd, env), undefined, live);
			const preview = await app.api.preview(input);
			const answer = await app.api.resolveLaunch(input);
			const snapshot = await app.sessionOverlay(input);
			if (snapshot.kind === "denied" || live.signal.aborted)
				return report({ blocked: true });
			if (snapshot.value !== undefined) env[key] = snapshot.value;
			if (env.LAB_CMUX) pending = {};
			const result = spawnSync(
				"/bin/bash",
				[fileURLToPath(new URL("./launch.sh", import.meta.url)), "--connected"],
				{
					env,
					cwd: ctx.cwd,
					encoding: "utf8",
					input: JSON.stringify(input),
					stdio: ["pipe", "pipe", "pipe", "pipe"],
					timeout: 18000,
				},
			);
			const [reply, observation] = result.output[3]
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			const output =
				env.LAB_CMUX && result.stdout.trim()
					? [JSON.parse(result.stdout)]
					: result.stdout
							.trim()
							.split("\n")
							.filter(Boolean)
							.map((line) => JSON.parse(line));
			const surface = env.LAB_CMUX && output[0]?.surface_id;
			if (env.LAB_CMUX && result.status === 0 && surface) pending = { surface };
			if (reply?.kind === "denied" && result.status === 1) pending = undefined;
			const state = output.find(
				(r) => r.command === "get_state" && r.success,
			)?.data;
			report({
				status: result.status,
				preview,
				answer,
				reply,
				observation,
				surface,
				unchanged: original === process.env[key],
				pair: state && [
					`${state.model.provider}/${state.model.id}`,
					state.thinkingLevel,
				],
			});
		},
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
