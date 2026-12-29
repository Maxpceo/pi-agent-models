// A project update replaces files at the same URLs. Restart the consumer too:
// the ESM cache would otherwise keep the old package and its transitive imports.
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { fixtureFacts, fixtureModels } from "./facts.ts";

const input = JSON.parse(await text(process.stdin));
const entry = pathToFileURL(process.argv[2]);
const api = await import(entry);
const standalone = await api.resolveLaunch(input);
const preview = await api.preview(input);
// Only the lab injects synthetic evidence, never the public request.
const { wire } = await import(new URL("./wire.js", entry));
const wired = wire(fixtureFacts(process.cwd(), process.env), fixtureModels);
console.log(
	JSON.stringify({
		standalone,
		preview,
		answer: await wired.api.resolveLaunch(input),
		verified: await wired.api.preview(input),
	}),
);
