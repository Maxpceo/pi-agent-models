import { appendFileSync, realpathSync } from "node:fs";
import { Socket } from "node:net";

const block = () => {
	appendFileSync(`${process.env.HOME}/attempts`, "network\n");
	throw new Error("Offline test");
};
Socket.prototype.connect = block;
globalThis.fetch = block;
if (realpathSync(process.argv[1]) === process.env.PI_BIN) {
	appendFileSync(
		`${process.env.HOME}/argv`,
		`${JSON.stringify(process.argv.slice(2))}\n`,
	);
}
