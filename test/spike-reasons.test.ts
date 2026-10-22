/**
 * The three readings a spike card now carries.
 *
 * Each exists to separate two situations that produce the same revenue number
 * and call for opposite responses. The failure that matters is not a crash —
 * it is a confident wrong reading, because every one of these is written to be
 * acted on within the hour.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseCheckout } from "../lib/insights/checkout-health.ts";
import { assessSpendMove } from "../lib/insights/paid-vs-earned.ts";
import { leadLagByZone, thresholdFor } from "../lib/insights/aqi-lead-lag.ts";
import type { FunnelDay } from "../lib/metrics/checkout-funnel.ts";

const ZONE = process.env.TZ ?? "(unset)";

const funnel = (carts: number, orders: number): FunnelDay => ({
  date: "2026-10-20", carts, phone: Math.round(carts * 0.6),
  payment: Math.round(carts * 0.4), orders, abandoned: 0, other: 0,
});

// ---------------------------------------------------------------- checkout

test(`[${ZONE}] intent intact and completion collapsed is a fault, not a quiet day`, () => {
  // The case this exists for: a gateway fails overnight. Revenue halves, and
  // the reaction to a quiet day — wait and see — is the worst possible one.
  const d = diagnoseCheckout(funnel(200, 20), funnel(205, 60));
  assert.equal(d?.kind, "checkout-breakage");
  assert.equal(d?.operational, true, "this must route to checking a system, not a campaign");
});

test(`[${ZONE}] fewer carts converting normally is a demand problem`, () => {
  const d = diagnoseCheckout(funnel(100, 30), funnel(200, 60));
  assert.equal(d?.kind, "demand-drop");
  assert.equal(d?.operational, false, "the funnel is fine; the problem is upstream");
});

test(`[${ZONE}] more carts at the usual rate is a demand surge`, () => {
  const d = diagnoseCheckout(funnel(400, 120), funnel(200, 60));
  assert.equal(d?.kind, "demand-surge");
});

test(`[${ZONE}] flat carts converting far better is a conversion gain`, () => {
  const d = diagnoseCheckout(funnel(200, 100), funnel(200, 60));
  assert.equal(d?.kind, "conversion-gain");
  assert.equal(d?.operational, false);
});

test(`[${ZONE}] too few carts to divide returns nothing`, () => {
  // Two quiet days produce a dramatic ratio and mean nothing.
  assert.equal(diagnoseCheckout(funnel(3, 0), funnel(5, 2)), null);
  assert.equal(diagnoseCheckout(undefined, funnel(200, 60)), null);
});

test(`[${ZONE}] a breakage reading names both counts, not just the ratio`, () => {
  // Somebody deciding whether to wake an engineer needs the absolute numbers.
  const d = diagnoseCheckout(funnel(200, 20), funnel(205, 60));
  assert.match(d!.detail, /200/);
  assert.match(d!.detail, /205/);
});

// ------------------------------------------------------------ paid vs earned

test(`[${ZONE}] revenue up on flat spend is earned`, () => {
  const m = assessSpendMove(200_000, 120_000, 50_000, 50_000);
  assert.equal(m?.verdict, "earned");
  assert.equal(m?.incrementalRoas, null, "no extra spend means no incremental return to quote");
});

test(`[${ZONE}] a weak increment is called out even on a good-looking day`, () => {
  // Revenue nearly doubled and the marginal rupee returned 1.2x. The day looks
  // like a win in total; the increment is the part that was a decision.
  const m = assessSpendMove(200_000, 120_000, 116_000, 50_000);
  assert.equal(m?.verdict, "bought");
  assert.ok(m!.incrementalRoas! < 1.5);
  assert.match(m!.detail, /barely paid for itself/);
});

test(`[${ZONE}] a strong increment is worth repeating deliberately`, () => {
  const m = assessSpendMove(300_000, 120_000, 70_000, 50_000);
  assert.equal(m?.verdict, "bought-well");
  assert.equal(Math.round(m!.incrementalRoas!), 9);
});

test(`[${ZONE}] spend up with revenue flat is not dressed up`, () => {
  const m = assessSpendMove(120_000, 125_000, 90_000, 50_000);
  assert.equal(m?.verdict, "spent-without-return");
});

test(`[${ZONE}] growing while cutting spend is its own verdict`, () => {
  const m = assessSpendMove(200_000, 150_000, 30_000, 50_000);
  assert.equal(m?.verdict, "cut-and-grew");
});

test(`[${ZONE}] a zero baseline spend is unknown, not an infinite rise`, () => {
  // An account that simply did not sync would otherwise report a spike.
  const m = assessSpendMove(200_000, 120_000, 50_000, 0);
  assert.notEqual(m?.verdict, "bought-well");
  assert.ok(m === null || m.incrementalRoas === null || Number.isFinite(m.incrementalRoas));
});

// -------------------------------------------------------------- lead and lag

test(`[${ZONE}] searching four lags demands a higher bar than one`, () => {
  // Picking the best of four is four chances. Without this correction, five of
  // 108 zone-lag pairs clear the usual bar on noise alone.
  const one = thresholdFor(1);
  const four = thresholdFor(4);
  assert.ok(four > one, "the bar must rise with the number of lags searched");
  assert.ok(Math.abs(one - 1.96) < 0.02, `a single test should sit at 1.96, got ${one}`);
  assert.ok(four > 2.4 && four < 2.7, `best-of-four should land near 2.5, got ${four}`);
});

test(`[${ZONE}] pure noise produces no lead at any lag`, () => {
  // The expected outcome for most zones, and the one that matters most: a
  // feature that invents effects is worse than no feature.
  const orders = [];
  const air = [];
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 400; i++) {
    const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    orders.push({ date, zone: "Noise", orders: Math.round(rand() * 20) });
    air.push({ date, zone: "Noise", pm25: 40 + rand() * 120 });
  }
  assert.equal(leadLagByZone(orders, air).size, 0, "no zone should clear the bar on random data");
});

test(`[${ZONE}] a planted two-day lead is found at two days`, () => {
  const orders = [];
  const air = [];
  let seed = 11;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pm: number[] = [];
  for (let i = 0; i < 500; i++) pm.push(rand() < 0.4 ? 110 + rand() * 80 : 25 + rand() * 25);

  for (let i = 0; i < 500; i++) {
    const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    air.push({ date, zone: "Planted", pm25: pm[i] });
    // Orders respond to the air two days earlier, and to nothing else.
    const driver = i >= 2 && pm[i - 2] >= 100;
    orders.push({ date, zone: "Planted", orders: (driver ? 30 : 10) + Math.round(rand() * 4) });
  }

  const found = leadLagByZone(orders, air).get("Planted");
  assert.ok(found, "a strong planted effect must be found");
  assert.equal(found!.lag, 2, `expected the two-day lag, got ${found!.lag}`);
  assert.ok(found!.gapPoints > 0, "and in the direction planted");
});

test(`[${ZONE}] a zone without the volume to measure is not tested`, () => {
  const orders = [];
  const air = [];
  for (let i = 0; i < 400; i++) {
    const date = new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10);
    orders.push({ date, zone: "Tiny", orders: i % 50 === 0 ? 1 : 0 });
    air.push({ date, zone: "Tiny", pm25: i % 2 ? 150 : 30 });
  }
  assert.equal(leadLagByZone(orders, air).size, 0, "a zone with a handful of orders cannot be measured");
});
