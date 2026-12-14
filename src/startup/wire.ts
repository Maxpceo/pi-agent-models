import manifest from "../../package.json" with { type: "json" };
import { bindApi } from "../api/index.js";
import { createOperations, type Facts } from "../application/index.js";
import { bindCli } from "../cli/index.js";
import {
	findProject,
	readCatalog,
	readRules,
} from "../infrastructure/index.js";
import { bindMenu, registerMenu } from "../menu/index.js";

export { registerMenu };
export function wire(facts?: Facts) {
	const operations = createOperations(manifest.version, facts, {
		findProject,
		readCatalog,
		readRules,
	});
	return {
		api: bindApi(operations),
		cli: bindCli(operations),
		menu: bindMenu(operations),
	};
}
