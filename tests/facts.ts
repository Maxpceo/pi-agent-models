import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Facts } from "../src/application/index.js";

type Fixture = {
	PI_BIN: string;
	PI_CODING_AGENT_DIR: string;
	EXPECTED_PROJECT: string;
	EXPECTED_SESSION?: string;
	CHILD_TRUST: string;
	WRONG_FACT: string;
	OFFLINE_MODEL: string;
};
type Settings = {
	defaultProvider?: string;
	defaultModel?: string;
	defaultThinkingLevel?: string;
	modelThinkingLevels?: Record<string, string>;
	enabledModels?: string[];
};
function read(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}
function projectSettings(cwd: string): Settings {
	try {
		return read(join(cwd, ".pi/settings.json"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}
export const fixtureModels = async () => [
	"demo/alpha",
	"demo/beta",
	"demo/extended",
];

// Deliberately limited to the lab's synthetic providers, exact enabledModels
// entries and new sessions. Never ask RPC to predict its own result.
export function fixtureFacts(cwd: string, env: Fixture): Facts {
	return async (actions, target) => {
		const profile = env.PI_CODING_AGENT_DIR;
		if (
			target.cwd !== cwd ||
			target.project !== env.EXPECTED_PROJECT ||
			target.profile !== profile ||
			target.user !== "demo" ||
			target.session !== (env.EXPECTED_SESSION ?? "sample") ||
			(target.role !== null &&
				![
					"architect",
					"code-reviewer",
					"reviewer",
					"auditor",
					"writer",
				].includes(target.role))
		)
			return null;
		const trusted = env.CHILD_TRUST === "confirmed";
		const piVersion = read(
			join(dirname(env.PI_BIN), "../../package.json"),
		).version;
		const global: Settings = read(join(profile, "settings.json"));
		const project = trusted ? projectSettings(cwd) : {};
		const settings: Settings = {
			...global,
			...project,
			modelThinkingLevels: {
				...global.modelThinkingLevels,
				...project.modelThinkingLevels,
			},
		};
		const providers: Record<
			string,
			{ apiKey?: string; models: { id: string; reasoning: boolean }[] }
		> = read(join(profile, "models.json")).providers;
		const available = new Map<string, string[]>();
		for (const [provider, config] of Object.entries(providers)) {
			if (config.apiKey !== "synthetic") continue;
			if ("modelOverrides" in config) return null;
			for (const model of config.models) {
				const max =
					"thinkingLevelMap" in model &&
					provider === "demo" &&
					model.id === "extended" &&
					JSON.stringify(model.thinkingLevelMap) === '{"max":"max"}';
				const xhigh =
					"thinkingLevelMap" in model &&
					provider === "demo" &&
					model.id === "advanced" &&
					JSON.stringify(model.thinkingLevelMap) === '{"xhigh":"xhigh"}';
				if (
					typeof model.reasoning !== "boolean" ||
					("thinkingLevelMap" in model && !max && !xhigh)
				)
					return null;
				available.set(
					`${provider}/${model.id}`,
					model.reasoning
						? [
								"off",
								"minimal",
								"low",
								"medium",
								"high",
								...(max ? ["max"] : []),
								...(xhigh ? ["xhigh"] : []),
							]
						: ["off"],
				);
			}
		}
		const saved = settings.defaultModel
			? `${settings.defaultProvider}/${settings.defaultModel}`
			: null;
		const scope: { id: string; level: string | undefined }[] = [];
		for (const entry of settings.enabledModels ?? []) {
			const [id, level, extra] = entry.split(":");
			if (
				!id ||
				!available.has(id) ||
				extra !== undefined ||
				(level !== undefined &&
					!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
						level,
					))
			)
				return null;
			scope.push({ id, level });
		}
		const entry =
			actions.model.action === "omit" && (!saved || available.has(saved))
				? (scope.find((item) => item.id === saved) ?? scope[0])
				: undefined;
		const model =
			actions.model.action === "send"
				? actions.model.value
				: (entry?.id ?? saved ?? available.keys().next().value ?? null);
		const thinking =
			actions.thinking.action === "send"
				? actions.thinking.value
				: model
					? (entry?.level ??
						settings.modelThinkingLevels?.[model] ??
						settings.defaultThinkingLevel ??
						"medium")
					: null;
		const proof: NonNullable<Awaited<ReturnType<Facts>>> = {
			target,
			actions,
			piVersion,
			trusted,
			model,
			thinking,
			availability:
				model === env.OFFLINE_MODEL
					? "offline"
					: model && available.has(model)
						? "available"
						: "unavailable",
			supported: model ? (available.get(model) ?? []) : [],
		};
		switch (env.WRONG_FACT) {
			case "version":
				return { ...proof, piVersion: "1.10.1" };
			case "cwd":
			case "profile":
				return { ...proof, target: { ...target, [env.WRONG_FACT]: "another" } };
			case "model":
			case "thinking":
				return {
					...proof,
					actions: { ...actions, [env.WRONG_FACT]: { action: "omit" } },
				};
			default:
				return proof;
		}
	};
}

export function mockFacts(pair: { model: string; thinking: string }): Facts {
	return async (actions, target) => ({
		...pair,
		actions,
		target,
		piVersion: "1.10.0",
		trusted: true,
		availability: "available",
		supported: ["off", "low", "high"],
	});
}
