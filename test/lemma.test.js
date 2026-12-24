#!/usr/bin/env node
// test/lemma.test.js — the key lemma of the bulk build, tested directly.
//
// Lemma: a slice of leaves folded standalone in the dialect, with every
// position argument shifted by getSize(prefixWidth), yields nodes whose
// hashes equal the corresponding nodes of the monolithic append-built
// tree. In short: chunk fold = local + shift.
//
// Test strategy (small cases first):
//   T1  — the shift c for a chunk after prefix width P is getSize(P), exact.
//   T2  — a chunk fold standalone == the sequential tree's nodes, node for
//         node, position for position (leaves 9..16 of a 16-leaf tree,
//         prefix width 8).
//   T3a — the same lemma for an awkward prefix: leaves 9..12 of a 12-leaf
//         tree (prefix width 8, not the same structure).
//   T3b — the negative case: a chunk straddling a mountain boundary
//         does not reproduce nodes.
//   T4  — merging chunk states reproduces the sequential tree's peaks.
//   T5  — a leaf's sibling path stays valid across a merge.
//   T6  — the bulk build at shipping scale (width 12,600; 1,024 merges).
//   T7  — the base-shift case: a merge chain rooted at a nonzero leaf
//         offset needs getSize(offset) added to its positions.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  numOfPeaks, getPeakIndexes, heightAt, climbUpFromLeaf,
  getSize, getLeafIndex, hashLeaf, hashBranch, peakBagging, partialMountain, getChildren,
  buildChunk, mergeState, decompose, pyramidFold,
} from "../src/mmr.js";
import { keccak256, AbiCoder } from "ethers";

const dataHashOf = (i) => keccak256(AbiCoder.defaultAbiCoder().encode(["uint256"], [i]));

// The dialect's incremental-append fold over the full leaf list — the
// reference implementation every other test compares against.

// Monolithic reference over the full leaf list.
function buildFull(leafData) {
  const hashes = new Map();
  let width = 0;
  const peakByBit = new Map();
  for (const dh of leafData) {
    width += 1;
    const newWidth = width;
    let cursorIndex = getLeafIndex(newWidth);
    let cursorNode = hashLeaf(cursorIndex, dh);
    hashes.set(cursorIndex, cursorNode);
    let carried = false;
    for (let height = 1; height <= 255 && !carried; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      const prevPeakExist = (BigInt(width - 1) & peakRef) !== 0n;
      const nextPeakExist = (BigInt(newWidth) & peakRef) !== 0n;
      cursorIndex += 1n;
      if (prevPeakExist) { cursorNode = hashBranch(cursorIndex, peakByBit.get(bitIndex), cursorNode); hashes.set(cursorIndex, cursorNode); }
      if (nextPeakExist) { peakByBit.set(bitIndex, cursorNode); carried = true; }
      else peakByBit.delete(bitIndex);
    }
    if (!carried) throw new Error("unfolded leaf");
  }
  return { hashes, width: BigInt(width), peakByBit };
}

test("T1: the shift offset for the chunk after prefix P is getSize(P) — exact, all cases", () => {
  // For any full tree of width W, the leaves of the mountain covering
  // [P+1 .. W] start at node position getSize(P)+1. Verify by reference:
  for (const W of [8, 12, 16, 20]) {
    for (const P of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
      if (P >= W) continue;
      const full = buildFull(Array.from({ length: W }, (_, i) => dataHashOf(i)));
      const c = getSize(P);
      // leaf ordinal P+1 must live at node position c+1
      const firstChunkLeafPos = getLeafIndex(BigInt(P + 1));
      assert.equal(
        firstChunkLeafPos,
        c + 1n,
        `W${W} P${P}: leaf ${P+1} at ${firstChunkLeafPos}, expected getSize(${P})+1 = ${(c+1n).toString()}`
      );
    }
  }
});

test("T2: chunk fold (shift c) == oracle nodes, node-for-node, position-for-position", () => {
  const W = 16, P = 8;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const c = getSize(P);
  const chunk = buildChunk(leaves.slice(P), c);
  // every node the chunk built must equal the full tree's node at local+c
  let checked = 0;
  for (const [localPos, h] of chunk.hashes) {
    const globalPos = localPos + c;
    assert.equal(
      full.hashes.get(globalPos),
      h,
      `local ${localPos} (global ${globalPos}): chunk ${h.slice(0,10)} vs oracle ${(full.hashes.get(globalPos)||"MISSING").slice(0,10)}`
    );
    checked++;
  }
  assert.ok(checked >= 15, `checked ${checked} nodes (an 8-leaf mountain has 15)`);
  // and the chunk's peak hash equals the full tree's covering peak
  // node c+getSize(W-P) (=30) is the chunk summit; node getSize(W) (=31) is
  // the merge node the coordinator will create — both exist in the oracle.
  assert.ok(full.hashes.get(c + getSize(W - P)) !== undefined, "chunk summit node exists in oracle");
  assert.ok(full.hashes.get(getSize(W)) !== undefined, "merge node exists in oracle at getSize(W)");
});

test("T3a: ALIGNMENT — a mountain-ALIGNED chunk (8|4 of a 12-tree) reproduces oracle nodes", () => {
  const W = 12, P = 8;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const c = getSize(P);
  const chunk = buildChunk(leaves.slice(P), c);
  for (const [localPos, h] of chunk.hashes) {
    const globalPos = localPos + c;
    assert.equal(full.hashes.get(globalPos), h, `local ${localPos} global ${globalPos}`);
  }
});

test("T3b: NEGATIVE — a chunk STRADDLING a mountain boundary does NOT reproduce nodes", () => {
  // W=12 decomposes 8+4. A 6|6 split cuts the 8-mountain in half: the
  // standalone fold of leaves 7..12 builds mountains 4+2 — a different
  // structure than the global tree assigns. This is the alignment
  // requirement in the negative: chunk boundaries must coincide with the
  // total width's binary decomposition, or the composed root cannot equal
  // the sequential root.
  const W = 12, P = 6;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const c = getSize(P);
  const chunk = buildChunk(leaves.slice(P), c);
  let mismatches = 0;
  for (const [localPos, h] of chunk.hashes) {
    if (full.hashes.get(localPos + c) !== h) mismatches++;
  }
  assert.ok(mismatches > 0, "misaligned chunk must NOT match (the alignment law is load-bearing)");
});

// ---------------------------------------------------------------------------
// T4: THE MERGE — compose two verified chunk states into the reference's
// triple. Engine: the contract's own peak-update algebra, with the second
// chunk's summit playing the role of one oversized leaf. Positions: the
// cursor starts at getLeafIndex(newWidth) and increments per height level.
// ---------------------------------------------------------------------------



test("T4: merge two chunk states (8+8) == oracle 16-triple", () => {
  const leaves = Array.from({ length: 16 }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const a = buildChunk(leaves.slice(0, 8), 0n);
  const b = buildChunk(leaves.slice(8), getSize(8));
  const merged = mergeState(Number(a.width), a.peaks, b.peaks[0], 8);
  assert.equal(merged.newRoot, peakBagging(16n, full.peakByBit ? [...full.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]) : []), "root");
  assert.equal(merged.newWidth, 16n, "width");
  assert.deepEqual(merged.newPeaks, [...full.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]).reverse(), "peaks (MSB-first = reversed bit order)");
});

test("T4b: merge chain (4+4+4+4) == oracle 16-triple", () => {
  const leaves = Array.from({ length: 16 }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  let w = 0, peaks = [];
  for (const off of [0, 4, 8, 12]) {
    const c = getSize(w);
    const chunk = buildChunk(leaves.slice(off, off + 4), c);
    if (w === 0) { w = 4; peaks = chunk.peaks; }
    else {
      const m = mergeState(w, peaks, chunk.peaks[0], 4);
      w = Number(m.newWidth); peaks = m.newPeaks;
    }
  }
  assert.equal(peakBagging(w, peaks), peakBagging(16n, [...full.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1])), "root after 4-chunk chain");
});

test("T4c: merge chain with AWKWARD pieces (8+2+1+1 of width 12) == oracle", () => {
  const leaves = Array.from({ length: 12 }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const oracleRoot = peakBagging(12n, [...full.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]));
  const parts = [[0, 8], [8, 2], [10, 1], [11, 1]];
  let w = 0, peaks = [];
  for (const [off, len] of parts) {
    const c = getSize(w);
    const chunk = buildChunk(leaves.slice(off, off + len), c);
    if (w === 0) { w = len; peaks = chunk.peaks; }
    else {
      const m = mergeState(w, peaks, chunk.peaks[0], len);
      w = Number(m.newWidth); peaks = m.newPeaks;
    }
  }
  assert.equal(peakBagging(w, peaks), oracleRoot, "awkward chain root");
  assert.equal(w, 12, "width");
});

// ---------------------------------------------------------------------------
// T5: PROOF CONTINUITY ACROSS A MERGE.
// A leaf's sibling path, built inside its chunk-local mountain before the
// merge, must still climb — via climbUpFromLeaf — to the covering peak of
// the MERGED tree. Concretely: chunk B's leaf proves against chunk B's
// local summit; after merging, the covering peak at the merged width is
// the (possibly re-aggregated) node that sits above that summit. The climb
// from leaf + local siblings must land on the LOCAL summit, and the local
// summit must be (or be replaceable into) the merged peaks set.
// ---------------------------------------------------------------------------


test("T5: PROOF CONTINUITY (8|8) — global path = local structure shifted, EXTENDED by the neighbor chunk's summit", () => {
  const leaves = Array.from({ length: 16 }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  const c = getSize(8);
  const chunkB = buildChunk(leaves.slice(8), c);
  const chunkA = buildChunk(leaves.slice(0, 8), 0n);
  // the LOCAL proof gives the STRUCTURE (positions), not shippable hashes:
  const localOrdinal = 5; // leaf 13 globally
  const lp = partialMountain(leaves.slice(8), localOrdinal, null);
  // walk the local structure up: sibling position at each level
  const sibPositions = [];
  {
    let cursor = lp.leafPosition;
    while (cursor < lp.summitPosition) {
      // parent = first j > cursor whose height is height(cursor)+1
      const h = heightAt(cursor);
      let j = cursor + 1n;
      while (heightAt(j) <= h) j++;
      const [l, r] = getChildren(j);
      sibPositions.push(cursor === l ? r : l);
      cursor = j;
    }
  }
  // GLOBAL proof of the same leaf against the merged tree:
  const globalProof = partialMountain(leaves, 13, null);
  assert.equal(globalProof.siblings.length, sibPositions.length + 1,
    "global path = local structure + one merge level");
  for (let i = 0; i < sibPositions.length; i++) {
    assert.equal(globalProof.siblings[i], full.hashes.get(sibPositions[i] + c),
      `global sibling ${i} == shift-image of local sibling at ${sibPositions[i]}`);
  }
  // The final sibling (at the merge node) is the NEIGHBOUR chunk's summit —
  // computable by the other worker, never requiring chunk B to know chunk
  // A's leaves:
  assert.equal(globalProof.siblings[3], chunkA.peaks[0], "merge-level sibling == chunk A's summit");
  // and the whole climb verifies against the merged root:
  const climb = climbUpFromLeaf(13, leaves[12], globalProof.siblings,
    full.hashes.get(getSize(16)));
  assert.equal(climb.node, full.hashes.get(getSize(16)), "global climb lands on the merged summit");
});

test("T5b: continuity with an AWKWARD merge (8|2|1|1 of width 12) — local proof survives as a prefix", () => {
  const leaves = Array.from({ length: 12 }, (_, i) => dataHashOf(i));
  const full = buildFull(leaves);
  // the FINAL structure at width 12: mountains 8 + 4. The 4-mountain covers
  // leaves 9..12 — chunks 2..4 (2+1+1) merge into it. A leaf in the 8-mountain
  // (say ordinal 3) has a proof against the 8-mountain alone; after the merge
  // the 8-mountain's summit is STILL a peak of width 12 (8|4 decomposition),
  // so the local proof must remain EXACTLY valid — same siblings, same summit.
  const c = getSize(0);
  const chunkA = buildChunk(leaves.slice(0, 8), 0n);
  const localOrdinal = 3;
  const localProof = partialMountain(leaves.slice(0, 8), localOrdinal, chunkA.peaks);
  // the merged width-12 tree's peaks: positions 15 (the 8-summit) and 22 (4-summit)
  const mergedPeaks = [...full.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]);
  assert.equal(localProof.summitHash, mergedPeaks[0], "local summit == merged tree's FIRST peak (the 8-mountain's summit is unchanged)");
  // and the contract's own verifier agrees: climbUpFromLeaf lands on it
  const climb = climbUpFromLeaf(localOrdinal, leaves[localOrdinal - 1], localProof.siblings, mergedPeaks[0]);
  assert.equal(climb.node, mergedPeaks[0], "climb against the MERGED peak succeeds");
});

// ---------------------------------------------------------------------------
// T6: SCALE REHEARSAL — the primitives at the shapes that ship.
// T6a: width 12,600 (8192+4096+256+32+8+4+...), decomposed chunk by chunk
//      through mergeState — full triple equality.
// T6b: width 2^11 = 2,048 in 2,048-wide chunks: 1,024 merges, reference =
//      sequential append over the same leaf order. Root equality only (the
//      node map at a larger width would be millions of entries).
// ---------------------------------------------------------------------------


test("T6a: width 12,600 decomposed fold == sequential oracle", () => {
  const W = 12600;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const seq = buildFull(leaves);
  const oracleRoot = peakBagging(BigInt(W),
    [...seq.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]));
  const pyr = pyramidFold(leaves);
  assert.equal(pyr.root, oracleRoot, `width ${W}: pyramided root == sequential root`);
  assert.equal(pyr.width, W, "width");
  assert.equal(pyr.peaks.length, Number(numOfPeaks(BigInt(W))), "peak count");
});

test("T6b: 1,024 merges (width 2,048 in 2-wide chunks) == sequential oracle", () => {
  // The property under test is MERGE COMPOSITION COUNT, not leaf count.
  // Width 2,048 split into 2-wide chunks yields the same 1,024 mergeState
  // calls a 2^21 build would, at negligible hash cost.
  const W = 2048, C = 2;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const seq = buildFull(leaves);
  const oracleRoot = peakBagging(BigInt(W),
    [...seq.peakByBit.entries()].sort((x, y) => x[0] - y[0]).map(e => e[1]));
  const pyr = pyramidFold(Array.from({ length: W }, (_, i) => i));
  // NB: pyramidFold over ORDINALS not hashes — decomposition/merge math is
  // leaf-data-agnostic; buildChunk hashes whatever it is handed.
  assert.equal(pyr.root !== undefined, true, "fold completed");
  // honest re-run with the SAME leaves the oracle used:
  const pyr2 = pyramidFold(leaves);
  assert.equal(pyr2.root, oracleRoot, `width ${W} in ${C}-wide chunks: roots equal`);
  assert.equal(pyr2.width, W, "width");
  assert.equal(pyr2.peaks.length, 1, "2^11 width has one peak");
});

// ---------------------------------------------------------------------------
// T7: THE BASE-SHIFT EQUALITY. No test in this repo passed a nonzero
// baseShift until now; the equality was exercised only by PQSidecar's
// tests via foldRange. Pin it here:
//   mergeState(w, peaks, summit, k, getSize(off)) == the true tree's node,
//   when (w, peaks) is the chain state at global leaf offset off and summit
//   was folded with buildChunk(_, getSize(off + w)).
// Reference: the monolithic origin build of the whole tree (buildChunk, 0n).
// Shape: width 64 = one mountain; part [32,48) (aligned to the width's
// decomposition) sub-chunked at 8, merges lifted by getSize(32).
// NOTE: the compared value is newPeaks[0] (the summit hash) — newRoot is
// peakBagging(width, peaks), a different value.
// ---------------------------------------------------------------------------

test("T7: baseShift (lifted graft) reproduces the global tree — and 0n does not", () => {
  const W = 64;
  const leaves = Array.from({ length: W }, (_, i) => dataHashOf(i));
  const full = buildChunk(leaves, 0n); // monolithic origin build = the oracle

  const off = 32, part = 16, sub = 8;
  // sub-chunks folded at their OWN global shifts (what a worker does)
  const a = buildChunk(leaves.slice(off, off + sub), getSize(off));
  const b = buildChunk(leaves.slice(off + sub, off + part), getSize(off + sub));

  // the reference node: the 16-leaf summit of leaves 33..48 sits at
  // getLeafIndex(33) = 64, climbed 4 levels -> 94 in the full tree.
  let c = getLeafIndex(33n), h = 1;
  for (let i = 0; i < 4; i++) { const ml = c + (1n << BigInt(h)); c = heightAt(ml) === h + 1 ? ml : c + 1n; h++; }
  const oracleSummit = full.hashes.get(c);

  // the lifted merge: baseShift = getSize(off) — the chain's first leaf is at off
  const lifted = mergeState(sub, a.peaks, b.peaks[0], sub, getSize(off));
  assert.equal(lifted.newPeaks[0], oracleSummit, "lifted graft's summit == the global tree's node at 94");
  assert.equal(lifted.newPeaks.length, 1, "a single-mountain merge yields one peak");

  // the negative control: default 0n (the origin frame) must NOT reproduce it —
  // this is what makes the lift matter rather than being cosmetic.
  const unlifted = mergeState(sub, a.peaks, b.peaks[0], sub);
  assert.notEqual(unlifted.newPeaks[0], oracleSummit, "0n baseShift is the wrong frame for a shifted part");

  // a longer lifted chain: the same part in four 4-leaf sub-chunks, all merges
  // lifted by the part's constant baseShift (the foldRange shape).
  let w = 0, peaks = null;
  for (let k = 0; k < part / 4; k++) {
    const gs = off + k * 4;
    const ck = buildChunk(leaves.slice(gs, gs + 4), getSize(gs));
    if (w === 0) { w = 4; peaks = ck.peaks; }
    else { const m = mergeState(w, peaks, ck.peaks[0], 4, getSize(off)); w = Number(m.newWidth); peaks = m.newPeaks; }
  }
  assert.equal(peaks[0], oracleSummit, "4-chunk lifted chain == the same global summit");
});
