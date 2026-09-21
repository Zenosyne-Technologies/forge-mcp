import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";

import { describeRequestTarget, resolveRequestMethod } from "./http-method.js";

/**
 * Test seam for the Forge API: `ForgeClient` takes an injectable `fetchImpl`, so a
 * test never touches the network and never needs a real token.
 *
 * Deliberately not a mocking framework — a recorded call list and a canned reply are
 * everything the suites need, and later issues reuse this same pair.
 */

/** Reads a JSON fixture from `test/fixtures/<name>.json`. */
export function fixture<T = unknown>(name: string): T {
  const path = new URL(`../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export interface RecordedCall {
  url: string;
  method: string;
  /**
   * The request body, when there was one — parsed back from JSON where it parses.
   *
   * Present only when the call carried one, so a GET's record is still exactly
   * `{ url, method }` and the assertions that compare against that shape are
   * unaffected. It is here because a write tool's test asserts the request it
   * CONSTRUCTED rather than one that was sent, and a write's body is half of that
   * request: a tool that posts to the right path with the wrong payload is wrong in
   * the way that matters. Read from `init.body`; a body carried on a `Request` is not
   * readable synchronously and is not recorded.
   */
  body?: unknown;
}

export interface FakeFetch {
  /** Pass to `new ForgeClient({ token, fetchImpl })`. */
  fetchImpl: typeof fetch;
  /** Every request the client attempted, in order. */
  calls: RecordedCall[];
  /**
   * Whether this fake answers a non-GET — true only for `fakeFetchServingWrite()`.
   *
   * `writeAttempt()` reads it and refuses such a fake: a fake that serves a write has
   * no refusal to assert, and the attempt-assertion would otherwise quietly become a
   * way of sending one.
   */
  servesWrites: boolean;
}

/**
 * Thrown when a fake is asked for anything but a GET.
 *
 * Stage 1 exposes three read tools and the roadmap's rule for the whole project is
 * that **no test ever deploys, reboots or rewrites a script**. A convention nobody
 * enforces is a convention that rots, so the seam every test already goes through
 * refuses the method outright rather than trusting each test to choose GET.
 *
 * `fakeFetch()` still has NO opt-in parameter, and this refusal is still what a write
 * tool's test is built on: the tool constructs the request, the seam refuses it, and
 * the test asserts the refused attempt with `writeAttempt()`. The refusal IS the
 * assertion — see `attemptWrite()` below.
 *
 * The one thing an attempt cannot reach is a RESPONSE to a write: a `202 Accepted` the
 * tool has to read, and the 403/404/422 mapping on a write path. That is what
 * `fakeFetchServingWrite()` is for, and it is a separate function taking a consent
 * token that has to be imported and named at the call site — not an option on this
 * one, which would make the exception the easy path. Everything it serves is recorded
 * as sanctioned, so `unsanctionedWrites()` — the list the after-each check in
 * `test/support/setup.ts` fails on — still reports every write answered by anything
 * else, which is the second, independent lock on the same door.
 */
export class WriteAttemptError extends Error {
  constructor(method: string, url: string) {
    super(
      `Blocked a ${method} to ${url}. Tests are read-only: no test may deploy, ` +
        `reboot, rewrite a deployment script, or issue any non-GET request. ` +
        `See test/README.md.`,
    );
    this.name = "WriteAttemptError";
  }
}

/** The one method a fake will answer. */
export const ALLOWED_METHOD = "GET";

const attempted: RecordedCall[] = [];
const served: RecordedCall[] = [];

/**
 * The served calls a sanctioned helper answered on purpose, by identity.
 *
 * A `Set` of the very objects that were recorded, not a description of them: two
 * writes to the same path in one test are two objects, and only the one the sanctioned
 * helper answered is excused. `unsanctionedWrites()` subtracts this from `served`.
 */
const sanctioned = new Set<RecordedCall>();
const sanctionedOrder: RecordedCall[] = [];

/**
 * Which test's ledger this is, counted up by `resetCallLedger()`.
 *
 * A fake built by `fakeFetchServingWrite()` captures the epoch it was built in and
 * serves a write only while that epoch is current. Without it, the consent token was a
 * call-site opt-in only by convention: the fake keeps its sanction in a closure, so one
 * construction at module scope or in `beforeAll` armed every test in the file, none of
 * which said anything. The epoch makes "opted into by THIS test" mechanical.
 */
let ledgerEpoch = 0;

/**
 * The `ForgeClient` request currently in flight, and whether a sanctioned helper
 * answered a write for IT.
 *
 * This is the identity the second lock needs. `client-ledger.ts` records one call of
 * its own per request — a different object from the one the fake recorded — and must
 * decide whether ITS call was the sanctioned one. It used to ask whether a sanctioned
 * write of the same method had been served while it was in flight, which is a match on
 * SHAPE inside a time window: two writes of the same method overlapping meant a
 * hand-rolled `fetchImpl`'s write was excused by somebody else's sanction, and since
 * nothing else records that write, it left `unsanctionedWrites()` entirely and the
 * after-each check passed. `AsyncLocalStorage` carries a token per request instead, so
 * the fake marks the exact request it is answering, however many run at once.
 */
interface InFlightClientRequest {
  sanctionedWrite: boolean;
}

const inFlight = new AsyncLocalStorage<InFlightClientRequest>();

/**
 * Run one `ForgeClient` request under its own identity, and report whether a
 * sanctioned helper answered a write for that request.
 *
 * Called only by `test/support/client-ledger.ts`. The flag comes back on the request
 * that was actually answered by `fakeFetchServingWrite()` and on no other, under
 * arbitrary concurrency — there is no window and no method comparison.
 */
export async function trackClientRequest<T>(
  run: () => Promise<T>,
): Promise<{ result: T; sanctionedWrite: boolean }> {
  const request: InFlightClientRequest = { sanctionedWrite: false };
  const result = await inFlight.run(request, run);
  return { result, sanctionedWrite: request.sanctionedWrite };
}

/** Every call any fake was asked for since the last reset, refused ones included. */
export function attemptedCalls(): readonly RecordedCall[] {
  return attempted;
}

/**
 * Every call a fake actually answered since the last reset.
 *
 * The write check asserts on THIS list rather than on `attemptedCalls()`: a refused
 * write attempted nothing, and the suite that proves the refusal has to be able to
 * attempt one. What must never appear here is a non-GET that got an answer.
 */
export function servedCalls(): readonly RecordedCall[] {
  return served;
}

/**
 * Record an attempt made by something that is not a `fakeFetch`.
 *
 * The ledger is the harness's account of what the suite asked for and what it got, and
 * it is only as complete as the paths that write to it. `fakeFetch` is not the only
 * way a request is issued: a suite can hand `ForgeClient` a fetch it wrote by hand
 * (`test/org.test.ts` does, legitimately, to inspect the abort signal), and such a
 * stub answers whatever it likes without this file ever seeing it.
 *
 * So `test/support/setup.ts` wraps `ForgeClient.prototype.request` and reports through
 * here, which puts every request issued through the client — whatever fetch is behind
 * it — under the same after-each check.
 */
export function recordAttempt(call: RecordedCall): void {
  attempted.push(call);
}

/**
 * Record that such a request was ANSWERED. See `servedCalls()` for why it matters.
 *
 * `sanctionedWrite` marks a non-GET that `fakeFetchServingWrite()` answered on
 * purpose, so that the after-each check can subtract it and still fail on every other
 * served write. Nothing outside this file and `client-ledger.ts` passes it: the fake
 * seam sets it only for a fake built with the consent token, and the client wrapper
 * sets it only for the request whose own fetch just served such a write.
 */
export function recordServed(call: RecordedCall, sanctionedWrite = false): void {
  served.push(call);
  if (sanctionedWrite) {
    sanctioned.add(call);
    sanctionedOrder.push(call);
  }
}

/**
 * The writes a sanctioned helper answered since the last reset, in order.
 *
 * A reader for tests that want to assert what was deliberately served — one write
 * appears here twice, once from the seam that answered it and once from the client
 * wrapper above it. Nothing decides anything from this list: the client wrapper learns
 * which request was sanctioned from `trackClientRequest()`, by identity. An earlier
 * version had it compare lengths and methods across its own in-flight window, and that
 * excused writes it had never served.
 */
export function sanctionedServedWrites(): readonly RecordedCall[] {
  return sanctionedOrder;
}

/**
 * Every served non-GET that no sanctioned helper answered.
 *
 * This is what the after-each check in `test/support/setup.ts` fails a test on. It was
 * `servedCalls().filter(method !== "GET")` and had to stay absolute, because nothing
 * could legitimately serve a write; now exactly one named helper can, and everything
 * else — a hand-rolled `fetchImpl` that answers a POST, a fake amended to stop
 * refusing — lands here and fails the test that did it, exactly as before.
 */
export function unsanctionedWrites(): readonly RecordedCall[] {
  return served.filter(
    (call) => call.method !== ALLOWED_METHOD && !sanctioned.has(call),
  );
}

/**
 * Called between tests by `test/support/setup.ts`.
 *
 * Bumping the epoch is what ends a sanctioned fake's licence: whatever one a previous
 * test built stops serving writes here, rather than carrying its closure into tests
 * that never opted into anything.
 */
export function resetCallLedger(): void {
  attempted.length = 0;
  served.length = 0;
  sanctioned.clear();
  sanctionedOrder.length = 0;
  ledgerEpoch += 1;
}

/**
 * A canned reply: a JSON body (with optional status), a raw `text` body served as
 * `text/html` — what a proxy or WAF returns when it answers instead of Forge, and the
 * only way to exercise the non-JSON path in `readJson` — an error to throw, or
 * `{ hang: true }`: a request that is accepted and then never answered, which only
 * the caller's own `AbortSignal` can end. That is what a real hung upstream does,
 * and it is the only way to prove the client's timeout is what frees the caller.
 */
export type Reply =
  | { body?: unknown; status?: number }
  | { text: string; status?: number }
  | { hang: true }
  | Error;

/** What a fake records of a request body, parsed back where it parses as JSON. */
function recordedBody(init?: RequestInit): unknown {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    // Not JSON: a form encoding, or a client that sent a raw string. Recorded as it
    // was sent, because a test asserting on it should see what would go on the wire.
    return body;
  }
}

/**
 * Builds a fetch that records calls and answers with `reply` — or, when `reply` is a
 * function, with whatever it returns for that attempt (index is 0-based, so a suite
 * can fail the first call and serve the second).
 *
 * `sanction` is the reason a write may be answered, and `null` for every ordinary
 * fake. Private: the two public faces are `fakeFetch()`, which cannot be given one,
 * and `fakeFetchServingWrite()`, which cannot be built without one.
 *
 * A sanction is stamped with the ledger epoch it was built in, and is spent when that
 * epoch ends — see `resetCallLedger()`. That is what confines the opt-in to the test
 * that wrote it instead of to the file that holds it.
 */
function buildFake(
  reply: Reply | ((call: RecordedCall, index: number) => Reply),
  sanction: string | null,
): FakeFetch {
  const calls: RecordedCall[] = [];
  const sanctionedInEpoch = ledgerEpoch;

  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    // Resolved by the shared rule, not by reading `init`: a `Request` carries its own
    // method, and a fake that reported `fetch(new Request(url, { method: "POST" }))`
    // as a GET would both serve the write and record it as a read.
    const call: RecordedCall = {
      url: describeRequestTarget(input),
      method: resolveRequestMethod(input, init),
    };
    const body = recordedBody(init);
    if (body !== undefined) call.body = body;
    calls.push(call);
    attempted.push(call);
    if (call.method !== ALLOWED_METHOD) {
      // The refusal is the default and the assertion: only a fake built with the
      // consent token gets past it, and what it serves is marked as sanctioned so the
      // after-each check keeps failing on every write served by anything else.
      if (sanction === null) {
        throw new WriteAttemptError(call.method, call.url);
      }
      if (sanctionedInEpoch !== ledgerEpoch) {
        throw new UnsanctionedWriteError(
          `A ${call.method} to ${call.url} was offered to a write-serving fake that ` +
            `was built in a PREVIOUS test — at module scope, in a beforeAll, or left ` +
            `over from the test that made it ("${sanction}"). Serving a write is ` +
            `opted into by the test that needs it: build the fake inside that test.`,
        );
      }
      recordServed(call, true);
      // And tell the request this is being served for — not "a request of the same
      // method somewhere in this window" — so the client wrapper above can excuse its
      // own record of THIS write and nothing else.
      const request = inFlight.getStore();
      if (request) request.sanctionedWrite = true;
    } else {
      served.push(call);
    }

    const answer =
      typeof reply === "function" ? reply(call, calls.length - 1) : reply;
    if (answer instanceof Error) throw answer;

    if ("hang" in answer) {
      // Exactly like a stalled real request: nothing here ever resolves it, so the
      // abort signal the client attached is the only thing that can.
      const signal = init?.signal;
      return await new Promise<Response>((_resolve, reject) => {
        if (!signal) return;
        if (signal.aborted) return reject(signal.reason as Error);
        signal.addEventListener("abort", () => reject(signal.reason as Error), {
          once: true,
        });
      });
    }

    if ("text" in answer) {
      return new Response(answer.text, {
        status: answer.status ?? 200,
        headers: { "Content-Type": "text/html" },
      });
    }

    return new Response(JSON.stringify(answer.body ?? null), {
      status: answer.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls, servesWrites: sanction !== null };
}

/**
 * The seam every ordinary test uses: answers a GET, refuses everything else.
 *
 * A write tool's test uses this one too — see `attemptWrite()`. There is no option
 * here that serves a write, and there is deliberately no way to add one at a call
 * site: the exception is a different function with a different name.
 */
export function fakeFetch(
  reply: Reply | ((call: RecordedCall, index: number) => Reply),
): FakeFetch {
  return buildFake(reply, null);
}

/** A Forge that is simply down: every attempt rejects, as a DNS/TLS failure would. */
export function unreachableFetch(): FakeFetch {
  return fakeFetch(new Error("connect ECONNREFUSED forge.laravel.com:443"));
}

/**
 * The consent token for the one helper that answers a write.
 *
 * A unique `Symbol`, not a string and not `Symbol.for(...)`: it cannot be spelled by
 * anyone who has not imported this constant, so opting in is a visible import and a
 * named argument rather than a value someone reproduces by copying a literal out of a
 * message. It has no meaning beyond "the author of this call site read
 * `test/README.md` and meant it".
 */
export const WRITE_IS_SERVED_ON_PURPOSE = Symbol(
  "forge-mcp test harness: this test is allowed a canned response to a write",
);

/** Raised when something tries to serve a write without the opt-in at the call site. */
export class UnsanctionedWriteError extends Error {
  constructor(message: string) {
    super(`${message} See test/README.md, "Serving a write".`);
    this.name = "UnsanctionedWriteError";
  }
}

/**
 * The narrow exception: a fake that answers ONE test's writes with a canned response.
 *
 * It exists for what an attempt-assertion cannot reach — a `202 Accepted` the tool has
 * to read, and the 403/404/422 mapping on a write path — and for nothing else. No
 * request leaves the process either way: the reply is a `Response` built here, exactly
 * as it is for a GET.
 *
 * Three things keep it from being reached by accident:
 *
 * 1. It is a separate exported function with a name that says what it does, so it is
 *    legible in a diff without opening the file.
 * 2. `consent` must be the `WRITE_IS_SERVED_ON_PURPOSE` symbol, which has to be
 *    imported and named AT THE CALL SITE. There is no flag and no environment
 *    variable, so a run cannot be put into a write-serving mode.
 * 3. `because` must say why, in the call, where the reviewer reads it.
 * 4. The sanction is spent when the test that built it ends. It carries the ledger
 *    epoch it was built in, and `resetCallLedger()` — which `setup.ts` calls before
 *    every test — moves that on, so a fake built at module scope or in `beforeAll`
 *    refuses the first write it is offered and says why. Without this the opt-in was
 *    a call-site one only by convention: the sanction lives in a closure, and one
 *    construction armed every test in the file.
 *    *What it does not see:* a `beforeEach` that builds a fresh one for every test in
 *    the block it precedes — the whole file for a top-level `beforeEach`, or just that
 *    nested `describe`'s tests for one declared inside it. That call is still in the
 *    file, with the symbol and the reason in it, but it is not in any of the tests it
 *    arms, and nothing here distinguishes it from a construction inside the test body.
 *
 * What it does NOT do is widen either standing guarantee. `globalThis.fetch` is
 * untouched — this never reaches the network any more than `fakeFetch` does — and
 * every write it answers is recorded as sanctioned by identity: the recorded call
 * object itself, and the in-flight `ForgeClient` request it was answering. A write
 * served by anything else, in the same test or overlapping it, still lands in
 * `unsanctionedWrites()` and still fails that test.
 */
export function fakeFetchServingWrite(
  consent: typeof WRITE_IS_SERVED_ON_PURPOSE,
  because: string,
  reply: Reply | ((call: RecordedCall, index: number) => Reply),
): FakeFetch {
  if (consent !== WRITE_IS_SERVED_ON_PURPOSE) {
    throw new UnsanctionedWriteError(
      "fakeFetchServingWrite() was called without WRITE_IS_SERVED_ON_PURPOSE. " +
        "Serving a write is opt-in at the call site: import that symbol and pass " +
        "it, or assert the attempt with attemptWrite() and serve nothing.",
    );
  }
  if (typeof because !== "string" || because.trim().length < 12) {
    throw new UnsanctionedWriteError(
      "fakeFetchServingWrite() needs a stated reason this test cannot assert the " +
        "attempt instead — a 202 the tool reads, or a write-path error mapping.",
    );
  }
  return buildFake(reply, because.trim());
}

/**
 * The single write a fake was asked for and refused, ready to assert on.
 *
 * This is the default way to test a write tool: the tool builds the request, the seam
 * refuses it, and the refusal is the assertion — the request shape is read back out of
 * the fake's own ledger, and nothing is ever sent or answered.
 *
 *     expect(writeAttempt(forge)).toEqual({
 *       method: "POST",
 *       url: `${FORGE_API_BASE}/orgs/acme/servers/1/sites/2/deploy`,
 *       body: { branch: "main" },
 *     });
 *
 * It refuses to read a fake that serves writes, and refuses anything but exactly one
 * attempted write, so "the tool sent two requests" or "the tool sent none" is a
 * failure with a sentence rather than an assertion that silently passes on the wrong
 * call.
 */
export function writeAttempt(forge: FakeFetch): RecordedCall {
  if (forge.servesWrites) {
    throw new UnsanctionedWriteError(
      "writeAttempt() was given a fake built by fakeFetchServingWrite(), which " +
        "answers writes instead of refusing them, so there is no refused attempt " +
        "to assert. Use a plain fakeFetch() for an attempt-assertion.",
    );
  }

  const writes = forge.calls.filter((call) => call.method !== ALLOWED_METHOD);
  if (writes.length !== 1) {
    const seen =
      forge.calls.map((call) => `${call.method} ${call.url}`).join(", ") ||
      "no calls at all";
    throw new Error(
      `Expected exactly one write attempt at this fake, saw ${writes.length}: ` +
        `${seen}.`,
    );
  }

  const [write] = writes as [RecordedCall];
  if (served.includes(write)) {
    throw new UnsanctionedWriteError(
      `A ${write.method} to ${write.url} was ANSWERED by a fake that is supposed to ` +
        `refuse it. The attempt-assertion asserts a request that was never served.`,
    );
  }
  return write;
}

/**
 * Run `attempt`, then return the single write it constructed and the seam refused.
 *
 * The one-line form of the pattern above:
 *
 *     expect(await attemptWrite(forge, () => deploySite(client, args))).toEqual({
 *       method: "POST",
 *       url: `${FORGE_API_BASE}/orgs/acme/servers/1/sites/2/deploy`,
 *       body: { branch: "main" },
 *     });
 *
 * Whatever `attempt` does with the refusal is its own business — a tool that catches
 * it and renders an error result is as valid here as one that rethrows — so a
 * rejection is captured rather than propagated. A test that also cares what the tool
 * SAYS when a write is refused asserts that separately, on the tool's own result.
 */
export async function attemptWrite(
  forge: FakeFetch,
  attempt: () => unknown,
): Promise<RecordedCall> {
  try {
    await attempt();
  } catch {
    // Expected: the seam refused, and the refusal travelled back out through the code
    // under test. The assertion is the recorded attempt, below.
  }
  return writeAttempt(forge);
}
