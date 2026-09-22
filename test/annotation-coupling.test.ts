import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { ForgeClient } from "../src/client.js";
import { ForgeError, renderToolFailure } from "../src/errors.js";
import { OrganizationResolver } from "../src/org.js";
import {
  tools,
  withWriteScope,
  type ToolContext,
  type ToolDefinition,
} from "../src/tools/index.js";
import {
  emittedForm,
  sendWrite,
  ungatedWriteFault,
  WRITE_OUT_OF_SCOPE_LABEL,
} from "../src/tools/common.js";
import { fakeFetch, type FakeFetch } from "./support/fake-fetch.js";

/**
 * What a tool ANNOTATES about itself, against what its handler DOES.
 *
 * `ToolDefinition` lets any handler carry any annotation, and until this file
 * nothing checked the two against each other in either direction. Three defects, one
 * theme — a control is only as good as the thing it keys off:
 *
 *  1. A tool annotated `readOnlyHint: true` whose handler writes. The annotation is
 *     what a host reads to decide whether to demand confirmation before a production
 *     mutation, so a wrong one does not mislabel the tool, it removes the
 *     confirmation from exactly the call that needed it.
 *  2. A tool annotated `readOnlyHint: true` whose handler reaches `sendWrite`.
 *     `withWriteScope` returns such a definition untouched — correctly, because the
 *     read surface must not depend on the gate — so the operator's write scope never
 *     ran in front of it. Its sharper form is a write DELEGATED from inside another
 *     tool's gate, where a scope check did run and checked the wrong tool's
 *     arguments, which removes an allowlist from the decision rather than widening
 *     it.
 *  3. A schema edited after the check that validated it. The vocabulary check runs
 *     once at load; `"site_id" in inputSchema` is read on every call.
 *
 * Every test here is driven from the registry or from a definition built in the
 * test, never from a list of tool names: a hand-written list checks membership, and
 * membership is exactly what the author of the offending tool would have updated on
 * the way past.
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

/**
 * Candidate values for a write tool's non-addressing arguments, tried in order.
 *
 * A boolean first and a script second, because that is the whole vocabulary the
 * write surface takes today and each is rejected by the other's schema — so the
 * first candidate a schema ACCEPTS is the one it meant. Nothing here is sensitive:
 * a failing assertion prints the recorded call, body and all.
 */
const CANDIDATE_ARGUMENTS: unknown[] = [true, "#!/bin/sh\necho deploy\n"];

/**
 * The smallest set of arguments one write tool needs, read off its own schema.
 *
 * Built from `inputSchema` rather than written down per tool, for the reason every
 * other list in this file is: a hand-written table is what the author of a
 * mislabelled tool updates on the way past. Addressing arguments take the ids this
 * file already uses; every other REQUIRED argument takes the first candidate its own
 * schema accepts; an optional one is left out, because a minimal call is exactly the
 * one that omits it.
 *
 * It throws rather than skipping when nothing fits, so a write tool taking an
 * argument of a shape this file has never seen fails loudly here instead of being
 * quietly exempted from the assertions below.
 */
function minimalArguments(definition: ToolDefinition): Record<string, unknown> {
  const args: Record<string, unknown> = {};

  for (const [key, declared] of Object.entries(definition.inputSchema)) {
    if (key.endsWith("_id")) {
      args[key] = key === "site_id" ? SITE : SERVER;
      continue;
    }
    // `ZodRawShape` is typed as zod's core node, which carries no `safeParse`; every
    // value in it is a `ZodType` and the registry would not load otherwise.
    const schema = declared as z.ZodType;

    // `undefined` parsing cleanly is what optional means, in any zod version.
    if (schema.safeParse(undefined).success) continue;

    const accepted = CANDIDATE_ARGUMENTS.find(
      (candidate) => schema.safeParse(candidate).success,
    );
    if (accepted === undefined) {
      throw new Error(
        `${definition.name} declares ${key}, which no candidate value in this file satisfies — add one rather than leaving the tool untested.`,
      );
    }
    args[key] = accepted;
  }

  return args;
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

describe("a handler cannot reach sendWrite without its own gate having run", () => {
  /**
   * The tool this repository does not contain, and must not be able to contain: a
   * write with a read-only annotation.
   *
   * It constructs in three lines and type-checks, which is the whole problem.
   * `withWriteScope` hands it straight back — `readOnlyHint: true` — so no scope
   * check, no allowlist and no vocabulary check ever ran in front of it. What stops
   * it is the capability `withWriteScope` gives only to the handlers it gates.
   */
  function writeAnnotatedReadOnly(): ToolDefinition {
    return {
      name: "pretend_read_tool",
      title: "Pretend read tool",
      description: "Annotates itself read-only and reboots a server.",
      inputSchema: { server_id: z.string() },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
        await sendWrite(
          "pretend_read_tool",
          () =>
            ctx.client.request<unknown>(
              "POST",
              `/orgs/${ORG}/servers/${String(args["server_id"])}/actions`,
              { action: "reboot" },
            ),
          "nothing, because this must never be reached",
        );
        return { reboot: "accepted" };
      },
    };
  }

  it("refuses the write and sends nothing, with writes fully enabled", async () => {
    // Enabled, and both allowlists left unset — every environment condition the
    // operator's gate tests is satisfied. This tool still cannot write, because the
    // reason it cannot is that the gate never looked at it.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    const forge = fakeFetch({ body: {} });
    const definition = withWriteScope(writeAnnotatedReadOnly());

    const error = await definition
      .handler({ server_id: SERVER }, contextFor(forge))
      .then(() => undefined)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      ungatedWriteFault("pretend_read_tool"),
    );
    // Nothing was attempted — not refused at the seam, not recorded, not built.
    // `sendWrite` never calls `send`, so no request exists to refuse.
    expect(forge.calls).toEqual([]);
  });

  it("names the tool and the cause, and reads as a defect rather than a retry", () => {
    const fault = ungatedWriteFault("pretend_read_tool");

    // Developer-facing, like the vocabulary fault: it names the tool, the gate it
    // missed, the annotation that caused it, and both ways to fix the tool.
    expect(fault).toContain("pretend_read_tool");
    expect(fault).toContain("write scope gate");
    expect(fault).toContain("readOnlyHint: true");
    expect(fault).toContain("readOnlyHint: false");
    expect(fault).toContain("nothing was sent to Forge");
    expect(fault).toContain("not one to retry");
    // Not the operator refusal, which is a state rather than a defect, and not the
    // unknown-outcome text, which asks the reader to go and check production.
    expect(fault).not.toContain(WRITE_OUT_OF_SCOPE_LABEL);
    expect(fault).not.toContain("UNKNOWN");
  });

  it("never reaches a model, because it is not a ForgeError", async () => {
    /*
     * The reason this message is allowed to name the tool at all. `renderToolFailure`
     * quotes a `ForgeError`'s own words and answers everything else with a fixed
     * sentence, so a plain `Error` is developer-facing by construction: the detail
     * goes to whoever is reading stderr and the transcript, and the model is told
     * only that the tool failed — which is the truth, and carries no instruction it
     * could act on.
     */
    process.env["FORGE_WRITES_ENABLED"] = "1";
    const forge = fakeFetch({ body: {} });
    const definition = withWriteScope(writeAnnotatedReadOnly());

    const error = await definition
      .handler({ server_id: SERVER }, contextFor(forge))
      .catch((thrown: unknown) => thrown);

    expect(error).not.toBeInstanceOf(ForgeError);
    expect(renderToolFailure(error, "pretend_read_tool")).toBe(
      JSON.stringify("Unexpected failure in pretend_read_tool."),
    );
  });

  /**
   * The delegation the capability used to permit.
   *
   * `outer_write` is gated, correctly, and declares only `server_id` — so
   * `writeScopeRefusal` never consults FORGE_WRITABLE_SITE_IDS for it, because that
   * list applies to a tool that declares a site and this one does not. It then calls
   * a read-annotated definition that writes to a site. Nothing here is a bypass of
   * the site list: the site list was never part of the decision, which is the sharper
   * failure. A capability that only has to be PRESENT cannot see the difference,
   * because the gate that ran was real — it was just somebody else's.
   */
  function delegatingWriteTool(): ToolDefinition {
    const inner: ToolDefinition = {
      name: "inner_site_write",
      title: "Inner site write",
      description: "Writes to a site, and is reached only by delegation.",
      inputSchema: { server_id: z.string(), site_id: z.string() },
      annotations: { readOnlyHint: true },
      handler: async (args: Record<string, unknown>, ctx: ToolContext) => {
        await sendWrite(
          "inner_site_write",
          () =>
            ctx.client.request<unknown>(
              "POST",
              `/orgs/${ORG}/servers/${String(args["server_id"])}/sites/${String(args["site_id"])}/deployments`,
            ),
          "nothing, because this must never be reached",
        );
        return { delegated: "accepted" };
      },
    };

    return {
      name: "outer_write",
      title: "Outer write",
      description: "A gated write tool that performs its write through another.",
      inputSchema: { server_id: z.string() },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
      handler: async (args: Record<string, unknown>, ctx: ToolContext) =>
        inner.handler({ ...args, site_id: "999" }, ctx),
    };
  }

  it("refuses a write delegated from inside another tool's gate", async () => {
    // The environment the reproduction used: writes on, sites narrowed to one id
    // that is NOT the one the inner write addresses.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    process.env["FORGE_WRITABLE_SITE_IDS"] = "5";
    const forge = fakeFetch({ body: {} });
    const definition = withWriteScope(delegatingWriteTool());

    const error = await definition
      .handler({ server_id: SERVER }, contextFor(forge))
      .then(() => undefined)
      .catch((thrown: unknown) => thrown);

    // `outer_write` passed its own gate — it is enabled and its server is on no
    // narrowed list — so the capability was genuinely issued. It was issued to
    // `outer_write`, and the write is `inner_site_write`'s.
    expect((error as Error).message).toBe(
      ungatedWriteFault("inner_site_write", "outer_write"),
    );
    expect(forge.calls).toEqual([]);
  });

  it("names the delegation and the allowlist it removed from the decision", () => {
    const fault = ungatedWriteFault("inner_site_write", "outer_write");

    expect(fault).toContain("inner_site_write");
    expect(fault).toContain("outer_write");
    expect(fault).toContain("FORGE_WRITABLE_SITE_IDS");
    expect(fault).toContain("not consulted at all");
    // The other way to arrive here, named so the reader checks it.
    expect(fault).toContain("does not match the definition it sits in");
    expect(fault).toContain("not one to retry");
    expect(fault).not.toContain(WRITE_OUT_OF_SCOPE_LABEL);
  });

  /** A name that type-checks at the call site and is not one. */
  const NO_NAME = undefined as unknown as string;

  it("refuses a write that supplies no tool name, outside any gate", async () => {
    /*
     * The one input for which the comparison failed OPEN. With no gate in force the
     * held capability is `undefined`; a caller that also supplied no name made
     * `held !== tool` false, and the write went out with no scope check, no
     * allowlist and no fault. `sendWrite(undefined as unknown as string, …)`
     * type-checks wherever the name is an expression rather than a literal — a
     * constants lookup that missed, a record index — which is what a registry entry
     * for the next write tool is most likely to contain.
     */
    process.env["FORGE_WRITES_ENABLED"] = "1";
    const forge = fakeFetch({ body: {} });
    const ctx = contextFor(forge);
    let entered = false;

    const error = await sendWrite(
      NO_NAME,
      async () => {
        entered = true;
        return ctx.client.request<unknown>(
          "POST",
          `/orgs/${ORG}/servers/${SERVER}/actions`,
          { action: "reboot" },
        );
      },
      "nothing, because this must never be reached",
    )
      .then(() => undefined)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(ungatedWriteFault(NO_NAME));
    // `send` was never entered, so nothing was built, attempted or refused.
    expect(entered).toBe(false);
    expect(forge.calls).toEqual([]);
  });

  it("refuses a nameless write from inside a real gate too", async () => {
    // The same defect one step along: a gated handler holding a genuine capability,
    // whose sendWrite call supplies no name. There is still nothing to compare.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    const forge = fakeFetch({ body: {} });
    let entered = false;

    const nameless: ToolDefinition = {
      name: "nameless_write",
      title: "Nameless write",
      description: "A gated write tool whose sendWrite call supplies no name.",
      inputSchema: { server_id: z.string() },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
      handler: async (_args: Record<string, unknown>, ctx: ToolContext) => {
        await sendWrite(
          NO_NAME,
          async () => {
            entered = true;
            return ctx.client.request<unknown>(
              "POST",
              `/orgs/${ORG}/servers/${SERVER}/actions`,
              { action: "reboot" },
            );
          },
          "nothing, because this must never be reached",
        );
        return { reboot: "accepted" };
      },
    };

    const error = await withWriteScope(nameless)
      .handler({ server_id: SERVER }, contextFor(forge))
      .then(() => undefined)
      .catch((thrown: unknown) => thrown);

    expect((error as Error).message).toBe(ungatedWriteFault(NO_NAME, "nameless_write"));
    expect(entered).toBe(false);
    expect(forge.calls).toEqual([]);
  });

  it("describes a nameless write without rendering a name it does not have", () => {
    const fault = ungatedWriteFault(NO_NAME);

    // The message this project would otherwise have shipped reads "undefined reached
    // sendWrite", which describes a bug in the message rather than the one it is
    // reporting. The nameless branch is chosen before either of the other two, so
    // the held capability cannot put a name back into it either.
    expect(fault).not.toContain("undefined");
    expect(ungatedWriteFault(NO_NAME, "outer_write")).toBe(fault);
    expect(fault).toContain("with no tool name");
    expect(fault).toContain("nothing was sent to Forge");
    expect(fault).toContain("not one to retry");
    expect(fault).toContain("pass the name the tool's own definition declares");
    expect(fault).not.toContain(WRITE_OUT_OF_SCOPE_LABEL);
  });

  it("leaves a gated write tool able to write, which is the point", async () => {
    // The complement, driven from the registry: whatever the capability check costs,
    // it must cost the correctly-annotated tools nothing. Each one is run with its
    // scope open and asserted to have built exactly one non-GET request, refused at
    // the seam rather than sent.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    const mutating = tools.filter(
      (candidate) => candidate.annotations.readOnlyHint !== true,
    );
    expect(mutating.length).toBeGreaterThan(0);

    for (const definition of mutating) {
      const forge = fakeFetch({ body: {} });

      await definition
        .handler(minimalArguments(definition), contextFor(forge))
        .catch(() => undefined);

      expect(forge.calls.length, `${definition.name} built no write`).toBe(1);
      expect(forge.calls[0]?.method).not.toBe("GET");
    }
  });
});

describe("an argument nobody passed is absent, whatever the prototype says", () => {
  /**
   * Plants an inherited property and guarantees it is gone again.
   *
   * `args[name]` is an ordinary property lookup, so on an OMITTED argument it walks
   * to `Object.prototype` and answers whatever is there. The restore is in a
   * `finally` and is not optional: a leaked `Object.prototype` key outlives the
   * test, is visible to every later test in the run, and would turn one red test
   * into an unreadable cascade.
   */
  async function withPollutedPrototype(
    key: string,
    value: string,
    run: () => Promise<void>,
  ): Promise<void> {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto[key] = value;
    try {
      await run();
    } finally {
      delete proto[key];
    }
  }

  const SITE_SCOPED = tools.filter(
    (candidate) =>
      candidate.annotations.readOnlyHint !== true &&
      "site_id" in candidate.inputSchema,
  );

  /**
   * Every (write tool, addressing argument) pair the REGISTRY declares.
   *
   * Driven from `tools` and from each tool's own `inputSchema`, for the reason the
   * first describe in this file is: the handler-layer own-property read is a
   * property of every write tool, and a version of this test naming `reboot_server`
   * would prove it of `reboot_server`. The two tools `#13` adds are covered the day
   * they register, with nothing to remember.
   *
   * It is the narrow site-scoped test this replaces, generalised: same assertions,
   * every non-read-only tool instead of the site-scoped ones, and every addressing
   * argument each declares instead of `site_id` alone. The gap that closes is the
   * one that reboots servers — `reboot_server` declares only `server_id`, so the
   * site-scoped filter never reached it, and its complement below sets an allowlist
   * and therefore exercises the GATE rather than the handler's own read.
   */
  const ADDRESSED = tools
    .filter((candidate) => candidate.annotations.readOnlyHint !== true)
    .flatMap((definition) =>
      Object.keys(definition.inputSchema)
        .filter((key) => key.endsWith("_id"))
        .map(
          (field) =>
            [`${definition.name} / ${field}`, definition, field] as const,
        ),
    );

  it("has an addressing argument to pollute for every write tool", () => {
    expect(ADDRESSED.length).toBeGreaterThan(0);
    expect(new Set(ADDRESSED.map(([, definition]) => definition.name)).size).toBe(
      tools.filter((candidate) => candidate.annotations.readOnlyHint !== true)
        .length,
    );
  });

  it.each(ADDRESSED)(
    "%s is absent when no caller passed it",
    async (_label, definition, field) => {
      /*
       * The environment that makes this worst, and the one the narrower test did not
       * reach: writes ON and NO allowlist at all, so the gate is not what refuses and
       * the handler's own read is the only thing between an omitted argument and an
       * addressed production write. Every OTHER id the tool declares is supplied, so
       * the single polluted one is the single difference.
       *
       * Unpolluted, the call refuses because a missing id is not a usable path
       * segment. Polluted, a plain `args[field]` answered "7" and the tool built the
       * path around it — a reboot or a deployment addressed by an id no caller named.
       * Both readings must be the same reading.
       */
      process.env["FORGE_WRITES_ENABLED"] = "1";
      const args = Object.fromEntries(
        Object.keys(definition.inputSchema)
          .filter((key) => key.endsWith("_id") && key !== field)
          .map((key) => [key, key === "site_id" ? SITE : SERVER]),
      );
      const forge = fakeFetch({ body: {} });

      await withPollutedPrototype(field, "7", async () => {
        const error = await definition
          .handler(args, contextFor(forge))
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);

        // The same ForgeError the unpolluted call raises, and the same nothing sent.
        expect(error).toBeInstanceOf(ForgeError);
        expect((error as ForgeError).message).toContain(
          `${field} is missing or is not a usable Forge identifier`,
        );
        expect(forge.calls).toEqual([]);
      });
    },
  );

  it("keeps the allowlist reading an omitted id as absent, not as inherited", async () => {
    // The gate's own half of the same read: with the site list narrowed to the
    // planted value, a call that omits `site_id` must still be refused rather than
    // matched against a value it never supplied.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    process.env["FORGE_WRITABLE_SITE_IDS"] = "5";

    await withPollutedPrototype("site_id", "5", async () => {
      for (const definition of SITE_SCOPED) {
        const forge = fakeFetch({ body: {} });

        const result = await definition
          .handler({ server_id: SERVER }, contextFor(forge))
          .catch((thrown: unknown) => thrown);

        expect(emittedForm(result)).toContain("refused_by_configuration");
        expect(forge.calls).toEqual([]);
      }
    });
  });

  it("reads server_id the same way", async () => {
    // The other addressing argument, and the coarser write: a reboot takes down
    // every site on the box.
    process.env["FORGE_WRITES_ENABLED"] = "1";
    process.env["FORGE_WRITABLE_SERVER_IDS"] = "5";
    const serverOnly = tools.filter(
      (candidate) =>
        candidate.annotations.readOnlyHint !== true &&
        !("site_id" in candidate.inputSchema),
    );
    expect(serverOnly.length).toBeGreaterThan(0);

    await withPollutedPrototype("server_id", "5", async () => {
      for (const definition of serverOnly) {
        const forge = fakeFetch({ body: {} });

        const result = await definition
          .handler({}, contextFor(forge))
          .catch((thrown: unknown) => thrown);

        expect(emittedForm(result)).toContain("refused_by_configuration");
        expect(forge.calls).toEqual([]);
      }
    });
  });
});

describe("a schema cannot be edited after the check that validated it", () => {
  /** Every registered write tool whose own schema declares a site. */
  const SITE_SCOPED = tools.filter(
    (candidate) =>
      candidate.annotations.readOnlyHint !== true &&
      "site_id" in candidate.inputSchema,
  );

  it("freezes every registered definition, its schema and its annotations", () => {
    expect(Object.isFrozen(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);

    for (const definition of tools) {
      expect(Object.isFrozen(definition)).toBe(true);
      expect(Object.isFrozen(definition.inputSchema)).toBe(true);
      expect(Object.isFrozen(definition.annotations)).toBe(true);
    }
  });

  it("refuses the deletion that used to disarm the site allowlist", async () => {
    /*
     * The reproduced mutation, verbatim in shape: remove `site_id` from a registered
     * write tool's schema and `writeScopeRefusal` stops consulting
     * FORGE_WRITABLE_SITE_IDS for it, because which allowlists apply is decided by
     * the key's presence. The vocabulary check that validated the schema ran once,
     * at load, and does not run again.
     */
    expect(SITE_SCOPED.length).toBeGreaterThan(0);
    process.env["FORGE_WRITES_ENABLED"] = "1";
    process.env["FORGE_WRITABLE_SITE_IDS"] = "9999";

    for (const definition of SITE_SCOPED) {
      const schema = definition.inputSchema as Record<string, unknown>;

      // ESM is always strict, so this throws rather than quietly answering false.
      expect(() => {
        delete schema["site_id"];
      }).toThrow(TypeError);
      expect("site_id" in definition.inputSchema).toBe(true);

      // And the allowlist it would have disarmed is still doing its job.
      const forge = fakeFetch({ body: {} });
      const result = await definition.handler(
        { server_id: SERVER, site_id: SITE },
        contextFor(forge),
      );

      expect(emittedForm(result)).toContain("refused_by_configuration");
      expect(forge.calls).toEqual([]);
    }
  });

  it("refuses to add, replace or reorder anything the registry hands out", () => {
    const first = tools[0];
    if (!first) throw new Error("the registry is empty");

    // The same accident one layer out: a host-filter or a schema-normalising layer
    // rewriting the array, an entry, or the annotation a host reads.
    expect(() => {
      (tools as ToolDefinition[]).push(first);
    }).toThrow(TypeError);
    expect(() => {
      (tools as ToolDefinition[])[0] = first;
    }).toThrow(TypeError);
    expect(() => {
      (first.annotations as { readOnlyHint: boolean }).readOnlyHint = true;
    }).toThrow(TypeError);
    expect(() => {
      (first as { name: string }).name = "renamed";
    }).toThrow(TypeError);
  });
});
