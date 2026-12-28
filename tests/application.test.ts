import { expect, test, vi } from "vitest";
import {
	createLiveSession,
	createOperations,
	type Facts,
	type Input,
} from "../src/application/index.js";
import { mockFacts } from "./facts.js";
import sample from "./fixtures/architect.json" with { type: "json" };

const input: Input = { ...sample, protocolVersion: 1 };
const pair = { model: "demo/alpha", thinking: "high" };
const model = {
	value: pair.model,
	source: "group",
	scope: "project",
	preset: null,
};
const thinking = {
	value: "high",
	source: "role",
	scope: "project",
	preset: null,
};
const fields = { model, thinking };
const actions = {
	model: { action: "send", value: pair.model },
	thinking: { action: "send", value: "high" },
};
const context = {
	profile: "/profile",
	attempt: expect.any(Symbol),
	project: "example",
	cwd: "/example",
	role: "architect",
	user: "demo",
	session: "sample",
};
const version = {
	packageVersion: "0.1.0",
	protocolVersion: 1,
	role: "architect",
};
test("current and proposed previews do not authorize a later attempt", async () => {
	const facts = vi
		.fn<Facts>()
		.mockImplementationOnce(mockFacts(pair))
		.mockImplementationOnce(mockFacts({ model: "demo/beta", thinking: "off" }))
		.mockResolvedValue(null);
	const api = createOperations("0.1.0", facts, ports());
	const draft = { project: { roles: { architect: { thinking: "off" } } } };
	const result = await api.preview({ ...input, draft });
	expect(result).toEqual({
		...version,
		kind: "preview",
		current: fields,
		proposed: {
			model: { ...model, scope: null, source: "unset", value: "demo/beta" },
			thinking: { ...thinking, value: "off" },
		},
	});
	expect(facts.mock.calls[1]).toEqual([
		{ model: { action: "omit" }, thinking: { action: "send", value: "off" } },
		context,
	]);
	expect(await api.resolveLaunch(input)).toMatchObject({
		...version,
		kind: "denied",
		...fields,
		reason: expect.any(String),
		fix: expect.any(String),
	});
	expect(facts).toHaveBeenCalledTimes(3);
});
test("a paused check and its response share a single snapshot, the next call is fresh", async () => {
	const source = structuredClone({ ...sample, protocolVersion: 1 as const });
	const wait = Promise.withResolvers<typeof pair>();
	const facts = vi
		.fn<Facts>()
		.mockImplementationOnce(async (...args) =>
			mockFacts(await wait.promise)(...args),
		)
		.mockImplementation(mockFacts({ model: "demo/beta", thinking: "off" }));
	const api = createOperations("0.1.0", facts, ports());
	const pending = api.resolveLaunch(source);
	await vi.waitFor(() => expect(facts).toHaveBeenCalledWith(actions, context));
	source.assignments.project.groups.strong.model = "demo/beta";
	source.assignments.project.roles.architect.thinking = "off";
	source.catalog.architect = "weak";
	source.session = "changed";
	wait.resolve(pair);
	expect(await pending).toEqual({
		...version,
		kind: "allowed",
		...fields,
		actions,
	});
	source.catalog.architect = "strong";
	expect(await api.resolveLaunch(source)).toMatchObject({
		kind: "allowed",
		model: { value: "demo/beta" },
		thinking: { value: "off" },
	});
	expect(facts.mock.calls[1]?.[1].session).toBe("changed");
});
test.each([
	null,
	{ model: "demo/beta", thinking: "high" },
	{ model: "demo/alpha", thinking: "low" },
	{ model: "??", thinking: "" },
])("cannot substitute or authorize unproven facts %j", async (evidence) => {
	const result = await createOperations(
		"0.1.0",
		evidence ? mockFacts(evidence) : async () => null,
		ports(),
	).resolveLaunch(input);
	expect(result).toMatchObject({ kind: "denied", ...fields });
	expect(result).not.toHaveProperty("actions");
});
test.each([
	{ model: "missing-provider", thinking: "high" },
	{ model: "demo//alpha", thinking: "high" },
	{ model: "demo/alpha/", thinking: "high" },
	{ model: "demo/alpha", thinking: "invalid" },
])("malformed proof %j cannot authorize omitted fields", async (evidence) => {
	const facts = vi.fn(mockFacts(evidence));
	const answer = await createOperations("0.1.0", facts, ports()).resolveLaunch({
		...input,
		assignments: {},
	});
	const omit = { action: "omit" };
	expect(facts).toHaveBeenCalledWith({ model: omit, thinking: omit }, context);
	const unset = { source: "unset", scope: null, value: null, preset: null };
	expect(answer).toMatchObject({
		...version,
		kind: "denied",
		model: unset,
		thinking: unset,
		reason: expect.stringMatching(/\S/),
		fix: expect.stringMatching(/\S/),
	});
	expect(answer).not.toHaveProperty("actions");
});
test("failed checks are not launch parameters or diagnostic leaks", async () => {
	const api = createOperations(
		"0.1.0",
		async () => {
			throw Error("private");
		},
		ports(),
	);
	const answer = await api.resolveLaunch(input);
	expect(answer.kind).toBe("denied");
	expect(JSON.stringify(answer)).not.toContain("private");
});

test("non-copyable inputs fail closed", async () => {
	const api = createOperations("0.1.0", mockFacts(pair), ports());
	expect((await api.resolveLaunch({ ...input, cwd: () => "" })).kind).toBe(
		"denied",
	);
});

test("draft and current fields are copied before preview pauses", async () => {
	const draft = {
		personal: { roles: { architect: { model: "demo/beta", thinking: "off" } } },
	};
	const api = createOperations(
		"0.1.0",
		async (a, t) =>
			mockFacts({
				model: a.model.action === "send" ? a.model.value : "demo/alpha",
				thinking: a.thinking.action === "send" ? a.thinking.value : "high",
			})(a, t),
		ports(),
	);
	const pending = api.preview({ ...input, draft });
	draft.personal.roles.architect.model = "demo/alpha";
	expect(await pending).toMatchObject({
		current: fields,
		proposed: { model: { scope: "personal", value: "demo/beta" } },
	});
});

test("ungrouped role does not invent a Pi value and preview explains missing proof", async () => {
	const raw = { ...input, catalog: { architect: null } };
	const api = createOperations("0.1.0", undefined, ports());
	const result = await api.preview(raw);
	expect(result).toMatchObject({
		kind: "preview",
		current: {
			model: { scope: null, source: "unset", value: null },
			thinking,
			reason: "Unverified child pair",
			fix: expect.any(String),
		},
	});
	expect(result).not.toHaveProperty("actions");
});

const discovery = {
	cwd: input.cwd,
	user: input.user,
	session: input.session,
	protocolVersion: 1,
	discovery: true,
	assignments: input.assignments,
} as const;
const project = {
	profile: "/profile",
	project: "digest",
	git: true,
	taskRoot: "/task",
	sharedRoot: "/main",
	catalogDir: "/task/roles",
	personalFile: "/profile/settings",
};
const ports = () => ({
	readRules: vi.fn(
		async (
			_root: string,
		): Promise<{ deniedModels: string[]; deniedProviders: string[] }> => ({
			deniedModels: [],
			deniedProviders: [],
		}),
	),
	findProject: vi.fn(async () => project),
	readCatalog: vi.fn(async () => ({
		entries: [
			{ name: "solo", group: null },
			{ name: "architect", group: "strong" },
			{ name: "review", group: "strong" },
		],
		malformed: ["broken.md"],
	})),
});
test("list describes the entire snapshot with group defaults independent of role exceptions", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	const assignments = {
		project: {
			...sample.assignments.project,
			roles: {
				architect: { thinking: "high" },
				review: { model: "demo/beta" },
				stale: { model: "demo/missing" },
			},
		},
	};
	const pending = api.list({ ...discovery, assignments });
	assignments.project.roles.architect.thinking = "off";
	const result = await pending;
	expect(source.findProject).toHaveBeenCalledExactlyOnceWith({
		cwd: input.cwd,
	});
	expect(source.readCatalog).toHaveBeenCalledExactlyOnceWith(
		project.catalogDir,
	);
	expect(result).toMatchObject({
		kind: "list",
		malformed: ["broken.md"],
		conflicts: [],
		groups: [
			{
				name: "strong",
				header: {
					model,
					thinking: { ...thinking, value: "low", source: "group" },
				},
				roles: [
					{ role: "architect", current: fields },
					{
						role: "review",
						current: {
							model: { ...model, source: "role", value: "demo/beta" },
							thinking: { ...thinking, value: "low", source: "group" },
						},
					},
				],
			},
			{ name: null, header: null, roles: [{ role: "solo" }] },
		],
	});
	expect(JSON.stringify(result)).not.toContain("actions");
	expect(source.readRules).toHaveBeenCalledExactlyOnceWith(project.sharedRoot);
	expect(result).toHaveProperty("rulesStatus", "loaded");
	source.readRules.mockRejectedValueOnce(Error("private"));
	const failed = await api.list({ ...discovery, catalog: {} });
	expect(failed).toMatchObject({
		kind: "list",
		groups: [],
		rulesStatus: { error: "unreadableRules" },
	});
	expect(JSON.stringify(failed)).not.toContain("private");
	expect(source.readRules).toHaveBeenCalledTimes(2);
});
test("each attempt reloads the catalog, refuses conflicts before verification and preserves the actual cwd", async () => {
	const source = ports();
	const facts = vi.fn(mockFacts(pair));
	const api = createOperations("0.1.0", facts, source);
	const request = { ...discovery, role: "architect" };
	expect(await api.preview(request)).toMatchObject({
		kind: "preview",
		current: fields,
	});
	expect(await api.resolveLaunch(request)).toMatchObject({
		kind: "allowed",
		...fields,
	});
	expect(facts).toHaveBeenCalledTimes(2);
	expect(facts).toHaveBeenLastCalledWith(actions, {
		...context,
		project: "digest",
	});
	source.readCatalog.mockResolvedValue({
		entries: [
			{ name: "architect", group: null },
			{ name: "architect", group: "strong" },
		],
		malformed: [],
	});
	for (const result of [
		await api.resolveLaunch(request),
		await api.preview(request),
	]) {
		expect(result).toMatchObject({
			kind: "denied",
			reason: "Ambiguous launch name",
			role: "architect",
		});
		expect(result).not.toHaveProperty("actions");
	}
	expect(await api.list(discovery)).toMatchObject({
		groups: [],
		conflicts: ["architect"],
	});
	expect(source.readCatalog).toHaveBeenCalledTimes(5);
	expect(facts).toHaveBeenCalledTimes(2);
});
test("an explicit catalog replaces discovery, even when empty", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	expect(await api.list({ ...discovery, catalog: {} })).toMatchObject({
		kind: "list",
		groups: [],
	});
	const replacement = { ...discovery, catalog: { manual: null } };
	expect(await api.list(replacement)).toMatchObject({
		groups: [{ name: null, roles: [{ role: "manual" }] }],
	});
	expect(
		await api.preview({ ...replacement, role: "architect" }),
	).toMatchObject({ kind: "denied", reason: "Unknown launch name" });
	expect(await api.preview({ ...replacement, role: "manual" })).toMatchObject({
		kind: "preview",
	});
	expect(source.readCatalog).not.toHaveBeenCalled();
});
test("discovery and explicit project are exclusive, incomplete paths and role-less public requests fail closed", async () => {
	const source = ports();
	const api = createOperations("0.1.0", undefined, source);
	for (const raw of [
		discovery,
		{ ...input, discovery: true },
		{ ...discovery, role: "x", discovery: false },
		{ ...discovery, role: "x", catalogDir: "x" },
		{ ...discovery, role: "x", projectRoot: "x" },
		{ ...discovery, role: "x", catalogDir: "x", projectRoot: "y", catalog: {} },
		{ ...discovery, role: "x", catalog: undefined },
	]) {
		for (const answer of [await api.preview(raw), await api.resolveLaunch(raw)])
			expect(answer).toMatchObject({
				kind: "denied",
				reason: "Invalid request",
			});
	}
	expect(source.findProject).not.toHaveBeenCalled();
});
test("an unavailable catalog or project is not an empty list and does not expose paths", async () => {
	const source = ports();
	source.readCatalog.mockRejectedValue(Error("/private/path"));
	for (const [code, reason] of [
		["git", "Git discovery failed"],
		["main", "Main worktree not verified"],
		["project", "Project root not verified"],
	] as const) {
		const api = createOperations("0.1.0", undefined, {
			...source,
			findProject: async () => ({ error: code }),
		});
		expect(await api.list(discovery)).toMatchObject({ kind: "denied", reason });
	}
	expect(source.readCatalog).not.toHaveBeenCalled();
	const result = await createOperations("0.1.0", undefined, source).list(
		discovery,
	);
	expect(result).toMatchObject({
		kind: "denied",
		reason: "Catalog read failed",
	});
	expect(JSON.stringify(result)).not.toContain("/private");
});

test("an inherited header uses the group pair, not the exceptions or their sources", async () => {
	const facts = vi.fn<Facts>(async (a, t) =>
		mockFacts({
			model: a.model.action === "send" ? a.model.value : "demo/alpha",
			thinking: a.thinking.action === "send" ? a.thinking.value : "low",
		})(a, t),
	);
	const assignments = {
		project: {
			groups: { strong: { model: "pi" } },
			roles: {
				architect: { model: "demo/beta" },
				review: { thinking: "high" },
			},
		},
	};
	const api = createOperations("0.1.0", facts, ports());
	const list = await api.list({
		...discovery,
		assignments,
		catalog: { architect: "strong", review: "strong" },
	});
	expect(list).toMatchObject({
		groups: [
			{
				header: {
					model: { source: "group-pi", value: "demo/alpha" },
					thinking: { source: "unset", value: "low" },
				},
				roles: [
					{ role: "architect", current: { model: { value: "demo/beta" } } },
					{ role: "review", current: { thinking: { value: "high" } } },
				],
			},
		],
	});
	expect(list).not.toHaveProperty("actions");
});

test("explicit catalog still verifies cwd and rereads shared rules on every attempt", async () => {
	const source = ports();
	const api = createOperations("0.1.0", mockFacts(pair), source);
	const raw = { ...input, project: "/not/a/root", assignments: {} };
	const inherited = {
		model: { value: pair.model, source: "unset" },
		thinking: { value: "high", source: "unset" },
	};
	expect(await api.resolveLaunch(raw)).toMatchObject({
		kind: "allowed",
		...inherited,
	});
	source.readRules.mockRejectedValueOnce(Error("private"));
	const failed = await api.resolveLaunch(raw);
	expect(failed).toMatchObject({
		kind: "denied",
		...inherited,
		reason: expect.stringContaining(".pi/agent-models.rules.json"),
	});
	expect(failed).not.toHaveProperty("actions");
	expect(JSON.stringify(failed)).not.toContain("private");
	source.readRules.mockResolvedValueOnce({
		deniedModels: [pair.model],
		deniedProviders: [],
	});
	expect(await api.preview(raw)).toMatchObject({
		kind: "preview",
		current: { ...inherited, reason: expect.stringContaining("Model denied") },
	});
	expect(await api.resolveLaunch(raw)).toMatchObject({
		kind: "allowed",
		...inherited,
	});
	expect(source.readCatalog).not.toHaveBeenCalled();
	expect(source.findProject.mock.calls).toEqual(
		Array(4).fill([{ cwd: input.cwd, suppliedCatalog: true }]),
	);
	expect(source.readRules.mock.calls).toEqual(Array(4).fill(["/main"]));
	const missing = createOperations("0.1.0", mockFacts(pair), {
		...source,
		findProject: async () => ({ error: "project" }),
	});
	expect(await missing.resolveLaunch(input)).toMatchObject({
		kind: "denied",
		...fields,
		reason: "Project root not verified",
	});
	expect(await missing.preview(input)).toMatchObject({
		kind: "preview",
		current: { ...fields, reason: "Project root not verified" },
	});
});
test.each([
	"piVersion",
	"profile mutated in place",
	"action mutated in place",
	"trust",
	"profile",
	"project",
	"role",
	"session",
	"user",
	"cwd",
	"model",
	"thinking",
	"value",
	"attempt",
])("success cannot authenticate a different %s", async (key) => {
	const good = mockFacts(pair);
	const facts = vi.fn(good);
	const api = createOperations("0.1.0", facts, ports());
	expect((await api.resolveLaunch(input)).kind).toBe("allowed");
	const previous = await facts.mock.results[0]?.value;
	if (!previous) throw Error();
	facts.mockImplementationOnce(async (...args) => {
		const proof = await good(...args);
		if (!proof) throw Error();
		switch (key) {
			case "piVersion":
				return { ...proof, piVersion: "1.10.1" };
			case "trust":
				return { ...proof, trusted: false };
			case "profile mutated in place":
				proof.target.profile = "/another-profile";
				return proof;
			case "action mutated in place":
				proof.actions.model.action = "omit";
				return proof;
			case "attempt":
				return previous;
			case "model":
			case "thinking":
				return {
					...proof,
					actions: { ...proof.actions, [key]: { action: "omit" } },
				};
			case "value":
				return {
					...proof,
					actions: {
						...proof.actions,
						model: { action: "send", value: "demo/beta" },
					},
				};
			default:
				return { ...proof, target: { ...proof.target, [key]: "other" } };
		}
	});
	const answer = await api.resolveLaunch(input);
	expect(answer).toMatchObject({ kind: "denied", ...fields });
	expect(answer).not.toHaveProperty("actions");
	expect((await api.resolveLaunch(input)).kind).toBe("allowed");
});

test("a matching level mixed with an invalid level cannot prove compatibility", async () => {
	const facts = mockFacts(pair);
	const api = createOperations(
		"0.1.0",
		async (...args) => {
			const proof = await facts(...args);
			if (!proof) throw Error();
			return { ...proof, supported: [pair.thinking, "invalid"] };
		},
		ports(),
	);
	const result = await api.resolveLaunch(input);
	expect(result).toMatchObject({
		kind: "denied",
		...fields,
		reason: "Unverified child pair",
	});
	expect(result).not.toHaveProperty("actions");
});

test("an omission cannot be proven by sending the expected value or extra arguments", async () => {
	const raw = { ...input, assignments: {} };
	for (const field of ["model", "thinking"] as const) {
		for (const action of [
			{ action: "send", value: pair[field] },
			{ action: "omit", value: pair[field] },
			{ action: "omit", extra: true },
		]) {
			const api = createOperations(
				"0.1.0",
				async (actions, target) => {
					const proof = await mockFacts(pair)(actions, target);
					if (!proof) throw Error();
					return { ...proof, actions: { ...actions, [field]: action } };
				},
				ports(),
			);
			const result = await api.resolveLaunch(raw);
			expect(result).toMatchObject({
				kind: "denied",
				model: { value: null },
				thinking: { value: null },
			});
			expect(result).not.toHaveProperty("actions");
		}
	}
});

test("a missing project port cannot be replaced with a catalog and a matching pair", async () => {
	const facts = vi.fn(mockFacts(pair));
	const result = await createOperations("0.1.0", facts).resolveLaunch(input);
	expect(result).toMatchObject({
		kind: "denied",
		...fields,
		reason: "Project root not verified",
	});
	expect(facts).not.toHaveBeenCalled();
});

const sharedPorts = {
	newPresetId: () => "synthetic-id",
	acquireEditor: async () => vi.fn(),
	sharedFile: () => "/main/.pi/agent-models.json",
	remember: async () => true,
};
const verified: Facts = async (actions, target) =>
	mockFacts({
		model: actions.model.action === "send" ? actions.model.value : "demo/alpha",
		thinking:
			actions.thinking.action === "send" ? actions.thinking.value : "low",
	})(actions, target);
test("personal edits recheck the full group, reject a stale removal without merging", async () => {
	const disk = {
		version: 1,
		roles: { architect: { thinking: "high" } },
		groups: { strong: { model: "demo/alpha" } },
	};
	const replace = vi.fn(
		async (_: unknown, previous: string | null, next: unknown) => {
			expect(previous).toBe(JSON.stringify(disk));
			Object.assign(disk, next);
			return "saved" as const;
		},
	);
	const source = ports();
	const api = createOperations(
		"0.1.0",
		verified,
		source,
		{
			...sharedPorts,
			read: async (path) =>
				path === project.personalFile
					? {
							raw: JSON.stringify(disk),
							document: structuredClone(disk),
						}
					: null,
			lock: async (_, run) => run(),
			replace,
		},
		async () => ["demo/alpha", "demo/beta"],
	);

	const editor = await (await session(api)).open(discovery, {
		group: "strong",
	});
	if ("kind" in editor) throw Error(editor.reason);
	const draft = await editor.edit({ field: "model", value: "demo/beta" });
	expect(draft.members.map((m) => m.role)).toEqual(["architect", "review"]);
	expect(draft.members[0]?.proposed).toMatchObject({
		model: { source: "group", value: "demo/beta" },
		thinking: { source: "role", value: "high" },
	});
	const reset = await draft.edit({ member: "architect" });
	expect(reset.members[0]?.proposed.thinking).toEqual(thinking);
	disk.roles.architect.thinking = "off";
	expect(await reset.save()).toBe("changed");
	expect(replace).not.toHaveBeenCalled();
	expect(disk.groups.strong.model).toBe("demo/alpha");
	expect(source.readRules).toHaveBeenCalledTimes(2);
});

test("an external revision triggers a full reread under lock, including rules; no confirmation on repeated churn", async () => {
	let locked = false;
	const source = ports();
	const prior = { version: 1, roles: {}, groups: {} };
	const external = { ...prior, roles: { architect: { thinking: "off" } } };
	let readCount = 0;
	const replace = vi.fn(async () => "changed" as const);
	const api = createOperations(
		"0.1.0",
		verified,
		source,
		{
			...sharedPorts,
			async read(path) {
				if (path !== project.personalFile) return null;
				readCount++;
				expect(locked).toBe(readCount > 1);
				const document = readCount < 3 ? prior : external;
				return { raw: JSON.stringify(document), document };
			},
			async lock(_, run) {
				locked = true;
				try {
					return await run();
				} finally {
					locked = false;
				}
			},
			replace,
		},
		async () => ["demo/beta"],
	);

	const editor = await (await session(api)).open(discovery, {
		role: "architect",
	});
	if ("kind" in editor) throw Error();
	const draft = await editor.edit({ field: "model", value: "demo/beta" });
	expect(await draft.save()).toBe("changed");
	expect(locked).toBe(false);
	expect(replace).toHaveBeenCalledTimes(1);
	expect(source.readRules).toHaveBeenCalledTimes(2);
	expect(replace).toHaveBeenCalledWith(
		project,
		JSON.stringify(prior),
		{ version: 1, roles: { architect: { model: "demo/beta" } }, groups: {} },
		"personal",
		expect.any(Object),
	);
	expect(await draft.save()).toBe("changed");
	expect(locked).toBe(false);
	expect(replace).toHaveBeenCalledTimes(1);
});
test("edits require a valid seed, a stable catalog and a functioning model source", async () => {
	const source = ports();
	const choices = vi.fn(async () => ["demo/beta"]);
	const replace = vi.fn(async () => "saved" as const);
	const api = createOperations(
		"0.1.0",
		verified,
		source,
		{
			...sharedPorts,
			read: async () => null,
			lock: async (_, run) => run(),
			replace,
		},
		choices,
	);

	const subject = { group: "strong" };
	const seed = { roles: { hidden: { model: "invalid" } } };
	expect(
		await (await session(api)).open(
			{ ...discovery, assignments: { personal: seed } },
			subject,
		),
	).toMatchObject({
		kind: "denied",
		reason: expect.stringMatching(/Invalid personal/),
	});
	expect(
		await (await session(api)).open(discovery, { group: "removed" }),
	).toMatchObject({
		kind: "denied",
	});
	choices.mockRejectedValueOnce(Error());
	expect(await (await session(api)).open(discovery, subject)).toMatchObject({
		kind: "denied",
	});
	const editor = await (await session(api)).open(discovery, subject);
	if ("kind" in editor) throw Error();
	await expect(editor.edit({ member: "solo" })).rejects.toThrow(
		"Unknown group member",
	);
	expect(await editor.save()).not.toBe("saved");
	const draft = await editor.edit({ field: "model", value: "demo/beta" });
	source.readCatalog.mockResolvedValueOnce({
		entries: [
			{ name: "architect", group: "strong" },
			{ name: "new-member", group: "strong" },
		],
		malformed: [],
	});
	expect(await draft.save()).toBe("conflict");
	source.readCatalog.mockResolvedValueOnce({ entries: [], malformed: [] });
	expect(await draft.save()).toBe("conflict");
	source.readCatalog.mockRejectedValueOnce(Error());
	expect(await draft.save()).toMatchObject({
		kind: "denied",
		reason: "Catalog read failed",
	});
	expect(replace).not.toHaveBeenCalled();
});

test("a reordered group can retry the same draft after Git and temporary child verification failures", async () => {
	const source = ports();
	const replace = vi.fn(async () => "saved" as const);
	const facts = vi.fn(verified);
	let failed = false;
	const api = createOperations(
		"0.1.0",
		facts,
		{
			...source,
			findProject: async () => (failed ? { error: "git" } : project),
		},
		{
			...sharedPorts,
			read: async () => null,
			lock: async (_, run) => run(),
			replace,
		},
		async () => ["demo/beta"],
	);

	const editor = await (await session(api)).open(discovery, {
		group: "strong",
	});
	if ("kind" in editor) throw Error();
	const draft = await editor.edit({ field: "model", value: "demo/beta" });
	failed = true;
	expect(await draft.save()).toMatchObject({
		kind: "denied",
		reason: "Git discovery failed",
	});
	failed = false;
	const catalog = await source.readCatalog();
	catalog.entries.reverse();
	source.readCatalog.mockResolvedValue(catalog);
	facts.mockImplementation(async (...args) =>
		args[1].role === "review" ? null : verified(...args),
	);
	expect(await draft.save()).toMatchObject({
		kind: "denied",
		role: "review",
		reason: "Unverified child pair",
	});
	expect(replace).not.toHaveBeenCalled();
	facts.mockImplementation(verified);
	expect(await draft.save()).toBe("saved");
	expect(replace).toHaveBeenCalledExactlyOnceWith(
		project,
		null,
		{
			version: 1,
			groups: { strong: { model: "demo/beta" } },
			roles: {},
		},
		"personal",
		expect.any(Object),
	);
});

test("an unstable personal read denies the launch instead of authorizing a fallback or retrying", async () => {
	const facts = vi.fn(verified);
	const read = vi.fn(async () => ({ error: "changed" as const }));
	const api = createOperations("0.1.0", facts, ports(), {
		...sharedPorts,
		read: async (path) => (path === project.personalFile ? read() : null),
		lock: async (_, run) => run(),
		replace: vi.fn(),
	});
	const denied = await api.resolveLaunch(input);
	expect(denied).toMatchObject({
		kind: "denied",
		reason: "Personal settings changed during read",
	});
	expect(denied).not.toHaveProperty("actions");
	expect(read).toHaveBeenCalledOnce();
	expect(facts).not.toHaveBeenCalled();
	const independent = await api.resolveLaunch({
		...input,
		assignments: { session: { roles: { architect: pair } } },
	});
	expect(independent).toMatchObject({
		kind: "allowed",
		model: { scope: "session", value: pair.model },
		thinking: { scope: "session", value: pair.thinking },
		actions,
	});
});

test.each(["changed", "unreadable"] as const)(
	"a %s project source during copy publication invalidates dependent launches, not independent ones",
	async (issue) => {
		const facts = vi.fn(verified);
		const document = { version: 1, ...sample.assignments.project };
		const api = createOperations("0.1.0", facts, ports(), {
			...sharedPorts,
			read: async (path) =>
				path === project.personalFile
					? null
					: { document, raw: JSON.stringify(document) },
			remember: async () => issue,
			lock: async (_, run) => run(),
			replace: vi.fn(),
		});
		const denied = await api.resolveLaunch(input);
		expect(denied).toMatchObject({
			kind: "denied",
			reason:
				issue === "changed"
					? "Project settings changed during read"
					: "Cannot read project settings",
			fix: expect.stringContaining(sharedPorts.sharedFile()),
		});
		expect(denied).not.toHaveProperty("actions");
		expect(facts).not.toHaveBeenCalled();
		expect(
			await api.resolveLaunch({
				...input,
				assignments: { personal: { roles: { architect: pair } } },
			}),
		).toMatchObject({
			kind: "allowed",
			model: { scope: "personal" },
			thinking: { scope: "personal" },
		});
	},
);

test("unstable shared reads can retry but never merge a different stable revision", async () => {
	const p = ports();
	const document = {
		version: 1,
		roles: { architect: { thinking: "off" } },
		groups: {},
	};
	const replace = vi.fn(async () => "saved" as const);
	let unstable = 0,
		locks = 0;
	const api = createOperations(
		"0.1.0",
		verified,
		p,
		{
			...sharedPorts,
			read: async (path) => {
				if (path === project.personalFile || locks === 0) return null;
				if (unstable-- > 0) return { error: "changed" };
				return { document, raw: JSON.stringify(document) };
			},
			async lock(_, run) {
				locks++;
				return run();
			},
			replace,
		},
		async () => ["demo/beta"],
	);
	const card = await (await session(api)).open(
		discovery,
		{ role: "architect" },
		"project",
	);
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	unstable = 3;
	expect(await draft.save()).toMatchObject({
		kind: "denied",
		reason: "Project settings changed during read",
	});
	expect(locks).toBe(1);
	expect(await draft.save()).toBe("changed");
	expect(locks).toBe(2);
	expect(replace).not.toHaveBeenCalled();
});
test.each([{ role: "architect" }, { group: "strong" }])(
	"an explicit shared model obeys rules even when personal settings mask it (%j)",
	async (subject) => {
		const p = ports();
		const replace = vi.fn(async () => "saved" as const);
		const api = createOperations(
			"0.1.0",
			verified,
			p,
			{
				...sharedPorts,
				read: async () => null,
				lock: async (_, run) => run(),
				replace,
			},
			async () => ["other/beta"],
		);
		const card = await (await session(api)).open(
			{ ...discovery, assignments: { personal: { groups: { strong: pair } } } },
			subject,
			"project",
		);
		if (!card || "kind" in card) throw Error();
		const draft = await card.edit({ field: "model", value: "other/beta" });
		expect(draft.proposed.model).toMatchObject({
			scope: "personal",
			value: "demo/alpha",
		});
		expect(draft.canSave).toBe(true);
		for (const rules of [
			{ deniedModels: ["other/beta"], deniedProviders: [] },
			{ deniedModels: [], deniedProviders: ["other"] },
		]) {
			p.readRules.mockResolvedValue(rules);
			const blocked = await draft.save();
			expect(blocked).toMatchObject({
				canSave: false,
				assignmentIssue: { reason: expect.stringMatching(/denied by/) },
				proposed: { model: { scope: "personal", value: "demo/alpha" } },
			});
			expect(replace).not.toHaveBeenCalled();
		}
		p.readRules.mockResolvedValue({ deniedModels: [], deniedProviders: [] });
		expect(await draft.save()).toBe("saved");
	},
);

test("shared forecast uses the actual layer and rereads the destination and personal dependencies under lock", async () => {
	const p = ports();
	const shared = "/main/.pi/agent-models.json";
	const document = {
		version: 1,
		roles: { architect: { thinking: "high" } },
		groups: { strong: { model: "demo/alpha" } },
	};
	const remember = vi.fn(async () => true),
		replace = vi.fn(async () => "saved" as const);
	let personal: unknown = null;
	const api = createOperations(
		"0.1.0",
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send" ? actions.model.value : "demo/alpha",
				thinking:
					actions.thinking.action === "send" ? actions.thinking.value : "low",
			})(actions, target),
		p,
		{
			...sharedPorts,
			sharedFile: () => shared,
			read: async (file) => {
				const doc = file === shared ? document : personal;
				return doc ? { document: doc, raw: JSON.stringify(doc) } : null;
			},
			remember,
			lock: async (_, run) => run(),
			replace,
		},
		async () => ["demo/beta"],
	);
	const card = await (await session(api)).open(
		discovery,
		{ group: "strong" },
		"project",
	);
	if (!card || "kind" in card) throw Error();
	expect(card.scope).toBe("project");
	expect(card.destination).toBe(shared);
	expect(remember).toHaveBeenCalledWith(
		project,
		JSON.stringify(document),
		expect.any(Function),
	);
	const edited = await card.edit({ field: "model", value: "demo/beta" });
	personal = { version: 1, groups: {}, roles: { review: { thinking: "max" } } };
	expect(await edited.save()).toMatchObject({
		scope: "project",
		canSave: false,
		members: expect.arrayContaining([
			{
				role: "review",
				current: expect.objectContaining({ reason: "Incompatible Thinking" }),
				before: {},
				assignment: {},
				differences: ["thinking"],
				proposed: expect.objectContaining({ reason: "Incompatible Thinking" }),
			},
		]),
	});
	personal = null;
	p.findProject.mockResolvedValue({ ...project, sharedRoot: "/other" });
	expect(await edited.save()).toMatchObject({
		kind: "denied",
		reason: "Project root not verified",
	});
	expect(replace).not.toHaveBeenCalled();
});

test.each(["ru", "auto", "en"] as const)(
	"language %s never accepts a changed revision including the original mode",
	async (mode) => {
		let raw: string | null = null;
		const replace = vi.fn().mockResolvedValue("saved");
		const api = createOperations(
			"1",
			verified,
			ports(),
			{
				...sharedPorts,
				lock: (_, run) => run(),
				read: async () => null,
				replace,
			},
			async () => [],
			{
				file: async () => "/profile/settings.json",
				auto: () => "ru",
				read: async () =>
					raw === null ? null : { raw, document: JSON.parse(raw) },
				lock: (_, run) => run(),
				replace,
			},
		);
		const owner = await session(api);
		const profile = await owner.language?.();
		if (!profile?.save) throw Error();
		raw = JSON.stringify({ version: 1, language: mode });
		expect(await profile.save("en")).toBe("changed");
		expect(await profile.save("auto")).toBe("changed");
		expect(replace).not.toHaveBeenCalled();
		owner.close();
	},
);
test.each([
	"auto",
	"ru",
	"en",
	"other bytes",
	"absent",
	"invalid",
	"retry",
	"other choice",
])(
	"lost language acknowledgement verifies exact published bytes: %s",
	async (outcome) => {
		let raw: string | null = null;
		let unreadable = false;
		const api = createOperations(
			"1",
			verified,
			ports(),
			{
				...sharedPorts,
				lock: (_, run) => run(),
				read: async () => null,
				replace: async () => "saved",
			},
			async () => [],
			{
				file: async () => "/profile/settings.json",
				auto: () => "ru",
				read: async () =>
					unreadable
						? { error: "unreadable" }
						: raw === null
							? null
							: raw === "{"
								? { error: "invalidJson" }
								: { raw, document: JSON.parse(raw) },
				lock: (_, run) => run(),
				replace: async (_, __, language, publication) => {
					expect(publication?.begin()).toBe(true);
					raw = JSON.stringify({ version: 1, language });
					publication?.published(raw);
					if (outcome === "other bytes") raw += " ";
					else if (outcome === "absent") raw = null;
					else if (outcome === "invalid") raw = "{";
					else if (outcome === "retry" || outcome === "other choice")
						unreadable = true;
					else raw = JSON.stringify({ version: 1, language: outcome });
					throw Error("lost");
				},
			},
		);
		const owner = await session(api);
		const profile = await owner.language?.();
		if (!profile?.save) throw Error();
		const result = await profile.save("en");
		if (unreadable) {
			expect(result).toBe("writeFailed");
			unreadable = false;
			if (outcome === "other choice")
				expect(await profile.save("ru")).toBe("changed");
			expect(await profile.save("en")).toMatchObject({ mode: "en" });
		} else if (outcome === "en") expect(result).toMatchObject({ mode: "en" });
		else expect(result).toBe("changed");
		owner.close();
	},
);
test("shared review rechecks the approved impact by field, including equal-valued source changes", async () => {
	const disk = {
		version: 1,
		groups: { strong: { thinking: "high", model: "demo/alpha" } },
		roles: { review: { thinking: "high", model: "demo/alpha" } },
	};
	let personal: typeof disk | null = null;
	const replace = vi
		.fn()
		.mockResolvedValueOnce("permission")
		.mockResolvedValue("saved");
	const api = createOperations(
		"1",
		verified,
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			read: async (file) => {
				const doc = file === project.personalFile ? personal : disk;
				return doc
					? { raw: JSON.stringify(doc), document: structuredClone(doc) }
					: null;
			},
			replace,
		},
		async () => ["demo/beta"],
	);
	const card = await (await session(api)).open(
		discovery,
		{ group: "strong" },
		"project",
	);
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });

	personal = {
		version: 1,
		roles: {},
		groups: { strong: { thinking: "high" } },
	} as typeof disk;
	const changed = await draft.save();
	if (typeof changed === "string" || !("edit" in changed)) throw Error();
	expect(changed.members[0]?.proposed.thinking).toMatchObject({
		scope: "personal",
		value: "high",
	});
	expect(replace).not.toHaveBeenCalled();
	personal.roles = { review: { thinking: "high", model: "demo/alpha" } };
	const memberOnly = await changed.save();
	if (typeof memberOnly === "string" || !("edit" in memberOnly)) throw Error();
	expect(memberOnly.proposed).toEqual(changed.proposed);
	expect(memberOnly.members[1]?.proposed.thinking).toMatchObject({
		scope: "personal",
		source: "role",
		value: "high",
	});
	expect(replace).not.toHaveBeenCalled();
	expect(await memberOnly.save()).toBe("permission");
	disk.groups.strong.model = "pi";
	expect(await changed.save()).toBe("changed");
	expect(replace).toHaveBeenCalledTimes(1);
});
test("menu refuses a personal model forbidden under a session override without changing other callers", async () => {
	const p = ports();
	p.readRules.mockResolvedValue({
		deniedModels: [],
		deniedProviders: ["blocked"],
	});
	const replace = vi.fn();
	const api = createOperations(
		"1",
		verified,
		p,
		{
			...sharedPorts,
			read: async () => null,
			lock: (_, run) => run(),
			replace,
		},
		async () => ["blocked/m"],
	);
	const card = await (await session(api)).open(
		{ ...discovery, assignments: { session: { roles: { architect: pair } } } },
		{ role: "architect" },
		"personal",
		true,
	);
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "blocked/m" });
	expect(draft.assignmentIssue?.reason).toMatch(/Provider/);
	expect(draft.canSave).toBe(false);
	expect(replace).not.toHaveBeenCalled();
	const other = await (await session(api)).open(
		{ ...discovery, assignments: { session: { roles: { architect: pair } } } },
		{ role: "architect" },
	);
	if (!other || "kind" in other) throw Error();
	expect(
		(await other.edit({ field: "model", value: "blocked/m" })).canSave,
	).toBe(true);
});

test("shared review does not recreate a removed file or accept a changed masked exception", async () => {
	let disk: {
		version: number;
		groups: Record<string, typeof pair>;
		roles: Record<string, typeof pair>;
	} | null = {
		version: 1,
		groups: { strong: pair },
		roles: { review: { ...pair } },
	};
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		verified,
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			read: async (file) => {
				const document =
					file === project.personalFile
						? { version: 1, groups: {}, roles: { review: pair } }
						: disk;
				return document
					? {
							raw: JSON.stringify(document),
							document: structuredClone(document),
						}
					: null;
			},
			replace,
		},
		async () => ["demo/beta"],
	);
	const card = await (await session(api)).open(
		{ ...discovery, assignments: {} },
		{ group: "strong" },
		"project",
	);
	if (!card || "kind" in card) throw Error();

	const draft = await card.edit({ field: "model", value: "demo/beta" });
	disk.roles.review = { ...pair, thinking: "off" };
	expect(await draft.save()).toBe("changed");
	disk = null;
	expect(await (await card.edit({})).save()).not.toBe("saved");
	expect(replace).not.toHaveBeenCalled();
});
test.each(["failed", "offline", "unavailable"] as const)(
	"shared review keeps transient member failures retryable: %s",
	async (failure) => {
		let fail = false;
		const replace = vi.fn().mockResolvedValue("saved");
		const api = createOperations(
			"1",
			async (a, target) => {
				if (fail && target.role === "review") {
					if (failure === "failed") throw Error();
					const facts = await verified(a, target);
					return facts && { ...facts, availability: failure };
				}
				return verified(a, target);
			},
			ports(),
			{
				...sharedPorts,
				lock: (_, run) => run(),
				read: async () => null,
				replace,
			},
			async () => ["demo/beta"],
		);
		const card = await (await session(api)).open(
			discovery,
			{ group: "strong" },
			"project",
		);
		if (!card || "kind" in card) throw Error();
		const draft = await card.edit({ field: "model", value: "demo/beta" });

		expect(draft.canSave).toBe(true);
		fail = true;
		expect(await draft.save()).toMatchObject({
			kind: "denied",
			role: "review",
		});
		expect(replace).not.toHaveBeenCalled();
		fail = false;
		expect(await draft.save()).toBe("saved");
		expect(replace).toHaveBeenCalledOnce();
	},
);

test("stale group refresh retains both resets, undo never rebases either member", async () => {
	const actors = ["constructor", "__proto__"];
	const catalog = Object.fromEntries(actors.map((id) => [id, "strong"]));
	let roles = Object.fromEntries(
		actors.map((id) => [id, { model: "demo/alpha" }]),
	);
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		verified,
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			read: async (file) =>
				file === project.personalFile
					? {
							raw: JSON.stringify(roles),
							document: { version: 1, groups: {}, roles },
						}
					: null,
			replace,
		},
		async () => ["demo/beta"],
	);
	const start = await (await session(api)).open(
		{ ...discovery, catalog },
		{ group: "strong" },
	);
	if (!start || "kind" in start) throw Error();
	const one = await start.edit({ member: actors[0] as string });
	const both = await one.edit({ member: actors[1] as string });
	const draft = await both.edit({ field: "thinking", value: "off" });
	roles = Object.fromEntries(actors.map((id) => [id, { model: "demo/beta" }]));
	expect(await draft.save({ previewOnly: true })).toBe("changed");
	expect(draft.members.map((m) => m.assignment)).toEqual([{}, {}]);
	const undo = await draft.edit({ member: "constructor", undo: true });
	expect(undo.members.map((m) => m.assignment)).toEqual([
		{ model: "demo/alpha" },
		{},
	]);
	expect(await undo.save()).toBe("changed");
	expect(replace).not.toHaveBeenCalled();
});
test.each(["offline", "unavailable"] as const)(
	"clean parent refresh keeps a verified %s model editable without authorizing the bad pair",
	async (availability) => {
		let failed = false;
		const replace = vi.fn().mockResolvedValue("saved");
		const api = createOperations(
			"1",
			async (actions, target) => {
				if (failed && target.role === "review") throw Error();
				const facts = await verified(actions, target);
				return facts?.model === "demo/alpha"
					? { ...facts, availability }
					: facts;
			},
			ports(),
			{
				...sharedPorts,
				lock: (_, run) => run(),
				read: async () => null,
				replace,
			},
			async () => ["demo/beta"],
		);
		const parent = await (await session(api)).open(discovery, {
			group: "strong",
		});
		if ("kind" in parent) throw Error();
		failed = true;
		expect(await parent.save({ previewOnly: true })).toMatchObject({
			kind: "denied",
			role: "review",
		});
		expect(replace).not.toHaveBeenCalled();
		failed = false;
		const refreshed = await parent.save({ previewOnly: true });
		expect(refreshed).toMatchObject({ changed: false, canSave: false });
		if (typeof refreshed === "string" || !("edit" in refreshed)) throw Error();
		const invalid = await refreshed.edit({ field: "thinking", value: "off" });
		expect(invalid.canSave).toBe(false);
		expect(await invalid.save()).toBe("changed");
		expect(replace).not.toHaveBeenCalled();
		const repaired = await refreshed.edit({
			field: "model",
			value: "demo/beta",
		});
		expect(await repaired.save()).toBe("saved");
		expect(replace).toHaveBeenCalledOnce();
	},
);
test("clean parent refresh retries temporary failures; dirty parent never rebases", async () => {
	let model = "demo/alpha",
		failed = false;
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		async (a, target) => {
			if (failed && target.role === "review") throw Error();
			return verified(a, target);
		},
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			read: async (file) =>
				file === project.personalFile
					? {
							raw: model,
							document: {
								version: 1,
								groups: { strong: { model } },
								roles: {},
							},
						}
					: null,
			replace,
		},
		async () => ["demo/alpha", "demo/beta"],
	);
	const start = await (await session(api)).open(discovery, { group: "strong" });
	if (!start || "kind" in start) throw Error();
	const draft = await start.edit({ field: "model", value: "demo/beta" });
	const options = { previewOnly: true };
	failed = true;
	expect(await draft.save(options)).toMatchObject({
		kind: "denied",
		role: "review",
	});
	failed = false;
	model = "pi";
	expect(await draft.save(options)).toBe("changed");
	failed = true;
	expect(await start.save(options)).toMatchObject({
		kind: "denied",
		role: "review",
	});
	failed = false;
	const refreshed = await start.save(options);
	if (typeof refreshed === "string" || !("edit" in refreshed)) throw Error();
	expect(refreshed.assignment.model).toBe("pi");
	expect(refreshed.changed).toBe(false);
	expect(
		refreshed.members.map(({ current, proposed }) => [
			current.model.source,
			proposed.model.source,
		]),
	).toEqual([
		["group-pi", "group-pi"],
		["group-pi", "group-pi"],
	]);
	expect(replace).not.toHaveBeenCalled();
	const explicit = await refreshed.edit({
		field: "model",
		value: "demo/alpha",
	});
	expect(await explicit.save()).toBe("saved");
	expect(replace.mock.calls[0]?.[2].groups.strong.model).toBe("demo/alpha");
});
async function session(
	api: ReturnType<typeof createOperations>,
	signal?: AbortSignal,
) {
	const value = await api.begin?.(discovery, signal);
	if (!value || "kind" in value) throw Error("No session");
	expect(value.git).toBe(project.git);
	return value;
}
test("no editing without an active application session, even after a late grant", async () => {
	const release = vi.fn();
	const grant = Promise.withResolvers<() => void>();
	const entered = Promise.withResolvers<void>();
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		verified,
		ports(),
		{
			...sharedPorts,
			read: async () => null,
			lock: (_, run) => run(),
			replace,
			acquireEditor: async () => {
				entered.resolve();
				return grant.promise;
			},
		},
		async () => [],
	);
	expect(api).not.toHaveProperty("open");
	const controller = new AbortController();
	const loading = api.begin?.(discovery, controller.signal);
	await entered.promise;
	controller.abort();
	grant.resolve(release);
	await loading;
	expect(release).toHaveBeenCalledOnce();
	const owner = await session(api);
	const card = await owner.open(discovery, { role: "architect" });
	if ("kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	owner.close();
	owner.close();
	expect(release).toHaveBeenCalledTimes(2);
	expect(await draft.save()).not.toBe("saved");
	expect(replace).not.toHaveBeenCalled();
	expect(await owner.open(discovery, { role: "architect" })).toMatchObject({
		kind: "denied",
	});
});

test("menu reads, first card and retry stay bound to the profile acquired before loading", async () => {
	const source = ports();
	const read = vi.fn(async () => null);
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		verified,
		source,
		{ ...sharedPorts, lock: (_, run) => run(), read, replace },
		async () => [],
	);
	const owner = await session(api);
	try {
		source.findProject.mockResolvedValue({
			...project,
			personalFile: "/other/project.json",
		});
		expect(await owner.list(discovery)).toMatchObject({
			kind: "denied",
			reason: "Project root not verified",
		});
		expect(
			(await owner.selected({ ...discovery, role: "architect" })).response.kind,
		).toBe("denied");
		expect(await owner.open(discovery, { role: "architect" })).toMatchObject({
			kind: "denied",
			reason: "Project root not verified",
		});
		expect(read).not.toHaveBeenCalled();
		expect(replace).not.toHaveBeenCalled();
	} finally {
		owner.close();
	}
});

test("live session ignores a profile alias retargeted to another canonical personal file", async () => {
	const live = createLiveSession(),
		p = ports();
	live.replace(project, 0, { roles: { architect: { model: "demo/beta" } } });
	const api = createOperations(
		"1",
		verified,
		p,
		undefined,
		undefined,
		undefined,
		live,
	);
	expect(await api.resolveLaunch(input)).toMatchObject({
		kind: "allowed",
		model: { scope: "session", value: "demo/beta" },
	});
	p.findProject.mockResolvedValueOnce({
		...project,
		personalFile: "/other/settings",
	});
	expect(await api.resolveLaunch(input)).toMatchObject({
		kind: "allowed",
		...fields,
	});
});

test.each(["resolveLaunch", "preview"] as const)(
	"shutdown during live %s verification clears populated memory and denies late results",
	async (operation) => {
		const live = createLiveSession(),
			entered = Promise.withResolvers<void>(),
			finish = Promise.withResolvers<void>();
		const layer = { roles: { architect: { model: "demo/beta" } } };
		live.replace(project, 0, layer);
		const api = createOperations(
			"1",
			async (...args) => {
				entered.resolve();
				await finish.promise;
				return verified(...args);
			},
			ports(),
			undefined,
			undefined,
			undefined,
			live,
		);
		const pending = api[operation](input);
		await entered.promise;
		expect(live.read(project)?.layer).toEqual(layer);
		live.shutdown();
		expect(live.read(project)).toBeUndefined();
		finish.resolve();
		const result = await pending;
		expect(result).toMatchObject({
			kind: "denied",
			reason: expect.any(String),
			fix: expect.any(String),
		});
		expect(result).not.toHaveProperty("actions");
		if (operation === "preview") {
			expect(result).not.toHaveProperty("current");
			expect(result).not.toHaveProperty("proposed");
		} else {
			expect(result).toMatchObject({
				model: { value: "demo/beta", scope: "session", source: "role" },
				thinking,
			});
		}
	},
);

test("standalone discovery refusals retain explicit session fields", async () => {
	const api = createOperations("1", verified, {
		...ports(),
		findProject: async () => ({ error: "git" }),
	});
	const result = await api.resolveLaunch({
		...discovery,
		catalog: input.catalog,
		role: "architect",
		assignments: { session: { roles: { architect: pair } } },
	});
	expect(result).toMatchObject({
		kind: "denied",
		reason: "Git discovery failed",
		model: { scope: "session", source: "role", value: pair.model },
		thinking: { scope: "session", source: "role", value: pair.thinking },
	});
	expect(result).not.toHaveProperty("actions");
});

test.each([
	["git", "Git discovery failed", "Check Git and repository access."],
	[
		"main",
		"Main worktree not verified",
		"Check the main worktree and shared Git directory.",
	],
] as const)(
	"live explicit catalog preserves the %s discovery failure without stale session fields",
	async (error, reason, fix) => {
		const api = createOperations(
			"1",
			verified,
			{ ...ports(), findProject: async () => ({ error }) },
			undefined,
			undefined,
			undefined,
			createLiveSession(),
		);
		const request = {
			...input,
			assignments: {
				session: {
					roles: { architect: { model: "demo/stale", thinking: "high" } },
				},
			},
		};
		const { project: _, ...common } = request;
		const discovered = { ...common, discovery: true };
		const unset = { value: null, scope: null, source: "unset", preset: null };
		for (const result of [
			await api.preview(request),
			await api.resolveLaunch(request),
			await api.preview(discovered),
			await api.resolveLaunch(discovered),
		]) {
			expect(result).toMatchObject({
				kind: "denied",
				role: "architect",
				reason,
				fix,
				model: unset,
				thinking: unset,
			});
			expect(result).not.toHaveProperty("actions");
		}
	},
);

test("live session checks revisions, refreshes removals and never publishes to files", async () => {
	const live = createLiveSession(),
		p = ports();
	const replace = vi.fn(async () => "saved" as const);
	let personal = "demo/alpha";
	const app = createOperations(
		"1",
		verified,
		p,
		{
			...sharedPorts,
			lock: (_, run) => run(),
			replace,
			async read(file) {
				if (file !== project.personalFile) return null;
				const document = {
					version: 1,
					roles: { architect: { model: personal } },
					groups: {},
				};
				return { raw: JSON.stringify(document), document };
			},
		},
		async () => ["demo/beta"],
		undefined,
		live,
	);
	const owner = await session(app);
	const card = await owner.open(discovery, { role: "architect" }, "session");
	if ("kind" in card) throw Error(card.reason);
	expect(card.destination).toBeNull();
	const draft = await (
		await card.edit({ field: "model", value: "demo/beta" })
	).edit({ field: "thinking", value: "off" });
	const request = { ...discovery, role: "architect" };
	expect(await app.resolveLaunch(request)).toMatchObject({
		model: { scope: "personal" },
	});
	const simultaneous = await Promise.all([draft.save(), draft.save()]);
	expect(simultaneous.sort()).toEqual(["changed", "saved"]);
	expect(await draft.save()).toBe("changed");
	expect(Object.isFrozen(live.read(project)?.layer.roles?.architect)).toBe(
		true,
	);
	owner.close();
	for (const change of [{ profile: "other" }, { project: "other" }]) {
		p.findProject.mockResolvedValueOnce({ ...project, ...change });
		expect(await app.resolveLaunch(request)).toMatchObject({
			model: { scope: "personal" },
		});
	}
	expect(await app.resolveLaunch(request)).toMatchObject({
		model: { scope: "session", value: "demo/beta" },
		thinking: { scope: "session", value: "off" },
	});
	const next = await session(app);
	const reopened = await next.open(discovery, { role: "architect" }, "session");
	if ("kind" in reopened) throw Error(reopened.reason);
	const removed = await reopened.edit({ field: "model" });
	expect(removed.proposed.model.value).toBe("demo/alpha");
	personal = "demo/claude";
	const revised = await removed.save();
	if (typeof revised === "string" || "kind" in revised)
		throw Error("Missing revised forecast");
	expect(revised.proposed).toMatchObject({
		model: { value: personal, scope: "personal" },
		thinking: { scope: "session", value: "off" },
	});
	expect(await app.resolveLaunch(request)).toMatchObject({
		model: { scope: "session" },
	});
	expect(await revised.save()).toBe("saved");
	expect(await app.resolveLaunch(request)).toMatchObject({
		model: { value: personal },
		thinking: { value: "off" },
	});
	expect(replace).not.toHaveBeenCalled();
	next.close();
});

test("shutdown after permanent publication starts preserves the completed save", async () => {
	const live = createLiveSession();
	const app = createOperations(
		"1",
		verified,
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			read: async () => null,
			async replace(_project, _previous, next, _scope, publication) {
				expect(publication?.begin()).toBe(true);
				live.shutdown();
				publication?.published(JSON.stringify(next));
				return "saved";
			},
		},
		async () => [],
		undefined,
		live,
	);
	const card = await (await session(app)).open(
		discovery,
		{ role: "architect" },
		"personal",
	);
	if ("kind" in card) throw Error(card.reason);
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	expect(await draft.save()).toBe("saved");
	expect(live.signal.aborted).toBe(true);
});

test("shutdown releases the project editor during a live session confirmation and rejects its late reply", async () => {
	const release = vi.fn(),
		live = createLiveSession(),
		entered = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>();
	let confirming = false;
	const replace = vi.fn(async () => "saved" as const);
	const app = createOperations(
		"1",
		async (...args) => {
			if (confirming) {
				entered.resolve();
				await finish.promise;
			}
			return verified(...args);
		},
		ports(),
		{
			...sharedPorts,
			acquireEditor: async () => release,
			lock: (_, run) => run(),
			replace,
			read: async () => null,
		},
		async () => [],
		undefined,
		live,
	);
	const card = await (await session(app)).open(
		discovery,
		{ role: "architect" },
		"session",
	);
	if ("kind" in card) throw Error(card.reason);
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	confirming = true;
	const pending = draft.save();
	await entered.promise;
	live.shutdown();
	expect(release).toHaveBeenCalledOnce();
	finish.resolve();
	expect(await pending).not.toBe("saved");
	expect(await draft.save()).not.toBe("saved");
	expect(replace).not.toHaveBeenCalled();
	expect(await app.begin?.(discovery)).toMatchObject({ kind: "denied" });
});

const identity = { ...project, project: "a".repeat(64) };
const attemptInput = {
	...discovery,
	role: "architect",
	assignments: {
		...input.assignments,
		session: { roles: { architect: { model: "demo/stale" } } },
	},
};
function connected(live = createLiveSession()) {
	const discoveryPorts = {
		...ports(),
		findProject: vi.fn(async () => identity),
	};
	const facts = vi.fn(verified);
	const app = createOperations(
		"1",
		facts,
		discoveryPorts,
		undefined,
		undefined,
		undefined,
		live,
	);
	return { app, live, facts, discoveryPorts };
}
test("sessionOverlay transmits only confirmed target assignments; connectedLaunch replaces, never imports them", async () => {
	const { app, live } = connected();
	const receiver = connected();
	const assignments = {
		roles: { architect: { thinking: "off" } },
		groups: { strong: { model: "demo/beta", thinking: "high" } },
	};
	live.replace(identity, 0, {
		roles: { ...assignments.roles, review: { model: "demo/private" } },
		groups: { ...assignments.groups, weak: { thinking: "low" } },
	});
	const snapshot = await app.sessionOverlay(attemptInput);
	if (snapshot.kind === "denied" || !snapshot.value)
		throw Error("Missing overlay");
	expect(JSON.parse(snapshot.value)).toEqual({
		protocolVersion: 1,
		project: identity.project,
		assignments,
	});
	const answer = await app.resolveLaunch(attemptInput);
	expect(answer).toMatchObject({
		kind: "allowed",
		model: { value: "demo/beta", scope: "session", source: "group" },
		thinking: { value: "off", scope: "session", source: "role" },
	});
	expect(
		await receiver.app.connectedLaunch(attemptInput, snapshot.value),
	).toEqual(answer);
	expect(receiver.live.read(identity)).toBeUndefined();
	expect(await receiver.app.sessionOverlay(attemptInput)).toEqual({
		kind: "overlay",
		value: undefined,
	});
	expect(
		await receiver.app.connectedLaunch(
			{ ...attemptInput, role: "solo" },
			snapshot.value,
		),
	).toMatchObject({ kind: "denied" });
	expect(
		await createOperations("1", verified, ports()).sessionOverlay(attemptInput),
	).toMatchObject({ kind: "denied" });
	expect(
		await receiver.app.connectedLaunch(attemptInput, undefined),
	).toMatchObject({ kind: "allowed", ...fields });
	live.replace(identity, 1, {
		roles: { architect: {}, review: { model: "demo/private" } },
		groups: {},
	});
	expect(await app.sessionOverlay(attemptInput)).toEqual({
		kind: "overlay",
		value: undefined,
	});
	expect(await app.sessionOverlay({ ...attemptInput, role: "solo" })).toEqual({
		kind: "overlay",
		value: undefined,
	});
	expect(
		await app.sessionOverlay({ ...attemptInput, role: "missing" }),
	).toMatchObject({ kind: "denied" });
	expect(await app.sessionOverlay(input)).toMatchObject({ kind: "denied" });
});
test("sessionOverlay invalidates pending access when shutdown interrupts an asynchronous read", async () => {
	const { app, live, discoveryPorts } = connected();
	live.replace(identity, 0, { roles: { architect: pair } });
	const wait = Promise.withResolvers<typeof identity>();
	discoveryPorts.findProject.mockReturnValueOnce(wait.promise);
	const pending = app.sessionOverlay(attemptInput);
	await vi.waitFor(() =>
		expect(discoveryPorts.findProject).toHaveBeenCalledOnce(),
	);
	live.shutdown();
	wait.resolve(identity);
	const result = await pending;
	expect(result).toMatchObject({
		kind: "denied",
		reason: expect.any(String),
		fix: expect.any(String),
	});
	expect(result).not.toHaveProperty("value");
	expect(result).not.toHaveProperty("actions");
});
test("connectedLaunch requires discovery and a nonempty v1 overlay for the identified project or absence", async () => {
	const { app, facts } = connected();
	const base = {
		protocolVersion: 1,
		project: identity.project,
		assignments: { roles: { architect: pair } },
	};
	for (const raw of [
		"",
		"{",
		"null",
		"[]",
		...[
			{ ...base, protocolVersion: 2 },
			{ ...base, project: "f".repeat(64) },
			{ ...base, trust: true },
			...[
				{},
				{ roles: {} },
				{ groups: {} },
				{ roles: { architect: {} } },
				{ roles: { review: pair } },
				{ groups: { weak: pair } },
				{ roles: { "\u0000": pair } },
				{ roles: { architect: { model: "bare" } } },
				{ roles: { architect: { thinking: "auto" } } },
				{ roles: { architect: { once: "demo/alpha" } } },
				{ groups: { strong: pair }, roles: {} },
				{ roles: { architect: pair }, preset: "none" },
			].map((assignments) => ({ ...base, assignments })),
		].map((data) => JSON.stringify(data)),
	]) {
		const result = await app.connectedLaunch(attemptInput, raw);
		expect(result, raw).toMatchObject({
			kind: "denied",
			reason: expect.any(String),
			fix: expect.any(String),
		});
		expect(result).not.toHaveProperty("actions");
	}
	for (const request of [
		input,
		{ ...attemptInput, model: "demo/once" },
		{ ...attemptInput, role: "missing" },
	])
		expect(await app.connectedLaunch(request, undefined)).toMatchObject({
			kind: "denied",
		});
	expect(facts).not.toHaveBeenCalled();
});

test("shared recovery reports assignment-dependent roles independently of all three read failures", async () => {
	const source = ports();
	const personal = {
		version: 1,
		groups: {},
		roles: { architect: { model: pair.model }, review: pair },
	};
	let personalBroken = false;
	let sharedBroken = true;
	const facts = vi.fn(verified);
	const ops = createOperations("0.1.0", facts, source, {
		...sharedPorts,
		lock: (_, run) => run(),
		replace: vi.fn(),
		read: async (path) => {
			if (path === project.personalFile)
				return personalBroken
					? { error: "unreadable" }
					: { raw: JSON.stringify(personal), document: personal };
			return sharedBroken ? { error: "invalidJson", line: 3 } : null;
		},
	});
	const request = {
		...discovery,
		protocolVersion: 2 as const,
		assignments: {
			...input.assignments,
			session: { roles: { solo: { model: "pi", thinking: "off" } } },
		},
	};
	const fileNotice = {
		code: "invalidShared",
		address: `${sharedPorts.sharedFile()}:3`,
	};
	expect(await ops.list(request)).toMatchObject({
		fileNotice,
		suspendedRoles: ["architect"],
		rulesStatus: "loaded",
	});
	expect(
		await ops.resolveLaunch({ ...request, role: "architect" }),
	).toMatchObject({
		kind: "denied",
		model: { scope: "personal" },
		thinking: { scope: null, value: null },
	});
	expect(facts.mock.calls.map(([, target]) => target.role).sort()).toEqual([
		"review",
		"solo",
	]);
	personalBroken = true;
	source.readRules.mockRejectedValueOnce(Error());
	const combined = await ops.list(request);
	expect(combined).toMatchObject({
		fileNotice,
		personalNotice: { code: "unreadablePersonal" },
		rulesStatus: { error: "unreadableRules" },
		suspendedRoles: ["architect", "review"],
	});
	expect(await ops.list(request)).toMatchObject({
		fileNotice,
		personalNotice: { code: "unreadablePersonal" },
		rulesStatus: "loaded",
		suspendedRoles: ["architect", "review"],
	});
	sharedBroken = false;
	const remaining = await ops.list(request);
	expect(remaining).not.toHaveProperty("fileNotice");
	expect(remaining).toMatchObject({ suspendedRoles: ["architect", "review"] });
	personalBroken = false;
	expect(await ops.list(request)).not.toHaveProperty("suspendedRoles");
});

test("shared recovery refuses a stale draft and identifies only dependent group members on reopen", async () => {
	const document = { version: 1, ...sample.assignments.project };
	let damaged = false;
	const replace = vi.fn();
	const ops = createOperations(
		"0.1.0",
		verified,
		ports(),
		{
			...sharedPorts,
			lock: (_, run) => run(),
			replace,
			read: async (path) => {
				if (path === project.personalFile) return null;
				return damaged
					? { error: "invalidJson" }
					: { document, raw: JSON.stringify(document) };
			},
		},
		async () => ["demo/alpha", "demo/beta"],
	);
	const owner = await session(ops);
	const request = {
		...discovery,
		assignments: { session: { roles: { review: pair } } },
	};
	const open = () => owner.open(request, { group: "strong" }, "project");
	try {
		const card = await open();
		if ("kind" in card) throw Error(card.reason);
		const draft = await card.edit({ field: "model", value: "demo/beta" });
		damaged = true;
		const refusal = { kind: "denied", reason: "Invalid project settings JSON" };
		expect(await draft.save()).toMatchObject(refusal);
		expect(await open()).toMatchObject({ ...refusal, affected: ["architect"] });
		expect(replace).not.toHaveBeenCalled();
	} finally {
		owner.close();
	}
});
