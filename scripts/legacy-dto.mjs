import { readFileSync, writeFileSync } from "node:fs";

const filename = "frontend/src/api/schema.ts";
const generated = readFileSync(filename, "utf8");
const active = generated
  .replace("export interface components {", "interface LocalComponents {")
  .replace("export interface paths {", "export interface LocalPaths {")
  .replace("export interface operations {", "export interface LocalOperations {");
if (!active.includes("interface LocalComponents {") || !active.includes("interface LocalPaths {") || !active.includes("interface LocalOperations {")) {
  throw new Error("Unexpected generated schema");
}
writeFileSync(filename, active + `
import type { LegacySchemas, Operations, Paths } from "./historical";
export type components = Omit<LocalComponents, "schemas"> & {
    schemas: LocalComponents["schemas"] & Omit<LegacySchemas, keyof LocalComponents["schemas"]>;
};
export type operations = LocalOperations & Omit<Operations, keyof LocalOperations>;
export type paths = LocalPaths & Omit<Paths, keyof LocalPaths>;
`);
