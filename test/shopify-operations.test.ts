/**
 * What AIRTH actually sends Shopify, parsed as GraphQL rather than grepped.
 *
 * The read-only guard refuses a document containing the word `mutation`, and a
 * keyword test of that guard is circular: it proves the same regular
 * expression twice. The question that matters is different — of the documents
 * this code really puts on the wire, is every operation a query? — and only
 * running the code and parsing what comes out can answer it.
 *
 * So `fetch` is replaced, every Shopify entry point is called, and each
 * captured request is parsed by an operation parser that looks at a
 * definition's POSITION in the document, not at whether a word appears in it.
 * A field called `mutationCount`, or the word in a variable or a comment, is
 * therefore not a mutation here — and a real one could not hide behind a
 * commented-out query.
 *
 * No network: nothing in this file can reach Shopify, and a request that
 * escaped the stub would fail on a fake credential rather than reach the
 * store.
 */

import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { assertReadOnly, ExternalWriteBlockedError } from "@/lib/http/read-only";

const ZONE = process.env.TZ ?? "(unset)";

/** Shaped to pass the credential registry's own validation, and useless. */
const FAKE_DOMAIN = "airth-operations-test.myshopify.com";
const FAKE_TOKEN = `shpat_${"0".repeat(32)}`;

type Captured = { url: string; method: string; body: unknown };

/**
 * Replaces `fetch` and records what the code tried to send.
 *
 * `respond` returns the JSON body for each call in turn, so a paginated fetch
 * can be driven to completion rather than throwing part-way and leaving later
 * documents unexamined.
 */
function captureFetch(respond: (call: number, captured: Captured) => unknown) {
  const calls: Captured[] = [];
  const original = globalThis.fetch;
  let index = 0;
  globalThis.fetch = (async (input: unknown, init?: Record<string, unknown>) => {
    const url = String(input);
    const method = String((init?.method as string) ?? "GET").toUpperCase();
    let body: unknown = init?.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* keep the raw text */ } }
    const captured = { url, method, body };
    calls.push(captured);
    const payload = respond(index++, captured);
    return new Response(JSON.stringify(payload), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const originalEnv: Record<string, string | undefined> = {};
function withCredentials() {
  for (const key of ["SHOPIFY_STORE_DOMAIN", "SHOPIFY_ADMIN_ACCESS_TOKEN"]) {
    originalEnv[key] = process.env[key];
  }
  process.env.SHOPIFY_STORE_DOMAIN = FAKE_DOMAIN;
  process.env.SHOPIFY_ADMIN_ACCESS_TOKEN = FAKE_TOKEN;
}
afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// ===========================================================================
// A GraphQL operation parser, so this is a structural question
// ===========================================================================

export type Operation = { type: "query" | "mutation" | "subscription" | "fragment"; name: string };

/**
 * Every top-level definition in a GraphQL document, with its type.
 *
 * Deliberately positional. A definition is classified by the text between the
 * end of the previous definition and the brace that opens this one — the
 * header — so the keyword only counts where GraphQL itself would read it as an
 * operation type. `{ mutationRoot }` is an anonymous query whose first field
 * happens to be called mutationRoot, and this says so.
 *
 * Comments and string literals are removed first, for the same reason the
 * production guard strips comments: this codebase's Shopify documents carry
 * long explanatory comments, and a parser that read them would be wrong in
 * whichever direction the comment happened to point.
 */
export function operations(document: string): Operation[] {
  const source = document
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/#[^\n]*/g, " ");

  const found: Operation[] = [];
  let depth = 0;
  let headerStart = 0;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "{") {
      if (depth === 0) {
        const header = source.slice(headerStart, i);
        found.push(classify(header));
      }
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) headerStart = i + 1;
      // A document whose braces do not balance is not a document this parser
      // can speak about, and saying so beats guessing.
      if (depth < 0) throw new Error("unbalanced braces in GraphQL document");
    }
  }
  if (depth !== 0) throw new Error("unbalanced braces in GraphQL document");
  return found;
}

function classify(header: string): Operation {
  // Only the leading word of the definition decides, which is what makes this
  // positional rather than a keyword search over the whole header.
  const word = /^[\s]*([A-Za-z_][A-Za-z0-9_]*)/.exec(header);
  const keyword = word?.[1] ?? "";
  const name = /^[\s]*[A-Za-z_][A-Za-z0-9_]*\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(header)?.[1] ?? "(anonymous)";
  if (keyword === "mutation") return { type: "mutation", name };
  if (keyword === "subscription") return { type: "subscription", name };
  if (keyword === "fragment") return { type: "fragment", name };
  if (keyword === "query") return { type: "query", name };
  // No keyword at all: GraphQL's shorthand, which is a query.
  return { type: "query", name: "(shorthand)" };
}

test(`[${ZONE}] the operation parser is positional, not a keyword search`, () => {
  // If these were wrong, every assertion below would be worthless — so the
  // instrument is calibrated before it is used.
  assert.deepEqual(operations("query A { x }"), [{ type: "query", name: "A" }]);
  assert.deepEqual(operations("mutation B { x }"), [{ type: "mutation", name: "B" }]);
  assert.deepEqual(operations("{ x }"), [{ type: "query", name: "(shorthand)" }]);
  assert.deepEqual(
    operations("query A { x } mutation B { y }"),
    [{ type: "query", name: "A" }, { type: "mutation", name: "B" }],
    "a second definition after the first must be seen — the bug that let a mutation hide",
  );

  // The word in positions GraphQL would not read as an operation type.
  assert.deepEqual(operations("query A { mutationCount }"), [{ type: "query", name: "A" }]);
  assert.deepEqual(operations("query A($mutation: String) { x }"), [{ type: "query", name: "A" }],
    "a variable named $mutation is a name, not an operation");
  assert.deepEqual(operations("# mutation in a comment\nquery A { x }"), [{ type: "query", name: "A" }]);
  assert.deepEqual(operations('query A { x(q: "mutation") }'), [{ type: "query", name: "A" }]);
  // And a real one it must not miss, however it is dressed.
  assert.deepEqual(operations("\n\n  mutation  orderCancel ($id: ID!) { orderCancel(id: $id) { job { id } } }"),
    [{ type: "mutation", name: "orderCancel" }]);
  assert.deepEqual(operations("fragment F on Order { id }"), [{ type: "fragment", name: "F" }]);
  assert.throws(() => operations("query A { x"), /unbalanced/);
});

// ===========================================================================
// What the code actually sends
// ===========================================================================

/** Enough of a Shopify response to let each entry point run to completion. */
function shopifyResponse(captured: Captured): unknown {
  const query = String((captured.body as { query?: string })?.query ?? "");
  if (/__type\b/.test(query)) {
    return { data: { __type: { fields: [
      { name: "name", type: { kind: "SCALAR", name: "String", ofType: null } },
      { name: "createdAt", type: { kind: "SCALAR", name: "DateTime", ofType: null } },
      { name: "totalPriceSet", type: { kind: "OBJECT", name: "MoneyBag", ofType: null } },
      { name: "totalRefundedSet", type: { kind: "OBJECT", name: "MoneyBag", ofType: null } },
      { name: "edited", type: { kind: "SCALAR", name: "Boolean", ofType: null } },
    ] } } };
  }
  if (/ordersCount/.test(query)) {
    return { data: { ordersCount: { count: 0, precision: "EXACT" } } };
  }
  return { data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
}

test(`[${ZONE}] every document Shopify is actually sent is a query`, async () => {
  withCredentials();
  const shopify = await import("@/lib/connectors/shopify");
  const stub = captureFetch((_index, captured) => shopifyResponse(captured));
  try {
    // Every entry point that talks to Shopify, so none is examined by
    // inspection alone. Named individually rather than looped, because a
    // function added later should make this test fail to compile or fail
    // outright rather than quietly not be covered.
    await shopify.fetchOrders("2024-01-01", "2024-01-31");
    await shopify.fetchOrderCount("2024-01-01", "2024-01-31");
    const available = await shopify.introspectOrderFields();
    await shopify.fetchOrderFinancials("created_at:>=2024-01-01", 5, { available });
  } finally {
    stub.restore();
  }

  assert.ok(stub.calls.length >= 4, `expected several Shopify calls, saw ${stub.calls.length}`);

  const seen: Operation[] = [];
  for (const call of stub.calls) {
    // Every call must be to the one GraphQL endpoint, by POST. A REST write
    // surface would be refused by the guard, but it should not be reached.
    assert.equal(call.method, "POST", `${call.url} was sent by ${call.method}`);
    assert.match(call.url, /^https:\/\/airth-operations-test\.myshopify\.com\/admin\/api\/[\d-]+\/graphql\.json$/);

    const document = String((call.body as { query?: string })?.query ?? "");
    assert.ok(document.length > 0, "a GraphQL request with no document is not something to wave through");

    const parsed = operations(document);
    assert.ok(parsed.length > 0, `no operation found in: ${document.slice(0, 120)}`);
    for (const operation of parsed) {
      assert.ok(
        operation.type === "query" || operation.type === "fragment",
        `${operation.type} ${operation.name} was sent to Shopify:\n${document.slice(0, 400)}`,
      );
      seen.push(operation);
    }
  }

  // And the documents really were the ones under test, not an empty set that
  // trivially contains no mutation.
  const names = seen.map((o) => o.name);
  assert.ok(names.includes("AIRTHOrders"), `the orders query must be among them: ${names.join(", ")}`);
  assert.ok(names.includes("OrderCount"), `the count query must be among them: ${names.join(", ")}`);
  assert.ok(seen.length >= 4, `expected an operation per call, saw ${seen.length}`);
});

test(`[${ZONE}] a mutation is refused before anything is sent`, async () => {
  withCredentials();
  const { requestJson } = await import("@/lib/http/client");
  const stub = captureFetch(() => ({ data: {} }));
  try {
    // Written the way a connector would write it, and put through the real
    // client rather than the guard alone — so this tests the path, not the
    // function in isolation.
    await assert.rejects(
      () => requestJson({
        platform: "shopify",
        url: `https://${FAKE_DOMAIN}/admin/api/2025-07/graphql.json`,
        method: "POST",
        body: { query: `mutation CancelIt($id: ID!) { orderCancel(orderId: $id) { job { id } } }` },
      }),
      ExternalWriteBlockedError,
      "a mutation must be refused",
    );
    assert.equal(stub.calls.length, 0,
      "and refused BEFORE the request is sent — a guard that blocks after the write is not a guard");

    // The same document carrying a real mutation after a decoy query: the
    // shape that once slipped past a scanner that only read the first
    // definition.
    await assert.rejects(
      () => requestJson({
        platform: "shopify",
        url: `https://${FAKE_DOMAIN}/admin/api/2025-07/graphql.json`,
        method: "POST",
        body: { query: `query Look { shop { name } }\nmutation Sneak { orderClose(input: {}) { order { id } } }` },
      }),
      ExternalWriteBlockedError,
    );
    assert.equal(stub.calls.length, 0);

    // And a genuine read on the same URL still goes through, or the guard
    // would be a connector that cannot read.
    await requestJson({
      platform: "shopify",
      url: `https://${FAKE_DOMAIN}/admin/api/2025-07/graphql.json`,
      method: "POST",
      body: { query: `query Look { shop { name } }` },
    });
    assert.equal(stub.calls.length, 1, "a query must still reach the endpoint");
  } finally {
    stub.restore();
  }
});

test(`[${ZONE}] the guard is never more permissive than the parser`, () => {
  /*
   * Two independent judges, and the direction of their disagreement is the
   * property worth pinning.
   *
   * The guard is a regular expression over a comment-stripped document; the
   * parser above walks braces. Neither consults the other. For a fail-closed
   * safeguard the requirement is one-directional: the guard must refuse
   * everything the parser calls a write. It is allowed to refuse more.
   *
   * It does refuse more, in one known case, and it is listed below rather than
   * left to be rediscovered: the guard does not strip string literals, so
   * `query A { x(q: "mutation") }` is refused even though GraphQL would read
   * that word as data. Nothing in this codebase inlines a search string into a
   * document — every Shopify search travels as a variable — so the cost is
   * nil, and the alternative is loosening a guard to match a test's
   * instrument, which is the wrong way round. If a connector ever does need to
   * inline such a string, the refusal will say exactly why.
   */
  const documents = [
    "query A { x }",
    "{ x }",
    "query A { mutationCount }",
    "# mutation\nquery A { x }",
    "mutation B { x }",
    "query A { x } mutation B { y }",
    "subscription S { x }",
    "query A { x } fragment F on Order { id }",
  ];
  /**
   * Documents the guard refuses although GraphQL would not call them writes.
   *
   * Both are the same thing: the guard looks for the WORD, and these use it
   * somewhere GraphQL reads as data or as a name. Neither occurs in this
   * codebase — searches travel as variable VALUES, and no variable is called
   * $mutation — and both fail closed, so they are recorded here rather than
   * fixed by relaxing the guard.
   */
  const knowinglyStricter = new Set([
    'query A { x(q: "mutation") }',
    "query A($mutation: String) { x }",
  ]);

  for (const document of [...documents, ...knowinglyStricter]) {
    const parsed = operations(document);
    const writes = parsed.some((o) => o.type === "mutation" || o.type === "subscription");
    let guardRefused = false;
    try {
      assertReadOnly({
        platform: "shopify",
        url: `https://${FAKE_DOMAIN}/admin/api/2025-07/graphql.json`,
        method: "POST",
        body: { query: document },
      });
    } catch {
      guardRefused = true;
    }

    if (writes) {
      assert.equal(guardRefused, true,
        `the guard let a write through:\n  ${document}\n  ` +
        parsed.map((o) => `${o.type} ${o.name}`).join(", "));
    } else if (knowinglyStricter.has(document)) {
      assert.equal(guardRefused, true, `${document} is listed as knowingly refused; it was not`);
    } else {
      assert.equal(guardRefused, false,
        `the guard refused a read, which would break a connector:\n  ${document}`);
    }
  }
});
