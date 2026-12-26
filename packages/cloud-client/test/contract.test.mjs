import { readFileSync } from "node:fs";
import Ajv from "@redocly/ajv";
import { load } from "js-yaml";
import { expect, it } from "vitest";

const ajv = new Ajv();
const spec = new URL("../../../contracts/cloud/openapi.yaml", import.meta.url);
const { schemas } = load(readFileSync(spec, "utf8")).components;

it.each(["ChatMessageInput", "SessionChatSettings", "SideChatUpdateInput"])(
  "%s accepts model IDs offered by Cursor Chat",
  (name) => {
    const accepts = ajv.compile(schemas[name].properties.model);
    expect(accepts("")).toBe(name === "SideChatUpdateInput");
    for (const id of ["auto", "default[]", "gpt-5.3-codex[reasoning=medium,fast=false]"]) {
      expect(accepts(id), id).toBe(true);
    }
    for (const id of ["[]", "default[", "default[a b]", "default[]extra", "a".repeat(129)]) {
      expect(accepts(id), id).toBe(false);
    }
  },
);

it("caps the entire side chat model ID at 200 characters", () => {
  const accepts = ajv.compile(schemas.SideChatUpdateInput.properties.model);
  expect(accepts(`a[${"x".repeat(197)}]`)).toBe(true);
  expect(accepts(`a[${"x".repeat(198)}]`)).toBe(false);
});
