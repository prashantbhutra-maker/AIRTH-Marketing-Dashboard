/**
 * TEMPORARY (T-23) — does `currentTotalPriceSet - totalRefundedSet` double-deduct?
 *
 * Revenue is computed that way in nine places. Shopify documents
 * `currentTotalPriceSet` as the total AFTER returns, so the expression may
 * subtract a refund that has already been subtracted. The difference is worth
 * up to ₹10.41 lakh against approved-channel revenue, and the historical
 * rebuild would write whichever answer is in the code into every row — so it
 * is settled against real orders before the rebuild, not after.
 *
 * ---------------------------------------------------------------------------
 * Why one arithmetic test is not enough
 *
 * The obvious test is whether `totalPriceSet - currentTotalPriceSet` equals
 * `totalRefundedSet`. Necessary, but not sufficient: an ORDER EDIT also moves
 * the current total. On an edited order a drop that matches the refund may be
 * coincidence, and a drop that does not match may be an edit rather than
 * evidence the current total is gross. So edited orders are WITHHELD, and the
 * arithmetic is corroborated against transactions — movements of money rather
 * than fields Shopify recomputes.
 *
 * Five quantities are kept apart, because conflating them is how this question
 * got unclear in the first place:
 *
 *   1 GROSS ORDER VALUE    totalPriceSet          what was ordered
 *   2 CURRENT ORDER VALUE  currentTotalPriceSet   after returns and edits
 *   3 REFUND TRANSACTIONS  REFUND txns            money actually sent back
 *   4 NET SALES            (a decision)           what the business earned
 *   5 PAYMENTS RECEIVED    SALE/CAPTURE txns      money actually taken in
 *
 * Only (4) is a choice. The rest are observations.
 *
 * ---------------------------------------------------------------------------
 * Read-only is a property of this file, not an intention
 *
 * Nothing here writes. It calls the connector directly rather than the sync,
 * so no clear, no upsert and no lease are involved, and it opens no database
 * at all. A test asserts the absence of every write helper and of any import
 * from lib/sync. DELETE THIS FILE, its route and the connector's
 * fetchOrderFinancials once the formula is documented.
 *
 * No customer information is read or returned. Order names like "#17592" are
 * references, not people; nothing here touches a name, email, phone or street.
 */

import * as shopify from "@/lib/connectors/shopify";
import type { OrderFinancials } from "@/lib/connectors/shopify";

/** Two paise of slack: these are numeric(,2) amounts crossing a JSON boundary. */
const TOLERANCE = 0.01;
/** A refund smaller than this is rounding, not a refund. */
const REFUND_FLOOR = 0.005;

const r2 = (value: number | null): number | null =>
  value == null ? null : Math.round(value * 100) / 100;
const near = (a: number | null, b: number | null, tolerance = TOLERANCE): boolean =>
  a != null && b != null && Math.abs(a - b) <= tolerance;

export type Verdict =
  | "no-refund"
  | "CURRENT-IS-NET"
  | "CURRENT-IS-GROSS"
  | "INDETERMINATE-EDITED"
  /** Whether the order was edited could not be established, so nothing can be. */
  | "INDETERMINATE-EDIT-UNKNOWN"
  | "PARTIAL-ADJUSTMENT";

export type OrderEvidence = {
  name: string;
  date: string;
  channel: string;
  financialStatus: string;
  currency: string;
  cancelled: boolean;
  /** Shopify's own flag, null when this API version does not expose it. */
  edited: boolean | null;
  /**
   * Whether the order was edited, by any available evidence.
   *
   * Null means neither signal was available — which must withhold a verdict
   * rather than default to "not edited". The flag being absent used to mean
   * `edited === true` was never true, so nothing was ever withheld and an
   * edited order would have been read as clean evidence.
   */
  wasEdited: boolean | null;
  /** How that was established. */
  editEvidence: "flag" | "totals" | "none";
  /** originalTotalPriceSet minus totalPriceSet: non-zero means the order moved. */
  editShift: number | null;
  hasReturn: boolean;
  returnStatuses: string[];
  refundRecords: number;

  /** The total at creation, before any edit. Distinct from (1). */
  originalAtCreation: number | null;
  /** (1) as ordered, before returns. */
  gross: number | null;
  /** (2) after returns and edits. */
  current: number | null;
  /** The field. */
  refundedField: number;
  /** (3) what the REFUND transactions actually moved. */
  refundedCash: number | null;
  /** (5) what the SALE/CAPTURE transactions actually took in. */
  receivedCash: number | null;
  /** (5) minus (3). */
  netCash: number | null;
  /** Shopify's own figure, kept so it can be checked rather than trusted. */
  netPaymentField: number | null;
  refundedShipping: number;

  /** gross minus current. The quantity the whole question turns on. */
  drop: number | null;
  verdict: Verdict;
  /** Why that verdict, in words, so an inconclusive run explains itself. */
  because: string;
  /** What the cash side independently says. */
  corroboration: string;
  /** Whether the refund FIELD agrees with the refund TRANSACTIONS. */
  refundFieldMatchesCash: boolean | null;

  /** The competing definitions of (4), per order. */
  f1CurrentMinusRefunded: number | null;
  f2CurrentOnly: number | null;
  f3GrossMinusRefunded: number | null;
};

/** Money in and money out, from transactions rather than computed fields. */
function cashFlow(order: OrderFinancials) {
  let received = 0;
  let refunded = 0;
  let counted = 0;
  for (const txn of order.transactions) {
    if (txn.status.toUpperCase() !== "SUCCESS") continue;
    if (txn.amount == null) continue;
    const kind = txn.kind.toUpperCase();
    if (kind === "REFUND") {
      refunded += txn.amount;
      counted += 1;
    } else if (kind === "SALE" || kind === "CAPTURE") {
      received += txn.amount;
      counted += 1;
    }
  }
  return {
    received: counted ? r2(received) : null,
    refunded: counted ? r2(refunded) : null,
    netCash: counted ? r2(received - refunded) : null,
    counted,
  };
}

export function analyseOrder(order: OrderFinancials): OrderEvidence {
  const money = (field: string): number | null =>
    Object.hasOwn(order.money, field) ? order.money[field] : null;

  const gross = money("totalPriceSet");
  const current = money("currentTotalPriceSet");
  const originalAtCreation = money("originalTotalPriceSet");
  const refundedField = money("totalRefundedSet") ?? 0;
  const refundedShipping = money("totalRefundedShippingSet") ?? 0;
  const netPaymentField = money("netPaymentSet");

  const flow = cashFlow(order);
  const drop = gross != null && current != null ? r2(gross - current) : null;
  const refunded = refundedField > REFUND_FLOOR;

  /*
   * Was the order edited? Two independent signals, because relying on the flag
   * alone is unsafe: if this API version does not expose `edited`, the field
   * reads null, `edited === true` is never true, and NOTHING would be withheld
   * — so an edited order would be counted as clean evidence, which is the one
   * failure this whole diagnostic is built to avoid.
   *
   * `originalTotalPriceSet` is the total at creation and `totalPriceSet` the
   * total before returns, so a difference between them is an edit and nothing
   * else. Where neither signal exists the answer is "unknown", and unknown
   * withholds rather than assuming innocence.
   */
  const editShift =
    originalAtCreation != null && gross != null ? r2(originalAtCreation - gross) : null;
  let wasEdited: boolean | null = null;
  let editEvidence: "flag" | "totals" | "none" = "none";
  if (order.edited != null) {
    wasEdited = order.edited;
    editEvidence = "flag";
  } else if (editShift != null) {
    wasEdited = !near(editShift, 0);
    editEvidence = "totals";
  }

  /*
   * The verdict, and the cases that must not produce one.
   *
   * An unrefunded order carries no information: `drop == 0` there is not
   * evidence the current total is gross, and counting it as such would let a
   * store's ordinary traffic confirm whichever formula is already in place.
   *
   * An edited order is withheld. The edit and the refund both move the current
   * total, so the drop cannot be attributed to either.
   */
  let verdict: Verdict = "no-refund";
  let because = "no refund on this order, so it carries no evidence either way";
  if (refunded) {
    if (wasEdited === null) {
      verdict = "INDETERMINATE-EDIT-UNKNOWN";
      because =
        "neither the edited flag nor originalTotalPriceSet is available, so an edit cannot be " +
        "ruled out and the drop cannot be attributed";
    } else if (wasEdited) {
      verdict = "INDETERMINATE-EDITED";
      because = `the order was edited (by ${editEvidence}), so the drop cannot be attributed ` +
        `to the refund`;
    } else if (near(drop, refundedField)) {
      verdict = "CURRENT-IS-NET";
      because = "the current total fell by exactly the refund";
    } else if (near(drop, 0)) {
      verdict = "CURRENT-IS-GROSS";
      because = "the refund left the current total untouched";
    } else {
      verdict = "PARTIAL-ADJUSTMENT";
      because = `the current total fell by ${drop} against a refund of ${refundedField}`;
    }
  }

  /*
   * Corroboration from the cash side.
   *
   * The arithmetic compares two computed fields with each other. This compares
   * the current total against money that actually moved, which is independent
   * evidence. A verdict the cash contradicts is not safe to act on, however
   * clean the arithmetic looked — a rupee of slack here because gateway fees
   * and rounding live in this comparison.
   */
  let corroboration = "none available";
  if (refunded && flow.counted > 0) {
    const matchesNet = near(current, flow.netCash, 1);
    const matchesGross = near(current, flow.received, 1);
    if (matchesNet && !matchesGross) corroboration = "current == net cash (supports NET)";
    else if (matchesGross && !matchesNet) corroboration = "current == cash received (supports GROSS)";
    else if (matchesNet && matchesGross) corroboration = "cash in and out coincide here; cannot discriminate";
    else corroboration = "current matches neither net cash nor receipts";
  }

  return {
    name: order.name,
    date: order.processedAt.slice(0, 10),
    channel: order.channel,
    financialStatus: order.financialStatus,
    currency: order.currency,
    cancelled: order.cancelledAt != null,
    edited: order.edited,
    wasEdited,
    editEvidence,
    editShift,
    hasReturn: order.returns.length > 0,
    returnStatuses: order.returns.map((item) => item.status),
    refundRecords: order.refundRecords,

    originalAtCreation,
    gross,
    current,
    refundedField,
    refundedCash: flow.refunded,
    receivedCash: flow.received,
    netCash: flow.netCash,
    netPaymentField,
    refundedShipping,

    drop,
    verdict,
    because,
    corroboration,
    refundFieldMatchesCash: flow.counted > 0 ? near(refundedField, flow.refunded, 1) : null,

    f1CurrentMinusRefunded: r2((current ?? 0) - refundedField),
    f2CurrentOnly: r2(current),
    f3GrossMinusRefunded: r2((gross ?? 0) - refundedField),
  };
}

/** The scenarios the question has to be answered for, named rather than merged. */
export function scenarioOf(evidence: OrderEvidence): string {
  if (evidence.cancelled) return "Cancelled order";
  if (evidence.refundedField <= REFUND_FLOOR) {
    return evidence.wasEdited === true ? "Edited, no refund" : "No refund";
  }
  // Edited AND refunded is its own bucket: the case no arithmetic can settle,
  // so it is named rather than folded into one of the clean ones.
  if (evidence.wasEdited === true) return "Edited AND refunded";
  if (near(evidence.refundedField, evidence.gross) || near(evidence.current, 0)) {
    return "Fully refunded";
  }
  if (evidence.hasReturn) return "Partial refund WITH returned items";
  if (evidence.refundedShipping > REFUND_FLOOR) return "Refunded shipping";
  return "Partial refund WITHOUT return";
}

export type Conclusion = {
  verdict: string;
  detail: string;
  counts: { withRefund: number; net: number; gross: number; editedOut: number; odd: number };
  cash: { supportsNet: number; supportsGross: number };
  contradicted: boolean;
  /** Only true when a formula may actually be changed on this evidence. */
  safeToAct: boolean;
};

/**
 * The conclusion, drawn only where the evidence is unambiguous.
 *
 * Deliberately willing to return INSUFFICIENT EVIDENCE. The failure worth
 * guarding against is not "no answer" — it is a confident answer that sends
 * nine revenue calculations the wrong way.
 */
export function conclude(rows: OrderEvidence[]): Conclusion {
  const withRefund = rows.filter((row) => row.refundedField > REFUND_FLOOR && !row.cancelled);
  const net = withRefund.filter((row) => row.verdict === "CURRENT-IS-NET");
  const gross = withRefund.filter((row) => row.verdict === "CURRENT-IS-GROSS");
  const editedOut = withRefund.filter(
    (row) => row.verdict === "INDETERMINATE-EDITED" || row.verdict === "INDETERMINATE-EDIT-UNKNOWN",
  );
  const odd = withRefund.filter((row) => row.verdict === "PARTIAL-ADJUSTMENT");
  const usable = net.length + gross.length;

  let verdict: string;
  let detail: string;
  if (usable === 0) {
    verdict = "INSUFFICIENT EVIDENCE";
    detail = withRefund.length
      ? `${withRefund.length} refunded order(s) found, none usable: ${editedOut.length} edited, ` +
        `${odd.length} adjusted by some other amount.`
      : "No refunded, non-cancelled orders were returned at all.";
  } else if (net.length && !gross.length) {
    verdict = "CURRENT IS NET OF REFUNDS";
    detail = `All ${net.length} usable order(s) show the current total falling by exactly the ` +
      `refund, so currentTotalPriceSet - totalRefundedSet DOUBLE-DEDUCTS.`;
  } else if (gross.length && !net.length) {
    verdict = "CURRENT IS GROSS";
    detail = `All ${gross.length} usable order(s) show the refund leaving the current total ` +
      `untouched, so the existing formula is correct.`;
  } else {
    verdict = "MIXED — DEPENDS ON SCENARIO";
    detail = `${net.length} order(s) read as net and ${gross.length} as gross. No single ` +
      `expression is right for every refund; the per-scenario table is the answer.`;
  }

  const supportsNet = withRefund.filter((row) => row.corroboration.includes("supports NET")).length;
  const supportsGross = withRefund.filter((row) => row.corroboration.includes("supports GROSS")).length;
  const contradicted =
    (verdict === "CURRENT IS NET OF REFUNDS" && supportsGross > 0) ||
    (verdict === "CURRENT IS GROSS" && supportsNet > 0);

  return {
    verdict, detail,
    counts: {
      withRefund: withRefund.length, net: net.length, gross: gross.length,
      editedOut: editedOut.length, odd: odd.length,
    },
    cash: { supportsNet, supportsGross },
    contradicted,
    safeToAct: usable > 0 && !contradicted && verdict !== "MIXED — DEPENDS ON SCENARIO",
  };
}

/**
 * The scenario buckets.
 *
 * Each is one small Shopify search rather than a crawl, and the oldest
 * refunded orders are sampled as well as the newest — taking only recent ones
 * would describe today's Shopify behaviour and then apply the answer to three
 * years of history.
 */
export const BUCKETS: Array<{ key: string; search: string; oldest?: boolean }> = [
  { key: "paid, no refund", search: "financial_status:paid" },
  { key: "partially refunded", search: "financial_status:partially_refunded" },
  { key: "fully refunded", search: "financial_status:refunded" },
  { key: "cancelled", search: "status:cancelled" },
  { key: "voided", search: "financial_status:voided" },
  { key: "oldest partial refunds", search: "financial_status:partially_refunded", oldest: true },
  { key: "oldest full refunds", search: "financial_status:refunded", oldest: true },
];

/** The hardest cap on the Shopify work this can do: buckets × perBucket. */
export const MAX_PER_BUCKET = 15;

export type RefundAudit = {
  readOnly: true;
  perBucket: number;
  /**
   * Fields the access token is refused.
   *
   * Reported rather than hidden: `returns` needs read_returns, which this app
   * lacks, and its absence means a partial refund cannot be told apart from
   * one against a returned item. The core question does not depend on it.
   *
   * Only fields on shopify.DROPPABLE_FIELDS can appear here.
   */
  fieldsDenied: string[];
  /**
   * Essential fields Shopify refused.
   *
   * Non-empty forces INSUFFICIENT EVIDENCE whatever the rows say. A verdict
   * drawn from knowably incomplete financial evidence is worse than none,
   * because it reads exactly like a complete one.
   */
  essentialFieldsDenied: string[];
  buckets: Array<{ key: string; fetched: number; added: number; error?: string }>;
  conclusion: Conclusion;
  /** Did edits alone open a gross/current gap? The control for the whole test. */
  editControl: { examined: number; moved: number; finding: string };
  scenarios: Array<{ scenario: string; orders: OrderEvidence[] }>;
  totals: Record<string, number | null>;
  currencies: string[];
  fieldsUnavailable: string[];
};

export async function refundAudit(perBucket = 8): Promise<RefundAudit> {
  const limit = Math.max(1, Math.min(MAX_PER_BUCKET, Math.floor(perBucket)));

  // Introspected once and shared, so the sample costs one schema query rather
  // than one per bucket.
  const available = await shopify.introspectOrderFields();
  const fieldsUnavailable = shopify.FINANCIAL_MONEY_FIELDS
    .filter((field) => available.get(field) !== "OBJECT:MoneyBag");

  const seen = new Set<string>();
  const rows: OrderEvidence[] = [];
  const buckets: RefundAudit["buckets"] = [];
  /*
   * Shared across buckets, so a field this token cannot read is discovered
   * once rather than seven times. The first run of this diagnostic lost all
   * seven buckets to "Access denied for returns field" because introspection
   * reports what the schema HAS, not what the token may READ.
   */
  const denied = new Set<string>();
  /** Fields the verdict rests on that this token cannot read. */
  const essentialDenied = new Set<string>();

  for (const bucket of BUCKETS) {
    try {
      const result = await shopify.fetchOrderFinancials(bucket.search, limit, {
        oldest: bucket.oldest, available, denied,
      });
      const orders = result.orders;
      let added = 0;
      for (const order of orders) {
        if (order.test || seen.has(order.name)) continue;
        seen.add(order.name);
        rows.push(analyseOrder(order));
        added += 1;
      }
      buckets.push({ key: bucket.key, fetched: orders.length, added });
    } catch (error) {
      // An essential field being refused is not a per-bucket mishap: no bucket
      // can produce usable evidence, and it has to reach the verdict.
      if (error instanceof shopify.EssentialFieldDeniedError) essentialDenied.add(error.field);
      // One failing bucket must not lose the others: a partial sample with the
      // failure named is more useful than a 502 with nothing in it.
      buckets.push({
        key: bucket.key, fetched: 0, added: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // The control. If an edit alone opens no gap, then any gap is refund- or
  // return-specific and the main verdict is materially stronger. If it does
  // open one, withholding edited orders is demonstrably necessary.
  const editedClean = rows.filter(
    (row) => row.wasEdited === true && row.refundedField <= REFUND_FLOOR && !row.cancelled,
  );
  const moved = editedClean.filter((row) => !near(row.drop, 0));
  const editControl = {
    examined: editedClean.length,
    moved: moved.length,
    finding: editedClean.length === 0
      ? "No edited, unrefunded orders in the sample, so this cannot be answered here. " +
        "Edited orders therefore stay withheld rather than counted."
      : moved.length > 0
        ? "totalPriceSet does NOT follow edits: an edit alone opens a gap, so a gap on an " +
          "edited order is not attributable to a refund. Withholding them is correct."
        : "totalPriceSet follows edits too: an edit alone opens no gap, so any gap is refund- " +
          "or return-specific. This strengthens the verdict.",
  };

  const live = rows.filter((row) => !row.cancelled);
  const sum = (key: keyof OrderEvidence): number | null => {
    const values = live.map((row) => row[key]).filter((v): v is number => typeof v === "number");
    return values.length ? r2(values.reduce((a, b) => a + b, 0)) : null;
  };

  const byScenario = new Map<string, OrderEvidence[]>();
  for (const row of rows) {
    const key = scenarioOf(row);
    if (!byScenario.has(key)) byScenario.set(key, []);
    byScenario.get(key)!.push(row);
  }

  /*
   * Overridden, not annotated. If a field the verdict rests on was refused,
   * the sample is incomplete in a way the surviving rows cannot reveal.
   */
  const reached = conclude(rows);
  const conclusion: Conclusion = essentialDenied.size === 0 ? reached : {
    ...reached,
    verdict: "INSUFFICIENT EVIDENCE",
    detail:
      `Shopify refused ${[...essentialDenied].join(", ")}, which the verdict depends on. ` +
      `No conclusion can be drawn from the remaining fields.`,
    contradicted: false,
    safeToAct: false,
  };

  return {
    readOnly: true,
    perBucket: limit,
    fieldsDenied: [...denied],
    essentialFieldsDenied: [...essentialDenied],
    buckets,
    conclusion,
    editControl,
    scenarios: [...byScenario].map(([scenario, orders]) => ({ scenario, orders })),
    totals: {
      originalAtCreation: sum("originalAtCreation"),
      grossOrderValue: sum("gross"),
      currentOrderValue: sum("current"),
      refundedField: sum("refundedField"),
      refundedCash: sum("refundedCash"),
      receivedCash: sum("receivedCash"),
      netCash: sum("netCash"),
      netPaymentField: sum("netPaymentField"),
      f1CurrentMinusRefunded: sum("f1CurrentMinusRefunded"),
      f2CurrentOnly: sum("f2CurrentOnly"),
      f3GrossMinusRefunded: sum("f3GrossMinusRefunded"),
    },
    currencies: [...new Set(rows.map((row) => row.currency).filter(Boolean))],
    fieldsUnavailable: [...fieldsUnavailable],
  };
}
