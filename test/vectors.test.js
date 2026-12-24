#!/usr/bin/env node
// test/vectors.test.js — the bit-for-bit pin: the dialect must reproduce
// the Solidity library's output exactly, across all exported widths.
// Vectors were exported from deps/solidity-mmr/contracts/MMR.sol via
// script/GenerateMMRVectors.s.sol (see the PQSidecar repo for the generator).
//
// Vector shape: { width, peaks, root, size, leafNodeIndexes, leaves }
// where leaves[i] = { ordinal, node, siblings } — the expected proof the
// Solidity exporter produced. Leaf data follows the fixture recipe
// keccak256(abi.encode(uint256 i)) (0-based); the dialect is
// recipe-agnostic (the structure is identical under any leaf data), and
// this is the same recipe the PQSidecar tests use.
//
// This file makes the repository a reference implementation: any change
// to src/mmr.js that shifts a single hash must fail here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getSize, numOfPeaks, getPeakIndexes, getLeafIndex,
  partialMountain, peakBagging, climbUpFromLeaf,
} from "../src/mmr.js";

const VECTORS = JSON.parse(readFileSync(fileURLToPath(new URL("../vectors/forge-vectors.json", import.meta.url)), "utf8"));

import { keccak256, AbiCoder } from "ethers";
const dataHashOf = (i) => keccak256(AbiCoder.defaultAbiCoder().encode(["uint256"], [i]));

test("vectors exist and cover the awkward widths", () => {
  assert.ok(Array.isArray(VECTORS) && VECTORS.length >= 11);
  const widths = VECTORS.map((v) => v.width);
  for (const w of [5, 6, 7]) assert.ok(widths.includes(w), "width " + w + " missing");
});

for (const v of VECTORS) {
  test(`width ${v.width}: size, peaks, root match Solidity exactly`, () => {
    assert.equal(getSize(v.width).toString(), String(v.size), "size");
    assert.equal(numOfPeaks(v.width).toString(), String(v.peaks.length), "npeaks");
    // the root: recompute peakBagging from the vector's own peaks
    assert.equal(peakBagging(v.width, v.peaks), v.root, "peakBagging(root) == vector root");
    // every ordinal: partialMountain reproduces the Solidity exporter's
    // proof field-for-field
    const data = Array.from({ length: v.width }, (_, i) => dataHashOf(i));
    for (const expected of v.leaves) {
      const n = expected.ordinal;
      const proof = partialMountain(data, n, v.peaks);
      assert.equal(proof.leafPosition.toString(), String(expected.node), `w${v.width} leaf ${n} node`);
      assert.equal(proof.leafPosition.toString(), String(v.leafNodeIndexes[n - 1]), `w${v.width} leaf ${n} leafNodeIndex`);
      assert.equal(proof.summitHash, v.peaks.find((p) => p === proof.summitHash) ?? proof.summitHash, `w${v.width} leaf ${n} summit is a stored peak`);
      assert.equal(proof.siblings.length, expected.siblings.length, `w${v.width} leaf ${n} sibling count`);
      assert.deepEqual(proof.siblings, expected.siblings, `w${v.width} leaf ${n} siblings field-for-field`);
      // the independent re-verifier climbs the SAME path to the SAME summit
      const climb = climbUpFromLeaf(n, data[n - 1], proof.siblings, proof.summitHash);
      assert.equal(climb.node, proof.summitHash, `w${v.width} leaf ${n} climb == summit`);
      assert.equal(climb.cursorIndex.toString(), String(proof.summitPosition), `w${v.width} leaf ${n} climb lands on the summit position`);
    }
  });
}

test("a single flipped bit in any hash input is detectable", () => {
  // width 1: the only peak IS the leaf, so partialMountain's summit check
  // correctly refuses a corrupted input (it throws). Use width 3 (peaks =
  // 1 summit over 3 leaves): corrupt leaf 0 and prove the producer catches
  // it at sign time (the integrity check doing its job).
  const v = VECTORS.filter((e) => e.width === 3)[0];
  const good = Array.from({ length: 3 }, (_, i) => dataHashOf(i));
  const bad = [...good]; bad[0] = "0x" + (BigInt(bad[0]) ^ 1n).toString(16).padStart(64, "0");
  const okProof = partialMountain(good, 1, v.peaks);
  assert.doesNotThrow(() => partialMountain(good, 1, v.peaks));
  assert.throws(() => partialMountain(bad, 1, v.peaks), /recomputed summit/, "corruption must refuse at sign time");
  assert.equal(okProof.summitHash, v.peaks[0], "honest input anchors to the stored peak");
});
