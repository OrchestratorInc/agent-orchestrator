/** DESIGN.md §9: every action is a Button and every row, card or tab a Pressable. */
export default {
	meta: { type: "problem", docs: { description: "Disallow raw <button> outside components/ui." } },
	create(context) {
		return {
			JSXOpeningElement(node) {
				if (node.name.type !== "JSXIdentifier" || node.name.name !== "button") return;
				context.report({
					node,
					message:
						"Use Button (components/ui/button) for an action, or Pressable (components/ui/pressable) for a row, card, tab or disclosure, never a raw <button> (DESIGN.md §9). Pressable keeps your classes and adds only text-left and outline-none.",
				});
			},
		};
	},
};
