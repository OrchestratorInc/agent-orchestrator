import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const spec = new URL("../../../contracts/cloud/openapi.yaml", import.meta.url);
const { schemas } = load(readFileSync(spec, "utf8")).components;

it.each(["ChatMessageInput", "SessionChatSettings", "SideChatUpdateInput"])(
  "%s accepts model IDs offered by Cursor Chat",
  (name) => {
    const pattern = new RegExp(schemas[name].properties.model.pattern);
    expect(pattern.test("")).toBe(name === "SideChatUpdateInput");
    for (const id of ["auto", "default[]", "gpt-5.3-codex[reasoning=medium,fast=false]"]) {
      expect(id).toMatch(pattern);
    }
    for (const id of ["[]", "default[", "default[a b]", "default[]extra", "a".repeat(129)]) {
      expect(id).not.toMatch(pattern);
    }
  },
);
