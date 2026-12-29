import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import type { DiscoveryInput, Launch, Preview } from "../src/startup/index.js";
import loader, { locate, settings } from "../src/startup/loader.js";
import { install } from "../src/startup/setup.js";
import { fixtureFacts, fixtureModels } from "./facts.js";
import recovery from "./fixtures/shared-recovery.json" with { type: "json" };

const source = `git:github.com/Maxpceo/pi-agent-models@v${pkg.version}`;
const save = (file: string, obj: unknown) =>
	writeFileSync(file, JSON.stringify(obj));
function fixture() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "install-"))),
		agent = join(home, "profile"),
		root = join(home, "project"),
		release = join(home, "release");
	mkdirSync(agent);
	mkdirSync(root);
	const env = {
		LAB_TEMPORARY: "",
		HOME: home,
		PI_CODING_AGENT_DIR: agent,
		PATH: `${dirname(process.execPath)}:${resolve("node_modules/.bin")}:${process.env.PATH}`,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_GLOBAL: join(home, "fixture.gitconfig"),
		npm_config_offline: "true",
		npm_config_update_notifier: "false",
		npm_config_audit: "false",
		npm_config_fund: "false",
		NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/offline.mjs"))}`,
	};
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	const install = (input: string, cwd = root) =>
		spawnSync(
			process.execPath,
			[
				existsSync(release)
					? join(release, "dist/startup/install.js")
					: resolve("dist/startup/install.js"),
			],
			{ cwd, env, input, encoding: "utf8", timeout: 30000 },
		);
	const trust = new ProjectTrustStore(agent);
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
	function commit(cwd: string, files: Map<string, Buffer>, parent?: string) {
		// Build synthetic, local Git objects without staging the developer checkout.
		const data: Buffer[] = [
			Buffer.from(
				"commit refs/heads/sample\ncommitter Fixture <demo@example.invalid> 1234567890 +0000\ndata 7\nfixture\n",
			),
		];
		if (parent) data.push(Buffer.from(`from ${parent}\n`));
		for (const [name, bytes] of files)
			data.push(
				Buffer.from(`M 100644 inline ${name}\ndata ${bytes.length}\n`),
				bytes,
				Buffer.from("\n"),
			);
		execFileSync("git", ["fast-import", "--quiet"], {
			cwd,
			env,
			input: Buffer.concat(data),
		});
		git(cwd, "reset", "--hard", "sample");
	}
	function prepare(gitProject = true) {
		git(
			home,
			"config",
			"--file",
			env.GIT_CONFIG_GLOBAL,
			`url.${pathToFileURL(release)}.insteadOf`,
			"https://github.com/Maxpceo/pi-agent-models",
		);
		mkdirSync(release);
		git(release, "init", "-q", "-b", "sample");
		const archive = execFileSync(
			"npm",
			["pack", "--silent", "--ignore-scripts", resolve("node_modules/yaml")],
			{ cwd: home, env, encoding: "utf8" },
		).trim();
		const yaml = readFileSync(join(home, archive));
		const files = new Map([
			["yaml.tgz", yaml],
			[
				"package.json",
				Buffer.from(
					JSON.stringify({
						...pkg,
						devDependencies: {},
						dependencies: { yaml: "file:yaml.tgz" },
					}),
				),
			],
		]);
		for (const name of readdirSync("dist", {
			recursive: true,
			encoding: "utf8",
		}))
			if (statSync(join("dist", name)).isFile())
				files.set(`dist/${name}`, readFileSync(join("dist", name)));
		if (gitProject) {
			const path = "dist/startup/menu.js";
			files.set(
				path,
				Buffer.from(`${files.get(path)}\nimport {appendFileSync} from 'node:fs';
				appendFileSync(process.env.HOME + '/menu-loaded', version + '\\n');`),
			);
		} else {
			// The installed menu is read-only. Seed a confirmed in-memory choice once,
			// at the installed wiring seam, without changing its live-session binding.
			const path = "dist/startup/wire.js";
			files.set("dist/startup/base.js", readFileSync(path));
			files.set(
				path,
				Buffer.from(`export {registerMenu} from './base.js';
				import {wire as create} from './base.js';
				import {findProject} from '../infrastructure/index.js';
				let seed = process.env.LAB_TEMPORARY;
				export function wire(facts, models, live) {
					const app = create(facts, models, live);
					if (!seed || !live) return app;
					seed = false;
					return {...app, async menu(input, ...rest) {
						live.replace(await findProject(input), 0, {roles:{architect:{model:'demo/alpha'}}});
						return app.menu(input, ...rest);
					}};
				}`),
			);
		}
		commit(release, files);
		git(release, "tag", `v${pkg.version}`);
		if (gitProject) git(root, "init", "-q", "-b", "sample");
		trust.set(root, true);
		save(join(agent, "settings.json"), {
			lastChangelogVersion: "1.10.0",
			defaultProvider: "demo",
			defaultModel: "alpha",
			defaultThinkingLevel: "low",
		});
		save(join(agent, "models.json"), {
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
		});
	}
	function publishNext(originHead: "original" | "published" = "original") {
		const original = git(release, "rev-parse", "HEAD");
		const manifest = JSON.parse(
			readFileSync(join(release, "package.json"), "utf8"),
		);
		manifest.version = "0.2.0";
		commit(
			release,
			new Map([["package.json", Buffer.from(JSON.stringify(manifest))]]),
			original,
		);
		git(release, "tag", `v${manifest.version}`);
		if (originHead === "original")
			git(release, "checkout", "--detach", "-q", original);
	}
	function commands(cwd: string, offline = false) {
		const result = spawnSync("pi", ["--mode", "rpc", "--no-session"], {
			env: offline ? { ...env, PI_OFFLINE: "1" } : env,
			cwd,
			input: '{"type":"get_commands"}\n',
			encoding: "utf8",
			timeout: 20000,
		});
		expect(result.status, result.stderr).toBe(0);
		const reply = result.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((item) => item.command === "get_commands");
		expect(reply?.success, result.stderr).toBe(true);
		return reply.data.commands.filter(
			(c: { name: string }) => c.name === "agent-models",
		);
	}
	function menu(cwd: string, ...labels: string[]) {
		const result = spawnSync(
			"python3",
			["-I", "-S", resolve("tests/install-terminal.py"), ...labels],
			{
				env: { ...env, PI_OFFLINE: "1" },
				cwd,
				encoding: "utf8",
				timeout: 60000,
			},
		);
		expect(result.status, result.stderr).toBe(0);
	}
	return {
		agent,
		root,
		env,
		home,
		install,
		git,
		release,
		prepare,
		publishNext,
		trust,
		commit,
		commands,
		menu,
		close: () => {
			const blocked = existsSync(join(home, "attempts"));
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
			expect(
				blocked,
				"Unexpected network attempt in offline installation fixture",
			).toBe(false);
		},
	};
}

test("installer names both writes and has no side effects without explicit consent", () => {
	for (const doc of ["README.md", "README.ru.md"])
		expect(readFileSync(doc, "utf8")).toContain(
			'```sh\nnode "$RELEASE/dist/startup/install.js"\n```',
		);
	const t = fixture();
	try {
		writeFileSync(join(t.agent, "settings.json"), '{"example":true}');
		for (const input of ["no\n", "yes please\n", ""]) {
			const result = t.install(input);
			expect(result.stdout).toContain(".pi/settings.json");
			expect(result.stdout).toContain("extensions/agent-models");
			expect(result.stdout).toContain("all projects");
			expect(result.stdout).toContain(`v${pkg.version}`);
			expect(result.status).not.toBe(0);
			expect(readdirSync(t.root)).toEqual([]);
			expect(readdirSync(t.agent)).toEqual(["settings.json"]);
			expect(readFileSync(join(t.agent, "settings.json"), "utf8")).toBe(
				'{"example":true}',
			);
		}
	} finally {
		t.close();
	}
});
const context = (cwd: string) => ({ cwd, isProjectTrusted: () => true });

test.each(["git", "git/github.com/Maxpceo", "git/.gitignore"])(
	"installer leaves redirected destination %s untouched",
	(relative) => {
		const t = fixture();
		try {
			t.prepare();
			const outside = join(t.home, "outside");
			mkdirSync(outside);
			const path = join(t.root, ".pi", relative);
			mkdirSync(dirname(path), { recursive: true });
			symlinkSync(
				relative.endsWith(".gitignore") ? join(outside, "ignore") : outside,
				path,
			);
			const declaration = join(t.root, ".pi/settings.json");
			if (relative === "git/github.com/Maxpceo")
				save(declaration, { packages: [source] });
			const result = t.install("yes\n");
			expect(readdirSync(outside)).toEqual([]);
			expect(result.status).toBe(1);
			if (relative === "git/github.com/Maxpceo")
				expect(readFileSync(declaration, "utf8")).toBe(
					JSON.stringify({ packages: [source] }),
				);
			else expect(existsSync(declaration)).toBe(false);
		} finally {
			t.close();
		}
	},
	30000,
);

test("installer refuses an incompatible loader before changing a new project", () => {
	const t = fixture();
	try {
		t.prepare();
		const loader = join(t.agent, "extensions/agent-models");
		mkdirSync(loader, { recursive: true });
		writeFileSync(join(loader, "other"), "conflict");
		expect(t.install("yes\n").status).toBe(1);
		expect(existsSync(join(t.root, ".pi"))).toBe(false);
		expect(readFileSync(join(loader, "other"), "utf8")).toBe("conflict");
	} finally {
		t.close();
	}
}, 30000);

test("installer never replaces packages changed while Pi installs dependencies", () => {
	const t = fixture();
	try {
		t.prepare();
		const file = join(t.root, ".pi/settings.json");
		mkdirSync(dirname(file));
		save(file, { packages: [] });
		const changed = JSON.stringify({
			packages: ["./other", source.replace("@v0.1.0", "@v0.2.0")],
		});
		const hook = join(t.home, "change.mjs");
		writeFileSync(
			hook,
			`import {writeFileSync} from 'node:fs';
			if (process.argv.includes('install')) {
				writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(changed)});
				writeFileSync(${JSON.stringify(join(t.home, "changed"))}, 'done');
			}`,
		);
		t.env.NODE_OPTIONS += ` --import=${pathToFileURL(hook)}`;
		const result = t.install("yes\n");
		expect(existsSync(join(t.home, "changed"))).toBe(true);
		expect(readFileSync(file, "utf8")).toBe(changed);
		expect(result.status).toBe(1);
	} finally {
		t.close();
	}
}, 30000);

test("pin identity distinguishes similarly named repositories", async () => {
	const t = fixture();
	try {
		const file = join(t.root, ".pi/settings.json");
		mkdirSync(dirname(file));
		const other = source.replace("models@", "models-tools@");
		save(file, { packages: [other] });
		expect((await settings(t.root, t.agent)).source).toBeUndefined();
		save(file, { packages: [other, source] });
		expect((await settings(t.root, t.agent)).source).toBe(source);
	} finally {
		t.close();
	}
});

test("pin identity refuses alternate Git spellings of a conflicting pin", async () => {
	const t = fixture();
	try {
		const file = join(t.root, ".pi/settings.json");
		mkdirSync(dirname(file));
		for (const alias of [
			"git:git@github.com:Maxpceo/pi-agent-models@v0.2.0",
			"https://github.com/Maxpceo/pi-agent-models.git@v0.2.0",
		]) {
			save(file, { packages: [source, { source: alias }] });
			await expect(settings(t.root, t.agent)).rejects.toThrow(
				"Ambiguous release",
			);
		}
	} finally {
		t.close();
	}
});

test("redirected YAML code cannot load through the installed menu or adapters", async () => {
	const t = fixture();
	try {
		t.prepare();
		expect(t.install("yes\n").status).toBe(0);
		const target = await locate(context(t.root));
		const dist = join(target.path, "node_modules/yaml/dist");
		const outside = join(t.home, "yaml");
		const marker = join(t.home, "evaluated");
		renameSync(dist, outside);
		symlinkSync(outside, dist);
		writeFileSync(
			join(outside, "index.js"),
			`require('node:fs').writeFileSync(${JSON.stringify(marker)},'loaded')`,
		);
		const sub = join(t.root, "sub");
		mkdirSync(sub);
		expect(t.commands(sub)).toEqual([]);
		await refused(t, sub);
		expect(existsSync(marker)).toBe(false);
		rmSync(dist);
		renameSync(outside, dist);
		const nested = join(dist, "compose/composer.js");
		renameSync(nested, outside);
		symlinkSync(outside, nested);
		await refused(t, sub);
	} finally {
		t.close();
	}
}, 30000);

function checkTypes(t: Lab, types: string) {
	writeFileSync(
		join(t.home, "consumer.mts"),
		`
		import {preview, resolveLaunch, type DiscoveryInput, type Launch, type Preview} from 'pi-agent-models';
		const input = {discovery:true, protocolVersion:2, user:'demo', session:'sample', role:'architect', cwd:'/project', assignments:{}} as const satisfies DiscoveryInput;
		const result: Launch<2> = await resolveLaunch(input);
		const view: Preview<2> | Extract<Launch<2>, {kind:'denied'}> = await preview(input);
		if (view.kind === 'preview' && result.kind === 'allowed') {
			const pair: (string | null)[] = [view.current.model.value, result.thinking.value];
		}
	`,
	);
	save(join(t.home, "tsconfig.json"), {
		compilerOptions: {
			strict: true,
			module: "NodeNext",
			noEmit: true,
			types: [],
			paths: { "pi-agent-models": [types] },
		},
		files: ["consumer.mts"],
	});
	const result = spawnSync(
		process.execPath,
		[resolve("node_modules/typescript/bin/tsc"), "-p", "."],
		{ cwd: t.home, env: t.env, encoding: "utf8", timeout: 20000 },
	);
	expect(result.status, result.stdout + result.stderr).toBe(0);
}

async function checkRunningPi(t: Lab, change: () => Promise<void>) {
	const start = (model: string, thinking: string) => {
		const child = spawn(
			"pi",
			[
				"--mode",
				"rpc",
				"--no-session",
				"--model",
				`demo/${model}`,
				"--thinking",
				thinking,
			],
			{ cwd: t.root, env: { ...t.env, PI_OFFLINE: "1" } },
		);
		const replies = createInterface({ input: child.stdout });
		return {
			async check() {
				const signal = AbortSignal.timeout(15000);
				child.stdin.write('{"type":"get_state"}\n');
				while (true) {
					const [line] = await once(replies, "line", { signal });
					const reply = JSON.parse(line);
					if (reply.command !== "get_state") continue;
					expect(reply.data).toMatchObject({
						model: { provider: "demo", id: model },
						thinkingLevel: thinking,
					});
					return;
				}
			},
			async stop() {
				replies.close();
				if (child.exitCode === null && child.signalCode === null) {
					const exit = once(child, "exit");
					child.kill("SIGKILL");
					await exit;
				}
			},
		};
	};
	const running: ReturnType<typeof start>[] = [];
	try {
		const defaults = () =>
			JSON.parse(readFileSync(join(t.agent, "settings.json"), "utf8"));
		const before = defaults();
		running.push(start("beta", "off"), start("alpha", "high"));
		for (const child of running) await child.check();
		await change();
		expect(defaults()).toMatchObject(before);
		running.push(start("beta", "low"));
		for (const child of running) await child.check();
	} finally {
		await Promise.all(running.map((child) => child.stop()));
	}
}

test("installation preserves Pi defaults, running chat and agent, and unrelated launches", async () => {
	const t = fixture();
	try {
		t.prepare();
		await checkRunningPi(t, async () => {
			expect(t.install("yes\n").status).toBe(0);
		});
	} finally {
		t.close();
	}
}, 60000);

test("one pinned Git release: real Pi, main and linked roots and subdirectories", async () => {
	const t = fixture();
	try {
		t.prepare();
		t.publishNext();
		const result = t.install("yes\n");
		expect(result.status, result.stderr + result.stdout).toBe(0);
		const declaration = readFileSync(join(t.root, ".pi/settings.json"));
		expect(JSON.parse(declaration.toString()).packages).toEqual([source]);
		expect(readdirSync(join(t.root, ".pi")).sort()).toEqual([
			"git",
			"settings.json",
		]);
		const target = await locate(context(t.root));
		checkTypes(t, target.types);
		expect(target.head.trim()).toBe(
			t.git(t.release, "rev-parse", `v${pkg.version}`),
		);
		t.commit(
			t.root,
			new Map([
				[".pi/settings.json", declaration],
				[
					".pi/agents/a.md",
					Buffer.from(
						"---\nname: architect\ndescription: review\ngroup: strong\n---",
					),
				],
			]),
		);
		const linked = join(t.home, "linked"),
			other = join(t.home, "other");
		t.git(t.root, "worktree", "add", "-q", "-b", "task", linked);
		mkdirSync(other);
		t.git(other, "init", "-q");
		save(join(t.root, ".pi/agent-models.json"), {
			version: 1,
			groups: { strong: { model: "demo/alpha" } },
			roles: { architect: { thinking: "high" } },
		});
		for (const dir of [t.root, linked, other]) {
			t.trust.set(dir, true);
			mkdirSync(join(dir, "sub"));
			for (const cwd of [dir, join(dir, "sub")]) {
				const commands = t.commands(cwd);
				expect(commands).toHaveLength(dir === other ? 0 : 1);
				if (dir !== other) {
					expect(commands[0].description).toContain(pkg.version);
					expect(await locate(context(cwd))).toEqual(target);
				}
				if (dir !== other)
					t.menu(cwd, "architect demo/alpha high", "Project · strong Project");
			}
		}
		const sub = join(linked, "sub");
		const before = t.git(t.root, "status", "--porcelain");
		await checkLaunches(t, sub, undefined, "demo/alpha", "high", [
			"--model",
			"demo/alpha",
			"--thinking",
			"high",
		]);
		expect(t.git(t.root, "status", "--porcelain")).toBe(before);
		const modelFile = join(t.root, ".pi/agent-models.json");
		const group = readFileSync(modelFile);
		save(modelFile, {
			version: 1,
			groups: {},
			roles: { architect: { model: "pi", thinking: "off" } },
		});
		t.menu(sub, "architect Unknown off", "Pi default · Project Project");
		await checkLaunches(t, sub, undefined, "demo/alpha", "off", [
			"--thinking",
			"off",
		]);
		save(join(t.root, ".pi/agent-models.rules.json"), {
			version: 1,
			deniedModels: ["demo/alpha"],
			deniedProviders: [],
		});
		t.menu(
			sub,
			"architect Unknown off",
			"Pi default · Project Project",
			"Cannot verify the model against project rules",
		);
		await checkLaunches(t, sub, undefined, "demo/alpha", "off", null);
		writeFileSync(modelFile, group);
		t.menu(
			sub,
			"architect demo/alpha high",
			"Project · strong Project",
			"Project blocks this model",
		);
		await checkLaunches(t, sub, undefined, "demo/alpha", "high", null);
		const marker = join(t.home, "menu-loaded");
		expect(readFileSync(marker, "utf8")).toContain(pkg.version);
		rmSync(marker);
		const menu = join(target.path, "dist/startup/menu.js");
		const original = readFileSync(menu);
		writeFileSync(menu, `${original}\n// dirty`);
		await refused(t, sub);
		t.menu(sub, "Version mismatch. Check the project pin and installation.");
		expect(existsSync(marker)).toBe(false);
		writeFileSync(menu, original);
		t.trust.set(t.root, false);
		await refused(t, sub);
		expect(t.commands(sub)).toEqual([]);
		t.trust.set(t.root, true);
		t.trust.set(sub, false);
		await refused(t, sub);
		expect(t.commands(sub)).toEqual([]);
		t.trust.set(sub, true);
		const local = (await settings(linked, t.agent)).manager.getInstalledPath(
			source,
			"project",
		);
		if (!local) throw Error("Missing worktree installation");
		t.git(local, "checkout", "--detach", "-q", "v0.2.0");
		expect(t.git(local, "rev-parse", "HEAD")).toBe(
			t.git(t.release, "rev-parse", "v0.2.0"),
		);
		save(join(linked, ".pi/settings.json"), {
			packages: ["git:github.com/Maxpceo/pi-agent-models@v0.2.0"],
		});
		await refused(t, sub);
		await refused(t, linked);
		t.menu(
			linked,
			"Version mismatch. Check the project pin and installation.",
			"Версии не совпадают. Проверьте закреплённый выпуск и установку.",
		);
		expect(existsSync(marker)).toBe(false);
		// Positive control for the same B module under a matching declaration.
		t.git(target.path, "checkout", "--detach", "-q", "v0.2.0");
		save(join(t.root, ".pi/settings.json"), {
			packages: ["git:github.com/Maxpceo/pi-agent-models@v0.2.0"],
		});
		expect(t.commands(sub)).toHaveLength(1);
		expect(readFileSync(marker, "utf8")).toBe("0.2.0\n");
	} finally {
		t.close();
	}
}, 90000);

type Lab = ReturnType<typeof fixture>;
type Catalog = { projectRoot: string; catalogDir: string };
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
const digest = (dir: string) => createHash("sha256").update(dir).digest("hex");
const argv = (t: Lab) =>
	existsSync(join(t.home, "argv"))
		? readFileSync(join(t.home, "argv"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];

function childEnv(t: Lab, cwd: string, catalog?: Catalog) {
	return {
		...t.env,
		PI_OFFLINE: "1",
		PI_BIN: realpathSync("node_modules/.bin/pi"),
		CHILD_TRUST: "confirmed",
		WRONG_FACT: "",
		OFFLINE_MODEL: "",
		EXPECTED_PROJECT: digest(
			catalog?.projectRoot ??
				t.git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
		),
	};
}

async function adapter(
	t: Lab,
	cwd: string,
	catalog: Catalog | undefined,
	mode: "api" | "bash",
) {
	const target = await locate(context(cwd), catalog);
	const env = {
		...childEnv(t, cwd, catalog),
		MODEL_VERSION: target.version,
		VERIFIED_BIN: target.cli,
		MODEL_CLI: resolve("tests/installed-cli.mjs"),
	};
	const base = {
		discovery: true,
		protocolVersion: 2,
		user: "demo",
		session: "sample",
		role: "architect",
		cwd,
		assignments: {},
	} as const;
	const input: DiscoveryInput = catalog ? { ...base, ...catalog } : base;
	if (mode === "bash") {
		const run = (cli: string) =>
			spawnSync("/bin/bash", [resolve("tests/launch.sh"), ...service], {
				cwd,
				env: { ...env, MODEL_CLI: cli },
				input: JSON.stringify(input),
				encoding: "utf8",
				timeout: 15000,
			});
		const denied = run(target.cli);
		expect(denied.status, denied.stderr).toBe(1);
		const read = () => JSON.parse(readFileSync(join(t.home, "reply"), "utf8"));
		const standalone = read();
		const result = run(env.MODEL_CLI);
		const answer = read();
		expect(result.status, result.stderr).toBe(
			answer.kind === "allowed" ? 0 : 1,
		);
		return { standalone, answer };
	}
	const {
		standalone,
		preview,
		answer,
		verified,
	}: {
		standalone: Launch<2>;
		preview: Preview<2>;
		answer: Launch<2>;
		verified: Preview<2>;
	} = JSON.parse(
		execFileSync(
			process.execPath,
			[resolve("tests/installed-api.mjs"), target.api],
			{
				cwd,
				env,
				input: JSON.stringify(input),
				encoding: "utf8",
				timeout: 15000,
			},
		),
	);
	expect(preview).toMatchObject({
		kind: "preview",
		packageVersion: target.version,
	});
	expect(standalone).toMatchObject({
		kind: "denied",
		packageVersion: target.version,
	});
	const cli = execFileSync(process.execPath, [target.cli, "preview"], {
		cwd,
		env,
		input: JSON.stringify(input),
		encoding: "utf8",
	});
	expect(JSON.parse(cli)).toEqual(preview);
	if (preview.kind === "preview")
		expect(standalone).toMatchObject({
			model: preview.current.model,
			thinking: preview.current.thinking,
		});
	expect(verified).toMatchObject({
		kind: "preview",
		packageVersion: target.version,
	});
	if (verified.kind === "preview")
		expect(answer).toMatchObject({
			model: verified.current.model,
			thinking: verified.current.thinking,
		});
	if (
		answer.kind === "allowed" &&
		answer.role === input.role &&
		answer.packageVersion === target.version &&
		answer.protocolVersion === input.protocolVersion
	) {
		const flags = Object.entries(answer.actions).flatMap(([name, a]) =>
			a.action === "send" ? [`--${name}`, a.value] : [],
		);
		execFileSync(process.execPath, [env.PI_BIN, ...service, ...flags], {
			cwd,
			env,
			input: '{"type":"get_state"}\n',
		});
	}
	return { standalone, answer };
}
async function refused(t: Lab, cwd: string, catalog?: Catalog) {
	const before = argv(t);
	await expect(locate(context(cwd), catalog)).rejects.toThrow();
	for (const mode of ["api", "bash"] as const)
		await expect(adapter(t, cwd, catalog, mode)).rejects.toThrow();
	expect(argv(t)).toEqual(before);
}
async function checkLaunches(
	t: Lab,
	cwd: string,
	catalog: Catalog | undefined,
	model: string,
	thinking: string,
	flags: string[] | null,
	version = pkg.version,
	sources: {
		model: Partial<Launch<2>["model"]>;
		thinking: Partial<Launch<2>["thinking"]>;
		activePreset?: Launch<2>["activePreset"];
	} = {
		model: {
			scope: catalog ? "personal" : "project",
			source: catalog ? "role" : thinking === "off" ? "role-pi" : "group",
		},
		thinking: {
			scope: catalog ? null : "project",
			source: catalog ? "unset" : "role",
		},
	},
) {
	const before = argv(t).length;
	const api = await adapter(t, cwd, catalog, "api");
	expect(await adapter(t, cwd, catalog, "bash")).toEqual(api);
	expect(api.answer).toMatchObject(sources);
	expect(api.standalone).toMatchObject(sources);
	if (!flags)
		expect(api.answer).toMatchObject({
			reason: "Model denied by .pi/agent-models.rules.json",
		});
	expect(api.answer).toMatchObject({
		kind: flags ? "allowed" : "denied",
		protocolVersion: 2,
		packageVersion: version,
		role: "architect",
		model: { value: model, ...sources.model },
		thinking: { value: thinking, ...sources.thinking },
	});
	expect(argv(t).slice(before)).toEqual(
		flags
			? [
					[...service, ...flags],
					[...service, ...flags],
				]
			: [],
	);
}

function installRecoveryProject(t: Lab) {
	t.prepare();
	expect(t.install("yes\n").status).toBe(0);
	const files = new Map([
		[".pi/settings.json", readFileSync(join(t.root, ".pi/settings.json"))],
		[".pi/agent-models.json", Buffer.from(JSON.stringify(recovery.project))],
		[
			".pi/agent-models.rules.json",
			Buffer.from(JSON.stringify(recovery.rules)),
		],
	]);
	for (const name of ["architect", "code-reviewer"])
		files.set(
			`.pi/agents/${name}.md`,
			Buffer.from(
				`---\nname: ${name}\ndescription: review\ngroup: strong\n---`,
			),
		);
	// Keep Pi's generated ignore file in the fixture baseline, not the update diff.
	const ignore = t.git(
		t.root,
		"ls-files",
		"--others",
		"--exclude-standard",
		"--",
		"*/.gitignore",
	);
	expect(ignore).toMatch(/^\.pi\/[^\n]+\/\.gitignore$/u);
	files.set(ignore, readFileSync(join(t.root, ignore)));
	t.commit(t.root, files);
}

function checkMenuRelease(
	t: Lab,
	cwd: string,
	version: string,
	offline = false,
) {
	const marker = join(t.home, "menu-loaded");
	rmSync(marker, { force: true });
	expect(t.commands(cwd, offline)).toMatchObject([
		{ description: `pi-agent-models v${version}` },
	]);
	expect(readFileSync(marker, "utf8")).toBe(`${version}\n`);
}

test("first offline start in a fresh worktree verifies the main package or refuses without a child", async () => {
	const t = fixture();
	try {
		installRecoveryProject(t);
		const main = await locate(context(t.root));
		const prepared = join(t.home, "prepared"),
			fresh = join(t.home, "fresh");
		const local = async (dir: string) =>
			(await settings(dir, t.agent)).manager.getInstalledPath(
				source,
				"project",
			);
		for (const dir of [prepared, fresh]) {
			t.git(t.root, "worktree", "add", "-q", "--detach", dir);
			t.trust.set(dir, true);
			if (dir === prepared) {
				expect(t.commands(prepared)).toHaveLength(1);
				expect(await local(prepared)).toBeTruthy();
			} else expect(await local(fresh)).toBeFalsy();
			mkdirSync(join(dir, "sub"));
			for (const cwd of [dir, join(dir, "sub")]) {
				checkMenuRelease(t, cwd, pkg.version, true);
				expect(await locate(context(cwd))).toEqual(main);
				t.menu(
					cwd,
					"architect demo/alpha high",
					"Project · strong Project · strong",
				);
			}
		}
		expect(await local(fresh)).toBeFalsy();
		await checkLaunches(
			t,
			fresh,
			undefined,
			"demo/alpha",
			"high",
			["--model", "demo/alpha", "--thinking", "high"],
			pkg.version,
			{
				model: { scope: "project", source: "group" },
				thinking: { scope: "project", source: "group" },
			},
		);
		renameSync(main.path, join(t.home, "missing"));
		for (const cwd of [fresh, join(fresh, "sub")]) {
			expect(t.commands(cwd, true)).toEqual([]);
			await refused(t, cwd);
		}
		expect(await local(fresh)).toBeFalsy();
	} finally {
		t.close();
	}
}, 90000);

const personal = (agent: string, dir: string) =>
	join(agent, "agent-models/projects", `${digest(join(dir, ".git"))}.json`);

async function editor(
	t: Lab,
	action: "activate" | "edit" | "reopen" | "recovery",
) {
	const target = await locate(context(t.root));
	execFileSync(
		process.execPath,
		[resolve("tests/installed-editor.mjs"), target.api, action],
		{
			cwd: t.root,
			env: { ...childEnv(t, t.root), MODEL_VERSION: target.version },
			timeout: 15000,
		},
	);
}

async function checkSelected(t: Lab, version: string) {
	const sub = join(t.root, "sub");
	const target = await locate(context(sub));
	expect(target.version).toBe(version);
	expect(target.head.trim()).toBe(t.git(t.release, "rev-parse", `v${version}`));
	checkMenuRelease(t, t.root, version);
	checkMenuRelease(t, sub, version, true);
	t.menu(
		sub,
		"architect demo/beta Unknown",
		"Permanent: Review",
		"Preset · My settings Preset · Pi default · My settings",
		"· strong",
	);
	await checkLaunches(
		t,
		sub,
		undefined,
		"demo/beta",
		"low",
		["--model", "demo/beta"],
		version,
		{
			model: { scope: "personal", source: "role", preset: "named" },
			thinking: { scope: "personal", source: "group-pi", preset: "named" },
			activePreset: {
				kind: "named",
				id: "review",
				scope: "personal",
				name: "Review",
			},
		},
	);
}

async function updateSelected(t: Lab) {
	const first = await locate(context(t.root));
	const listed = execFileSync("pi", ["list"], {
		cwd: t.root,
		env: t.env,
		encoding: "utf8",
		timeout: 15000,
	});
	expect(listed).toContain("Project packages:");
	expect(listed).not.toContain("User packages:");
	expect(listed).toContain(source);
	expect(listed).toContain(first.path);
	const pin = join(t.root, ".pi/settings.json");
	const next = source.replace(`@v${pkg.version}`, "@v0.2.0");
	const fetch = "refs/tags/v0.2.0:refs/tags/v0.2.0";
	for (const doc of ["README.md", "README.ru.md"])
		expect(readFileSync(doc, "utf8")).toContain(
			[
				"```sh",
				"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.fetch \\",
				`GIT_CONFIG_VALUE_0=${fetch} \\`,
				`pi update ${next}`,
				"```",
			].join("\n"),
		);
	const updated = readFileSync(pin, "utf8").replace(source, next);
	writeFileSync(pin, updated);
	const update = (offline: boolean) => {
		// With an explicit fetch ref Pi can leave the tag only in FETCH_HEAD.
		// Keep the exact tag locally too, without relaxing loader verification.
		const result = spawnSync("pi", ["update", next], {
			cwd: t.root,
			env: {
				...t.env,
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "remote.origin.fetch",
				GIT_CONFIG_VALUE_0: fetch,
				PI_OFFLINE: offline ? "1" : "0",
			},
			encoding: "utf8",
			timeout: 30000,
		});
		expect(result.status, result.stdout + result.stderr).toBe(0);
	};
	update(true);
	expect(t.git(first.path, "rev-parse", "HEAD")).toBe(first.head.trim());
	await refused(t, t.root);
	t.menu(
		join(t.root, "sub"),
		"Version mismatch. Check the project pin and installation.",
	);
	update(false);
	expect(readFileSync(pin, "utf8")).toBe(updated);
	await checkSelected(t, "0.2.0");
}

test("Pi updates only the selected project's pinned release", async () => {
	const t = fixture();
	try {
		installRecoveryProject(t);
		mkdirSync(join(t.root, "sub"));
		const neighbor = join(t.home, "neighbor");
		t.git(t.home, "clone", "-q", t.root, neighbor);
		t.trust.set(neighbor, true);
		mkdirSync(join(neighbor, "sub"));
		expect(t.install("yes\n", neighbor).status).toBe(0);
		const first = await locate(context(t.root));
		const second = await locate(context(neighbor));
		expect(second.head).toBe(first.head);
		expect(first.path).not.toBe(second.path);
		const file = personal(t.agent, t.root);
		mkdirSync(dirname(file), { recursive: true });
		save(file, { ...recovery.personal, permanent: null });
		save(personal(t.agent, neighbor), {
			version: 1,
			groups: {},
			roles: { architect: { model: "pi", thinking: "off" } },
		});
		await editor(t, "activate");
		const saved = readFileSync(file, "utf8");
		expect(JSON.parse(saved)).toEqual(recovery.personal);
		const status = (dir: string) =>
			t.git(dir, "status", "--porcelain", "--untracked-files=all");
		const snapshot = () =>
			[
				personal(t.agent, neighbor),
				...["settings", "agent-models", "agent-models.rules"].map((name) =>
					join(neighbor, `.pi/${name}.json`),
				),
			].map((file) => readFileSync(file, "utf8"));
		const original = snapshot();
		const checkNeighbor = async () => {
			expect(snapshot()).toEqual(original);
			expect(status(neighbor)).toBe("");
			expect(await locate(context(neighbor))).toEqual(second);
			checkMenuRelease(t, neighbor, pkg.version);
			checkMenuRelease(t, join(neighbor, "sub"), pkg.version, true);
			t.menu(
				neighbor,
				"architect Unknown off",
				"Pi default · My settings My settings",
			);
			await checkLaunches(
				t,
				neighbor,
				undefined,
				"demo/alpha",
				"off",
				["--thinking", "off"],
				pkg.version,
				{
					model: { source: "role-pi", scope: "personal" },
					thinking: { source: "role", scope: "personal" },
				},
			);
		};
		t.publishNext("published");
		const published = t.git(t.release, "rev-parse", "v0.2.0");
		expect(published).not.toBe(first.head.trim());
		for (const project of [first, second])
			expect(t.git(project.path, "ls-remote", "origin", "HEAD")).toBe(
				`${published}\tHEAD`,
			);
		await checkSelected(t, pkg.version);
		await checkNeighbor();
		expect(status(t.root)).toBe("");
		await checkRunningPi(t, async () => {
			await updateSelected(t);
			expect(readFileSync(file, "utf8")).toBe(saved);
			await editor(t, "edit");
		});
		await editor(t, "reopen");
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...recovery.personal,
			roles: { ...recovery.personal.roles, architect: { model: "demo/alpha" } },
		});
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(saved);
		expect(
			JSON.parse(readFileSync(join(t.root, ".pi/agent-models.json"), "utf8")),
		).toEqual(recovery.project);
		expect(status(t.root)).toBe("M .pi/settings.json");
		await checkSelected(t, "0.2.0");
		await checkNeighbor();
		const other = join(t.home, "other");
		mkdirSync(other);
		t.git(other, "init", "-q");
		t.trust.set(other, true);
		expect(t.commands(other, true)).toEqual([]);
		mkdirSync(join(other, "sub"));
		expect(t.commands(join(other, "sub"), true)).toEqual([]);
		const profile = join(t.home, "separate");
		mkdirSync(profile);
		for (const name of ["settings.json", "models.json"])
			writeFileSync(join(profile, name), readFileSync(join(t.agent, name)));
		new ProjectTrustStore(profile).set(t.root, true);
		t.env.PI_CODING_AGENT_DIR = profile;
		vi.stubEnv("PI_CODING_AGENT_DIR", profile);
		t.git(t.release, "checkout", "-q", "--detach", "v0.2.0");
		expect(t.install("yes\n").status).toBe(0);
		t.menu(join(t.root, "sub"), "architect demo/alpha high");
		mkdirSync(dirname(personal(profile, t.root)), { recursive: true });
		writeFileSync(personal(profile, t.root), readFileSync(file));
		await editor(t, "recovery");
		t.env.PI_CODING_AGENT_DIR = t.agent;
		vi.stubEnv("PI_CODING_AGENT_DIR", t.agent);
		const loader = join(t.agent, "extensions/agent-models");
		renameSync(loader, join(t.home, "removed-loader"));
		for (const dir of [t.root, neighbor]) {
			expect(t.commands(dir, true)).toEqual([]);
			expect(t.commands(join(dir, "sub"), true)).toEqual([]);
		}
		expect(snapshot()).toEqual(original);
		expect(await locate(context(neighbor))).toEqual(second);
		expect(status(neighbor)).toBe("");
		expect(status(t.root)).toBe("M .pi/settings.json");
	} finally {
		t.close();
	}
}, 180000);

test("trusted non-Git adapter supplies the root and custom directory before Pi opens the menu", async () => {
	const t = fixture();
	try {
		t.prepare(false);
		const catalog = {
			projectRoot: t.root,
			catalogDir: join(t.root, "orchestra/agents"),
		};
		const sub = join(t.root, "scripts");
		mkdirSync(sub);
		mkdirSync(catalog.catalogDir, { recursive: true });
		writeFileSync(
			join(catalog.catalogDir, "a.md"),
			"---\nname: architect\ndescription: review\ngroup: strong\n---",
		);
		const result = t.install("yes\n");
		expect(result.status, result.stderr).toBe(0);
		expect(t.commands(sub)).toEqual([]);
		await refused(t, sub);
		await refused(t, sub, { ...catalog, catalogDir: t.agent });
		t.trust.set(catalog.catalogDir, false);
		await refused(t, sub, catalog);
		t.trust.set(catalog.catalogDir, true);
		writeFileSync(
			join(t.agent, "extensions/example.js"),
			`export default function(pi){pi.events.on('agent-models:project',respond=>respond(${JSON.stringify(catalog)}))}`,
		);
		const target = await locate(context(t.root), catalog);
		const { wire }: typeof import("../src/startup/wire.js") = await import(
			new URL("./wire.js", pathToFileURL(target.api)).href
		);
		const facts = fixtureFacts(t.root, {
			...t.env,
			PI_BIN: realpathSync("node_modules/.bin/pi"),
			CHILD_TRUST: "confirmed",
			WRONG_FACT: "",
			OFFLINE_MODEL: "",
			EXPECTED_PROJECT: digest(t.root),
		});
		const view = await wire(facts, fixtureModels).menu(
			{
				protocolVersion: 2,
				discovery: true,
				cwd: t.root,
				user: "demo",
				session: "sample",
				...catalog,
				assignments: {},
			},
			"en",
		);
		const panel = view.component(vi.fn(), vi.fn(), () => 27);
		try {
			for (const key of ["arch", "\r", "\r", "beta", "\r", "s", "\r", "\r"]) {
				await panel.handleInput(key);
				panel.render(83);
			}
			expect(panel.render(83).join("\n")).toContain("Saved · My settings");
		} finally {
			panel.dispose();
		}
		for (const cwd of [t.root, sub]) {
			expect(t.commands(cwd)).toHaveLength(1);
			t.menu(cwd, "architect demo/beta", "My settings Pi default");
			await checkLaunches(t, cwd, catalog, "demo/beta", "low", [
				"--model",
				"demo/beta",
			]);
		}
		t.env.LAB_TEMPORARY = "1";
		t.menu(sub, "architect demo/alpha", "This session Pi default");
		t.env.LAB_TEMPORARY = "";
		t.menu(sub, "architect demo/beta", "My settings Pi default");
		const second = join(t.home, "second");
		mkdirSync(second);
		for (const name of ["settings.json", "models.json"])
			writeFileSync(join(second, name), readFileSync(join(t.agent, name)));
		new ProjectTrustStore(second).set(t.root, true);
		t.env.PI_CODING_AGENT_DIR = second;
		expect(t.install("yes\n").status).toBe(0);
		writeFileSync(
			join(second, "extensions/example.js"),
			readFileSync(join(t.agent, "extensions/example.js")),
		);
		t.menu(sub, "architect Unknown Unknown", "Pi default Pi default");
		expect(existsSync(join(t.root, ".pi/agent-models.json"))).toBe(false);
		expect(existsSync(join(sub, ".pi"))).toBe(false);
	} finally {
		t.close();
	}
}, 95000);

function registration(
	cwd: string,
	responses: unknown[] = [],
	duplicate = false,
) {
	let start:
		| ((event: SessionStartEvent, ctx: ExtensionContext) => Promise<void>)
		| undefined;
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const emit = vi.fn((_name: string, reply: (value: unknown) => void) => {
		for (const response of responses) reply(response);
	});
	const api = {
		registerCommand,
		events: { emit },
		getCommands: () => (duplicate ? [{ name: "agent-models" }] : []),
		on: (event: string, handler: typeof start) => {
			if (event === "session_start") start = handler;
		},
	};
	loader(api as unknown as ExtensionAPI);
	const notify = vi.fn();
	const ctx = {
		...context(cwd),
		ui: { notify },
	} as unknown as ExtensionCommandContext;
	return {
		start: () => start?.({ type: "session_start", reason: "startup" }, ctx),
		registerCommand,
		notify,
		emit,
		open: () => registerCommand.mock.calls[0]?.[1].handler("", ctx),
	};
}

test("loader and both adapters fail closed on ambiguous pins, redirected paths, stale or edited builds and lost trust", async () => {
	const t = fixture();
	try {
		t.prepare();
		t.publishNext();
		t.trust.set(t.root, false);
		expect(t.install("yes\n").status).toBe(1);
		expect(existsSync(join(t.root, ".pi/settings.json"))).toBe(false);
		t.trust.set(t.root, true);
		expect(t.install("yes\n").status).toBe(0);
		const target = await locate(context(t.root));
		const profile = join(t.agent, "extensions/agent-models");
		const contents = readdirSync(profile, {
			recursive: true,
			encoding: "utf8",
		}).sort();
		expect(contents).toEqual([
			"infrastructure",
			"infrastructure/index.js",
			"infrastructure/paths.js",
			"package.json",
			"startup",
			"startup/loader.js",
		]);
		rmSync(profile, { recursive: true });
		await install(context(t.root));
		await install(context(t.root));
		expect(
			readdirSync(profile, { recursive: true, encoding: "utf8" }).sort(),
		).toEqual(contents);
		writeFileSync(join(profile, "startup/loader.js"), "different");
		await expect(install(context(t.root))).rejects.toThrow("Different loader");
		expect(readFileSync(join(profile, "startup/loader.js"), "utf8")).toBe(
			"different",
		);
		const duplicate = registration(t.root, [], true);
		await duplicate.start();
		expect(duplicate.registerCommand).not.toHaveBeenCalled();
		expect(duplicate.emit).not.toHaveBeenCalled();
		for (const answers of [
			[null],
			[{}, {}],
			[{ projectRoot: t.root, catalogDir: "relative" }],
		]) {
			const invalid = registration(t.root, answers);
			await invalid.start();
			expect(invalid.registerCommand).not.toHaveBeenCalled();
		}
		const original = registration(t.root);
		await original.start();
		expect(original.registerCommand).toHaveBeenCalledOnce();
		t.trust.set(t.root, false);
		await original.open();
		expect(original.notify).toHaveBeenCalledWith(expect.any(String), "error");
		t.trust.set(t.root, true);
		await expect(
			locate({ cwd: t.root, isProjectTrusted: () => false }),
		).rejects.toThrow("trust");
		const file = join(t.root, ".pi/settings.json");
		for (const value of [
			`${source}\n`,
			`${source}junk`,
			source.replace("@v0.", "@v00."),
			source.replace("git:", "npm:"),
			source.replace("@v0.1.0", "@latest"),
		]) {
			save(file, { packages: [value] });
			await expect(settings(t.root, t.agent)).rejects.toThrow();
		}
		save(file, { packages: [source, { source }] });
		await refused(t, t.root);
		writeFileSync(file, `{"packages":[],"packag\\u0065s":["${source}"]}`);
		await refused(t, t.root);
		save(file, { packages: [source] });
		const hidden = join(t.home, "hidden");
		renameSync(target.path, hidden);
		await refused(t, t.root);
		symlinkSync(hidden, target.path);
		await refused(t, t.root);
		rmSync(target.path);
		renameSync(hidden, target.path);
		t.git(target.path, "checkout", "--detach", "-q", "v0.2.0");
		await refused(t, t.root);
		const stale = registration(t.root);
		await stale.start();
		await stale.open();
		expect(stale.notify).toHaveBeenCalledWith(
			expect.stringContaining("Version mismatch."),
			"error",
		);
		t.git(target.path, "checkout", "--detach", "-q", `v${pkg.version}`);
		writeFileSync(target.api, 'throw Error("not an entry")');
		await refused(t, t.root);
		const bad = join(t.root, "sub");
		mkdirSync(bad);
		await expect(install(context(bad))).rejects.toThrow("shared root");
	} finally {
		t.close();
	}
}, 30000);
