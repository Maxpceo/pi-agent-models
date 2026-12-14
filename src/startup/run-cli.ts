import { argv, stderr, stdin, stdout } from "node:process";
import type { Facts } from "../application/index.js";
import { wire } from "./wire.js";

export function runCli(facts?: Facts) {
	return wire(facts).cli(
		argv.slice(2),
		stdin.setEncoding("utf8"),
		(line) => stdout.write(line),
		(line) => stderr.write(line),
	);
}
