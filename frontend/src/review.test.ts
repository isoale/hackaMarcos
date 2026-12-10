// Run with `npm test` (node --test; Node 22.6+ strips the types).
import assert from "node:assert/strict";
import { test } from "node:test";

import { createReviewGate } from "./review.ts";

test("no modal mounted: the operation is cancelled, never approved", async () => {
  const gate = createReviewGate<{ title: string }>();
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal(await gate.review({ title: "x" }), false);
  } finally {
    console.error = err;
  }
});

test("the modal's answer is what the caller gets", async () => {
  const gate = createReviewGate<{ title: string }>();
  gate.register((req) => req.resolve(req.title === "ok"));
  assert.equal(await gate.review({ title: "ok" }), true);
  assert.equal(await gate.review({ title: "no" }), false);
});

test("after unmounting, reviews are refused again", async () => {
  const gate = createReviewGate<{ title: string }>();
  const off = gate.register((req) => req.resolve(true));
  off();
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal(await gate.review({ title: "x" }), false);
  } finally {
    console.error = err;
  }
});
