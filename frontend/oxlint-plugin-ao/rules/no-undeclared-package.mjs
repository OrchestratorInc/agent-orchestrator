import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";

/** The package an import names, or null for a file, an alias, a Node built-in or a virtual module. */
export function packageOf(source) {
	if (/^([./#~]|@\/|[a-z]+:)/i.test(source) || isBuiltin(source)) return null;
	return source.split("/", source.startsWith("@") ? 2 : 1).join("/");
}

/** Whether `manifest` is the package or lists it. Its `@types` package is enough only for a type-only import. */
export function declares(manifest, name, typeOnly = false) {
	const types = `@types/${name.replace(/^@/, "").replace("/", "__")}`;
	return name === manifest.name || [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].some((listed) => listed && (name in listed || (typeOnly && types in listed)));
}

function isTypeOnly({ type, importKind, exportKind, specifiers = [] }) {
	if (type === "TSImportType" || importKind === "type" || exportKind === "type") return true;
	return specifiers.length > 0 && specifiers.every((specifier) => specifier.importKind === "type" || specifier.exportKind === "type");
}

const manifests = new Map();
function nearestManifest(directory) {
	if (!manifests.has(directory)) {
		const file = join(directory, "package.json");
		const parent = dirname(directory);
		manifests.set(directory, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : parent === directory ? null : nearestManifest(parent));
	}
	return manifests.get(directory);
}

/** An import that works only because another package installed it breaks when that package drops or moves it. */
export default {
	meta: {
		type: "problem",
		docs: { description: "Require every imported package to be listed in the nearest package.json." },
		schema: [{ type: "object", properties: { allow: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
	},
	create(context) {
		const allow = context.options[0]?.allow ?? [];
		const check = (node, typeOnly = false) => {
			const name = typeof node?.value === "string" ? packageOf(node.value) : null;
			if (!name || allow.includes(name)) return;
			const manifest = nearestManifest(dirname(context.filename));
			if (manifest && !declares(manifest, name, typeOnly)) {
				context.report({ node, message: `"${name}" is not in the nearest package.json. Add it there with the version the lockfile already resolves.` });
			}
		};
		const fromSource = (node) => check(node.source, isTypeOnly(node));
		return {
			ImportDeclaration: fromSource,
			ExportNamedDeclaration: fromSource,
			ExportAllDeclaration: fromSource,
			ImportExpression: fromSource,
			TSImportType: fromSource,
			TSImportEqualsDeclaration: (node) => check(node.moduleReference.expression, isTypeOnly(node)),
			CallExpression(node) {
				if (node.callee.type === "Identifier" && node.callee.name === "require") check(node.arguments[0]);
			},
		};
	},
};
