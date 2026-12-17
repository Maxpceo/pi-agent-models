import { expect, test, vi } from "vitest";
import {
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
	sharedFile: () => "/main/.pi/agent-models.json",
	remember: async () => true,
};
const verified: Facts = async (actions, target) =>
	mockFacts({
		model: actions.model.action === "send" ? actions.model.value : "demo/alpha",
		thinking:
			actions.thinking.action === "send" ? actions.thinking.value : "low",
	})(actions, target);
test("personal edits recheck the full group, merge independent edits, and refuse a conflicting removal", async () => {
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
	if (!api.open) throw Error();
	const editor = await api.open(discovery, { group: "strong" });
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
	const conflict = await reset.save();
	expect(conflict).toMatchObject({
		kind: "roles",
		name: "architect",
		field: "thinking",
		saved: "off",
		draft: undefined,
	});
	if (typeof conflict === "string" || !("resolve" in conflict)) throw Error();
	expect(replace).not.toHaveBeenCalled();
	expect(await conflict.resolve("saved")).toBe("saved");
	expect(disk).toEqual({
		version: 1,
		roles: { architect: { thinking: "off" } },
		groups: { strong: { model: "demo/beta" } },
	});
	expect(source.readRules).toHaveBeenCalledTimes(3);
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
	if (!api.open) throw Error();
	const editor = await api.open(discovery, { role: "architect" });
	if ("kind" in editor) throw Error();
	const draft = await editor.edit({ field: "model", value: "demo/beta" });
	expect(await draft.save()).toBe("changed");
	expect(locked).toBe(false);
	expect(replace).toHaveBeenCalledTimes(3);
	expect(source.readRules).toHaveBeenCalledTimes(4);
	expect(replace).toHaveBeenLastCalledWith(
		project,
		JSON.stringify(external),
		{
			roles: { architect: { model: "demo/beta", thinking: "off" } },
			groups: {},
		},
		"personal",
	);
	source.readRules.mockResolvedValueOnce({
		deniedModels: ["demo/beta"],
		deniedProviders: [],
	});
	expect(await draft.save()).toMatchObject({
		canSave: false,
		proposed: { reason: expect.stringMatching(/Model denied/) },
	});
	expect(locked).toBe(false);
	expect(replace).toHaveBeenCalledTimes(3);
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
	if (!api.open) throw Error();
	const subject = { group: "strong" };
	const seed = { roles: { hidden: { model: "invalid" } } };
	expect(
		await api.open({ ...discovery, assignments: { personal: seed } }, subject),
	).toMatchObject({
		kind: "denied",
		reason: expect.stringMatching(/Invalid personal/),
	});
	expect(await api.open(discovery, { group: "removed" })).toMatchObject({
		kind: "denied",
	});
	choices.mockRejectedValueOnce(Error());
	expect(await api.open(discovery, subject)).toMatchObject({ kind: "denied" });
	const editor = await api.open(discovery, subject);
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
	if (!api.open) throw Error();
	const editor = await api.open(discovery, { group: "strong" });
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
			groups: { strong: { model: "demo/beta" } },
			roles: {},
		},
		"personal",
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

test("unstable shared reads retry under one lock, retain the draft on churn and merge the stable revision", async () => {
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
	const card = await api.open?.(discovery, { role: "architect" }, "project");
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	unstable = 3;
	expect(await draft.save()).toBe("changed");
	expect(replace).not.toHaveBeenCalled();
	expect(locks).toBe(1);
	unstable = 1;
	expect(await draft.save()).toBe("saved");
	expect(locks).toBe(2);
	expect(p.readRules).toHaveBeenCalledTimes(6);
	expect(replace).toHaveBeenCalledExactlyOnceWith(
		project,
		JSON.stringify(document),
		{
			roles: { architect: { model: "demo/beta", thinking: "off" } },
			groups: {},
		},
		"project",
	);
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
		const card = await api.open?.(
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
	const card = await api.open?.(discovery, { group: "strong" }, "project");
	if (!card || "kind" in card) throw Error();
	expect(card.scope).toBe("project");
	expect(card.destination).toBe(shared);
	expect(remember).toHaveBeenCalledWith(project, JSON.stringify(document));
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
	expect(await edited.save()).toBe("conflict");
	expect(replace).not.toHaveBeenCalled();
});

test("answers reacquire the project lock and recheck all disputes after an external replacement", async () => {
	let locked = false,
		locks = 0;
	const pair = { model: "demo/alpha", thinking: "low" };
	const disk = { version: 1, roles: { architect: pair }, groups: {} };
	const replace = vi.fn(async () => {
		expect(locked).toBe(true);
		pair.model = "demo/alpha";
		return "changed" as const;
	});
	const api = createOperations(
		"0.1.0",
		verified,
		ports(),
		{
			...sharedPorts,
			async read(path) {
				expect(locked).toBe(locks > 0);
				return path === project.personalFile
					? { raw: JSON.stringify(disk), document: structuredClone(disk) }
					: null;
			},
			async lock(_, run) {
				expect(locked).toBe(false);
				locks++;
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
	const card = await api.open?.(discovery, { role: "architect" });
	if (!card || "kind" in card) throw Error();
	const draft = await (
		await card.edit({ field: "model", value: "demo/beta" })
	).edit({ field: "thinking", value: "high" });
	Object.assign(pair, { model: "pi", thinking: "off" });
	const first = await draft.save();
	expect(locked).toBe(false);
	expect(first).toMatchObject({
		field: "model",
		saved: "pi",
		draft: "demo/beta",
	});
	if (typeof first === "string" || !("resolve" in first)) throw Error();
	const second = await first.resolve("draft");
	expect(locked).toBe(false);
	expect(second).toMatchObject({
		field: "thinking",
		saved: "off",
		draft: "high",
	});
	expect(replace).not.toHaveBeenCalled();
	if (typeof second === "string" || !("resolve" in second)) throw Error();
	const again = await second.resolve("saved");
	expect(again).toMatchObject({
		field: "model",
		saved: "demo/alpha",
		draft: "demo/beta",
	});
	expect(replace).toHaveBeenCalledTimes(1);
	expect(locked).toBe(false);
	if (typeof again === "string" || !("resolve" in again)) throw Error();
	expect(await again.resolve("saved")).toBe("saved");
	expect(replace).toHaveBeenCalledTimes(1);
	expect(locks).toBe(4);
});

test("language compares modes under a separate lock and rechecks both answers", async () => {
	let raw: string | null = null,
		locked = false;
	const api = createOperations(
		"1",
		undefined,
		undefined,
		undefined,
		undefined,
		{
			file: async () => "/profile/settings.json",
			auto: () => "ru",
			read: async () =>
				raw === null ? null : { raw, document: JSON.parse(raw) },
			async lock(_file, run) {
				expect(locked).toBe(false);
				locked = true;
				try {
					return await run();
				} finally {
					locked = false;
				}
			},
			async replace(_file, previous, language) {
				expect(locked).toBe(true);
				expect(previous).toBe(raw);
				raw = JSON.stringify({ version: 1, language });
				return "saved";
			},
		},
	);
	for (const keep of ["draft", "saved"] as const) {
		raw = null;
		const a = await api.language?.(),
			b = await api.language?.();
		if (!a?.save || !b?.save) throw Error();
		expect(a.mode).toBe("auto");
		expect(await a.save("ru")).toMatchObject({ mode: "ru" });
		expect(await b.save("ru")).toMatchObject({ mode: "ru" });
		const question = await b.save("en");
		if (typeof question === "string" || !("resolve" in question)) throw Error();
		expect(question).toMatchObject({ saved: "ru", draft: "en" });
		expect(locked).toBe(false);
		raw = null;
		const later = await question.resolve(keep);
		if (typeof later === "string" || !("resolve" in later)) throw Error();
		expect(later.saved).toBe("auto");
		expect(await later.resolve(keep)).toMatchObject({
			mode: keep === "draft" ? "en" : "auto",
		});
		expect(raw).toBe(keep === "draft" ? '{"version":1,"language":"en"}' : null);
	}
});

test("a failed language replacement retains the last answered comparison point for retries", async () => {
	let language = "auto";
	const replace = vi
		.fn()
		.mockResolvedValueOnce("permission")
		.mockRejectedValueOnce(Error());
	const app = createOperations(
		"1",
		undefined,
		undefined,
		undefined,
		undefined,
		{
			file: async () => "/profile/settings.json",
			auto: () => "en",
			read: async () => ({ raw: "saved", document: { version: 1, language } }),
			lock: (_file, run) => run(),
			replace,
		},
	);
	const editor = await app.language?.();
	if (!editor?.save) throw Error();
	language = "ru";
	const conflict = await editor.save("en");
	if (typeof conflict === "string" || !("resolve" in conflict)) throw Error();
	expect(await conflict.resolve("draft")).toBe("permission");
	expect(await editor.save("en")).toBe("writeFailed");
	language = "auto";
	expect(await editor.save("en")).toMatchObject({ saved: "auto", draft: "en" });
	language = "ru";
	expect(await editor.save("en")).toMatchObject({ saved: "ru", draft: "en" });
	expect(replace).toHaveBeenCalledTimes(2);
});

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
	const card = await api.open?.(discovery, { group: "strong" }, "project");
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	disk.groups.strong.model = "pi";
	const options = { describeSharedChange: true, reviewShared: true };
	const conflict = await draft.save(options);
	if (typeof conflict === "string" || !("resolve" in conflict)) throw Error();
	const preview = await conflict.resolve("draft");
	expect(replace).not.toHaveBeenCalled();
	if (typeof preview === "string" || !("edit" in preview)) throw Error();
	expect(preview.members[0]?.current.model.source).toBe("group-pi");
	personal = {
		version: 1,
		roles: {},
		groups: { strong: { thinking: "high" } },
	} as typeof disk;
	const changed = await preview.save(options);
	if (typeof changed === "string" || !("edit" in changed)) throw Error();
	expect(changed.members[0]?.proposed.thinking).toMatchObject({
		scope: "personal",
		value: "high",
	});
	expect(replace).not.toHaveBeenCalled();
	personal.roles = { review: { thinking: "high", model: "demo/alpha" } };
	const memberOnly = await changed.save(options);
	if (typeof memberOnly === "string" || !("edit" in memberOnly)) throw Error();
	expect(memberOnly.proposed).toEqual(changed.proposed);
	expect(memberOnly.members[1]?.proposed.thinking).toMatchObject({
		scope: "personal",
		source: "role",
		value: "high",
	});
	expect(replace).not.toHaveBeenCalled();
	expect(await memberOnly.save(options)).toBe("permission");
	disk.groups.strong.model = "demo/alpha";
	expect(await changed.save(options)).toMatchObject({
		field: "model",
		saved: "demo/alpha",
	});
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
	const card = await api.open?.(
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
	const other = await api.open?.(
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
	const card = await api.open?.(
		{ ...discovery, assignments: {} },
		{ group: "strong" },
		"project",
	);
	if (!card || "kind" in card) throw Error();
	const options = { describeSharedChange: true, reviewShared: true };
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	disk.roles.review = { ...pair, thinking: "off" };
	expect(await draft.save(options)).toMatchObject({
		members: [{}, { projectOverride: { before: { thinking: "off" } } }],
	});
	disk = null;
	expect(await (await card.edit({})).save(options)).not.toBe("saved");
	expect(replace).not.toHaveBeenCalled();
});
test("shared review keeps transient member failures retryable", async () => {
	let fail = false;
	const replace = vi.fn().mockResolvedValue("saved");
	const api = createOperations(
		"1",
		async (a, target) => {
			if (fail && target.role === "review") throw Error();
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
	const card = await api.open?.(discovery, { group: "strong" }, "project");
	if (!card || "kind" in card) throw Error();
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	const options = { describeSharedChange: true, reviewShared: true };
	fail = true;
	expect(await draft.save(options)).toMatchObject({
		kind: "denied",
		role: "review",
	});
	expect(replace).not.toHaveBeenCalled();
	fail = false;
	expect(await draft.save(options)).toBe("saved");
});

test("cancelling the second nested conflict retains both resets; undo only rebases that member", async () => {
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
	const start = await api.open?.(
		{ ...discovery, catalog },
		{ group: "strong" },
	);
	if (!start || "kind" in start) throw Error();
	const one = await start.edit({ member: actors[0] as string });
	const both = await one.edit({ member: actors[1] as string });
	const draft = await both.edit({ field: "thinking", value: "off" });
	roles = Object.fromEntries(actors.map((id) => [id, { model: "demo/beta" }]));
	const first = await draft.save({
		describeSharedChange: true,
		previewOnly: true,
	});
	if (typeof first === "string" || !("resolve" in first)) throw Error();
	const second = await first.resolve("saved");
	if (typeof second === "string" || !("resolve" in second) || !second.refreshed)
		throw Error();
	expect(second.refreshed.members.map((m) => m.assignment)).toEqual([{}, {}]);
	const undo = await second.refreshed.edit({ member: first.name, undo: true });
	roles = Object.fromEntries([
		[first.name, { model: "demo/alpha" }],
		[second.name, { model: "demo/beta" }],
	]);
	const again = await undo.save();
	expect(again).toMatchObject({
		name: second.name,
		field: "model",
		saved: "demo/beta",
	});
	expect(replace).not.toHaveBeenCalled();
	if (typeof again === "string" || !("resolve" in again)) throw Error();
	expect(await again.resolve("draft")).toBe("saved");
	expect(replace.mock.calls[0]?.[2].roles).toEqual({
		[first.name]: { model: "demo/alpha" },
	});
});

test("cancelled refresh compares an explicit new choice to the refreshed value and retries transient failures", async () => {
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
	const start = await api.open?.(discovery, { group: "strong" });
	if (!start || "kind" in start) throw Error();
	const draft = await start.edit({ field: "model", value: "demo/beta" });
	const options = { describeSharedChange: true, previewOnly: true };
	failed = true;
	expect(await draft.save(options)).toMatchObject({
		kind: "denied",
		role: "review",
	});
	failed = false;
	model = "pi";
	const question = await draft.save(options);
	if (
		typeof question === "string" ||
		!("resolve" in question) ||
		!question.refreshed
	)
		throw Error();
	expect(await question.refreshed.save()).toMatchObject({
		saved: model,
		draft: "demo/beta",
	});
	const explicit = await question.refreshed.edit({
		field: "model",
		value: "demo/alpha",
	});
	expect(await explicit.save()).toBe("saved");
	expect(replace.mock.calls[0]?.[2].groups.strong.model).toBe("demo/alpha");
});
