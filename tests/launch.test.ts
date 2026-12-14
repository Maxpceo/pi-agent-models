import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import type { Input } from "../src/startup/index.js";
import { wire } from "../src/startup/wire.js";
import { fixtureFacts } from "./facts.js";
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
const lab = () => {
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
	for (const name of ["checks", "argv", "attempts"]) write(name, "");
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
		PROFILE: "normal",
		EXPECTED_PROJECT: "example",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/offline.mjs"))}`,
	};
	function profile(scoped = false) {
		env.PROFILE = scoped ? "scoped" : "normal";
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
	const settings = () => [
		read("profile/settings.json"),
		read("profile/models.json"),
	];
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
	const direct = (args: string[], workdir = cwd) =>
		run(process.execPath, [bin, ...service, ...args], rpc, workdir);
	const data: Input = { ...sample, cwd, protocolVersion: 1 };
	function cleanup() {
		try {
			expect(read("attempts")).toBe("");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}
	return {
		read,
		write,
		cwd,
		home,
		env,
		profile,
		settings,
		starts,
		bash,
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
			const facts = fixtureFacts(t.cwd, scoped, "example");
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
				packageVersion: "0.1.0",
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
			expect(lines.slice(1, 6)).toEqual([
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
		const api = wire(fixtureFacts(t.cwd, false, "example")).api;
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
		t.env.MODEL_CLI = resolve("dist/startup/bin.js");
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
		const raw =
			'{"kind":"allowed","protocolVersion":1,"packageVersion":"0.1.0","role":"architect","model":{"source":"group","scope":"project","preset":null,"value":"demo/alpha"},"thinking":{"source":"role","scope":"project","preset":null,"value":"high"},"actions":{"model":{"action":"send","value":"demo/alpha"},"thinking":{"action":"send","value":"high"}}}';
		const unset = raw.replace(
			'"source":"role","scope":"project"',
			'"source":"unset","scope":null',
		);
		const omitted = unset.replace('"send","value":"high"', '"omit"');
		const fakes = [
			raw.slice(0, -1),
			raw + raw,
			raw.replace(":1,", ":2,"),
			raw.replace("0.1.0", "0.2.0"),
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

test("narrow Pi menu, keyboard, and live process isolation", () => {
	const t = lab();
	try {
		const before = t.settings();
		t.write("request.json", JSON.stringify(t.data));
		const result = spawnSync(
			"python3",
			[
				"-B",
				resolve("tests/terminal.py"),
				resolve("tests/extension.mjs"),
				resolve("tests/launch.sh"),
				...service,
			],
			{ cwd: t.cwd, env: t.env, encoding: "utf8", timeout: 65000 },
		);
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		console.log(result.stdout.trim());
		expect(t.settings()).toEqual(before);
	} finally {
		t.cleanup();
	}
}, 70000);

test("baseline: identical in-memory previews and fresh decisions without a model request", async () => {
	const t = lab();
	try {
		const { menu, api } = wire(fixtureFacts(t.cwd, false, "example"));
		const samples = [];
		for (let i = 0; i < 5; i++) {
			const start = performance.now();
			const { component } = await menu(t.data, "en");
			const lines = component(
				() => {},
				() => {},
			).render(38);
			const shown = performance.now();
			const decision = await api.resolveLaunch(t.data);
			const checked = performance.now();
			expect(lines).toContain("Model: demo/alpha");
			expect(decision.kind).toBe("allowed");
			samples.push([shown - start, checked - shown].map((x) => x.toFixed(3)));
		}
		console.log("Baseline ms [render, resolve]", samples);
	} finally {
		t.cleanup();
	}
});

test("custom catalog without project markers: root and subdirectory launch the same declared role", async () => {
	const t = lab();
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
			const { api, menu } = wire(fixtureFacts(cwd, false, id));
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
		const facts = vi.fn(fixtureFacts(cwd, false, id));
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
			expect(view.component(vi.fn(), vi.fn()).render(38)).toContain(
				"Name conflict: architect",
			);
			expect(t.bash(request, cwd).status).toBe(1);
			expect(JSON.parse(t.read("reply"))).toEqual(answer);
			expect(t.read("checks")).toBe("");
			expect(facts).not.toHaveBeenCalled();
			expect(t.starts()).toEqual([]);
			expect(t.read("attempts")).toBe("");
			expect(status()).toEqual(beforeAttempt);
		}
		rmSync(join(roles, "other.md"));
		write("helper.md", "strong");
		const original = status();
		for (const workdir of [linked, cwd]) {
			const bound = wire(fixtureFacts(workdir, false, id));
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
	} finally {
		vi.unstubAllEnvs();
		t.cleanup();
	}
}, 30000);
