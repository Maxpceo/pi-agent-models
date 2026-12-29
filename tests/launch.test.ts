import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { createOperations } from "../src/application/index.js";
import {
	findProject,
	readCatalog,
	readRules,
	storage,
} from "../src/infrastructure/index.js";
import type { DiscoveryInput, Input } from "../src/startup/index.js";
import { wire } from "../src/startup/wire.js";
import { fixtureFacts, fixtureModels } from "./facts.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const python = execFileSync(
	"python3",
	["-I", "-S", "-c", "import sys; print(sys.executable)"],
	{ encoding: "utf8", env: { PATH: process.env.PATH } },
).trim();
const gitBin = execFileSync(
	python,
	[
		"-I",
		"-S",
		"-c",
		"import os, shutil; print(os.path.abspath(shutil.which('git')))",
	],
	{ encoding: "utf8", env: { PATH: process.env.PATH } },
).trim();
const pi = resolve("node_modules/@earendil-works/pi-coding-agent");
const manifest = JSON.parse(readFileSync(join(pi, "package.json"), "utf8"));
const bin = realpathSync(join(pi, manifest.bin.pi));
const service = [
	"--mode",
	"rpc",
	"--no-session",
	"--no-tools",
	"--no-extensions",
	"--no-skills",
	"--no-prompt-templates",
	"--no-themes",
	"--approve",
];
const rpc = '{"type":"get_state"}\n';
const lab = (marked = true) => {
	expect(manifest.version).toBe("1.10.0");
	const home = realpathSync(mkdtempSync(join(tmpdir(), "example-")));
	const cwd = join(home, "project"),
		agent = join(home, "profile");
	for (const dir of [cwd, agent]) mkdirSync(dir);
	const tools = join(home, "bin");
	mkdirSync(tools);
	symlinkSync(python, join(tools, "python3"));
	symlinkSync(gitBin, join(tools, "git"));
	const read = (name: string) => readFileSync(join(home, name), "utf8");
	const write = (name: string, value: string) =>
		writeFileSync(join(home, name), value);
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	if (marked) {
		mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
	}
	for (const name of ["checks", "argv", "attempts", "requests", "panels"])
		write(name, "");
	write(
		"profile/models.json",
		JSON.stringify({
			providers: {
				demo: {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: "synthetic",
					models: [
						{ id: "alpha", reasoning: true },
						{ id: "beta", reasoning: true },
						{ id: "beta-plus", reasoning: true },
						{ id: "plain", reasoning: false },
						{
							id: "extended",
							reasoning: true,
							thinkingLevelMap: { max: "max" },
						},
					],
				},
			},
		}),
	);
	const env = {
		PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin`,
		HOME: home,
		TMPDIR: home,
		PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1",
		PI_BIN: bin,
		MODEL_CLI: resolve("tests/cli.mjs"),
		MODEL_VERSION: pkg.version,
		CHILD_TRUST: "confirmed",
		WRONG_FACT: "",
		OFFLINE_MODEL: "",
		FIRST_REQUEST: "",
		EXPECTED_PROJECT: "example",
		EXPECTED_SESSION: "sample",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/offline.mjs"))}`,
	};
	function profile(scoped = false) {
		write(
			"profile/settings.json",
			JSON.stringify({
				lastChangelogVersion: manifest.version,
				defaultProvider: "demo",
				defaultModel: "alpha",
				defaultThinkingLevel: "low",
				...(scoped ? { enabledModels: ["demo/beta:high"] } : {}),
			}),
		);
	}
	profile();
	const settings = () =>
		["settings.json", "models.json"].map((file) =>
			readFileSync(join(env.PI_CODING_AGENT_DIR, file), "utf8"),
		);
	const starts = () =>
		read("argv")
			.split("\n")
			.filter(Boolean)
			.map((s) => JSON.parse(s));
	function run(command: string, args: string[], input: string, workdir = cwd) {
		const result = spawnSync(command, args, {
			cwd: workdir,
			env,
			input,
			encoding: "utf8",
			timeout: 15000,
		});
		expect(result.error).toBeUndefined();
		return result;
	}
	const bash = (input: unknown, workdir = cwd) =>
		run(
			"/bin/bash",
			[resolve("tests/launch.sh"), ...service],
			JSON.stringify(input),
			workdir,
		);
	function connected(
		request: Input | DiscoveryInput,
		overlay: string | undefined,
		extra: string[] = [],
	) {
		const result = spawnSync(
			"/bin/bash",
			[resolve("tests/launch.sh"), "--connected", ...extra],
			{
				cwd: request.cwd,
				env: {
					...env,
					LAB_NODE: process.execPath,
					PI_AGENT_MODELS_SESSION_OVERLAY: overlay,
				},
				input: JSON.stringify(request),
				encoding: "utf8",
				stdio: ["pipe", "pipe", "pipe", "pipe"],
				timeout: 15000,
			},
		);
		expect(result.error).toBeUndefined();
		const [reply, observation] = (result.output[3] ?? "").trim().split("\n");
		return {
			...result,
			reply,
			observation: observation && JSON.parse(observation),
		};
	}
	const preview = (request: Input | DiscoveryInput) =>
		run(
			process.execPath,
			[env.MODEL_CLI, "preview"],
			JSON.stringify(request),
			request.cwd,
		);
	const direct = (args: string[], workdir = cwd) =>
		run(process.execPath, [env.PI_BIN, ...service, ...args], rpc, workdir);
	async function launch(
		api: ReturnType<typeof wire>["api"],
		request: Input | DiscoveryInput,
	) {
		const answer = await api.resolveLaunch(request);
		if (answer.kind === "denied") return { answer, child: null };
		const args = Object.entries(answer.actions).flatMap(([name, a]) =>
			a.action === "send" ? [`--${name}`, a.value] : [],
		);
		const state = direct(args, request.cwd);
		const child =
			state.status === 0 && env.FIRST_REQUEST === "fail"
				? run(
						process.execPath,
						[env.MODEL_CLI, "first-request"],
						state.stdout,
						request.cwd,
					)
				: state;
		return { answer, child };
	}
	const data: Input = { ...sample, cwd, protocolVersion: 1 };
	const editor: { dispose?: () => void } = {};
	function cleanup() {
		editor.dispose?.();
		try {
			expect(read("attempts")).toBe("");
		} finally {
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	}
	return {
		editor,
		run,
		read,
		write,
		cwd,
		home,
		env,
		profile,
		settings,
		starts,
		launch,
		preview,
		bash,
		connected,
		direct,
		data,
		cleanup,
	};
};
function observed(child: ReturnType<ReturnType<typeof lab>["direct"]>) {
	expect(child.status).toBe(0);
	const state = child.stdout
		.trim()
		.split("\n")
		.map((s) => JSON.parse(s))
		.find((r) => r.command === "get_state");
	expect(state.success).toBe(true);
	return [
		`${state.data.model.provider}/${state.data.model.id}`,
		state.data.thinkingLevel,
	];
}
const alpha = "demo/alpha",
	beta = "demo/beta";
const send = (value: string) => ({ action: "send", value }),
	omit = { action: "omit" };
const labels = {
	group: "Project · Group: strong",
	personalGroup: "Personal · Group: strong",
	role: "Project · Role",
	"role-pi": "Project · Role · Pi",
	unset: "Pi · No assignment",
};
const cases = [
	[
		"group and role",
		false,
		{ thinking: "high" },
		alpha,
		"high",
		"group",
		"role",
		["--model", alpha, "--thinking", "high"],
	],
	[
		"personal group before project role",
		false,
		{ model: beta, thinking: "high" },
		alpha,
		"high",
		"personalGroup",
		"role",
		["--model", alpha, "--thinking", "high"],
	],
	[
		"off",
		false,
		{ thinking: "off" },
		alpha,
		"off",
		"group",
		"role",
		["--model", alpha, "--thinking", "off"],
	],
	["no assignments", false, null, alpha, "low", "unset", "unset", []],
	[
		"explicit Pi",
		false,
		{ model: "pi", thinking: "pi" },
		alpha,
		"low",
		"role-pi",
		"role-pi",
		[],
	],
	[
		"Thinking only",
		false,
		{ model: "pi", thinking: "high" },
		alpha,
		"high",
		"role-pi",
		"role",
		["--thinking", "high"],
	],
	[
		"model only",
		false,
		{ model: beta, thinking: "pi" },
		beta,
		"low",
		"role",
		"role-pi",
		["--model", beta],
	],
	[
		"unassigned model",
		false,
		{ thinking: "high" },
		alpha,
		"high",
		"unset",
		"role",
		["--thinking", "high"],
	],
	[
		"unassigned Thinking",
		false,
		{ model: beta },
		beta,
		"low",
		"role",
		"unset",
		["--model", beta],
	],
	["scoped defaults", true, null, beta, "high", "unset", "unset", []],
	[
		"scoped model",
		true,
		{ model: beta },
		beta,
		"low",
		"role",
		"unset",
		["--model", beta],
	],
] as const;
function matchArgs(observed: string[], expected: readonly string[]) {
	expect(observed).toEqual([
		"--mode",
		"rpc",
		"--no-session",
		"--no-tools",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--approve",
		...expected,
	]);
}
test("argv observer rejects extra service flags", () => {
	expect(() => matchArgs([...service, "--extra"], [])).toThrow();
});
test.each(cases)(
	"%s: preview, API, CLI and Pi",
	async (name, scoped, role, model, thinking, source, origin, flags) => {
		const t = lab();
		try {
			t.profile(scoped);
			const before = t.settings();
			const facts = fixtureFacts(t.cwd, t.env);
			let calls = 0;
			const { api, menu } = wire(async (...args) => {
				calls++;
				return facts(...args);
			});
			const strong = {
				model: alpha,
				thinking: name === "off" ? "high" : "low",
			};
			const input = {
				...t.data,
				assignments: role
					? {
							...(name === "personal group before project role"
								? { personal: { groups: { strong: { model: alpha } } } }
								: {}),
							project: {
								groups:
									name.startsWith("unassigned") || scoped ? {} : { strong },
								roles: { architect: role },
							},
						}
					: {},
			};
			const expected = (value: string, source: string) => ({
				value,
				source,
				scope: source === "unset" ? null : "project",
				preset: null,
			});
			const fields = {
				model:
					source === "personalGroup"
						? { ...expected(model, "group"), scope: "personal" }
						: expected(model, source),
				thinking: expected(thinking, origin),
			};
			const common = {
				role: "architect",
				protocolVersion: 1,
				packageVersion: pkg.version,
			};
			const preview = {
				...common,
				kind: "preview",
				current: fields,
				proposed: null,
			};
			const view = await menu(input, "en");
			expect(view.response).toEqual(preview);
			const lines = view
				.component(
					() => {},
					() => {},
				)
				.render(38);
			expect(
				lines.slice(3, 8).map((line) => line.slice(2, -2).trimEnd()),
			).toEqual([
				"› architect",
				`Model: ${model}`,
				`  ${labels[source]}`,
				`Thinking: ${thinking}`,
				`  ${labels[origin]}`,
			]);
			expect(await api.preview(input)).toEqual(preview);
			expect(calls).toBe(2);
			const answer = await api.resolveLaunch(input);
			expect(calls).toBe(3);
			expect(answer).toEqual({
				...common,
				...fields,
				kind: "allowed",
				actions: {
					model: flags.some((x) => x === "--model") ? send(model) : omit,
					thinking: flags.some((x) => x === "--thinking")
						? send(thinking)
						: omit,
				},
			});
			if (answer.kind !== "allowed") throw Error("Missing authorization");
			const args = ["model", "thinking"].flatMap((key) => {
				const action = answer.actions[key as "model" | "thinking"];
				return action.action === "send" ? [`--${key}`, action.value] : [];
			});
			expect(observed(t.direct(args))).toEqual([model, thinking]);
			expect(t.read("checks")).toBe("");
			const child = t.bash(input);
			expect(t.read("checks")).toBe("verify\n");
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
			expect(observed(child)).toEqual([model, thinking]);
			expect(t.starts()).toHaveLength(2);
			for (const argv of t.starts()) matchArgs(argv, flags);
			expect(t.settings()).toEqual(before);
		} finally {
			t.cleanup();
		}
	},
	30000,
);

test("refused attempts neither substitute flags nor start Pi", async () => {
	const t = lab();
	try {
		const api = wire(fixtureFacts(t.cwd, t.env)).api;
		const invalid = (pair: object) => ({
			...t.data,
			assignments: {
				project: { ...sample.assignments.project, roles: { architect: pair } },
			},
		});
		const attempts = [
			{ ...t.data, draft: {} },
			await api.preview(t.data),
			{},
			invalid({ model: "bad" }),
			invalid({ thinking: "bad" }),
			invalid({ model: "demo/missing" }),
			{ ...t.data, session: "unknown" },
		];
		for (const attempt of attempts) {
			const answer = await api.resolveLaunch(attempt as Input);
			expect(answer.kind).toBe("denied");
			expect(answer).not.toHaveProperty("actions");
			const child = t.bash(attempt);
			expect(child.status).toBe(1);
			expect(child.stderr).not.toBe("");
			expect(child.stdout).toBe("");
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
		}
		expect(t.read("checks")).toBe("verify\nverify\n");
		t.env.MODEL_CLI = resolve(pkg.bin["pi-agent-models"]);
		expect(t.bash(t.data).status).toBe(1);
		expect(JSON.parse(t.read("reply")).kind).toBe("denied");
		expect(t.starts()).toEqual([]);
	} finally {
		t.cleanup();
	}
}, 15000);

test("Bash rejects malformed, ambiguous or unsuccessful responses before execution", () => {
	const t = lab();
	try {
		const raw = `{"kind":"allowed","protocolVersion":1,"packageVersion":${JSON.stringify(pkg.version)},"role":"architect","model":{"source":"group","scope":"project","preset":null,"value":"demo/alpha"},"thinking":{"source":"role","scope":"project","preset":null,"value":"high"},"actions":{"model":{"action":"send","value":"demo/alpha"},"thinking":{"action":"send","value":"high"}}}`;
		const unset = raw.replace(
			'"source":"role","scope":"project"',
			'"source":"unset","scope":null',
		);
		const omitted = unset.replace('"send","value":"high"', '"omit"');
		const corrupt = JSON.stringify(t.data).replace("architect", "arch\0itect");
		const refused = t.run(
			"/bin/bash",
			[resolve("tests/launch.sh"), ...service],
			corrupt,
		);
		expect(refused.status).toBe(1);
		expect(JSON.parse(t.read("reply")).kind).toBe("denied");
		expect(t.starts()).toEqual([]);
		const fakes = [
			raw.replace("architect", "code-reviewer"),
			raw.slice(0, -1),
			raw + raw,
			raw.replace(":1,", ":2,"),
			raw.replace(
				JSON.stringify(pkg.version),
				JSON.stringify(`${pkg.version}-wrong`),
			),
			raw.replace("allowed", "denied"),
			raw.replace("{", '{"kind":"denied",'),
			raw.replace('"source"', '"s\\u006furce":"role","source"'),
			raw.replace('"send","value":"demo/alpha"', '"send"'),
			raw.replace(',"thinking":{"action":"send","value":"high"}', ""),
			raw.replace('"high"', "null"),
			raw.replace('"source":"role"', '"source":"unset"'),
			raw.replace('"demo/alpha"', '"demo/beta"'),
			unset,
			unset.replace('"send","value":"high"', '"omit","value":"high"'),
			raw.replaceAll("demo/alpha", "demo//alpha"),
			raw.replaceAll("demo/alpha", "demo/alpha/"),
			omitted.replace('"high"', "null"),
			raw,
		];
		t.env.MODEL_CLI = join(t.home, "broken.mjs");
		for (const output of fakes) {
			t.write(
				"broken.mjs",
				`process.stdout.write(${JSON.stringify(output)}); process.exitCode=${output === raw ? 3 : 0};`,
			);
			const child = t.bash(t.data);
			expect(child.status).toBe(output === raw ? 3 : 1);
			expect(t.read("reply")).toBe(output);
			expect(t.starts()).toEqual([]);
		}
	} finally {
		t.cleanup();
	}
}, 15000);

test.each([
	["regular", "personal presets"],
	["fullscreen", "personal presets"],
	["regular", "project restrictions"],
	["fullscreen", "project restrictions"],
	["regular", "rules recovery"],
	["fullscreen", "rules recovery"],
] as const)(
	"%s Pi %s keyboard and visible frames in RU/EN at five sizes",
	(mode, scenario) => {
		const t = lab();
		try {
			if (scenario === "project restrictions") {
				const { providers } = JSON.parse(t.read("profile/models.json"));
				providers.other = {
					...providers.demo,
					models: [
						{ id: "family/a", reasoning: true, name: "Same name" },
						{ id: "b", reasoning: true, name: "Same name" },
					],
				};
				t.write("profile/models.json", JSON.stringify({ providers }));
			}
			if (scenario === "personal presets") {
				const { providers } = JSON.parse(t.read("profile/models.json"));
				providers.demo.models.push({
					id: "long-model-for-testing",
					reasoning: true,
				});
				t.write("profile/models.json", JSON.stringify({ providers }));
				t.write(
					"profile/settings.json",
					JSON.stringify({
						...JSON.parse(t.read("profile/settings.json")),
						modelThinkingLevels: { "demo/extended": "minimal" },
					}),
				);
			}
			const before = t.settings();
			t.write("request.json", JSON.stringify(t.data));
			const result = spawnSync(
				"python3",
				[
					"-B",
					resolve("tests/terminal.py"),
					mode,
					"83",
					resolve("tests/extension.mjs"),
					resolve("tests/launch.sh"),
					...service,
				],
				{
					cwd: t.cwd,
					env: {
						...t.env,
						...(scenario === "personal presets"
							? { LAB_PRESETS: "1" }
							: scenario === "rules recovery"
								? { LAB_RECOVERY: "1" }
								: { LAB_RESTRICTIONS: "1" }),
						LAB_FRAMES: process.env.LAB_FRAMES,
					},
					encoding: "utf8",
					timeout: 120000,
					maxBuffer: 16000000,
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			expect(t.read("requests")).toBe("");
			expect(t.settings()).toEqual(before);
			expect(JSON.parse(t.read("menu-build")).version).toBe(pkg.version);
			console.log(result.stdout.trim());
		} finally {
			t.cleanup();
		}
	},
	125000,
);

test.each([
	["regular", 38],
	["fullscreen", 83],
] as const)(
	"%s Pi menu at five sizes, %i-column keyboard and live process isolation",
	(mode, width) => {
		const t = lab();
		try {
			const before = t.settings();
			t.write("request.json", JSON.stringify(t.data));
			const result = spawnSync(
				"python3",
				[
					"-B",
					resolve("tests/terminal.py"),
					mode,
					String(width),
					resolve("tests/extension.mjs"),
					resolve("tests/launch.sh"),
					...service,
				],
				{
					cwd: t.cwd,
					env: { ...t.env, LAB_FRAMES: process.env.LAB_FRAMES },
					encoding: "utf8",
					timeout: 150000,
				},
			);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stderr).toBe(0);
			const trace = JSON.parse(t.read("menu-build"));
			expect(trace.version).toBe(pkg.version);
			expect(trace.path).toBe(
				buildPath(".", "dist/startup/wire.js", "wire.js"),
			);
			console.log(result.stdout.trim());
			expect(t.settings()).toEqual(before);
		} finally {
			t.cleanup();
		}
	},
	155000,
);

function buildPath(root: string, entry: string, file: string) {
	const path = realpathSync(resolve(root, entry));
	expect(path).toBe(join(realpathSync(root), "dist/startup", file));
	return path;
}

test("local compiled menu, public API and declared bin agree without child facts", () => {
	const t = lab();
	try {
		const entry = buildPath(".", pkg.exports, "index.js");
		const cli = buildPath(".", pkg.bin["pi-agent-models"], "bin.js");
		buildPath(".", "dist/startup/wire.js", "wire.js");
		const result = t.run(
			process.execPath,
			[resolve("tests/compiled.mjs")],
			JSON.stringify(t.data),
		);
		expect(result.status, result.stderr).toBe(0);
		const compiled = JSON.parse(result.stdout);
		expect(compiled.entry).toBe(entry);
		const common = {
			packageVersion: pkg.version,
			protocolVersion: 1,
			role: "architect",
		};
		const current = {
			model: { value: alpha, scope: "project", source: "group", preset: null },
			thinking: {
				value: "high",
				scope: "project",
				source: "role",
				preset: null,
			},
			reason: "Unverified child pair",
			fix: "Verify the child model and Thinking.",
		};
		expect(compiled.preview).toEqual({
			...common,
			kind: "preview",
			current,
			proposed: null,
		});
		expect(compiled.menu).toEqual(compiled.preview);
		expect(compiled.decision).toEqual({
			...common,
			kind: "denied",
			...current,
		});
		t.env.MODEL_CLI = cli;
		const preview = t.preview(t.data);
		expect(preview.status).toBe(0);
		expect(JSON.parse(preview.stdout)).toEqual(compiled.preview);
		const resolved = t.run(
			process.execPath,
			[cli, "resolve-launch"],
			JSON.stringify(t.data),
		);
		expect(resolved.status).toBe(1);
		expect(JSON.parse(resolved.stdout)).toEqual(compiled.decision);
		const denied = t.bash(t.data);
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain(current.reason);
		expect(denied.stdout).toBe("");
		expect(JSON.parse(t.read("reply"))).toEqual(compiled.decision);
		expect(counts(t)).toEqual({ starts: 0, requests: 0, network: "" });
		console.log(
			`Local build: menu dist/startup/wire.js ${compiled.menu.packageVersion}, API ${pkg.exports} ${compiled.preview.packageVersion}, CLI ${pkg.bin["pi-agent-models"]} ${JSON.parse(preview.stdout).packageVersion}`,
		);
	} finally {
		t.cleanup();
	}
});

async function measure(t: Lab, root: string) {
	const module = buildPath(root, "dist/startup/wire.js", "wire.js");
	const compiled: typeof import("../src/startup/wire.js") = await import(
		pathToFileURL(module).href
	);
	const { menu, api } = compiled.wire(fixtureFacts(t.cwd, t.env));
	const { role, ...list } = t.data;
	const samples = { list: [] as number[], resolve: [] as number[] };
	for (let i = 0; i < 5; i++) {
		const start = performance.now();
		const { component, response } = await menu(list, "en");
		const lines = component(
			() => {},
			() => {},
		).render(38);
		const shown = performance.now();
		const decision = await api.resolveLaunch(t.data);
		const checked = performance.now();
		expect(response).toMatchObject({
			kind: "list",
			groups: [{ name: "strong", roles: [{ role }] }],
		});
		// The CI timing comparison also renders the previous revision's stacked layout.
		if (root !== "." && lines.includes(`› ${role}`)) {
			expect(lines[lines.indexOf(`› ${role}`) + 1]).toBe("Model: demo/alpha");
		} else if (root !== "." && lines.includes(`  › ${role}`)) {
			expect(lines[lines.indexOf(`  › ${role}`) + 1]).toBe(
				"demo/alpha          Thinking: high ◆",
			);
		} else {
			const index = lines.findIndex((line) => line.includes(`›   ${role}`));
			expect(index).toBeGreaterThan(0);
			expect(lines[index + 1]).toMatch(/demo\/alpha +high ◆/);
			const text = lines.join("");
			if (root !== "." && /Model +Project · Group: strong/.test(text)) {
				expect(text).toMatch(/Thinking +Project · Role/);
			} else {
				expect(text).toMatch(/Model +Project · strong +│/);
				expect(text).toMatch(/Thinking +Project +│/);
			}
		}
		expect(decision).toMatchObject({
			kind: "allowed",
			role,
			model: { value: alpha },
			thinking: { value: "high" },
		});
		samples.list.push(shown - start);
		samples.resolve.push(checked - shown);
	}
	return samples;
}

function comparison(current: number[], base?: number[]) {
	const median = (values: number[]) => {
		expect(values).toHaveLength(5);
		return values.toSorted((a, b) => a - b)[2] as number;
	};
	const value = median(current);
	return base
		? `median change ${(value - median(base)).toFixed(3)} ms`
		: "initial baseline";
}

test("timing deltas use candidate minus base medians", () => {
	const a = [5, 1, 2, 4, 3];
	const b = [12, 4, 1, 5, 9];
	expect(comparison(a)).toBe("initial baseline");
	expect(comparison(a, b)).toBe("median change -2.000 ms");
	expect(comparison(b, a)).toBe("median change 2.000 ms");
});

test("five offline samples: first agent list render and fresh launch decision", async () => {
	const t = lab();
	const block = vi.fn((): never => {
		throw new Error("Offline test");
	});
	const connect = vi
		.spyOn(Socket.prototype, "connect")
		.mockImplementation(block);
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(block);
	try {
		const base = process.env.BASE_BUILD
			? await measure(t, process.env.BASE_BUILD)
			: null;
		const current = await measure(t, ".");
		const report = (values: number[]) =>
			values.map((v) => v.toFixed(3)).join(", ");
		for (const name of ["list", "resolve"] as const) {
			const prior = base ? `base [${report(base[name])}], ` : "";
			console.log(
				`${name} ms: [${report(current[name])}]; ${prior}${comparison(current[name], base?.[name])}`,
			);
		}
		expect(block).not.toHaveBeenCalled();
		expect(counts(t)).toEqual({ starts: 0, requests: 0, network: "" });
	} finally {
		connect.mockRestore();
		fetch.mockRestore();
		t.cleanup();
	}
}, 15000);

test("custom catalog without project markers: root and subdirectory launch the same declared role", async () => {
	const t = lab(false);
	try {
		vi.stubEnv("HOME", t.home);
		vi.stubEnv("PI_CODING_AGENT_DIR", t.env.PI_CODING_AGENT_DIR);
		const catalogDir = join(t.cwd, "orchestra/agents");
		const sub = join(t.cwd, "scripts");
		mkdirSync(catalogDir, { recursive: true });
		mkdirSync(sub);
		writeFileSync(
			join(catalogDir, "helper.md"),
			"---\nname: architect\ndescription: custom only\ngroup: strong\n---",
		);
		const id = createHash("sha256")
			.update(realpathSync(t.cwd), "utf8")
			.digest("hex");
		t.env.EXPECTED_PROJECT = id;
		const before = t.settings();
		for (const cwd of [t.cwd, sub]) {
			const { api, menu } = wire(fixtureFacts(cwd, t.env));
			const list = {
				protocolVersion: 1,
				discovery: true,
				projectRoot: t.cwd,
				catalogDir,
				cwd,
				session: "sample",
				user: "demo",
				assignments: sample.assignments,
			} as const;
			const request = { ...list, role: "architect" };
			const current = {
				model: {
					value: alpha,
					source: "group",
					scope: "project",
					preset: null,
				},
				thinking: {
					value: "high",
					source: "role",
					scope: "project",
					preset: null,
				},
			};
			expect((await menu(list, "en")).response).toMatchObject({
				kind: "list",
				groups: [{ name: "strong", roles: [{ role: "architect", current }] }],
			});
			expect(await api.preview(request)).toMatchObject({
				kind: "preview",
				role: "architect",
				current,
			});
			const answer = await api.resolveLaunch(request);
			expect(answer).toMatchObject({
				kind: "allowed",
				role: "architect",
				...current,
				actions: { model: send(alpha), thinking: send("high") },
			});
			expect(observed(t.bash(request, cwd))).toEqual([alpha, "high"]);
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
		}
		expect(t.starts()).toHaveLength(2);
		for (const argv of t.starts())
			matchArgs(argv, ["--model", alpha, "--thinking", "high"]);
		expect(t.settings()).toEqual(before);
	} finally {
		vi.unstubAllEnvs();
		t.cleanup();
	}
}, 30000);

test("linked task discovery: reverse duplicate order, no verification or child until unique; compare actual launches", async () => {
	const t = lab();
	try {
		vi.stubEnv("HOME", t.home);
		vi.stubEnv("PI_CODING_AGENT_DIR", t.env.PI_CODING_AGENT_DIR);
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: t.cwd, env: t.env, encoding: "utf8" });
		git("init", "-q", "-b", "primary");
		git(
			"-c",
			"user.name=Synthetic",
			"-c",
			"user.email=test@example.com",
			"commit",
			"-qm",
			"Initial",
			"--allow-empty",
		);
		const linked = join(t.home, "task");
		git("worktree", "add", "-q", "--detach", linked);
		const cwd = join(linked, "sub");
		mkdirSync(cwd);
		const roles = join(linked, ".pi/agents");
		mkdirSync(roles, { recursive: true });
		const main = join(t.cwd, ".pi/agents");
		mkdirSync(main, { recursive: true });
		writeFileSync(
			join(main, "main.md"),
			"---\nname: main\ndescription: main only\n---",
		);
		const write = (name: string, group: string) =>
			writeFileSync(
				join(roles, name),
				`---\nname: architect\ndescription: ${name}\ngroup: ${group}\n---`,
			);
		const id = createHash("sha256")
			.update(realpathSync(join(t.cwd, ".git")), "utf8")
			.digest("hex");
		const facts = vi.fn(fixtureFacts(cwd, t.env));
		t.env.EXPECTED_PROJECT = id;
		const { api, menu } = wire(facts);
		const list = {
			discovery: true,
			cwd,
			protocolVersion: 1,
			session: "sample",
			user: "demo",
			assignments: sample.assignments,
		} as const;
		const request = { ...list, role: "architect" };
		const before = t.settings();
		const status = () =>
			[t.cwd, linked].map((tree) => {
				const piDir = join(tree, ".pi");
				return {
					status: git("-C", tree, "status", "--porcelain"),
					contents: readdirSync(piDir, { recursive: true, encoding: "utf8" })
						.sort()
						.map((path) => {
							const file = join(piDir, path);
							return [
								path,
								statSync(file).isFile() ? readFileSync(file) : null,
							];
						}),
				};
			});
		for (const [a, b] of [
			["strong", "other"],
			["other", "strong"],
			["strong", "strong"],
		] as const) {
			write("helper.md", a);
			write("other.md", b);
			const beforeAttempt = status();
			const answer = await api.resolveLaunch(request);
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Ambiguous launch name",
				role: "architect",
			});
			expect(answer).not.toHaveProperty("actions");
			expect(await api.preview(request)).toEqual(answer);
			const view = await menu(list, "en");
			expect(view.response).toMatchObject({
				kind: "list",
				groups: [],
				conflicts: ["architect"],
			});
			const panel = view.component(vi.fn(), vi.fn(), () => 16);
			const conflict = panel.render(38).join(" ");
			expect(conflict).toContain("Name conflict: architect");
			expect(conflict).not.toContain("No agents found");
			expect(conflict).toContain("Enter Reload");
			await panel.handleInput("\r");
			expect(panel.render(38).join(" ")).toBe(conflict);
			expect(t.bash(request, cwd).status).toBe(1);
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
			expect(t.read("checks")).toBe("");
			expect(facts).not.toHaveBeenCalled();
			expect(t.starts()).toEqual([]);
			expect(t.read("attempts")).toBe("");
			expect(status()).toEqual(beforeAttempt);
			// Prove Reload reads the catalog rather than repainting the same refusal.
			rmSync(join(roles, "other.md"));
			await panel.handleInput("\r");
			const reloaded = panel.render(38).join(" ");
			expect(reloaded).not.toContain("Name conflict");
			expect(reloaded).toContain("›   architect");
			expect(facts).toHaveBeenCalled();
			facts.mockClear();
			panel.dispose();
			write("other.md", b);
		}
		rmSync(join(roles, "other.md"));
		write("helper.md", "strong");
		const original = status();
		for (const workdir of [linked, cwd]) {
			const bound = wire(fixtureFacts(workdir, t.env));
			for (const [role, model, thinking, source, origin, flags] of [
				[
					{ thinking: "high" },
					alpha,
					"high",
					"group",
					"role",
					["--model", alpha, "--thinking", "high"],
				],
				[
					{ model: "pi", thinking: "off" },
					alpha,
					"off",
					"role-pi",
					"role",
					["--thinking", "off"],
				],
				[
					{ model: "pi", thinking: "pi" },
					alpha,
					"low",
					"role-pi",
					"role-pi",
					[],
				],
			] as const) {
				const assignments = {
					project: {
						...sample.assignments.project,
						roles: { architect: role },
					},
				};
				const raw = { ...request, cwd: workdir, assignments };
				const fields = {
					model: { scope: "project", source, value: model, preset: null },
					thinking: {
						scope: "project",
						source: origin,
						value: thinking,
						preset: null,
					},
				};
				const view = await bound.menu(
					{ ...list, cwd: workdir, assignments },
					"en",
				);
				expect(view.response).toMatchObject({
					groups: [
						{ name: "strong", roles: [{ role: "architect", current: fields }] },
					],
				});
				expect(await bound.api.preview(raw)).toMatchObject({
					kind: "preview",
					current: fields,
				});
				const answer = await bound.api.resolveLaunch(raw);
				expect(answer).toMatchObject({ kind: "allowed", ...fields });
				if (answer.kind !== "allowed") throw Error("Missing authorization");
				const args = Object.entries(answer.actions).flatMap(([key, value]) =>
					value.action === "send" ? [`--${key}`, value.value] : [],
				);
				expect(observed(t.direct(args, workdir))).toEqual([model, thinking]);
				expect(observed(t.bash(raw, workdir))).toEqual([model, thinking]);
				expect(JSON.parse(t.read("reply"))).toEqual(answer);
				for (const argv of t.starts().slice(-2)) matchArgs(argv, flags);
			}
		}
		expect(t.read("checks")).toBe("verify\n".repeat(6));
		expect(t.starts()).toHaveLength(12);
		expect(status()).toEqual(original);
		expect(t.settings()).toEqual(before);
		const mainSub = join(t.cwd, "src");
		mkdirSync(mainSub);
		for (const workdir of [t.cwd, mainSub, linked, cwd]) {
			const check = attempts(t, workdir);
			const discovered = {
				...request,
				cwd: workdir,
				...([t.cwd, mainSub].includes(workdir)
					? { catalog: { architect: "strong" } }
					: {}),
				assignments: assignment(t, { model: "pi", thinking: "off" })
					.assignments,
			};
			for (const denyMain of [true, false]) {
				for (const tree of [linked, t.cwd]) {
					const deniedModels = (tree === t.cwd) === denyMain ? [alpha] : [beta];
					writeFileSync(
						join(tree, ".pi/agent-models.rules.json"),
						JSON.stringify({ version: 1, deniedModels, deniedProviders: [] }),
					);
				}
				const snapshot = status();
				const { role, ...inherited } = { ...discovered, assignments: {} };
				const child = wire(fixtureFacts(workdir, t.env));
				const current = await child.api.resolveLaunch({ ...inherited, role });
				expect(current).toMatchObject({
					kind: denyMain ? "denied" : "allowed",
					model: { value: alpha, source: "unset" },
					thinking: { value: "low", source: "unset" },
				});
				const view = await child.menu(inherited, "en");
				const screen = view.component(vi.fn(), vi.fn()).render(104).join("\n");
				expect(
					screen.includes(
						"architect · 🔒 Project blocks this model · demo/alpha",
					),
				).toBe(denyMain);
				view.dispose();
				await check(
					discovered,
					[alpha, "off"],
					denyMain ? "Model denied" : undefined,
				);
				expect(status()).toEqual(snapshot);
			}
			const taskRules = join(linked, ".pi/agent-models.rules.json");
			const mainRules = join(t.cwd, ".pi/agent-models.rules.json");
			rmSync(taskRules);
			writeFileSync(
				mainRules,
				JSON.stringify({
					version: 1,
					deniedModels: [alpha],
					deniedProviders: [],
				}),
			);
			for (let attempt = 0; attempt < 2; attempt++)
				await check(discovered, [alpha, "off"], "Model denied");
			rmSync(mainRules);
			const { role, ...input } = discovered;
			const child = wire(fixtureFacts(workdir, t.env));
			for (const state of ["absent", "loaded"]) {
				if (state === "loaded")
					writeFileSync(
						mainRules,
						JSON.stringify({
							version: 1,
							deniedModels: [],
							deniedProviders: [],
						}),
					);
				const menu = await child.menu(input, "en");
				expect(menu.response).toMatchObject({
					kind: "list",
					rulesStatus: state,
				});
				menu.dispose();
				expect(await child.api.resolveLaunch({ ...input, role })).toMatchObject(
					{
						kind: "allowed",
						model: { value: alpha },
						thinking: { value: "off" },
					},
				);
				for (const [model, thinking, reason] of [
					["demo/gone", "low", "unavailable"],
					[alpha, "xhigh", "Incompatible Thinking"],
				] as const)
					await check(
						{
							...discovered,
							assignments: assignment(t, { model, thinking }).assignments,
						},
						[model, thinking],
						reason,
					);
			}
		}
		// The explicit project ID is opaque. It must not bypass main-worktree rules.
		t.env.EXPECTED_PROJECT = t.data.project;
		const check = attempts(t, cwd);
		const requestFromTask = {
			...assignment(t, { model: "pi", thinking: "off" }),
			cwd,
		};
		const mainRules = join(t.cwd, ".pi/agent-models.rules.json");
		const taskRules = join(linked, ".pi/agent-models.rules.json");
		const policy = (deniedModels: string[]) =>
			JSON.stringify({ version: 1, deniedModels, deniedProviders: [] });
		writeFileSync(mainRules, policy([alpha]));
		await check(requestFromTask, [alpha, "off"], "Model denied");
		writeFileSync(taskRules, policy([]));
		await check(requestFromTask, [alpha, "off"], "Model denied");
		writeFileSync(mainRules, policy([]));
		writeFileSync(taskRules, policy([alpha]));
		await check(requestFromTask, [alpha, "off"]);
		rmSync(mainRules);
		await check(requestFromTask, [alpha, "off"]);
		writeFileSync(mainRules, "{");
		await check(requestFromTask, [alpha, "off"], "Invalid project rules");
	} finally {
		vi.unstubAllEnvs();
		t.cleanup();
	}
}, 60000);

type Lab = ReturnType<typeof lab>;
const assignment = (
	t: Lab,
	pair: { model?: string; thinking?: string },
): Input => ({
	...t.data,
	assignments: { project: { roles: { architect: pair } } },
});
const counts = (t: Lab) => ({
	starts: t.starts().length,
	requests: t.read("requests").split("\n").filter(Boolean).length,
	network: t.read("attempts"),
});
function attempts(t: Lab, cwd = t.cwd) {
	const { api, menu } = wire(fixtureFacts(cwd, t.env));
	return async (
		input: Input | DiscoveryInput,
		pair: [string | null, string | null],
		reason?: string,
		control?: [string, string],
	) => {
		const before = structuredClone(input);
		const settings = t.settings();
		const assigned = input.assignments.project?.roles?.architect;
		const flags = Object.entries(assigned ?? {}).flatMap(([name, value]) =>
			value === "pi" ? [] : [`--${name}`, value],
		);
		const field = (selected: string | undefined, value: string | null) => ({
			source: selected === "pi" ? "role-pi" : selected ? "role" : "unset",
			scope: selected ? "project" : null,
			preset: null,
			value,
		});
		const fields = {
			model: field(assigned?.model, pair[0]),
			thinking: field(assigned?.thinking, pair[1]),
		};
		// Control processes never contribute to the integration deltas or to its prediction.
		if (control || !reason)
			expect(observed(t.direct(flags, cwd))).toEqual(control ?? pair);
		const baseline = counts(t);
		const { answer, child } = await t.launch(api, input);
		expect(answer).toMatchObject({ role: "architect", ...fields });
		if (reason) {
			expect(answer).toMatchObject({
				kind: "denied",
				reason: expect.stringContaining(reason),
				fix: expect.stringMatching(/\S/),
			});
			expect(answer).not.toHaveProperty("actions");
			expect(child).toBeNull();
			expect(counts(t)).toEqual(baseline);
		} else {
			if (!child) throw Error("No child");
			expect(observed(child)).toEqual(pair);
			matchArgs(t.starts().at(-1), flags);
			expect(counts(t)).toEqual({ ...baseline, starts: baseline.starts + 1 });
		}
		const prior = counts(t);
		const bash = t.bash(input, cwd);
		expect(t.read("reply")).toBe(`${JSON.stringify(answer)}\n`);
		if (reason) {
			expect(bash.status).toBe(1);
			expect(bash.stderr).toContain(reason);
			expect(bash.stderr).toContain(
				`architect: Model=${pair[0] ?? "?"}, Thinking=${pair[1] ?? "?"}`,
			);
			expect(bash.stdout).toBe("");
			expect(counts(t)).toEqual(prior);
		} else {
			expect(observed(bash)).toEqual(pair);
			matchArgs(t.starts().at(-1), flags);
			expect(counts(t)).toEqual({ ...prior, starts: prior.starts + 1 });
		}
		const after = counts(t);
		const summary = await api.preview(input);
		expect(summary).toMatchObject({ kind: "preview", current: fields });
		if (summary.kind !== "preview") throw Error();
		expect(answer).toMatchObject(summary.current);
		if (reason) expect(summary.current.reason).toContain(reason);
		else expect(summary.current).toEqual(fields);
		expect((await menu(input, "en")).response).toEqual(summary);
		if ("discovery" in input) {
			const { role, ...list } = input;
			expect((await menu(list, "en")).response).toMatchObject({
				kind: "list",
				groups: [
					{ name: "strong", roles: [{ role, current: summary.current }] },
				],
			});
		}
		const cli = t.preview(input);
		expect(cli.status, cli.stderr).toBe(0);
		expect(cli.stdout).toBe(`${JSON.stringify(summary)}\n`);
		expect(counts(t)).toEqual(after);
		expect(input).toEqual(before);
		expect(t.settings()).toEqual(settings);
		return answer;
	};
}
test("profile and project Thinking levels merge by model for the actual Pi cwd", async () => {
	const t = lab();
	try {
		const check = attempts(t);
		t.write(
			"profile/settings.json",
			JSON.stringify({
				defaultProvider: "demo",
				defaultModel: "alpha",
				defaultThinkingLevel: "low",
				modelThinkingLevels: { [alpha]: "high", [beta]: "low" },
			}),
		);
		t.write(
			"project/.pi/settings.json",
			JSON.stringify({ modelThinkingLevels: { [beta]: "medium" } }),
		);
		await check(assignment(t, {}), [alpha, "high"]);
		await check(assignment(t, { model: beta }), [beta, "medium"]);
	} finally {
		t.cleanup();
	}
}, 15000);

test("a custom capability map is outside the lab's proof even with reasoning enabled", async () => {
	const t = lab();
	try {
		const config = JSON.parse(t.read("profile/models.json"));
		config.providers.demo.models[0].thinkingLevelMap = { high: null };
		t.write("profile/models.json", JSON.stringify(config));
		await attempts(t)(
			assignment(t, { model: alpha, thinking: "high" }),
			[alpha, "high"],
			"Unverified",
			[alpha, "medium"],
		);
	} finally {
		t.cleanup();
	}
}, 15000);

test.each([
	"demo/beta:high:extra",
	"demo/beta:",
	"demo/beta:invalid",
	"demo/*",
])(
	"an inexact enabledModels entry cannot prove the pair: %s",
	async (entry) => {
		const t = lab();
		try {
			t.write(
				"profile/settings.json",
				JSON.stringify({ enabledModels: [entry] }),
			);
			await attempts(t)(
				assignment(t, { model: alpha, thinking: "high" }),
				[alpha, "high"],
				"Unverified",
			);
		} finally {
			t.cleanup();
		}
	},
);

test("same role uses current profile, scoped entry, project cwd and trust, never a previous preview", async () => {
	const t = lab();
	try {
		const check = attempts(t);
		const old = assignment(t, { model: "pi", thinking: "pi" });
		const settings = (overrides: object) =>
			t.write(
				"profile/settings.json",
				JSON.stringify({
					defaultProvider: "demo",
					defaultModel: "alpha",
					defaultThinkingLevel: "low",
					...overrides,
				}),
			);
		await check(old, [alpha, "low"]);
		settings({ enabledModels: ["demo/beta:high", "demo/alpha:medium"] });
		await check(old, [alpha, "medium"]);
		settings({ modelThinkingLevels: { "demo/beta": "high" } });
		t.write(
			"project/.pi/settings.json",
			JSON.stringify({ defaultModel: "beta", defaultThinkingLevel: "minimal" }),
		);
		await check(old, [beta, "high"]);
		settings({});
		await check(old, [beta, "minimal"]);
		const sub = join(t.cwd, "sub");
		mkdirSync(sub);
		await attempts(t, sub)({ ...old, cwd: sub }, [alpha, "low"]);
		t.env.CHILD_TRUST = "";
		await check(old, [null, null], "trust");
		t.env.CHILD_TRUST = "confirmed";
		rmSync(join(t.cwd, ".pi/settings.json"));
		const agent = join(t.home, "other-profile");
		mkdirSync(agent);
		t.write("other-profile/models.json", t.read("profile/models.json"));
		t.write(
			"other-profile/settings.json",
			JSON.stringify({
				defaultProvider: "demo",
				defaultModel: "beta",
				defaultThinkingLevel: "medium",
			}),
		);
		t.env.PI_CODING_AGENT_DIR = agent;
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		await check(old, [beta, "medium"]);
	} finally {
		t.cleanup();
	}
}, 60000);

test("same pair does not make foreign facts valid for either adapter", async () => {
	const t = lab();
	try {
		const check = attempts(t);
		const request = assignment(t, { model: alpha, thinking: "high" });
		await check(request, [alpha, "high"]);
		for (const field of ["version", "cwd", "profile", "model", "thinking"]) {
			t.env.WRONG_FACT = field;
			await check(request, [alpha, "high"], "Unverified");
		}
		t.env.WRONG_FACT = "";
		t.env.CHILD_TRUST = "";
		await check(request, [alpha, "high"], "trust");
		t.env.CHILD_TRUST = "confirmed";
		rmSync(join(t.cwd, ".pi/agents"), { recursive: true });
		t.write(
			"project/.pi/agent-models.json",
			JSON.stringify({
				version: 1,
				roles: { architect: { model: alpha, thinking: "high" } },
				groups: {},
			}),
		);
		await check(request, [alpha, "high"]);
		rmSync(join(t.cwd, ".pi/agent-models.json"));
		await check(request, [alpha, "high"], "Project root not verified");
	} finally {
		t.cleanup();
	}
}, 30000);

test("verified automatic selection differs from missing defaults, missing access and custom RPC IDs", async () => {
	const t = lab();
	try {
		const check = attempts(t);
		const request = assignment(t, {});
		await check(
			assignment(t, { model: "demo/gone" }),
			["demo/gone", "low"],
			"unavailable",
			["demo/gone", "low"],
		);
		t.write(
			"profile/settings.json",
			JSON.stringify({
				defaultProvider: "demo",
				defaultModel: "gone",
				defaultThinkingLevel: "low",
			}),
		);
		await check(request, ["demo/gone", "low"], "unavailable", [alpha, "low"]);
		t.write(
			"profile/settings.json",
			JSON.stringify({
				defaultProvider: "demo",
				defaultModel: "gone",
				defaultThinkingLevel: "low",
				enabledModels: ["demo/beta:high"],
			}),
		);
		await check(request, ["demo/gone", "low"], "unavailable", [beta, "high"]);
		t.write("profile/settings.json", "{}");
		await check(request, [alpha, "medium"]);
		const { providers } = JSON.parse(t.read("profile/models.json"));
		providers.other = {
			...providers.demo,
			models: [{ id: "beta", reasoning: true }],
		};
		delete providers.other.apiKey;
		t.write("profile/models.json", JSON.stringify({ providers }));
		t.write(
			"profile/settings.json",
			JSON.stringify({ defaultProvider: "other", defaultModel: "beta" }),
		);
		await check(request, ["other/beta", "medium"], "unavailable", [
			alpha,
			"medium",
		]);
		t.write("profile/settings.json", "{}");
		t.write("profile/models.json", JSON.stringify({ providers: {} }));
		await check(request, [null, null], "unavailable", [
			"unknown/unknown",
			"off",
		]);
		await check(
			assignment(t, { thinking: "max" }),
			[null, "max"],
			"unavailable",
			["unknown/unknown", "off"],
		);
	} finally {
		t.cleanup();
	}
}, 30000);

test("Pi clamps unsupported levels; both adapters refuse until explicit correction", async () => {
	const t = lab();
	try {
		const check = attempts(t);
		const max = await check(
			assignment(t, { thinking: "max" }),
			[alpha, "max"],
			"Incompatible",
			[alpha, "high"],
		);
		expect(max).toMatchObject({
			fix: "Choose a supported level: off, minimal, low, medium, high",
		});
		await check(assignment(t, { thinking: "high" }), [alpha, "high"]);
		const model = "demo/plain";
		const plain = await check(
			assignment(t, { model, thinking: "high" }),
			[model, "high"],
			"Incompatible",
			[model, "off"],
		);
		expect(plain).toMatchObject({ fix: "Choose a supported level: off" });
		t.write(
			"project/.pi/settings.json",
			JSON.stringify({ defaultThinkingLevel: "high" }),
		);
		await check(
			assignment(t, { model, thinking: "pi" }),
			[model, "high"],
			"Incompatible",
			[model, "off"],
		);
		await check(assignment(t, { model, thinking: "off" }), [model, "off"]);
	} finally {
		t.cleanup();
	}
}, 30000);

test("local model access: restore the original or explicitly select another model", async () => {
	const t = lab();
	try {
		const { providers } = JSON.parse(t.read("profile/models.json"));
		providers.ollama = {
			...providers.demo,
			models: [{ id: "qwen", reasoning: true }],
		};
		t.write("profile/models.json", JSON.stringify({ providers }));
		const check = attempts(t);
		const model = "ollama/qwen";
		const request = assignment(t, { model, thinking: "high" });
		t.env.OFFLINE_MODEL = model;
		const unavailable = await check(request, [model, "high"], "unavailable");
		expect(unavailable).toMatchObject({
			reason: "Model unavailable: provider offline",
			role: "architect",
			model: { value: model },
			fix: expect.stringMatching(/Restore access.*retry.*choose another model/),
		});
		t.env.OFFLINE_MODEL = "";
		await check(request, [model, "high"]);
		t.env.OFFLINE_MODEL = model;
		await check(request, [model, "high"], "unavailable");
		await check(assignment(t, { model: beta, thinking: "high" }), [
			beta,
			"high",
		]);
		expect(request).toEqual(assignment(t, { model, thinking: "high" }));
	} finally {
		t.cleanup();
	}
}, 30000);

test("rules after preview: exact bans, read failure, recovery and no cached permission", async () => {
	const t = lab();
	try {
		const { providers } = JSON.parse(t.read("profile/models.json"));
		providers.other = {
			...providers.demo,
			models: [{ id: "beta", reasoning: true }],
		};
		t.write("profile/models.json", JSON.stringify({ providers }));
		const check = attempts(t);
		const request = assignment(t, { model: "pi", thinking: "pi" });
		const file = "project/.pi/agent-models.rules.json";
		const rules = (deniedModels: string[], deniedProviders: string[] = []) =>
			t.write(
				file,
				JSON.stringify({ version: 1, deniedModels, deniedProviders }),
			);
		t.profile(true);
		await check(request, [beta, "high"]);
		await check(assignment(t, { model: beta }), [beta, "low"]);
		rules([beta]);
		await check(
			request,
			[beta, "high"],
			"Model denied by .pi/agent-models.rules.json",
		);
		await check(assignment(t, { model: beta }), [beta, "low"], "Model denied");
		for (const model of ["other/beta", "demo/beta-plus"])
			await check(assignment(t, { model }), [model, "low"]);
		rules([], ["demo"]);
		await check(request, [beta, "high"], "Provider denied");
		rules([]);
		await check(request, [beta, "high"]);
		t.write(file, "{");
		await check(
			request,
			[beta, "high"],
			"Invalid project rules: .pi/agent-models.rules.json",
		);
		rmSync(join(t.home, file));
		symlinkSync("gone", join(t.home, file));
		await check(
			request,
			[beta, "high"],
			"Cannot read project rules: .pi/agent-models.rules.json",
		);
		rmSync(join(t.home, file));
		t.write(
			file,
			'{"version":1,"deniedProviders":[],"deniedModels":["demo/beta"],"deniedModels":[]}',
		);
		await check(request, [beta, "high"], "Invalid project rules");
		rmSync(join(t.home, file));
		t.write(
			"outside",
			JSON.stringify({ version: 1, deniedModels: [], deniedProviders: [] }),
		);
		symlinkSync(join(t.home, "outside"), join(t.home, file));
		await check(request, [beta, "high"], "Cannot read project rules");
		rmSync(join(t.home, file));
		rules([]);
		await check(request, [beta, "high"]);
	} finally {
		t.cleanup();
	}
}, 45000);

test("a failed Pi exit after get_state never reaches the request simulator", async () => {
	const t = lab();
	try {
		t.env.FIRST_REQUEST = "fail";
		mkdirSync(join(t.home, "fake/dist/bin"), { recursive: true });
		t.write("fake/package.json", JSON.stringify({ version: manifest.version }));
		t.env.PI_BIN = join(t.home, "fake/dist/bin/pi.mjs");
		t.write(
			"fake/dist/bin/pi.mjs",
			`console.log(JSON.stringify({command: "get_state", success: true, data: {model: {provider: "demo", id: "alpha"}, thinkingLevel: "high"}})); process.exitCode = 9;`,
		);
		const { api } = wire(fixtureFacts(t.cwd, t.env));
		for (const entry of ["ts", "bash"]) {
			const before = counts(t);
			const result =
				entry === "ts" ? (await t.launch(api, t.data)).child : t.bash(t.data);
			expect(result?.status, entry).toBe(9);
			expect(counts(t)).toEqual({ ...before, starts: before.starts + 1 });
		}
	} finally {
		t.cleanup();
	}
});

test("a synthetic first request failure surfaces after a single start, without fallback", async () => {
	const t = lab();
	try {
		t.env.FIRST_REQUEST = "fail";
		const request = assignment(t, { model: beta, thinking: "high" });
		const { api } = wire(fixtureFacts(t.cwd, t.env));
		const control = observed(t.direct(["--model", beta, "--thinking", "high"]));
		expect(control).toEqual([beta, "high"]);
		for (const entry of ["ts", "bash"]) {
			const before = counts(t);
			const result =
				entry === "ts" ? (await t.launch(api, request)).child : t.bash(request);
			expect(result?.stderr).toContain("Synthetic request failed: demo/beta");
			expect(result?.status).toBe(2);
			expect(counts(t)).toEqual({
				starts: before.starts + 1,
				requests: before.requests + 1,
				network: "",
			});
			expect(t.read("requests").trim().split("\n").at(-1)).toBe(beta);
			matchArgs(t.starts().at(-1), ["--model", beta, "--thinking", "high"]);
		}
	} finally {
		t.cleanup();
	}
}, 15000);

const down = "\x1b[B",
	enter = "\r",
	cancelKey = "\x1b",
	groupKey = "g";
const expectedField = (
	value: string,
	source: "role" | "role-pi" | "group" | "group-pi",
	scope: "personal" | "project" | "session" = "personal",
) => ({ value, source, scope, preset: null });
const inheritedModel = expectedField(alpha, "group", "project");
const inheritedThinking = expectedField("high", "role", "project");
const digest = (dir: string) =>
	createHash("sha256").update(realpathSync(dir), "utf8").digest("hex");
const settingsPath = (t: Lab, id: string) =>
	join(t.env.PI_CODING_AGENT_DIR, "agent-models/projects", `${id}.json`);
async function editCard(t: Lab, input: Input | DiscoveryInput, group = false) {
	const { menu } = wire(
		fixtureFacts(input.cwd, { ...t.env, EXPECTED_SESSION: input.session }),
		fixtureModels,
	);
	t.editor.dispose?.();
	const panel = (await menu(input, "en")).component(vi.fn(), vi.fn());
	t.editor.dispose = panel.dispose;
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(100);
		}
		return panel
			.render(100)
			.map((line) => line.slice(5, -5).trimEnd())
			.join("\n");
	};
	expect(await press(group ? groupKey : enter)).toContain("My settings");
	return press;
}
// Literal expectations supplied by each scenario, independent of the resolver.
type LaunchField = (
	| Omit<ReturnType<typeof expectedField>, "preset">
	| { value: string; scope: null; source: "unset" }
) & { preset: "named" | null };
async function assignmentLaunch(
	t: Lab,
	input: Input | DiscoveryInput,
	model: LaunchField,
	thinking: LaunchField,
	flags: string[],
	{ api, menu, sessionOverlay } = wire(fixtureFacts(input.cwd, t.env)),
	connected = false,
) {
	t.env.EXPECTED_SESSION = input.session;
	const summary = await api.preview(input);
	expect(summary).toMatchObject({
		kind: "preview",
		role: input.role,
		current: { model, thinking },
	});
	const view = await menu(input, "en");
	try {
		expect(view.response).toEqual(summary);
	} finally {
		view.dispose();
	}
	if (!connected) expect(JSON.parse(t.preview(input).stdout)).toEqual(summary);
	const { answer, child } = await t.launch(api, input);
	if (!child) throw Error(JSON.stringify(answer));
	const actions = {
		model: flags.includes("--model") ? send(model.value) : omit,
		thinking: flags.includes("--thinking") ? send(thinking.value) : omit,
	};
	expect(answer).toMatchObject({
		kind: "allowed",
		role: input.role,
		model,
		thinking,
		actions,
	});
	expect(observed(child)).toEqual([model.value, thinking.value]);
	matchArgs(t.starts().at(-1), flags);
	if (connected) {
		const snapshot = await sessionOverlay(input);
		if (snapshot.kind === "denied") throw Error(snapshot.reason);
		const result = t.connected(input, snapshot.value);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.reply ?? "")).toEqual(answer);
		expect(result.observation).toStrictEqual({
			argv: [...service, ...flags],
			...(snapshot.value ? { overlay: snapshot.value } : {}),
		});
		expect(observed(result)).toEqual([model.value, thinking.value]);
	} else {
		expect(observed(t.bash(input, input.cwd))).toEqual([
			model.value,
			thinking.value,
		]);
		matchArgs(t.starts().at(-1), flags);
		expect(JSON.parse(t.read("reply"))).toEqual(answer);
	}
	expect(t.read("requests")).toBe("");
	return answer;
}

test.each([".", "src"])(
	"after a first preset save in %s, named forecasts match API, CLI, actual Pi argv and refusals",
	async (folder) => {
		const t = lab();
		try {
			const cwd = join(t.cwd, folder);
			mkdirSync(cwd, { recursive: true });
			t.env.EXPECTED_PROJECT = digest(t.cwd);
			const facts = fixtureFacts(cwd, t.env);
			const app = createOperations(
				pkg.version,
				facts,
				{ findProject, readCatalog, readRules },
				storage,
				fixtureModels,
			);
			const input = {
				protocolVersion: 1,
				discovery: true,
				user: "demo",
				session: "sample",
				cwd,
				catalog: { architect: "strong", "code-reviewer": "strong" },
				assignments: {
					personal: {
						roles: {
							architect: { model: "pi" },
							"code-reviewer": { thinking: "pi" },
						},
						groups: { strong: { model: beta, thinking: "off" } },
					},
				},
			} as const;
			const owner = await app.begin?.(input);
			if (!owner || "kind" in owner) throw Error("No session");
			try {
				const library = await owner.library(input);
				if (library.kind === "denied") throw Error(library.reason);
				const draft = await library.open({ kind: "current" });
				if (draft.kind === "denied") throw Error(draft.reason);
				const ready = await draft.edit({ name: "Snapshot" });
				const rows = ready.groups.flatMap((group) => group.roles);
				expect(rows.map((row) => row.role)).toEqual([
					"architect",
					"code-reviewer",
				]);
				expect(await ready.save()).toBe("saved");
				const { api } = wire(facts);
				for (const row of rows) {
					const attempt = { ...input, role: row.role };
					expect(await api.preview(attempt)).toMatchObject({
						kind: "preview",
						current: row.proposed,
					});
					if (row.role === "architect")
						await assignmentLaunch(
							t,
							attempt,
							expectedField(alpha, "role-pi"),
							expectedField("off", "group"),
							["--thinking", "off"],
						);
					else
						await assignmentLaunch(
							t,
							attempt,
							expectedField(beta, "group"),
							expectedField("low", "role-pi"),
							["--model", beta],
						);
				}
				t.write(
					"project/.pi/agent-models.rules.json",
					JSON.stringify({
						version: 1,
						deniedModels: [beta],
						deniedProviders: [],
					}),
				);
				const fresh = await owner.library(input);
				if (fresh.kind === "denied") throw Error(fresh.reason);
				const reopened = await fresh.open({ kind: "edit", id: ready.id });
				if (reopened.kind === "denied") throw Error(reopened.reason);
				const attempt = { ...input, role: "code-reviewer" };
				const proposed = reopened.groups[0]?.roles[1]?.proposed;
				if (!proposed) throw Error("Missing forecast");
				const { restriction, ...forecast } = proposed;
				expect(restriction).toEqual({ kind: "modelDenied", model: beta });
				expect(forecast).toMatchObject({
					reason: expect.stringContaining("Model denied"),
					model: expectedField(beta, "group"),
					thinking: expectedField("low", "role-pi"),
				});
				const before = counts(t);
				const preview = await api.preview(attempt);
				expect(preview).toMatchObject({ kind: "preview", current: forecast });
				expect(preview).not.toHaveProperty("current.restriction");
				expect(JSON.parse(t.preview(attempt).stdout)).toEqual(preview);
				const { answer, child } = await t.launch(api, attempt);
				expect(answer).toMatchObject({ kind: "denied", ...forecast });
				expect(answer).not.toHaveProperty("restriction");
				expect(child).toBeNull();
				expect(t.bash(attempt, cwd).status).toBe(1);
				expect(JSON.parse(t.read("reply"))).toEqual(answer);
				expect(counts(t)).toEqual(before);
			} finally {
				owner.close();
			}
		} finally {
			t.cleanup();
		}
	},
	30000,
);

test("discovered architect: cancel max, reread a model-only save, then remove it from a subdirectory", async () => {
	const t = lab(false);
	try {
		const agents = join(t.cwd, ".pi/agents"),
			sub = join(t.cwd, "scripts");
		mkdirSync(agents, { recursive: true });
		mkdirSync(sub);
		for (const name of ["architect", "code-reviewer"])
			writeFileSync(
				join(agents, `${name}.md`),
				`---\nname: ${name}\ndescription: test\ngroup: strong\n---`,
			);
		const path = join(t.cwd, ".pi/agent-models.json");
		const shared = JSON.stringify({
			version: 1,
			groups: { strong: { model: "demo/extended", thinking: "high" } },
			roles: {},
		});
		writeFileSync(path, shared);
		const { catalog: _, project: __, role, ...base } = t.data;
		const list = { ...base, discovery: true as const, assignments: {} };
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const file = settingsPath(t, t.env.EXPECTED_PROJECT);
		const open = async (cwd: string) => {
			t.editor.dispose?.();
			const app = wire(fixtureFacts(cwd, t.env), fixtureModels);
			const panel = (await app.menu({ ...list, cwd }, "en")).component(
				vi.fn(),
				vi.fn(),
				() => 27,
			);
			t.editor.dispose = panel.dispose;
			return async (...keys: string[]) => {
				for (const key of keys) {
					await panel.handleInput(key);
					panel.render(83);
				}
				return panel.render(83).join("\n");
			};
		};
		const edit = await open(t.cwd);
		expect(await edit("arch", enter, down, enter, "\x1b[F", enter)).toMatch(
			/› Thinking +high +max/,
		);
		expect(await edit(cancelKey, down, enter)).toContain("›   architect");
		expect(existsSync(file)).toBe(false);
		const summary = await edit(enter, enter, "beta", enter, "s", enter);
		expect(summary).toContain("demo/beta · high");
		expect(summary).toContain("Thinking · Project · Group: strong");
		expect(await edit(enter)).toContain("Saved · My settings");
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			version: 1,
			roles: { architect: { model: beta } },
			groups: {},
		});
		const again = await open(sub);
		expect(await again("arch", enter)).toMatch(
			/› Model +demo\/beta +demo\/beta/,
		);
		const input = { ...list, role, cwd: sub };
		const high = expectedField("high", "group", "project");
		await assignmentLaunch(t, input, expectedField(beta, "role"), high, [
			"--model",
			beta,
			"--thinking",
			"high",
		]);
		expect(await again("m", "\x1b[H", down, enter, "s", enter)).toContain(
			"demo/extended · high",
		);
		await again(enter);
		expect(JSON.parse(readFileSync(file, "utf8")).roles).toEqual({});
		await assignmentLaunch(
			t,
			{ ...input, cwd: t.cwd },
			expectedField("demo/extended", "group", "project"),
			high,
			["--model", "demo/extended", "--thinking", "high"],
		);
		expect(readFileSync(path, "utf8")).toBe(shared);
	} finally {
		t.cleanup();
	}
}, 20000);

test("personal group edits cross worktrees but not profiles, projects, clones or a moved common directory", async () => {
	const t = lab(false);
	try {
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: t.home, env: t.env, encoding: "utf8" });
		const main = (...args: string[]) => git("-C", t.cwd, ...args);
		main("init", "-q", "-b", "primary");
		mkdirSync(join(t.cwd, ".pi/agents"), { recursive: true });
		for (const name of ["architect", "code-reviewer"])
			t.write(
				`project/.pi/agents/${name}.md`,
				`---\nname: ${name}\ndescription: demo\ngroup: strong\n---`,
			);
		t.write("project/.gitignore", "private\n");
		main("add", ".");
		main(
			"-c",
			"user.name=Demo",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"Initial",
		);
		const linked = join(t.home, "linked"),
			clone = join(t.home, "clone");
		main("worktree", "add", "-q", "--detach", linked);
		git("clone", "-q", t.cwd, clone);
		main("remote", "add", "origin", t.cwd);
		for (const root of [t.cwd, linked]) {
			mkdirSync(join(root, "scripts"));
			writeFileSync(join(root, "private"), "ignored");
		}
		const tree = () =>
			[t.cwd, linked].map((root) => ({
				index: readFileSync(
					git(
						"-C",
						root,
						"rev-parse",
						"--path-format=absolute",
						"--git-path",
						"index",
					).trim(),
				),
				contents: readdirSync(root, { recursive: true, encoding: "utf8" })
					.filter((f) => !f.startsWith(".git/"))
					.sort()
					.map((f) => [
						f,
						statSync(join(root, f)).isFile()
							? readFileSync(join(root, f))
							: null,
					]),
			}));
		const id = digest(join(t.cwd, ".git"));
		const file = settingsPath(t, id);
		const { project: _, catalog: __, ...base } = t.data;
		const input = { ...base, discovery: true as const };
		t.env.EXPECTED_PROJECT = id;
		const current = tree();
		const session = wire(fixtureFacts(linked, t.env));
		const task = { ...input, cwd: linked };
		expect(await session.api.preview(task)).toMatchObject({
			current: { model: inheritedModel },
		});
		const cancel = await editCard(t, input, true);
		await cancel("m", "beta", enter, cancelKey, down, enter);
		expect(existsSync(file)).toBe(false);
		const edit = await editCard(t, input, true);
		const forecast = await edit("m", "beta", enter);
		expect(forecast).toContain("code-reviewer");
		expect(forecast).toContain("Model: demo/beta · Personal · Group: strong");
		expect(await edit("s", "\r", "\r")).toContain("Saved · My settings");
		const disk = readFileSync(file, "utf8");
		expect(JSON.parse(disk)).toEqual({
			version: 1,
			roles: {},
			groups: { strong: { model: beta } },
		});
		const group = expectedField(beta, "group");
		expect(await session.api.resolveLaunch(task)).toMatchObject({
			kind: "allowed",
			model: group,
			thinking: inheritedThinking,
		});
		await assignmentLaunch(
			t,
			{ ...task, cwd: join(linked, "scripts") },
			group,
			inheritedThinking,
			["--model", beta, "--thinking", "high"],
		);
		const reviewer = { ...task, role: "code-reviewer" };
		await assignmentLaunch(
			t,
			reviewer,
			group,
			expectedField("low", "group", "project"),
			["--model", beta, "--thinking", "low"],
		);
		expect(tree()).toEqual(current);
		main("switch", "-q", "-c", "second");
		main("remote", "set-url", "origin", clone);
		await assignmentLaunch(
			t,
			{ ...input, cwd: join(t.cwd, "scripts") },
			group,
			inheritedThinking,
			["--model", beta, "--thinking", "high"],
		);
		const original = t.env.PI_CODING_AGENT_DIR;
		const other = join(t.home, "other-profile");
		mkdirSync(other);
		for (const f of ["models.json", "settings.json"])
			cpSync(join(original, f), join(other, f));
		vi.stubEnv("PI_CODING_AGENT_DIR", other);
		t.env.PI_CODING_AGENT_DIR = other;
		const baseline = (cwd: string) =>
			assignmentLaunch(
				t,
				{ ...input, cwd },
				inheritedModel,
				inheritedThinking,
				["--model", alpha, "--thinking", "high"],
			);
		await baseline(linked);
		vi.stubEnv("PI_CODING_AGENT_DIR", original);
		t.env.PI_CODING_AGENT_DIR = original;
		const reset = await editCard(t, reviewer, true);
		await reset("r", "s", "\r", "\r");
		expect(await session.api.resolveLaunch(task)).toMatchObject({
			kind: "allowed",
			model: inheritedModel,
		});
		await baseline(t.cwd);
		const again = await editCard(t, task, true);
		await again("m", "beta", enter, "s", "\r", "\r");
		main("worktree", "remove", "--force", linked);
		const moved = join(t.home, "moved");
		renameSync(t.cwd, moved);
		const otherRoot = join(t.home, "other-project");
		cpSync(join(moved, ".pi"), join(otherRoot, ".pi"), { recursive: true });
		for (const root of [clone, moved, otherRoot]) {
			t.env.EXPECTED_PROJECT = digest(
				root === otherRoot ? root : join(root, ".git"),
			);
			await baseline(root);
			expect(existsSync(settingsPath(t, t.env.EXPECTED_PROJECT))).toBe(false);
		}
		expect(readFileSync(file, "utf8")).toBe(disk);
	} finally {
		t.cleanup();
	}
}, 60000);

test.each([true, false])(
	"personal file from root is used in scripts with custom catalog=%s",
	async (custom) => {
		const t = lab(false);
		try {
			const catalogDir = join(
				t.cwd,
				custom ? "orchestra/agents" : ".pi/agents",
			);
			mkdirSync(catalogDir, { recursive: true });
			writeFileSync(
				join(catalogDir, "role.md"),
				"---\nname: architect\ndescription: demo\ngroup: strong\n---",
			);
			mkdirSync(join(t.cwd, "scripts"));
			if (!custom) mkdirSync(join(t.home, ".pi/agents"), { recursive: true });
			const { catalog: _, project: __, ...base } = t.data;
			const input = {
				...base,
				discovery: true as const,
				...(custom ? { projectRoot: t.cwd, catalogDir } : {}),
			};
			t.env.EXPECTED_PROJECT = digest(t.cwd);
			const edit = await editCard(t, input);
			expect(
				await edit("t", "\x1b[H", down, down, enter, "s", "\r", "\r"),
			).toContain("Saved");
			expect(
				JSON.parse(
					readFileSync(settingsPath(t, t.env.EXPECTED_PROJECT), "utf8"),
				),
			).toEqual({
				version: 1,
				groups: {},
				roles: { architect: { thinking: "off" } },
			});
			await assignmentLaunch(
				t,
				{ ...input, cwd: join(t.cwd, "scripts") },
				inheritedModel,
				expectedField("off", "role"),
				["--model", alpha, "--thinking", "off"],
			);
			expect(existsSync(join(t.cwd, ".pi/agent-models.json"))).toBe(false);
		} finally {
			t.cleanup();
		}
	},
	20000,
);

test("personal Pi and removal diverge after initially equal model and Thinking; no launch for invalid storage", async () => {
	const t = lab();
	try {
		const role = "code-reviewer";
		const input = {
			...t.data,
			role,
			catalog: { architect: "strong", [role]: "strong" },
			assignments: {
				project: {
					roles: { [role]: { model: "demo/extended", thinking: "max" } },
				},
				personal: { groups: { strong: { model: alpha, thinking: "high" } } },
			},
		};
		const defaults = (defaultModel: string, defaultThinkingLevel: string) =>
			t.write(
				"profile/settings.json",
				JSON.stringify({
					defaultProvider: "demo",
					defaultModel,
					defaultThinkingLevel,
				}),
			);
		defaults("alpha", "high");
		const edit = await editCard(t, input);
		const file = settingsPath(t, digest(t.cwd));
		const modelPi = ["m", "\x1b[H", enter];
		const thinkingPi = ["t", "\x1b[H", enter];
		expect(await edit(...modelPi, "s", "\r", "\r")).toContain(
			"Personal · Role · Pi",
		);
		const groupHigh = expectedField("high", "group");
		await assignmentLaunch(
			t,
			input,
			expectedField(alpha, "role-pi"),
			groupHigh,
			["--thinking", "high"],
		);
		const group = await editCard(t, input, true);
		await group("m", "beta", enter, "s", "\r", "\r");
		defaults("extended", "medium");
		await assignmentLaunch(
			t,
			input,
			expectedField("demo/extended", "role-pi"),
			groupHigh,
			["--thinking", "high"],
		);
		const clear = await editCard(t, input);
		expect(await clear("m")).toContain(
			"Model: demo/beta · Personal · Group: strong",
		);
		await clear("\x1b[H", down, enter, "s", "\r", "\r");
		const groupBeta = expectedField(beta, "group");
		await assignmentLaunch(t, input, groupBeta, groupHigh, [
			"--model",
			beta,
			"--thinking",
			"high",
		]);
		await clear(...thinkingPi, "s", "\r", "\r");
		await assignmentLaunch(
			t,
			input,
			groupBeta,
			expectedField("medium", "role-pi"),
			["--model", beta],
		);
		defaults("alpha", "high");
		const changedGroup = await editCard(t, input, true);
		await changedGroup("t", "\x1b[H", down, down, enter, "s", "\r", "\r");
		await assignmentLaunch(
			t,
			input,
			groupBeta,
			expectedField("high", "role-pi"),
			["--model", beta],
		);
		const remove = await editCard(t, input);
		expect(await remove("t")).toContain(
			"Thinking: off · Personal · Group: strong",
		);
		await remove("\x1b[H", down, enter, "s", "\r", "\r");
		await assignmentLaunch(t, input, groupBeta, expectedField("off", "group"), [
			"--model",
			beta,
			"--thinking",
			"off",
		]);
		chmodSync(file, 0o400);
		try {
			expect(await remove("m", "alpha", enter, "s", "\r", "\r")).toContain(
				"No write access",
			);
		} finally {
			chmodSync(file, 0o600);
		}
		await assignmentLaunch(
			t,
			input,
			expectedField(beta, "group"),
			expectedField("off", "group"),
			["--model", beta, "--thinking", "off"],
		);
		const bad = JSON.stringify({
			version: 1,
			roles: { hidden: { thinking: "automatic" } },
			groups: {},
		});
		const backup = readFileSync(`${file}.bak`);
		writeFileSync(file, bad);
		const before = counts(t);
		const { api, menu } = wire(fixtureFacts(t.cwd, t.env));
		const { answer, child } = await t.launch(api, input);
		expect(answer).toMatchObject({
			kind: "denied",
			role,
			reason: expect.stringMatching(/Invalid personal/),
		});
		expect(child).toBeNull();
		expect((await menu(input, "en")).response).toMatchObject({
			current: { reason: expect.stringMatching(/Invalid personal/) },
		});
		expect(t.bash(input).status).toBe(1);
		expect(JSON.parse(t.read("reply"))).toEqual(answer);
		expect(counts(t)).toEqual(before);
		expect(readFileSync(file, "utf8")).toBe(bad);
		expect(readFileSync(`${file}.bak`)).toEqual(backup);
	} finally {
		t.cleanup();
	}
}, 50000);

test("a max mapping for a different provider is outside the verified demo fixture", async () => {
	const t = lab();
	try {
		const config = JSON.parse(t.read("profile/models.json"));
		config.providers.other = config.providers.demo;
		t.write("profile/models.json", JSON.stringify(config));
		const result = await wire(fixtureFacts(t.cwd, t.env)).api.resolveLaunch(
			assignment(t, { model: "other/extended", thinking: "max" }),
		);
		expect(result).toMatchObject({
			kind: "denied",
			reason: "Unverified child pair",
		});
	} finally {
		t.cleanup();
	}
});

test("linked edit changes only main assignments; two open launchers and a fresh main launcher reread model, Thinking, overrides and refusals", async () => {
	const t = lab();
	try {
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: t.cwd,
				encoding: "utf8",
				env: { ...t.env, GIT_OPTIONAL_LOCKS: "0" },
			});
		git("init", "-q", "-b", "primary");
		const filename = ".pi/agent-models.json";
		const original = JSON.stringify({
			version: 1,
			...sample.assignments.project,
		});
		const path = join(t.cwd, filename);
		writeFileSync(path, original);
		git("add", filename);
		git(
			"-c",
			"user.name=Demo",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"Initial",
		);
		const linked = join(t.home, "linked");
		git("worktree", "add", "-q", "--detach", linked);
		const cwd = join(linked, "scripts");
		mkdirSync(cwd);
		const foreign = original.replace("alpha", "extended");
		writeFileSync(join(linked, filename), foreign);
		const index = () =>
			[linked, t.cwd].map((root) =>
				readFileSync(
					git(
						"-C",
						root,
						"rev-parse",
						"--path-format=absolute",
						"--git-path",
						"index",
					).trim(),
				),
			);
		const before = index();
		const task = { ...t.data, cwd, assignments: {} },
			main = { ...task, cwd: t.cwd, session: "main-open" },
			fresh = { ...main, session: "main-new" };
		const a = wire(
				fixtureFacts(t.cwd, { ...t.env, EXPECTED_SESSION: "main-open" }),
			),
			b = wire(fixtureFacts(cwd, { ...t.env }));
		for (const [app, request] of [
			[a, main],
			[b, task],
		] as const)
			expect(await app.api.preview(request)).toMatchObject({
				current: { model: inheritedModel, thinking: inheritedThinking },
			});
		const linkedMenu = wire(fixtureFacts(cwd, { ...t.env }), fixtureModels);
		let height = 50;
		const screen = (await linkedMenu.menu(task, "en")).component(
			vi.fn(),
			vi.fn(),
			() => height,
		);
		t.editor.dispose = screen.dispose;
		const press = async (...keys: string[]) => {
			let frame = "";
			for (const key of keys) {
				await screen.handleInput(key);
				frame = screen
					.render(83)
					.map((line) => (height < 10 ? line : line.slice(5, -5).trimEnd()))
					.join("");
			}
			return frame;
		};
		const up = "\x1b[A";
		expect(await press(down, enter, up, enter, down, down, enter)).toMatch(
			/› Save to +Shared project settings/,
		);
		expect(
			await press(down, enter, down, enter, "\x1b[F", up, enter),
		).toContain("› Save changes");
		height = 4;
		expect(screen.render(35).join("")).toContain("Enlarge");
		expect(await press(enter, enter)).toContain("Enlarge");
		expect(await press("\x1b[6~", enter)).not.toContain("› Save changes");
		height = 50;
		const confirmation = await press("s");
		for (const part of [path, "Git: edit", "when published", "› Save changes"])
			expect(confirmation).toContain(part);
		expect(confirmation).not.toContain(join(linked, filename));
		height = 4;
		await press(enter, cancelKey, "s", enter, enter);
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(readFileSync(join(linked, filename), "utf8")).toBe(foreign);
		expect(index()).toEqual(before);
		screen.dispose();
		const edit = await editCard(t, task, true);
		const preview = await edit(
			"p",
			down,
			down,
			enter,
			"m",
			"beta",
			enter,
			"s",
			"\r",
		);
		expect(preview.replaceAll("\n", "")).toContain(path);
		expect(preview).toContain("demo/beta · low");
		expect(preview).toContain("1 of 1");
		expect(preview).toContain("→ architect · Project");
		const details = await edit("\x1b[6~");
		expect(details).toContain("Model: demo/beta · Project · Group: strong");
		expect(details).toContain("Thinking: high ◆ · Project · Role");
		expect(details).toContain("Project role override · Thinking: high");
		await edit(enter);
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(await edit(enter)).toContain("Saved · Shared project settings");
		const group = expectedField(beta, "group", "project");
		for (const [app, request] of [
			[a, main],
			[b, task],
			[
				wire(fixtureFacts(t.cwd, { ...t.env, EXPECTED_SESSION: "main-new" })),
				fresh,
			],
		] as const)
			await assignmentLaunch(
				t,
				request,
				group,
				inheritedThinking,
				["--model", beta, "--thinking", "high"],
				app,
			);
		const rules = join(t.cwd, ".pi/agent-models.rules.json");
		expect(existsSync(rules)).toBe(false);
		const policy = JSON.stringify({
			version: 1,
			deniedModels: ["demo/extended"],
			deniedProviders: [],
		});
		writeFileSync(rules, policy);
		const role = await editCard(t, task);
		await role(
			"p",
			down,
			down,
			enter,
			"t",
			"\x1b[H",
			down,
			down,
			enter,
			"s",
			enter,
			enter,
		);
		const off = expectedField("off", "role", "project");
		await assignmentLaunch(
			t,
			main,
			group,
			off,
			["--model", beta, "--thinking", "off"],
			a,
		);
		await role("m", "\x1b[H", enter, "s", enter, enter);
		await assignmentLaunch(
			t,
			task,
			expectedField(alpha, "role-pi", "project"),
			off,
			["--thinking", "off"],
			b,
		);
		await role("m", "\x1b[H", down, enter, "s", enter, enter);
		await assignmentLaunch(
			t,
			task,
			group,
			off,
			["--model", beta, "--thinking", "off"],
			b,
		);
		await role("t", "\x1b[H", down, enter, "s", enter, enter);
		const low = expectedField("low", "group", "project");
		await assignmentLaunch(
			t,
			main,
			group,
			low,
			["--model", beta, "--thinking", "low"],
			a,
		);
		const mine = await editCard(t, main);
		await mine("m", "alpha", enter, "s", "\r", "\r");
		const personal = settingsPath(t, digest(join(t.cwd, ".git")));
		const saved = readFileSync(personal);
		const override = await editCard(t, task);
		const review = await override(
			"p",
			down,
			down,
			enter,
			"m",
			"beta",
			enter,
			"s",
			"\r",
		);
		expect(review).toContain("Model: demo/beta");
		expect(review).toContain("demo/alpha · low");
		expect(review).toContain("Model · Personal · Role");
		expect(review).toContain("Thinking · Project · Group: strong");
		expect(review).toContain("Remove the override in My settings");
		await override(enter);
		await assignmentLaunch(
			t,
			main,
			expectedField(alpha, "role"),
			low,
			["--model", alpha, "--thinking", "low"],
			a,
		);
		expect(readFileSync(personal)).toEqual(saved);
		expect(readFileSync(rules, "utf8")).toBe(policy);
		expect(readFileSync(join(linked, filename), "utf8")).toBe(foreign);
		expect(index()).toEqual(before);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			version: 1,
			groups: { strong: { model: beta, thinking: "low" } },
			roles: { architect: { model: beta } },
		});
		writeFileSync(path, '{\n"roles":\n}');
		const prior = counts(t);
		const { answer, child } = await t.launch(b.api, task);
		expect(child).toBeNull();
		expect(answer).toMatchObject({
			kind: "denied",
			reason: "Invalid project settings JSON",
			fix: expect.stringContaining(`${path}:3`),
			model: { scope: "personal", value: alpha },
			thinking: { value: null },
		});
		t.env.EXPECTED_SESSION = task.session;
		const refused = t.bash(task, cwd);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("Sources: personal/role, -/unset");
		expect(JSON.parse(t.read("reply"))).toEqual(answer);
		expect(counts(t)).toEqual(prior);
		writeFileSync(
			personal,
			JSON.stringify({
				version: 1,
				roles: { architect: { thinking: "off" } },
				groups: {},
			}),
		);
		const onlyThinking = await t.launch(b.api, task);
		expect(onlyThinking.child).toBeNull();
		expect(onlyThinking.answer).toMatchObject({
			kind: "denied",
			reason: "Invalid project settings JSON",
			fix: expect.stringContaining(`${path}:3`),
			model: { value: null, scope: null, source: "unset" },
			thinking: expectedField("off", "role"),
		});
		expect(onlyThinking.answer).not.toHaveProperty("actions");
		const blocked = t.bash(task, cwd);
		expect(blocked.status).toBe(1);
		expect(blocked.stderr).toContain("Sources: -/unset, personal/role");
		expect(JSON.parse(t.read("reply"))).toEqual(onlyThinking.answer);
		expect(counts(t)).toEqual(prior);
	} finally {
		t.cleanup();
	}
}, 60000);

test.each(["personal", "project"] as const)(
	"a %s draft never reaches Pi before save or after a stale refusal, including omitted flags and a fresh refusal",
	async (scope) => {
		const t = lab();
		try {
			const input = t.data;
			const path =
				scope === "project"
					? join(t.cwd, ".pi/agent-models.json")
					: settingsPath(t, digest(t.cwd));
			const edit = await editCard(t, input);
			await edit(
				...(scope === "project" ? ["p", down, down, enter] : []),
				"m",
				"beta",
				enter,
			);
			await assignmentLaunch(t, input, inheritedModel, inheritedThinking, [
				"--model",
				alpha,
				"--thinking",
				"high",
			]);
			const bytes = JSON.stringify({
				version: 1,
				roles: { architect: { model: "pi", thinking: "off" } },
				groups: {},
			});
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, bytes);
			expect(await edit("s", enter, enter)).toContain("The file has changed.");
			expect(readFileSync(path, "utf8")).toBe(bytes);
			await assignmentLaunch(
				t,
				input,
				expectedField(alpha, "role-pi", scope),
				expectedField("off", "role", scope),
				["--thinking", "off"],
			);
			t.env.OFFLINE_MODEL = alpha;
			const before = counts(t);
			const { answer, child } = await t.launch(
				wire(fixtureFacts(t.cwd, t.env)).api,
				input,
			);
			expect(answer).toMatchObject({
				kind: "denied",
				model: expectedField(alpha, "role-pi", scope),
				thinking: expectedField("off", "role", scope),
			});
			expect(child).toBeNull();
			expect(t.bash(input).status).toBe(1);
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
			expect(counts(t)).toEqual(before);
		} finally {
			t.cleanup();
		}
	},
	30000,
);

test("language uses the profile and environment, never changes child arguments or Pi settings", async () => {
	const t = lab();
	try {
		vi.stubEnv("LC_ALL", "ru_RU.UTF-8");
		const before = t.settings();
		const { role: _, ...list } = t.data;
		const app = wire(fixtureFacts(t.cwd, t.env), fixtureModels);
		const panel = (await app.menu(list)).component(vi.fn(), vi.fn());
		t.editor.dispose = panel.dispose;
		expect(panel.render(38).join("")).toMatch(/Агенты 1 +Tab Разделы/);
		for (const key of ["\t", down, down, enter, down, enter]) {
			await panel.handleInput(key);
			panel.render(38);
		}
		expect(panel.render(38).join("")).toMatch(/Agents 1 +Tab Sections/);
		expect(JSON.parse(t.read("profile/agent-models/settings.json"))).toEqual({
			version: 1,
			language: "en",
		});
		await assignmentLaunch(t, t.data, inheritedModel, inheritedThinking, [
			"--model",
			alpha,
			"--thinking",
			"high",
		]);
		expect(t.settings()).toEqual(before);
	} finally {
		t.cleanup();
	}
}, 15000);

test.each([".", "scripts"])(
	"reopening the effective list in %s agrees with independent fields, CLI, argv and child Pi",
	async (folder) => {
		const t = lab();
		try {
			const cwd = join(t.cwd, folder);
			mkdirSync(cwd, { recursive: true });
			t.env.EXPECTED_PROJECT = digest(t.cwd);
			t.write(
				"project/.pi/agents/different.md",
				"---\nname: architect\ndescription: test\ngroup: strong\n---",
			);
			const list = {
				protocolVersion: 1 as const,
				discovery: true as const,
				user: "demo",
				session: "sample",
				cwd,
				assignments: {},
			};
			const input = { ...list, role: "architect" };
			const app = wire(fixtureFacts(cwd, t.env));
			const path = settingsPath(t, t.env.EXPECTED_PROJECT);
			mkdirSync(dirname(path), { recursive: true });
			const empty = { version: 1, groups: {}, roles: {} };
			const unset = <T extends string | null>(value: T) => ({
				scope: null,
				source: "unset" as const,
				value,
				preset: null,
			});
			const group = expectedField("high", "group", "project");
			for (const [defaultModel, level, explicitPi] of [
				["alpha", "low", ["demo/alpha", "low ◆"]],
				["extended", "medium", ["demo/extended ◆", "medium ◆"]],
			] as const) {
				t.write(
					"profile/settings.json",
					JSON.stringify({
						defaultProvider: "demo",
						defaultModel,
						defaultThinkingLevel: level,
					}),
				);
				const inherited = `demo/${defaultModel}`;
				for (const [role, shared, model, thinking, values, sources, flags] of [
					[
						{ model: beta },
						true,
						expectedField(beta, "role"),
						group,
						["demo/beta ◆", "high"],
						["My settings", "Project · strong"],
						["--model", beta, "--thinking", "high"],
					],
					[
						{ thinking: "off" },
						false,
						unset(inherited),
						expectedField("off", "role"),
						[inherited, "off ◆"],
						["Pi default", "My settings"],
						["--thinking", "off"],
					],
					[
						{ model: "pi", thinking: "pi" },
						true,
						expectedField(inherited, "role-pi"),
						expectedField(level, "role-pi"),
						explicitPi,
						["Pi default · My settings", "Pi default · My settings"],
						[],
					],
					[
						{},
						false,
						unset(inherited),
						unset(level),
						[inherited, level],
						["Pi default", "Pi default"],
						[],
					],
				] as const) {
					const bytes = JSON.stringify({
						...empty,
						roles: { architect: role },
					});
					writeFileSync(path, bytes);
					t.write(
						"project/.pi/agent-models.json",
						JSON.stringify(
							shared
								? {
										...empty,
										groups: { strong: { model: alpha, thinking: "high" } },
									}
								: empty,
						),
					);
					const view = await app.menu(list, "en");
					expect(view.response).toMatchObject({
						groups: [
							{ roles: [{ role: "architect", current: { model, thinking } }] },
						],
					});
					const frame = view.component(vi.fn(), vi.fn()).render(160);
					const at = frame.findIndex((s) => s.includes("›   architect"));
					expect(at).toBeGreaterThan(0);
					const heading = frame.find((s) => s.includes("Groups and agents"));
					if (!heading) throw Error("missing heading");
					const left = heading.indexOf("Model"),
						right = heading.indexOf("Thinking");
					const columns = (line: string) => [
						line.slice(left, right).trim(),
						line.slice(right, line.lastIndexOf("│")).trim(),
					];
					expect(columns(frame[at] ?? "")).toEqual(values);
					expect(columns(frame[at + 1] ?? "")).toEqual(sources);
					view.dispose();
					await assignmentLaunch(t, input, model, thinking, [...flags], app);
					expect(readFileSync(path, "utf8")).toBe(bytes);
				}
				t.env.WRONG_FACT = "version";
				const prior = counts(t);
				const unknown = { model: unset(null), thinking: unset(null) };
				const view = await app.menu(list, "en");
				const frame = view.component(vi.fn(), vi.fn()).render(104);
				const at = frame.findIndex((s) => s.includes("›   architect"));
				expect(frame[at]).toMatch(/Unknown +Unknown/);
				expect(frame[at + 1]).toMatch(/Pi default +Pi default/);
				view.dispose();
				await attempts(t, cwd)(input, [null, null], "Unverified");
				expect(await app.api.preview(input)).toMatchObject({
					current: unknown,
				});
				expect(counts(t)).toEqual(prior);
				t.env.WRONG_FACT = "";
			}
		} finally {
			t.cleanup();
		}
	},
	45000,
);

test.each([".", "scripts"])(
	"live session from %s: saved fields, Pi omissions, removal and fresh policy match protocol and child",
	async (dir) => {
		const t = lab();
		try {
			const { createLiveSession } = await import("../src/application/index.js");
			const live = createLiveSession();
			const cwd = join(t.cwd, dir);
			mkdirSync(cwd, { recursive: true });
			const { project: _, ...request } = t.data;
			const input: DiscoveryInput = { ...request, discovery: true, cwd };
			t.env.EXPECTED_PROJECT = digest(t.cwd);
			const facts = fixtureFacts(cwd, t.env);
			const app = wire(facts, fixtureModels, live),
				reader = wire(facts, undefined, live);
			const panel = (await app.menu(input, "en")).component(vi.fn(), vi.fn());
			t.editor.dispose = panel.dispose;
			const press = async (...keys: string[]) => {
				for (const key of keys) {
					await panel.handleInput(key);
					panel.render(104);
				}
				return panel.render(104).join("\n");
			};
			const save = ["s", enter, enter];
			const home = "\x1b[H";
			const check = (
				model: ReturnType<typeof expectedField>,
				thinking: ReturnType<typeof expectedField>,
				argv: string[],
			) => assignmentLaunch(t, input, model, thinking, argv, reader, true);
			expect(
				await press(
					enter,
					"p",
					down,
					enter,
					"m",
					"beta",
					enter,
					"t",
					home,
					down,
					down,
					enter,
					...save,
				),
			).toContain("Saved · This session only");
			const off = expectedField("off", "role", "session"),
				chosen = expectedField(beta, "role", "session");
			await check(chosen, off, ["--model", beta, "--thinking", "off"]);
			const other = wire(facts, undefined, createLiveSession());
			const stale = {
				...input,
				assignments: {
					...input.assignments,
					session: { roles: { architect: { model: beta, thinking: "off" } } },
				},
			};
			expect(await other.api.preview(stale)).toMatchObject({
				current: { model: inheritedModel, thinking: inheritedThinking },
			});
			expect(await other.api.resolveLaunch(stale)).toMatchObject({
				kind: "allowed",
				model: inheritedModel,
				thinking: inheritedThinking,
				actions: { model: send(alpha), thinking: send("high") },
			});
			const rules = join(t.cwd, ".pi/agent-models.rules.json");
			writeFileSync(
				rules,
				JSON.stringify({
					version: 1,
					deniedModels: [beta],
					deniedProviders: [],
				}),
			);
			const before = t.starts();
			const refused = await reader.api.resolveLaunch(input);
			expect(refused).toMatchObject({
				kind: "denied",
				model: chosen,
				thinking: off,
				reason: expect.stringMatching(/denied/),
				fix: expect.any(String),
			});
			expect(refused).not.toHaveProperty("actions");
			const attempt = await reader.sessionOverlay(input);
			if (attempt.kind === "denied") throw Error(attempt.reason);
			const denied = t.connected(input, attempt.value);
			expect(denied.status).toBe(1);
			expect(JSON.parse(denied.reply ?? "")).toEqual(refused);
			expect(t.starts()).toEqual(before);
			rmSync(rules);
			await press("m", home, enter, ...save);
			const follow = expectedField(alpha, "role-pi", "session");
			await check(follow, off, ["--thinking", "off"]);
			await press("t", home, enter, ...save);
			await check(follow, expectedField("low", "role-pi", "session"), []);
			await press("t", home, down, enter, ...save);
			await check(follow, inheritedThinking, ["--thinking", "high"]);
			await press("m", home, down, enter, ...save);
			await check(inheritedModel, inheritedThinking, [
				"--model",
				alpha,
				"--thinking",
				"high",
			]);
			expect(await reader.sessionOverlay(input)).toEqual({
				kind: "overlay",
				value: undefined,
			});
			live.shutdown();
			expect(existsSync(settingsPath(t, digest(t.cwd)))).toBe(false);
		} finally {
			t.cleanup();
		}
	},
	30000,
);

test("connected custom catalog: saved group beats personal role, a role exception wins and omitted fields need fresh proof", async () => {
	const t = lab(false);
	try {
		const { createLiveSession } = await import("../src/application/index.js");
		const live = createLiveSession();
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const catalogDir = join(t.cwd, "custom");
		const sub = join(t.cwd, "scripts");
		mkdirSync(catalogDir);
		mkdirSync(sub);
		writeFileSync(
			join(catalogDir, "helper.md"),
			"---\nname: architect\ndescription: test\ngroup: strong\n---",
		);
		const request: DiscoveryInput = {
			protocolVersion: 1,
			discovery: true,
			projectRoot: t.cwd,
			catalogDir,
			cwd: t.cwd,
			role: "architect",
			session: "sample",
			user: "demo",
			assignments: {
				personal: { roles: { architect: { model: alpha, thinking: "high" } } },
			},
		};
		async function save(keys: string[]) {
			const app = wire(fixtureFacts(t.cwd, t.env), fixtureModels, live);
			const view = await app.menu(request, "en");
			try {
				const panel = view.component(vi.fn(), vi.fn());
				let frame = "";
				for (const key of keys) {
					await panel.handleInput(key);
					frame = panel.render(104).join("\n");
				}
				expect(frame).toContain("Saved · This session only");
			} finally {
				view.dispose();
			}
		}
		const choose = ["p", down, enter];
		const confirm = ["s", enter, enter];
		await save([groupKey, ...choose, "m", "beta", enter, ...confirm]);
		for (const cwd of [t.cwd, sub]) {
			await assignmentLaunch(
				t,
				{ ...request, cwd },
				expectedField(beta, "group", "session"),
				expectedField("high", "role"),
				["--model", beta, "--thinking", "high"],
				wire(fixtureFacts(cwd, t.env), undefined, live),
				true,
			);
		}
		await save([
			enter,
			...choose,
			"m",
			"\x1b[H",
			enter,
			"t",
			"\x1b[H",
			enter,
			...confirm,
		]);
		const reader = wire(fixtureFacts(t.cwd, t.env), undefined, live);
		await assignmentLaunch(
			t,
			request,
			expectedField(alpha, "role-pi", "session"),
			expectedField("low", "role-pi", "session"),
			[],
			reader,
			true,
		);
		const before = counts(t);
		const panels = t.read("panels");
		expect(panels).toBe("panel\npanel\npanel\n");
		for (const issue of [
			"offline",
			"untrusted",
			"unverified",
			"incompatible",
		]) {
			expect(await reader.api.preview(request)).toMatchObject({
				current: { model: { value: alpha }, thinking: { value: "low" } },
			});
			t.env.OFFLINE_MODEL = issue === "offline" ? alpha : "";
			t.env.CHILD_TRUST = issue === "untrusted" ? "unknown" : "confirmed";
			t.env.WRONG_FACT = issue === "unverified" ? "version" : "";
			if (issue === "incompatible")
				t.write(
					"profile/settings.json",
					JSON.stringify({
						defaultProvider: "demo",
						defaultModel: "plain",
						defaultThinkingLevel: "high",
					}),
				);
			const snapshot = await reader.sessionOverlay(request);
			if (snapshot.kind === "denied") throw Error(snapshot.reason);
			const refusal = await reader.api.resolveLaunch(request);
			expect(refusal).toMatchObject({
				kind: "denied",
				reason: expect.any(String),
				fix: expect.any(String),
			});
			expect(refusal).not.toHaveProperty("actions");
			const result = t.connected(request, snapshot.value);
			expect(result.status).toBe(1);
			expect(JSON.parse(result.reply ?? "")).toEqual(refusal);
			expect(counts(t)).toEqual(before);
			expect(t.read("panels")).toBe(panels);
			t.env.OFFLINE_MODEL = "";
			t.env.WRONG_FACT = "";
			t.env.CHILD_TRUST = "confirmed";
		}
	} finally {
		t.cleanup();
	}
}, 30000);

test("connected preview uses the launch overlay; the declared standalone CLI ignores it", () => {
	const t = lab();
	try {
		const { project: _, ...request } = t.data;
		const input = JSON.stringify({
			...request,
			discovery: true,
			assignments: {
				session: { roles: { architect: { model: alpha, thinking: "high" } } },
			},
		});
		const project = digest(t.cwd);
		t.env.EXPECTED_PROJECT = project;
		const cli = buildPath(".", pkg.bin["pi-agent-models"], "bin.js");
		function run(...args: string[]) {
			const result = t.run(process.execPath, args, input);
			return { status: result.status, response: JSON.parse(result.stdout) };
		}
		const standalone = (command: string) => run(cli, command);
		const connected = (command: string) =>
			run(t.env.MODEL_CLI, "--connected", command);
		const preview = standalone("preview");
		const launch = standalone("resolve-launch");
		expect(preview).toMatchObject({
			status: 0,
			response: {
				current: { model: { value: alpha }, thinking: { value: "high" } },
			},
		});
		expect(launch).toMatchObject({
			status: 1,
			response: {
				kind: "denied",
				model: { value: alpha },
				thinking: { value: "high" },
			},
		});
		const layer = { groups: { strong: { model: beta, thinking: "off" } } };
		const overlay = JSON.stringify({
			protocolVersion: 1,
			project,
			assignments: layer,
		});
		Object.assign(t.env, { PI_AGENT_MODELS_SESSION_OVERLAY: overlay });
		const fields = {
			model: expectedField(beta, "group", "session"),
			thinking: expectedField("off", "group", "session"),
		};
		expect(connected("preview")).toMatchObject({
			status: 0,
			response: { kind: "preview", current: fields },
		});
		expect(connected("resolve-launch")).toMatchObject({
			status: 0,
			response: { kind: "allowed", ...fields },
		});
		expect(standalone("preview")).toEqual(preview);
		expect(standalone("resolve-launch")).toEqual(launch);
		Object.assign(t.env, { PI_AGENT_MODELS_SESSION_OVERLAY: "{" });
		for (const command of ["preview", "resolve-launch"]) {
			const denied = connected(command);
			expect(denied).toMatchObject({
				status: 1,
				response: {
					kind: "denied",
					model: { scope: null, value: null },
					thinking: { scope: null, value: null },
				},
			});
		}
	} finally {
		t.cleanup();
	}
});

test("v2 menu selections survive close in linked projects but not shutdown or independent clones", async () => {
	const t = lab();
	try {
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: t.cwd, encoding: "utf8", env: t.env });
		git("init", "-q", "-b", "primary");
		t.write(
			"project/.pi/agents/architect.md",
			"---\nname: architect\ndescription: test\ngroup: strong\n---",
		);
		git("add", ".pi/agents/architect.md");
		git(
			"-c",
			"user.name=Demo",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"Initial",
		);
		const linked = join(t.home, "linked"),
			clone = join(t.home, "clone");
		git("worktree", "add", "-q", "--detach", linked);
		git("clone", "-q", "--local", t.cwd, clone);
		const sub = join(linked, "scripts");
		mkdirSync(sub);
		const location = await findProject({ cwd: sub });
		if ("error" in location) throw Error();
		t.env.EXPECTED_PROJECT = location.project;
		const named = (id: string) => ({ kind: "named", id });
		const preset = (name: string, model: string, thinking: string) => ({
			name,
			roles: { architect: { model, thinking } },
			groups: {},
		});
		const doc = {
			version: 2,
			roles: {},
			groups: {},
			permanent: named("base"),
			presets: {
				a: preset("One", alpha, "high"),
				b: preset("Two", beta, "pi"),
				base: preset("Base", alpha, "medium"),
			},
		};
		mkdirSync(dirname(location.personalFile), { recursive: true });
		writeFileSync(location.personalFile, JSON.stringify(doc));
		const { createLiveSession } = await import("../src/application/index.js");
		const live = createLiveSession();
		const first = wire(fixtureFacts(t.cwd, t.env), fixtureModels, live);
		const second = wire(
			fixtureFacts(sub, t.env),
			fixtureModels,
			createLiveSession(),
		);
		const request = {
			protocolVersion: 2 as const,
			discovery: true as const,
			user: "demo",
			session: "sample",
			assignments: {},
		};
		async function toggle(
			app: typeof first,
			cwd: string,
			n: number,
			command = "Activate for this session only",
		) {
			const view = await app.menu({ ...request, cwd }, "en");
			try {
				const panel = view.component(vi.fn(), vi.fn(), () => 36);
				for (const key of [
					"\t",
					"\x1b[B",
					"\r",
					...Array<string>(4 * (n - 1) + 3).fill("\x1b[B"),
				]) {
					await panel.handleInput(key);
					panel.render(110);
				}
				expect(panel.render(110).join(" ")).toContain(`› ${command}`);
				await panel.handleInput("\r");
				expect(panel.render(110).join(" ")).toContain("› Confirm");
				await panel.handleInput("\r");
				expect(panel.render(110).join(" ")).toContain("Saved");
			} finally {
				view.dispose();
			}
		}
		await toggle(first, t.cwd, 1);
		await toggle(second, sub, 2);
		const role = "architect";
		const a = { ...request, cwd: t.cwd, role },
			b = { ...request, cwd: sub, role };
		expect(await first.api.resolveLaunch(a)).toMatchObject({
			kind: "allowed",
			activePreset: { id: "a", scope: "session" },
			thinking: { value: "high" },
		});
		const expected = {
			kind: "allowed",
			activePreset: { id: "b", scope: "session" },
			thinking: { source: "role-pi", value: "low" },
			actions: { thinking: omit },
		};
		expect(await second.api.resolveLaunch(b)).toMatchObject(expected);
		await toggle(first, t.cwd, 1, "Disable temporary preset");
		expect(await first.api.resolveLaunch(a)).toMatchObject({
			kind: "allowed",
			activePreset: { id: "base", scope: "personal" },
		});
		expect(await second.api.resolveLaunch(b)).toMatchObject(expected);
		await toggle(first, t.cwd, 1);
		live.shutdown();
		const fresh = wire(
			fixtureFacts(t.cwd, t.env),
			fixtureModels,
			createLiveSession(),
		);
		expect(await fresh.api.resolveLaunch(a)).toMatchObject({
			kind: "allowed",
			activePreset: { id: "base" },
		});
		expect(await fresh.api.preview({ ...a, cwd: clone })).toMatchObject({
			kind: "preview",
			current: { activePreset: null },
		});
		expect(JSON.parse(readFileSync(location.personalFile, "utf8"))).toEqual(
			doc,
		);
		for (const cwd of [t.cwd, linked, clone])
			expect(git("-C", cwd, "status", "--short", "--ignored")).toBe("");
	} finally {
		t.cleanup();
	}
}, 30000);

test("single model menu replaces two temporary choices; repeated connected launches reveal only the current permanent preset", async () => {
	const t = lab();
	try {
		const { createLiveSession } = await import("../src/application/index.js");
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const sub = join(t.cwd, "src");
		mkdirSync(sub);
		const location = await findProject({ cwd: sub });
		if ("error" in location) throw Error();
		mkdirSync(join(t.home, "profile/agent-models/projects"), {
			recursive: true,
		});
		const base = { kind: "named", id: "p" };
		let raw = JSON.stringify({
			version: 2,
			roles: {},
			groups: {},
			permanent: { kind: "named", id: "old" },
			presets: {
				old: {
					name: "Previous",
					groups: { strong: { model: beta, thinking: "low" } },
					roles: {},
				},
				p: {
					name: "Atlas",
					groups: { strong: { model: alpha, thinking: "high" } },
					roles: {},
				},
			},
		});
		writeFileSync(location.personalFile, raw);
		const live = createLiveSession();
		live.replace(
			location,
			0,
			{},
			{ temporary: { kind: "named", id: "old" }, pause: false },
		);
		const list = {
			protocolVersion: 2 as const,
			discovery: true as const,
			user: "demo",
			session: "sample",
			catalog: { architect: "strong" },
			assignments: {},
		};
		const down = "\x1b[B",
			enter = "\r",
			end = "\x1b[F";
		async function apply(
			app: ReturnType<typeof wire>,
			cwd: string,
			keys: string[],
		) {
			const view = await app.menu({ ...list, cwd }, "en");
			try {
				const panel = view.component(vi.fn(), vi.fn(), () => 36);
				for (const key of keys) {
					await panel.handleInput(key);
					panel.render(104);
				}
				expect(panel.render(104).join(" ")).toContain("› Confirm");
				if (keys[0] === "\x1b[H")
					expect(panel.render(104).join(" ")).toContain("Atlas");
				await panel.handleInput(enter);
				expect(panel.render(104).join(" ")).toContain("Saved");
			} finally {
				view.dispose();
			}
		}
		for (const [cwd, level] of [
			[t.cwd, "off"],
			[sub, null],
			[t.cwd, "high"],
		] as const) {
			const permanent = level === "high";
			if (permanent) {
				raw = JSON.stringify({ ...JSON.parse(raw), permanent: base });
				writeFileSync(location.personalFile, raw);
			}
			const app = wire(fixtureFacts(cwd, t.env), fixtureModels, live);
			await apply(
				app,
				cwd,
				permanent
					? ["\x1b[H", enter]
					: [
							"\t",
							down,
							down,
							enter,
							"\t",
							down,
							enter,
							down,
							enter,
							down,
							enter,
							down,
							enter,
							...(level ? [down, enter, down, enter] : []),
							end,
							enter,
						],
			);
			const input = { ...list, cwd, role: "architect" };
			const preview = await app.api.preview(input),
				answer = await app.api.resolveLaunch(input);
			const model = permanent ? alpha : beta;
			const expected = {
				activePreset: permanent
					? { ...base, scope: "personal", name: "Atlas" }
					: { kind: "forceAllModel", scope: "session" },
				model: { value: model, source: permanent ? "group" : "forceAllModel" },
				thinking: {
					source: permanent ? "group" : level ? "forceAllModel" : "unset",
					value: level ?? "low",
				},
			};
			expect(preview).toMatchObject({ kind: "preview", current: expected });
			expect(answer).toMatchObject({ kind: "allowed", ...expected });
			const overlay = await app.sessionOverlay(input);
			if (overlay.kind === "denied") throw Error(overlay.reason);
			if (permanent) expect(overlay.value).toBeUndefined();
			const result = t.connected(input, overlay.value);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.reply ?? "")).toEqual(answer);
			expect(result.observation.argv).toEqual([
				...service,
				"--model",
				model,
				...(level ? ["--thinking", level] : []),
			]);
			expect(observed(result)).toEqual([model, level ?? "low"]);
			expect(readFileSync(location.personalFile, "utf8")).toBe(raw);
		}
		expect(t.read("requests")).toBe("");
	} finally {
		t.cleanup();
	}
}, 30000);
test("single model permanent forecast and both launchers retain only the session Thinking exception, including failed disable", async () => {
	const t = lab();
	try {
		const { createLiveSession } = await import("../src/application/index.js");
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const cwd = t.cwd;
		const location = await findProject({ cwd });
		if ("error" in location) throw Error();
		const live = createLiveSession();
		live.replace(location, 0, { roles: { architect: { thinking: "high" } } });
		const app = wire(fixtureFacts(cwd, t.env), fixtureModels, live);
		const list = {
			protocolVersion: 2 as const,
			cwd,
			discovery: true as const,
			user: "demo",
			session: "sample",
			catalog: { architect: "strong", "code-reviewer": "strong" },
			assignments: {},
		};
		const view = await app.menu(list, "en");
		try {
			const panel = view.component(vi.fn(), vi.fn(), () => 49);
			const press = async (...keys: string[]) => {
				for (const key of keys) {
					await panel.handleInput(key);
					panel.render(160);
				}
				return panel.render(160).join("\n");
			};
			const enter = "\r",
				down = "\x1b[B";
			const forecast = await press(
				"\t",
				down,
				down,
				enter,
				enter,
				down,
				enter,
				"\x1b[F",
				enter,
			);
			expect(forecast).toContain("Exceptions · Model 0 · Thinking 1");
			expect(forecast).toMatch(
				/architect[\s\S]*high · Role · This session only/,
			);
			expect(forecast).toMatch(
				/code-reviewer[\s\S]*low · Pi default · One model for all/,
			);
			expect(await press(enter)).toContain("Saved");
			const verify = async () => {
				for (const role of Object.keys(list.catalog)) {
					const input = { ...list, role };
					const exception = role === "architect";
					const fields = {
						model: { value: beta, source: "forceAllModel", scope: "personal" },
						thinking: exception
							? { source: "role", scope: "session", value: "high" }
							: { source: "unset", scope: null, value: "low" },
					};
					expect(await app.api.preview(input)).toMatchObject({
						kind: "preview",
						current: fields,
					});
					const answer = await app.api.resolveLaunch(input);
					expect(answer).toMatchObject({ kind: "allowed", ...fields });
					const overlay = await app.sessionOverlay(input);
					if (overlay.kind === "denied") throw Error();
					const result = t.connected(input, overlay.value);
					expect(result.status, result.stderr).toBe(0);
					expect(JSON.parse(result.reply ?? "")).toEqual(answer);
					expect(result.observation.argv).toEqual([
						...service,
						"--model",
						beta,
						...(exception ? ["--thinking", "high"] : []),
					]);
					expect(observed(result)).toEqual([beta, exception ? "high" : "low"]);
				}
			};
			await press("\x1b[H", enter, "\x1b");
			await verify();
			const replacement = vi
				.spyOn(storage, "replace")
				.mockResolvedValueOnce("backupFailed");
			try {
				expect(await press(enter, enter)).toContain("Cannot preserve");
			} finally {
				replacement.mockRestore();
			}
			await verify();
			expect(await press(enter)).toContain("Saved");
			expect(
				await app.api.resolveLaunch({ ...list, role: "architect" }),
			).toMatchObject({ activePreset: null });
		} finally {
			view.dispose();
		}
	} finally {
		t.cleanup();
	}
}, 30000);
test("deletion from another session refreshes preview, API and connected Bash on launch and retry", async () => {
	const t = lab();
	try {
		const { createLiveSession } = await import("../src/application/index.js");
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const sub = join(t.cwd, "src");
		mkdirSync(sub);
		const location = await findProject({ cwd: sub });
		if ("error" in location) throw Error();
		const first = createLiveSession(),
			second = createLiveSession();
		const request = {
			protocolVersion: 2 as const,
			discovery: true as const,
			user: "demo",
			session: "sample",
			assignments: {},
		};
		const named = { kind: "named" as const, id: "p" };
		const preset = {
			name: "Atlas",
			groups: {},
			roles: { architect: { thinking: "high" } },
		};
		mkdirSync(dirname(location.personalFile), { recursive: true });
		writeFileSync(
			location.personalFile,
			JSON.stringify({
				version: 2,
				roles: {},
				groups: {},
				permanent: null,
				presets: { p: preset },
			}),
		);
		first.replace(location, 0, {}, { temporary: named, pause: false });
		const reader = wire(fixtureFacts(sub, t.env), fixtureModels, first);
		const writer = wire(fixtureFacts(t.cwd, t.env), fixtureModels, second);
		const input = {
			...request,
			cwd: sub,
			role: "architect",
			catalog: { architect: "strong" },
		};
		expect(await reader.api.resolveLaunch(input)).toMatchObject({
			activePreset: { id: "p" },
			thinking: { value: "high" },
		});
		const view = await writer.menu({ ...request, cwd: t.cwd }, "en");
		try {
			const panel = view.component(vi.fn(), vi.fn(), () => 36);
			const down = "\x1b[B",
				enter = "\r";
			for (const key of [
				"\t",
				down,
				enter,
				down,
				down,
				down,
				down,
				down,
				enter,
				down,
				down,
				enter,
				down,
				enter,
			]) {
				await panel.handleInput(key);
				panel.render(110);
			}
			expect(panel.render(110).join(" ")).toContain("Preset deleted");
		} finally {
			view.dispose();
		}
		for (const [app, cwd] of [
			[reader, sub],
			[writer, t.cwd],
		] as const) {
			for (let attempt = 0; attempt < 2; attempt++) {
				const data = { ...input, cwd };
				const overlay = await app.sessionOverlay(data);
				if (overlay.kind === "denied") throw Error();
				const expected = {
					activePreset: null,
					model: { value: alpha, source: "unset" },
					thinking: { value: "low", source: "unset" },
				};
				expect(await app.api.preview(data)).toMatchObject({
					current: expected,
				});
				const answer = await app.api.resolveLaunch(data);
				expect(answer).toMatchObject({ ...expected, kind: "allowed" });
				const result = t.connected(data, overlay.value);
				expect(result.status, result.stderr).toBe(0);
				expect(JSON.parse(result.reply ?? "")).toEqual(answer);
				expect(result.observation.argv).toEqual(service);
				expect(observed(result)).toEqual([alpha, "low"]);
			}
		}
	} finally {
		t.cleanup();
	}
}, 30000);

test("v2 connected Bash and API agree on named, pause-only, retry and refusal across two live sessions", async () => {
	const t = lab();
	try {
		const { createLiveSession } = await import("../src/application/index.js");
		const project = digest(t.cwd);
		t.env.EXPECTED_PROJECT = project;
		const cwd = join(t.cwd, "src");
		mkdirSync(cwd);
		const location = await findProject({ cwd });
		if ("error" in location) throw Error(location.error);
		const named = { kind: "named" as const, id: "p" };
		const library = {
			version: 2,
			roles: {},
			groups: {},
			permanent: named,
			presets: {
				p: {
					name: "Atlas",
					groups: { strong: { model: beta, thinking: "high" } },
					roles: { architect: { model: "pi" } },
				},
			},
		};
		mkdirSync(join(t.home, "profile/agent-models/projects"), {
			recursive: true,
		});
		const write = () =>
			writeFileSync(location.personalFile, JSON.stringify(library));
		write();
		const request: DiscoveryInput = {
			protocolVersion: 2,
			cwd,
			discovery: true,
			role: "architect",
			user: "demo",
			session: "sample",
			catalog: { architect: "strong" },
			assignments: {},
		};
		const sessions = [createLiveSession(), createLiveSession()];
		for (const [index, live] of sessions.entries()) {
			const first = index === 0;
			const input = { ...request, cwd: first ? cwd : t.cwd };
			const app = wire(fixtureFacts(input.cwd, t.env), fixtureModels, live);
			live.replace(
				location,
				0,
				{},
				{ temporary: first ? named : null, pause: !first },
			);
			const overlay = await app.sessionOverlay(input);
			if (overlay.kind === "denied") throw Error(overlay.reason);
			expect(JSON.parse(overlay.value ?? "")).toEqual({
				protocolVersion: 2,
				project,
				assignments: {},
				pause: !first,
				temporary: first ? named : null,
			});
			const preview = await app.api.preview(input);
			const answer = await app.api.resolveLaunch(input);
			const activePreset = first
				? { ...named, scope: "session", name: "Atlas" }
				: null;
			expect(preview).toMatchObject({
				kind: "preview",
				current: { activePreset },
				proposed: null,
			});
			expect(answer).toMatchObject({
				kind: "allowed",
				activePreset,
				model: { value: alpha, source: first ? "role-pi" : "unset" },
				thinking: {
					source: first ? "group" : "unset",
					value: first ? "high" : "low",
				},
			});
			const result = t.connected(input, overlay.value);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.reply ?? "")).toEqual(answer);
			expect(result.observation.argv).toEqual([
				...service,
				...(first ? ["--thinking", "high"] : []),
			]);
			expect(observed(result)).toEqual([alpha, first ? "high" : "low"]);
		}
		const live = sessions[0];
		if (!live) throw Error();
		const app = wire(fixtureFacts(cwd, t.env), fixtureModels, live);
		expect(await app.api.preview(request)).toMatchObject({
			kind: "preview",
			current: { model: { value: alpha } },
		});
		const rules = join(t.cwd, ".pi/agent-models.rules.json");
		writeFileSync(
			rules,
			JSON.stringify({
				version: 1,
				deniedModels: [alpha],
				deniedProviders: [],
			}),
		);
		const before = counts(t),
			panels = t.read("panels");
		const denied = await app.api.resolveLaunch(request),
			snapshot = await app.sessionOverlay(request);
		if (snapshot.kind !== "overlay") throw Error();
		expect(denied).toMatchObject({
			kind: "denied",
			model: { value: alpha, source: "role-pi" },
		});
		expect(denied).not.toHaveProperty("actions");
		const rejected = t.connected(request, snapshot.value);
		expect(rejected.status).toBe(1);
		expect(JSON.parse(rejected.reply ?? "")).toEqual(denied);
		expect(counts(t)).toEqual(before);
		expect(t.read("panels")).toBe(panels);
		rmSync(rules);
		library.presets.p.name = "Renamed";
		library.presets.p.groups.strong.thinking = "max";
		write();
		const denial = await app.api.resolveLaunch(request);
		expect(denial).toMatchObject({
			kind: "denied",
			activePreset: { name: "Renamed" },
			thinking: { value: "max" },
		});
		const snap = await app.sessionOverlay(request);
		if (snap.kind === "denied") throw Error();
		expect(t.connected(request, snap.value).status).toBe(1);
		live.replace(location, 1, {
			roles: { architect: { model: beta, thinking: "high" } },
		});
		writeFileSync(location.personalFile, "{");
		const masked = await app.sessionOverlay(request);
		if (masked.kind === "denied") throw Error();
		const broken = await app.api.resolveLaunch(request);
		expect(broken).toMatchObject({
			kind: "denied",
			activePreset: null,
			model: { source: "unset" },
		});
		const refused = t.connected(request, masked.value);
		expect(refused.status).toBe(1);
		expect(JSON.parse(refused.reply ?? "")).toEqual(broken);
		expect(t.read("panels")).toBe("panel\npanel\n");
		expect(t.read("requests")).toBe("");
	} finally {
		t.cleanup();
	}
}, 30000);
test("v2 connected preview, Bash and reply validator reject contradictory or ambiguous switches before dispatch", async () => {
	const t = lab();
	try {
		const project = digest(t.cwd);
		t.env.EXPECTED_PROJECT = project;
		const input: DiscoveryInput = {
			protocolVersion: 2,
			discovery: true,
			cwd: t.cwd,
			role: "architect",
			user: "demo",
			session: "sample",
			catalog: { architect: "strong" },
			assignments: {},
		};
		const base = {
			protocolVersion: 2,
			project,
			assignments: {},
			pause: true,
			temporary: null,
		};
		const app = wire(fixtureFacts(t.cwd, t.env));
		async function preview(raw: string) {
			const lines: string[] = [];
			await app.connectedCli(raw)(
				["preview"],
				(async function* () {
					yield JSON.stringify(input);
				})(),
				(s) => lines.push(s),
				() => {},
			);
			return JSON.parse(lines.join(""));
		}
		for (const raw of [
			'{"pa\\u0075se":false,' + JSON.stringify(base).slice(1),
			...[
				{ ...base, pause: false },
				{ ...base, pause: undefined },
				{ ...base, temporary: undefined },
				{ ...base, protocolVersion: 1 },
				{ ...base, project: "0".repeat(64) },
				{ ...base, temporary: { kind: "named", id: "p", name: "bad" } },
				{ ...base, assignments: { groups: { other: { thinking: "max" } } } },
			].map((x) => JSON.stringify(x)),
		]) {
			expect(await preview(raw)).toMatchObject({
				kind: "denied",
				protocolVersion: 2,
				activePreset: null,
			});
			expect(t.connected(input, raw).status).toBe(1);
		}
		const temporary = { kind: "forceAllModel", model: beta };
		const force = JSON.stringify({ ...base, temporary });
		const ctrl = t.connected(input, force);
		expect(ctrl.status, ctrl.stderr).toBe(0);
		const answer = JSON.parse(ctrl.reply ?? "");
		expect(answer).toMatchObject({
			activePreset: { kind: "forceAllModel", scope: "session" },
			actions: { model: send(beta), thinking: omit },
		});
		expect((await preview(force)).current).toEqual({
			activePreset: answer.activePreset,
			model: answer.model,
			thinking: answer.thinking,
		});
		const explicit = t.connected(
			input,
			JSON.stringify({ ...base, temporary: { ...temporary, thinking: "off" } }),
		);
		expect(explicit.status, explicit.stderr).toBe(0);
		expect(explicit.observation.argv).toEqual([
			...service,
			"--model",
			beta,
			"--thinking",
			"off",
		]);
		const before = counts(t),
			panels = t.read("panels");
		t.env.MODEL_CLI = join(t.home, "reply.mjs");
		const named = { kind: "named", id: "p" };
		const namedReply = {
			...answer,
			activePreset: { ...named, id: "other", name: "Atlas", scope: "session" },
			model: { ...answer.model, preset: "named", source: "role" },
			thinking: { ...answer.thinking, preset: "named" },
		};
		for (const [overlay, reply] of [
			[force, JSON.stringify({ ...answer, protocolVersion: 1 })],
			[force, JSON.stringify({ ...answer, packageVersion: "unknown" })],
			[
				force,
				JSON.stringify({
					...answer,
					actions: {
						...answer.actions,
						thinking: { action: "omit", value: "low" },
					},
				}),
			],
			[
				force,
				JSON.stringify({
					...answer,
					model: { ...answer.model, value: alpha },
					actions: { ...answer.actions, model: send(alpha) },
				}),
			],
			[
				JSON.stringify({ ...base, temporary: named }),
				JSON.stringify(namedReply),
			],
			[
				JSON.stringify(base),
				JSON.stringify({
					...namedReply,
					activePreset: { ...namedReply.activePreset, scope: "personal" },
					model: { ...namedReply.model, scope: "personal" },
				}),
			],
			[force, '{"role":"architect",' + JSON.stringify(answer).slice(1)],
			[force, JSON.stringify(answer).slice(0, -1)],
		] as const) {
			t.write(
				"reply.mjs",
				"process.stdout.write(" + JSON.stringify(reply) + ")",
			);
			expect(t.connected(input, overlay).status).toBe(1);
		}
		expect(counts(t)).toEqual(before);
		expect(t.read("panels")).toBe(panels);
	} finally {
		t.cleanup();
	}
}, 30000);

test("connected Bash refuses malformed or foreign snapshots, overrides, discovery errors and bad replies before a panel", () => {
	const t = lab();
	try {
		const { project: _, ...request } = t.data;
		const input: DiscoveryInput = { ...request, discovery: true };
		const project = digest(t.cwd);
		t.env.EXPECTED_PROJECT = project;
		const valid = {
			protocolVersion: 1,
			project,
			assignments: { roles: { architect: { model: beta } } },
		};
		const raw = JSON.stringify(valid);
		for (const overlay of [
			"",
			"{",
			...[
				{ ...valid, project: "f".repeat(64) },
				{ ...valid, protocolVersion: 2 },
				{ ...valid, cli: "wrong" },
				{ ...valid, assignments: { groups: {} } },
				{
					...valid,
					assignments: {
						roles: { architect: { model: beta }, other: { model: alpha } },
					},
				},
				{
					...valid,
					assignments: {
						groups: { strong: { model: beta }, weak: { model: alpha } },
					},
				},
				{
					...valid,
					assignments: {
						...valid.assignments,
						groups: { weak: { thinking: "low" } },
					},
				},
				{
					...valid,
					assignments: {
						roles: { other: { model: beta } },
						groups: { strong: { thinking: "low" } },
					},
				},
				{ ...valid, assignments: { ...valid.assignments, groups: {} } },
				{
					...valid,
					assignments: { roles: {}, groups: { strong: { model: beta } } },
				},
				{ ...valid, assignments: { roles: { architect: { once: beta } } } },
			].map((item) => JSON.stringify(item)),
		]) {
			const result = t.connected(input, overlay);
			expect(result.status).toBe(1);
			expect(JSON.parse(result.reply ?? "")).toMatchObject({
				kind: "denied",
				reason: expect.any(String),
				fix: expect.any(String),
			});
		}
		expect(t.connected(t.data, raw).status).toBe(1);
		expect(t.connected({ ...input, cwd: t.home }, raw).status).toBe(1);
		expect(t.connected(input, raw, ["--model", beta]).status).toBe(1);
		const override = t.run(
			"/bin/bash",
			[resolve("tests/launch.sh"), ...service, "--model", beta],
			JSON.stringify({ ...input, assignments: {} }),
		);
		expect(override.status).toBe(1);
		expect(t.read("checks")).toBe("");
		t.env.MODEL_CLI = "relative.mjs";
		t.write(
			"project/relative.mjs",
			`import {writeFileSync} from 'node:fs'; writeFileSync('executed','yes');`,
		);
		const relative = t.connected(input, raw);
		expect(relative.status).toBe(1);
		expect(relative.stderr).toContain("Expected an absolute CLI path.");
		expect(existsSync(join(t.cwd, "executed"))).toBe(false);
		t.env.MODEL_CLI = join(t.home, "broken.mjs");
		for (const reply of [
			'{"kind":"allowed"',
			JSON.stringify({ protocolVersion: 2, kind: "allowed" }),
		]) {
			t.write("broken.mjs", `process.stdout.write(${JSON.stringify(reply)})`);
			expect(t.connected(input, raw).status).toBe(1);
		}
		expect(counts(t)).toEqual({ starts: 0, requests: 0, network: "" });
		expect(t.read("panels")).toBe("");
	} finally {
		t.cleanup();
	}
}, 15000);

test("equal display names do not extend provider and full-ID denials to allowed siblings", async () => {
	const t = lab();
	try {
		const { providers } = JSON.parse(t.read("profile/models.json"));
		const named = (id: string) => ({ id, reasoning: true, name: "Same name" });
		providers.demo.models = [named("alpha"), named("beta"), named("beta-plus")];
		providers.other = {
			...providers.demo,
			models: [named("a"), named("family/b")],
		};
		providers.third = { ...providers.demo, models: [named("beta")] };
		t.write("profile/models.json", JSON.stringify({ providers }));
		t.write(
			"project/.pi/agent-models.rules.json",
			JSON.stringify({
				version: 1,
				deniedModels: [beta],
				deniedProviders: ["other"],
			}),
		);
		const check = attempts(t);
		for (const [model, reason] of [
			["other/a", "Provider denied"],
			["other/family/b", "Provider denied"],
			[beta, "Model denied"],
			["demo/beta-plus", undefined],
			["third/beta", undefined],
		] as const)
			await check(assignment(t, { model }), [model, "low"], reason);
		t.env.CHILD_TRUST = "";
		await check(assignment(t, {}), [null, null], "trust");
	} finally {
		t.cleanup();
	}
}, 20000);

test("rules do not cap personal or session xhigh; incompatible and offline are not project denials", async () => {
	const t = lab();
	try {
		const { providers } = JSON.parse(t.read("profile/models.json"));
		providers.demo.models.push({
			id: "advanced",
			reasoning: true,
			thinkingLevelMap: { xhigh: "xhigh" },
		});
		t.write("profile/models.json", JSON.stringify({ providers }));
		t.write(
			"project/.pi/agent-models.rules.json",
			JSON.stringify({
				version: 1,
				deniedModels: [beta],
				deniedProviders: ["other"],
			}),
		);
		const group = { model: "demo/advanced", thinking: "high" };
		for (const scope of ["personal", "session"] as const) {
			const input = {
				...t.data,
				assignments: {
					project: { groups: { strong: group } },
					[scope]: { roles: { architect: { thinking: "xhigh" } } },
				},
			};
			await assignmentLaunch(
				t,
				input,
				expectedField(group.model, "group", "project"),
				expectedField("xhigh", "role", scope),
				["--model", group.model, "--thinking", "xhigh"],
			);
		}
		const check = attempts(t);
		const input = assignment(t, { model: alpha, thinking: "xhigh" });
		await check(input, [alpha, "xhigh"], "Incompatible Thinking");
		t.env.OFFLINE_MODEL = alpha;
		await check(input, [alpha, "xhigh"], "provider offline");
	} finally {
		t.cleanup();
	}
}, 20000);

test.each([
	["unset", null, null],
	["group", "project", null],
	["role", "project", null],
	["role", "personal", null],
	["role", "session", null],
	["role", "personal", "named"],
	["role", "session", "named"],
	["forceAllModel", "personal", "forceAllModel"],
	["forceAllModel", "session", "forceAllModel"],
] as const)(
	"new rules between preview, launch and retry: %s %s %s",
	async (source, scope, preset) => {
		const t = lab();
		try {
			const { createLiveSession } = await import("../src/application/index.js");
			const location = await findProject({ cwd: t.cwd });
			if ("error" in location) throw Error(location.error);
			t.env.EXPECTED_PROJECT = digest(t.cwd);
			const live = createLiveSession();
			const app = wire(fixtureFacts(t.cwd, t.env), fixtureModels, live);
			const input: DiscoveryInput = {
				protocolVersion: 2,
				discovery: true,
				cwd: t.cwd,
				role: "architect",
				session: "sample",
				user: "demo",
				catalog: { architect: "strong" },
				assignments: {},
			};
			const pair = { model: beta, thinking: "off" };
			const layer =
				source === "group"
					? { groups: { strong: pair } }
					: { roles: { architect: pair } };
			if (preset) {
				const choice =
					preset === "named"
						? { kind: preset, id: "p" }
						: { kind: preset, ...pair };
				mkdirSync(join(t.home, "profile/agent-models/projects"), {
					recursive: true,
				});
				writeFileSync(
					location.personalFile,
					JSON.stringify({
						version: 2,
						roles: {},
						groups: {},
						permanent: scope === "personal" ? choice : null,
						presets: {
							p: { name: "Atlas", groups: {}, roles: { architect: pair } },
						},
					}),
				);
				if (scope === "session")
					live.replace(location, 0, {}, { temporary: choice, pause: false });
			} else if (scope === "session") live.replace(location, 0, layer);
			else if (scope) input.assignments[scope] = layer;
			const fields = {
				model: { value: scope ? beta : alpha, source, scope, preset },
				thinking: { value: scope ? "off" : "low", source, scope, preset },
			};
			const path = join(t.cwd, ".pi/agent-models.rules.json");
			// Alpha is Pi's default. A denial of that masked choice must not affect beta.
			const denyDefault = () =>
				writeFileSync(
					path,
					JSON.stringify({
						version: 1,
						deniedProviders: [],
						deniedModels: [alpha],
					}),
				);
			if (scope) denyDefault();
			const view = await app.menu(input, "en");
			expect(view.response).toMatchObject({
				kind: "preview",
				current: fields,
				proposed: null,
			});
			expect(view.response).not.toHaveProperty("current.reason");
			expect(view.response).toEqual(await app.api.preview(input));
			view.dispose();
			for (const provider of [true, false]) {
				writeFileSync(
					path,
					JSON.stringify({
						version: 1,
						deniedProviders: provider ? ["demo"] : [],
						deniedModels: provider ? [] : [fields.model.value],
					}),
				);
				const before = counts(t),
					panels = t.read("panels");
				const { answer, child } = await t.launch(app.api, input);
				expect(answer).toMatchObject({
					kind: "denied",
					packageVersion: pkg.version,
					protocolVersion: 2,
					role: "architect",
					...fields,
					reason: expect.stringContaining(
						provider ? "Provider denied" : "Model denied",
					),
				});
				expect(answer).not.toHaveProperty("actions");
				expect(child).toBeNull();
				const snap = await app.sessionOverlay(input);
				if (snap.kind === "denied") throw Error(snap.reason);
				const refused = t.connected(input, snap.value);
				expect(refused.status).toBe(1);
				expect(JSON.parse(refused.reply ?? "")).toEqual(answer);
				expect(counts(t)).toEqual(before);
				expect(t.read("panels")).toEqual(panels);
				const denied = await app.menu(input, "en");
				expect(denied.response).toEqual(await app.api.preview(input));
				expect(denied.response).toMatchObject({
					current: { ...fields, reason: expect.stringContaining("denied") },
				});
				denied.dispose();
			}
			if (scope) denyDefault();
			else rmSync(path);
			const { answer, child } = await t.launch(app.api, input);
			expect(answer).toMatchObject({ kind: "allowed", ...fields });
			if (!child) throw Error("Missing child");
			const flags = scope ? ["--model", beta, "--thinking", "off"] : [];
			const expected = [fields.model.value, fields.thinking.value];
			expect(observed(child)).toEqual(expected);
			matchArgs(t.starts().at(-1), flags);
			const snap = await app.sessionOverlay(input);
			if (snap.kind === "denied") throw Error(snap.reason);
			const allowed = t.connected(input, snap.value);
			expect(JSON.parse(allowed.reply ?? "")).toEqual(answer);
			expect(allowed.observation.argv).toEqual([...service, ...flags]);
			expect(observed(allowed)).toEqual(expected);
			live.shutdown();
		} finally {
			t.cleanup();
		}
	},
	15000,
);

test("personal recovery keeps independent launch parity and never authorizes a banned backup model", async () => {
	const t = lab();
	const { createLiveSession } = await import("../src/application/index.js");
	const live = createLiveSession();
	try {
		const cwd = join(t.cwd, "src");
		mkdirSync(cwd);
		const project = await findProject({ cwd });
		if ("error" in project) throw Error();
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		const file = project.personalFile;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "{");
		const doc = {
			version: 1,
			roles: { architect: { model: alpha, thinking: "high" } },
			groups: {},
		};
		writeFileSync(file + ".bak", JSON.stringify(doc));
		const policy = join(t.cwd, ".pi/agent-models.rules.json");
		const rules = () =>
			writeFileSync(
				policy,
				JSON.stringify({
					version: 1,
					deniedModels: [alpha],
					deniedProviders: [],
				}),
			);
		rules();
		const input: DiscoveryInput = {
			protocolVersion: 2,
			discovery: true,
			cwd,
			role: "architect",
			user: "demo",
			session: "sample",
			catalog: { architect: "strong" },
			assignments: {},
		};
		const app = wire(fixtureFacts(cwd, t.env), fixtureModels, live);
		const attempt = async (allowed: boolean) => {
			const before = counts(t);
			const menu = await app.menu(input, "en");
			const preview = await app.api.preview(input);
			expect(menu.response).toEqual(preview);
			menu.dispose();
			const { answer, child } = await t.launch(app.api, input);
			const overlay = await app.sessionOverlay(input);
			if (overlay.kind === "denied") throw Error();
			const cli = t.connected(input, overlay.value);
			expect(JSON.parse(cli.reply ?? "")).toEqual(answer);
			if (!allowed) {
				expect(child).toBeNull();
				expect(cli.status).toBe(1);
				expect(counts(t)).toEqual(before);
			} else {
				const fields = {
					model: { scope: "session", value: beta, source: "forceAllModel" },
					thinking: { source: "unset", scope: null, value: "low" },
				};
				expect(preview).toMatchObject({ kind: "preview", current: fields });
				expect(answer).toMatchObject({ kind: "allowed", ...fields });
				if (!child) throw Error();
				expect(observed(child)).toEqual([beta, "low"]);
				expect(cli.observation.argv).toEqual([...service, "--model", beta]);
			}
			return answer;
		};
		await attempt(false);
		live.replace(
			project,
			0,
			{},
			{ temporary: { kind: "forceAllModel", model: beta }, pause: false },
		);
		await attempt(true);
		writeFileSync(policy, "{");
		await attempt(false);
		rules();
		const { role: _, ...list } = input;
		const view = await app.menu({ ...list, cwd: t.cwd }, "en");
		try {
			const panel = view.component(vi.fn(), vi.fn(), () => 36);
			for (const key of ["\x1b[B", "\r", "\x1b[B", "\r"]) {
				panel.render(104);
				await panel.handleInput(key);
			}
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(doc);
		} finally {
			view.dispose();
		}
		await attempt(true);
		live.replace(project, 1, {}, { temporary: null, pause: false });
		expect(await attempt(false)).toMatchObject({
			reason: expect.stringContaining("Model denied"),
		});
	} finally {
		live.shutdown();
		t.cleanup();
	}
}, 45000);

test("rules recovery in two live sessions: no personal or temporary exception after preview, on start or on retry", async () => {
	const t = lab();
	const { createLiveSession } = await import("../src/application/index.js");
	const lives = [createLiveSession(), createLiveSession()];
	try {
		const sub = join(t.cwd, "src");
		mkdirSync(sub);
		const project = await findProject({ cwd: sub });
		if ("error" in project) throw Error(project.error);
		t.env.EXPECTED_PROJECT = digest(t.cwd);
		mkdirSync(dirname(project.personalFile), { recursive: true });
		const personal = JSON.stringify({
			version: 1,
			groups: {},
			roles: { architect: { model: alpha, thinking: "high" } },
		});
		writeFileSync(project.personalFile, personal);
		const clients = lives.map((live, index) => {
			const cwd = index ? sub : t.cwd;
			if (index)
				live.replace(project, 0, {
					roles: { architect: { model: beta, thinking: "off" } },
				});
			const scope = index ? "session" : "personal";
			const input: DiscoveryInput = {
				protocolVersion: 2,
				discovery: true,
				cwd,
				role: "architect",
				session: "sample",
				user: "demo",
				catalog: { architect: "strong" },
				assignments: {},
			};
			const field = (value: string) => ({
				value,
				source: "role",
				scope,
				preset: null,
			});
			return {
				app: wire(fixtureFacts(cwd, t.env), fixtureModels, live),
				input,
				fields: {
					model: field(index ? beta : alpha),
					thinking: field(index ? "off" : "high"),
				},
			};
		});
		const file = join(t.cwd, ".pi/agent-models.rules.json");
		const rules = (deniedModels: string[]) =>
			writeFileSync(
				file,
				JSON.stringify({ version: 1, deniedModels, deniedProviders: [] }),
			);
		rules([]);
		for (const { app, input, fields } of clients) {
			const menu = await app.menu(input, "en");
			expect(menu.response).toEqual(await app.api.preview(input));
			expect(menu.response).toMatchObject({ kind: "preview", current: fields });
			menu.dispose();
		}
		const before = counts(t),
			panels = t.read("panels");
		for (const reason of [
			"Invalid project rules",
			"Cannot read project rules",
		]) {
			rmSync(file);
			if (reason.startsWith("Invalid")) writeFileSync(file, "{");
			else symlinkSync("unresolved", file);
			for (const { app, input, fields } of clients) {
				const preview = await app.api.preview(input);
				expect(preview).toMatchObject({
					kind: "preview",
					current: { ...fields, reason: expect.stringContaining(reason) },
				});
				for (let attempt = 0; attempt < 2; attempt++) {
					const { answer, child } = await t.launch(app.api, input);
					expect(answer).toMatchObject({
						kind: "denied",
						packageVersion: pkg.version,
						protocolVersion: 2,
						role: "architect",
						...fields,
						reason: expect.stringContaining(reason),
					});
					expect(answer).not.toHaveProperty("actions");
					expect(child).toBeNull();
					const overlay = await app.sessionOverlay(input);
					if (overlay.kind === "denied") throw Error(overlay.reason);
					const cli = t.connected(input, overlay.value);
					expect(cli.status).toBe(1);
					expect(JSON.parse(cli.reply ?? "")).toEqual(answer);
					expect(counts(t)).toEqual(before);
					expect(t.read("panels")).toBe(panels);
				}
			}
		}
		rmSync(file);
		rules([beta]);
		for (const { app, input, fields } of clients) {
			const allowed = fields.model.value === alpha;
			const { answer, child } = await t.launch(app.api, input);
			expect(answer).toMatchObject({
				kind: allowed ? "allowed" : "denied",
				...fields,
			});
			const snapshot = await app.sessionOverlay(input);
			if (snapshot.kind === "denied") throw Error(snapshot.reason);
			const cli = t.connected(input, snapshot.value);
			expect(JSON.parse(cli.reply ?? "")).toEqual(answer);
			if (allowed) {
				if (!child) throw Error("Missing child");
				expect(observed(child)).toEqual([alpha, "high"]);
				expect(observed(cli)).toEqual([alpha, "high"]);
				expect(cli.observation.argv).toEqual([
					...service,
					"--model",
					alpha,
					"--thinking",
					"high",
				]);
			} else {
				expect(child).toBeNull();
				expect(cli.status).toBe(1);
				expect(answer).toMatchObject({
					reason: expect.stringContaining("Model denied"),
				});
			}
		}
		expect(readFileSync(project.personalFile, "utf8")).toBe(personal);
		expect(counts(t)).toEqual({ ...before, starts: before.starts + 2 });
	} finally {
		for (const live of lives) live.shutdown();
		t.cleanup();
	}
}, 30000);

test("shared recovery in linked sessions: no fallback on either field, independent launches and Git repair", async () => {
	const t = lab();
	const { createLiveSession } = await import("../src/application/index.js");
	const { default: fixture } = await import("./fixtures/shared-recovery.json", {
		with: { type: "json" },
	});
	const main = createLiveSession(),
		task = createLiveSession();
	try {
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: t.cwd, env: t.env, encoding: "utf8" });
		const path = ".pi/agent-models.json";
		const shared = join(t.cwd, path);
		const valid = JSON.stringify(fixture.project);
		const broken = '{\n"version":1,\n}';
		const policy = join(t.cwd, ".pi/agent-models.rules.json");
		const rules = JSON.stringify(fixture.rules);
		writeFileSync(shared, valid);
		writeFileSync(policy, rules);
		git("init", "-q", "-b", "primary");
		git("add", ".pi");
		git(
			"-c",
			"user.name=Demo",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"Initial",
		);
		const linked = join(t.home, "linked"),
			sub = join(linked, "src");
		git("worktree", "add", "-q", "--detach", linked);
		mkdirSync(sub);
		const project = await findProject({ cwd: sub, suppliedCatalog: true });
		if ("error" in project) throw Error(project.error);
		t.env.EXPECTED_PROJECT = project.project;
		const file = project.personalFile;
		const copy = join(
			project.profile,
			"agent-models/shared",
			`${project.project}.json`,
		);
		mkdirSync(dirname(file), { recursive: true });
		const personal = JSON.stringify({ ...fixture.personal, permanent: null });
		writeFileSync(file, personal);
		const base: DiscoveryInput = {
			protocolVersion: 2,
			discovery: true,
			cwd: t.cwd,
			role: "architect",
			user: "demo",
			session: "sample",
			catalog: { architect: "strong", "code-reviewer": "strong" },
			assignments: {},
		};
		const a = wire(fixtureFacts(t.cwd, t.env), fixtureModels, main);
		const b = wire(fixtureFacts(sub, t.env), fixtureModels, task);
		const linkedInput = { ...base, cwd: sub };
		task.replace(project, 0, {
			roles: { architect: { model: "pi", thinking: "off" } },
		});
		const blocked = async (
			app: typeof a,
			input: DiscoveryInput,
			reason: string,
		) => {
			const before = counts(t),
				panels = t.read("panels");
			const preview = await app.api.preview(input);
			if (preview.kind !== "preview") throw Error(preview.reason);
			expect(preview.current.reason).toContain(reason);
			const { answer, child } = await t.launch(app.api, input);
			expect(answer).toMatchObject({ kind: "denied", ...preview.current });
			expect(answer).not.toHaveProperty("actions");
			expect(child).toBeNull();
			const overlay = await app.sessionOverlay(input);
			if (overlay.kind === "denied") throw Error(overlay.reason);
			const cli = t.connected(input, overlay.value);
			expect(cli.status).toBe(1);
			expect(JSON.parse(cli.reply ?? "")).toEqual(answer);
			expect(counts(t)).toEqual(before);
			expect(t.read("panels")).toBe(panels);
			return answer;
		};
		const independent = () =>
			assignmentLaunch(
				t,
				linkedInput,
				expectedField(alpha, "role-pi", "session"),
				expectedField("off", "role", "session"),
				["--thinking", "off"],
				b,
				true,
			);
		const repaired = () =>
			assignmentLaunch(
				t,
				base,
				expectedField(beta, "role"),
				expectedField("high", "group", "project"),
				["--model", beta, "--thinking", "high"],
				a,
				true,
			);
		writeFileSync(shared, broken);
		const issue = "Invalid project settings JSON";
		expect(await blocked(a, base, issue)).toMatchObject({
			model: expectedField(beta, "role"),
			thinking: { value: null, scope: null },
		});
		expect(existsSync(copy)).toBe(false);
		writeFileSync(shared, valid);
		await repaired();
		expect(readFileSync(copy, "utf8")).toBe(valid);
		writeFileSync(shared, broken);
		expect(await blocked(a, base, issue)).toMatchObject({
			fix: expect.stringContaining(`${shared}:3`),
		});
		expect(
			await blocked(b, { ...linkedInput, role: "code-reviewer" }, issue),
		).toMatchObject({
			model: { value: null, scope: null },
			thinking: expectedField("off", "role"),
		});
		await independent();
		const active = JSON.stringify(fixture.personal);
		writeFileSync(file, active);
		const activePreset = {
			...fixture.personal.permanent,
			name: "Review",
			scope: "personal",
		};
		const thinking = {
			...expectedField("low", "group-pi"),
			preset: "named" as const,
		};
		const model = { ...expectedField(beta, "role"), preset: "named" as const };
		expect(
			await assignmentLaunch(
				t,
				base,
				model,
				thinking,
				["--model", beta],
				a,
				true,
			),
		).toMatchObject({ activePreset });
		const reviewer = { ...base, role: "code-reviewer" };
		const fromPi = {
			value: alpha,
			scope: null,
			source: "unset",
			preset: "named",
		} as const;
		expect(
			await assignmentLaunch(t, reviewer, fromPi, thinking, [], a, true),
		).toMatchObject({ activePreset });
		writeFileSync(
			policy,
			JSON.stringify({ ...fixture.rules, deniedModels: [alpha, beta] }),
		);
		for (const [input, expected] of [
			[base, model],
			[reviewer, fromPi],
		] as const) {
			expect(await blocked(a, input, "Model denied")).toMatchObject({
				activePreset,
				model: expected,
				thinking,
			});
		}
		expect(readFileSync(file, "utf8")).toBe(active);
		expect(readFileSync(shared, "utf8")).toBe(broken);
		writeFileSync(file, "{");
		writeFileSync(policy, "{");
		for (let retry = 0; retry < 2; retry++) {
			await blocked(a, base, "Invalid personal settings JSON");
			await blocked(b, linkedInput, "Invalid project rules");
		}
		writeFileSync(policy, rules);
		await independent();
		expect(readFileSync(file, "utf8")).toBe("{");
		writeFileSync(file, personal);
		expect(readFileSync(shared, "utf8")).toBe(broken);
		expect(readFileSync(copy, "utf8")).toBe(valid);
		git("restore", "--", path);
		await repaired();
		await independent();
		await assignmentLaunch(
			t,
			{ ...linkedInput, role: "code-reviewer" },
			inheritedModel,
			expectedField("off", "role"),
			["--model", alpha, "--thinking", "off"],
			b,
			true,
		);
		expect(readFileSync(file, "utf8")).toBe(personal);
		for (const cwd of [t.cwd, linked])
			expect(git("-C", cwd, "status", "--porcelain", "--ignored")).toBe("");
	} finally {
		main.shutdown();
		task.shutdown();
		t.cleanup();
	}
}, 60000);
