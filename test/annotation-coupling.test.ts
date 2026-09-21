import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ForgeClient } from "../src/client.js";
import { OrganizationResolver } from "../src/org.js";
import { tools, type ToolContext } from "../src/tools/index.js";
import { fakeFetch, type FakeFetch } from "./support/fake-fetch.js";

/**
 * What a tool ANNOTATES about itself, against what its handler DOES.
 *
 * `ToolDefinition` lets any handler carry any annotation, and until this file
 * nothing checked the two against each other. The first defect it closes is a tool
 * annotated `readOnlyHint: true` whose handler writes: the annotation is what a host
 * reads to decide whether to demand confirmation before a production mutation, so a
 * wrong one does not mislabel the tool, it removes the confirmation from exactly the
 * call that needed it.
 *
 * Every test here is driven from the registry, never from a list of tool names: a
 * hand-written list checks membership, and membership is exactly what the author of
 * the offending tool would have updated on the way past.
 */

/** Obviously fake. A real Forge credential never enters this repository. */
const TOKEN = "test-token";
const ORG = "zenosyne-ltd";
const SERVER = "1";
const SITE = "2";

/** The scope variables every test here clears, and restores afterwards. */
const SCOPE_VARS = [
  "FORGE_WRITES_ENABLED",
  "FORGE_WRITABLE_SERVER_IDS",
  "FORGE_WRITABLE_SITE_IDS",
] as const;

let savedScope: Record<string, string | undefined> = {};

beforeEach(() => {
  savedScope = Object.fromEntries(
    SCOPE_VARS.map((name) => [name, process.env[name]]),
  );
  for (const name of SCOPE_VARS) delete process.env[name];
});

afterEach(() => {
  for (const name of SCOPE_VARS) {
    const value = savedScope[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function contextFor(forge: FakeFetch): ToolContext {
  const client = new ForgeClient({ token: TOKEN, fetchImpl: forge.fetchImpl });
  return { client, org: new OrganizationResolver(client, ORG) };
}

describe("a tool annotated read-only issues nothing but GETs", () => {
  /**
   * The registry decides which tools this covers. Nothing else does.
   *
   * `tools.filter(...)` is the whole selection: a read tool added tomorrow is
   * covered the moment it registers, and a write tool that arrives carrying
   * `readOnlyHint: true` — the mislabelling this is for — is pulled in by the same
   * expression that would have let a hand-written list ignore it.
   */
  const READ_TOOLS = tools.filter(
    (candidate) => candidate.annotations.readOnlyHint === true,
  );

  it("has read tools to check, so the filter above is not vacuous", () => {
    // The one thing `it.each` over an empty array cannot tell you: nothing ran.
    expect(READ_TOOLS.length).toBeGreaterThan(0);
    expect(READ_TOOLS.length).toBeLessThan(tools.length);
  });

  it.each(READ_TOOLS.map((definition) => [definition.name, definition] as const))(
    "%s issues only GET requests",
    async (_name, definition) => {
      /*
       * A plain `fakeFetch`, which refuses every method but GET at the seam, and a
       * body that satisfies no projection in this codebase. Neither is an oversight:
       * what is under test is the METHOD of the requests the handler builds, and a
       * tool that fails to project `{}` has already made its requests by then. A
       * per-tool fixture table would buy a nicer result and cost exactly the thing
       * this test exists to avoid — a list to keep in step with the registry.
       */
      const forge = fakeFetch({ body: {} });

      // The arguments are read off the tool's own schema, so this follows the
      // registry too. Only `*_id` keys are supplied: everything else a read tool
      // declares today is optional, and a value invented for it would be asserting
      // against this file's guess rather than against the tool.
      const args = Object.fromEntries(
        Object.keys(definition.inputSchema)
          .filter((key) => key.endsWith("_id"))
          .map((key) => [key, key === "site_id" ? SITE : SERVER]),
      );

      await definition.handler(args, contextFor(forge)).catch(() => undefined);

      expect(
        forge.calls.length,
        `${definition.name} issued no request at all, so this test proved nothing about it. If it needs an argument this file does not supply, that is the thing to fix.`,
      ).toBeGreaterThan(0);
      expect(forge.calls.map((call) => call.method)).toEqual(
        forge.calls.map(() => "GET"),
      );
    },
  );
});
