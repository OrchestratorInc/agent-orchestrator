export function elicitationContent(
	schema: { properties?: Record<string, { type?: unknown }>; required?: string[] } | undefined,
	values: Record<string, unknown>,
): Record<string, unknown> {
	const content = { ...values };
	for (const [name, { type }] of Object.entries(schema?.properties ?? {})) {
		if ((type === "number" || type === "integer") && content[name] === "" && !schema?.required?.includes(name)) {
			delete content[name];
		}
	}
	return content;
}
