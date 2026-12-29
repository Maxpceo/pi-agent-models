import manifest from "../../package.json" with { type: "json" };
import { bindApi } from "../api/index.js";
import { createOperations, } from "../application/index.js";
import { bindCli } from "../cli/index.js";
import { findProject, languageStorage, readCatalog, readRules, storage, } from "../infrastructure/index.js";
import { bindMenu, registerMenu } from "../menu/index.js";
export { registerMenu };
export function wire(facts, models, live) {
    const operations = createOperations(manifest.version, facts, {
        findProject,
        readCatalog,
        readRules,
    }, storage, models, languageStorage, live);
    return {
        api: bindApi(operations),
        cli: bindCli(operations),
        sessionOverlay: operations.sessionOverlay,
        connectedCli: (overlay) => bindCli({
            ...operations,
            preview: (request) => operations.connectedPreview(request, overlay),
            resolveLaunch: (request) => operations.connectedLaunch(request, overlay),
        }),
        menu: bindMenu(operations),
    };
}
