/**
 * News classification.
 *
 * Two rules carry real risk. A mention of the brand must always surface — it is
 * the one story nobody should have to go looking for. And "Airth" is also a
 * village in Scotland and a surname, so an unbounded match would fill the feed
 * with council notices and bury everything else under relevance 100.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "../lib/connectors/news.ts";

const ZONE = process.env.TZ ?? "(unset)";

test(`[${ZONE}] a story about the brand is always reported`, () => {
  for (const title of [
    "Indian Company Airth Makes World's Cheapest Air Purifier for Rs 2100",
    "AiRTH's vSure antimicrobial air purifier passes CSIR-IMTECH testing",
    "Customers complain about AIRTH air purification filters",
  ]) {
    const result = classify(title);
    assert.equal(result.topic, "brand", title);
    assert.equal(result.relevance, 100);
  }
});

test(`[${ZONE}] the Scottish village is not the brand`, () => {
  // Without a category term nearby, this is a place name, not coverage.
  for (const title of [
    "Airth Castle hotel announces refurbishment",
    "Falkirk council approves Airth housing development",
  ]) {
    assert.notEqual(classify(title).topic, "brand", title);
  }
});

test(`[${ZONE}] a named rival in the category is competitor news`, () => {
  for (const title of [
    "Coway Launches 'Noble Air Purifier Plus'",
    "Dyson HushJet air purifier review: practical design",
    "Xiaomi launches Mijia Smart Air Purifier 6 in India",
  ]) {
    assert.equal(classify(title).topic, "competitor", title);
  }
});

test(`[${ZONE}] a rival outside the category is not competitor news`, () => {
  // A brand name alone is not category intelligence: Xiaomi sells phones.
  const result = classify("Xiaomi launches new 5G smartphone in India");
  assert.notEqual(result.topic, "competitor");
});

test(`[${ZONE}] air quality, health and policy still classify`, () => {
  assert.equal(classify("Delhi among top 10 most polluted cities in the world").topic, "air-quality");
  assert.equal(classify("Influenza cases surge among Chennai schoolchildren").topic, "health");
  // GRAP is a restriction, not a reading — it changes what people do, which is
  // why it is filed apart from the air quality that triggered it.
  assert.equal(classify("GRAP Stage III imposed across Delhi-NCR").topic, "policy");
});

test(`[${ZONE}] unrelated business news is dropped`, () => {
  for (const title of [
    "Swiggy's Food on Train network expands to 201 railway stations",
    "Nestle CEO outlines new road map for India market",
  ]) {
    const result = classify(title);
    assert.equal(result.topic, "other");
    assert.equal(result.relevance, 0);
  }
});

test(`[${ZONE}] a government directive is policy, not generic air-quality news`, () => {
  // The section the user reads as "Government" is the policy topic, and the
  // bodies that issue directives are what makes a story belong there. Before
  // these signals existed a CAQM order mentioning pollution scored as
  // air-quality and vanished into the largest section on the screen.
  for (const title of [
    "CAQM orders Stage III curbs across Delhi-NCR",
    "CPCB issues directive to 42 industrial units over emissions",
    "National Green Tribunal seeks response on Yamuna pollution",
    "Haryana State Pollution Control Board issues closure notice to brick kilns",
  ]) {
    assert.equal(classify(title).topic, "policy", title);
  }
});

test(`[${ZONE}] a clean-air scheme is policy`, () => {
  assert.equal(classify("Centre expands National Clean Air Programme to 50 more cities").topic, "policy");
  assert.equal(classify("GST relief announced on air purifiers and clean air equipment").topic, "policy");
});

test(`[${ZONE}] directive wording alone does not make unrelated news policy`, () => {
  // "ban", "notice" and "directive" are ordinary Indian headline words. On
  // their own they must not pull cricket or banking into the Government tab.
  const result = classify("RBI issues directive to banks on digital lending norms");
  assert.notEqual(result.topic, "policy", "a banking directive is not air policy");
});

test(`[${ZONE}] a court order about pollution still reads as policy, not health`, () => {
  // Overlapping vocabulary: this one mentions lungs and a court. The stronger
  // signal should win rather than the first one matched.
  assert.equal(
    classify("Supreme Court pulls up states over pollution harming children's lungs").topic,
    "policy",
  );
});
