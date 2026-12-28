import { isBuiltin } from "node:module";
import { relative, resolve } from "node:path";
import ts from "typescript";

const allowed = {
	domain: [],
	application: ["domain"],
	infrastructure: ["application", "domain"],
	cli: ["application"],
	api: ["application"],
	menu: ["application"],
	startup: ["application", "infrastructure", "api", "cli", "menu"],
};
const root = process.cwd();
const { options } = ts.getParsedCommandLineOfConfigFile(
	"tsconfig.json",
	{},
	ts.sys,
);
const files = ts.sys.readDirectory(resolve("src"), [
	".ts",
	".mts",
	".cts",
	".tsx",
]);
const program = ts.createProgram(files, options);
const checker = program.getTypeChecker();
const graph = new Map();
const errors = new Set();
const layer = (file) => relative("src", file).split("/")[0];
const externalGlobals = new Set([
	"process",
	"global",
	"globalThis",
	"fetch",
	"WebSocket",
	"require",
	"module",
	"XMLHttpRequest",
	"Deno",
	"Bun",
	"eval",
	"Function",
	"navigator",
	"console",
	"__dirname",
	"__filename",
]);
for (const file of files) {
	const source = program.getSourceFile(file);
	const owner = layer(file);
	const edges = [];
	graph.set(file, edges);
	const fail = (reason) => errors.add(`${relative(root, file)}: ${reason}`);
	if (!Object.hasOwn(allowed, owner)) {
		fail("unknown module");
		continue;
	}
	const pure = owner === "domain" || owner === "application";
	const allowBuiltins = ["startup", "infrastructure", "cli"].includes(owner);
	const loader = file === resolve("src/startup/loader.ts");
	let loadedMenu = false;
	function verifiedMenuImport(call) {
		if (
			!loader ||
			loadedMenu ||
			call.expression.kind !== ts.SyntaxKind.ImportKeyword ||
			call.arguments.length !== 1
		)
			return false;
		const url = call.arguments[0];
		if (
			!ts.isPropertyAccessExpression(url) ||
			url.name.text !== "menu" ||
			!ts.isIdentifier(url.expression)
		)
			return false;
		const target = checker.getSymbolAtLocation(
			url.expression,
		)?.valueDeclaration;
		if (
			!target ||
			!ts.isVariableDeclaration(target) ||
			!ts.isIdentifier(target.name) ||
			!(target.parent.flags & ts.NodeFlags.Const) ||
			!target.initializer
		)
			return false;
		const awaited = target.initializer;
		if (
			!ts.isAwaitExpression(awaited) ||
			!ts.isCallExpression(awaited.expression)
		)
			return false;
		const fn = awaited.expression.expression;
		const declaration = checker.getSymbolAtLocation(fn)?.valueDeclaration;
		if (
			!ts.isIdentifier(fn) ||
			fn.text !== "locate" ||
			!declaration ||
			!ts.isFunctionDeclaration(declaration) ||
			declaration.parent !== source
		)
			return false;
		loadedMenu = true;
		return true;
	}
	function dependency(literal, typeOnly) {
		if (!literal || !ts.isStringLiteralLike(literal))
			return fail("dynamic dependency");
		const name = literal.text;
		if (isBuiltin(name)) {
			if (!allowBuiltins) fail(`builtin ${name}`);
			return;
		}
		const target = ts.resolveModuleName(name, file, options, ts.sys)
			.resolvedModule?.resolvedFileName;
		if (owner === "startup" && target === resolve("package.json")) return;
		if (!target || !files.includes(target)) {
			if (
				(loader || file === resolve("src/startup/setup.ts")) &&
				name === "@earendil-works/pi-coding-agent" &&
				ts.isImportDeclaration(literal.parent)
			) {
				const clause = literal.parent.importClause;
				const bindings = clause?.namedBindings;
				if (
					!clause?.name &&
					bindings &&
					ts.isNamedImports(bindings) &&
					bindings.elements.length &&
					bindings.elements.every(
						(item) =>
							!item.propertyName &&
							([
								"getAgentDir",
								"SettingsManager",
								"DefaultPackageManager",
								"ProjectTrustStore",
							].includes(item.name.text) ||
								((clause.isTypeOnly || item.isTypeOnly) &&
									["ExtensionAPI", "ExtensionContext"].includes(
										item.name.text,
									))),
					)
				)
					return;
			}
			if (file === resolve("src/infrastructure/catalog.ts") && name === "yaml")
				return;
			if (
				owner === "menu" &&
				["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"].includes(
					name,
				) &&
				typeOnly
			)
				return;
			return fail(`external dependency ${name}`);
		}
		edges.push(target);
		const dest = layer(target);
		if (owner === dest) return;
		if (
			!allowed[owner].includes(dest) ||
			(owner === "infrastructure" && !typeOnly)
		)
			fail(`forbidden ${owner} -> ${dest}`);
		if (target !== resolve("src", dest, "index.ts"))
			fail(`internal bypass ${name}`);
	}
	function visit(node) {
		if (ts.isImportDeclaration(node))
			dependency(node.moduleSpecifier, node.importClause?.isTypeOnly);
		if (ts.isExportDeclaration(node) && node.moduleSpecifier)
			dependency(node.moduleSpecifier, node.isTypeOnly);
		if (ts.isImportTypeNode(node)) dependency(node.argument.literal, true);
		if (ts.isExternalModuleReference(node)) dependency(node.expression, false);
		if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				node.expression.getText(source) === "require") &&
			!verifiedMenuImport(node)
		)
			dependency(node.arguments[0], false);
		// Global process (also via globalThis) exposes getBuiltinModule without an import.
		if (
			ts.isIdentifier(node) &&
			((pure && externalGlobals.has(node.text)) ||
				(!allowBuiltins &&
					["process", "globalThis", "global"].includes(node.text)))
		) {
			const symbol = ts.isShorthandPropertyAssignment(node.parent)
				? checker.getShorthandAssignmentValueSymbol(node.parent)
				: checker.getSymbolAtLocation(node);
			if (
				!symbol?.declarations?.some((d) =>
					files.includes(d.getSourceFile().fileName),
				)
			)
				fail(`external global ${node.text}`);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
}
const active = new Set(),
	done = new Set();
function walk(file) {
	if (active.has(file)) errors.add(`cycle at ${relative(root, file)}`);
	if (done.has(file)) return;
	done.add(file);
	active.add(file);
	for (const next of graph.get(file)) walk(next);
	active.delete(file);
}
for (const file of files) walk(file);
if (errors.size || !files.length) {
	console.error([...errors].join("\n") || "empty graph");
	process.exitCode = 1;
} else console.log(`Module boundaries: ${files.length} files OK`);
