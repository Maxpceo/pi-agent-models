import { appendFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { runCli } from "../dist/startup/run-cli.js";
import { wire } from "../dist/startup/wire.js";
import { fixtureFacts } from "./facts.ts";

// This offline provider receives the actual child state, never the prediction.
if (process.argv[2] === "first-request") {
	const response = (await text(process.stdin))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.find((r) => r.command === "get_state" && r.success);
	const { provider, id } = response.data.model;
	const model = `${provider}/${id}`;
	appendFileSync(`${process.env.HOME}/requests`, `${model}\n`);
	console.error(`Synthetic request failed: ${model}`);
	process.exitCode = 2;
} else {
	const verify = fixtureFacts(process.cwd(), process.env);
	const checked = async (...args) => {
		appendFileSync(`${process.env.HOME}/checks`, "verify\n");
		return verify(...args);
	};
	if (process.argv[2] === "--connected") {
		const cli = wire(checked).connectedCli(
			process.env.PI_AGENT_MODELS_SESSION_OVERLAY,
		);
		process.exitCode = await cli(
			process.argv.slice(3),
			process.stdin.setEncoding("utf8"),
			(line) => process.stdout.write(line),
			(line) => process.stderr.write(line),
		);
	} else process.exitCode = await runCli(checked);
}
