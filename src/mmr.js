// @serial-mmr/dialect — Merkle Mountain Range in the wanseob/solidity-mmr dialect
// Extracted from PQSidecar plugin/src/succession_library.js Section VI
// (commit a59dcce, branch serial_sign_personal), bit-for-bit pinned against
// deps/solidity-mmr/contracts/MMR.sol by the forge vectors (11 widths).
// Provenance and dialect warnings: see README.md.

// THE THREE LAWS the net taught us — each one paid for in a live bug:
//   1. numOfPeaks returns BIGINT. A Number counter here explodes getSize
//      (bigint-number mix).
//   2. The fold walker's cursor is a LOGICAL pen, not a node position.
//      For width 1 it "walks" to 2 while the true peak position is 1.
//      Positions always come from getPeakIndexes(width).
//   3. Leaf DATA entering these folds is ALREADY the data hash
//      (keccak256(abi.encode(...)) — the wrap Tree.append would do
//      happens upstream). hashLeaf adds the ONE remaining round. Do not
//      wrap again: appending a 32-byte hash double-wraps (keccak256(H)
//      != H) and shifts every vector by one keccak round.
//
// SHAPE OF THE DIALECT (what the position numbers mean):
//   position 1 = leaf 1, 2 = leaf 2, 3 = parent of 1+2, 4 = leaf 3 …
//   Leaves are appended left-to-right; parents interleave; closed
//   "mountains" are perfect binary trees whose summits are the peaks.
//   peakBagging folds the peaks (plus node count) into serialRoot.
//
// FUNCTION MAP (four tiers, in the order a reader needs them):
//   Structure   — mountainHeight, heightAt, getChildren, isLeaf, getSize,
//                 getLeafIndex, numOfPeaks, getPeakIndexes
//   Hashing     — hashLeaf, hashBranch, peakBagging
//   Sign time   — partialMountain (the producer: schedule + peaks ->
//                 sibling path), climbUpFromLeaf (the independent
//                 re-verifier: leaf + siblings -> peak)
//   Bulk build  — buildChunk, mergeState, decompose, pyramidFold
//                 (parallel construction; the two laws at the tier's
//                 header below are load-bearing)
// Data conventions: positions and widths are BigInt (accept Number,
// return BigInt); sibling arrays are in SOLIDITY ORDER — siblings[i] is
// the sibling at height i+1 going up, matching the contract's
// getMerkleProof; hashes are 0x-prefixed 32-byte strings.
// ============================================================================

// — Structure tier —

// (module-private helpers: BigInt coercion + keccak shorthand — the hoard's
// other sections use longer spellings; the MMR math wants terse ones)

import { keccak256 as _keccak } from "ethers";
import { pack as __pack } from "./pack.js";

// keccak injection point: the dialect needs exactly one hash. Bind K to
// the host's keccak (ethers here; any keccak256(hex)->hex suffices).
const K = (hex) => _keccak(hex);
const B = (x) => typeof x === "bigint" ? x : BigInt(x);


/// Height of the tallest perfect mountain that fits in `size` nodes.
/// Mirrors MMR.sol:328.
export function mountainHeight(size) {
  let height = 1;
  while ((1n << BigInt(height)) <= BigInt(size) + BigInt(height)) height++;
  return height - 1;
}

/// Height of the node at `index`: leaves are 1; a parent is one more than
/// its children. Mirrors MMR.sol:339.
export function heightAt(index) {
  let reducedIndex = B(index), peakIndex = 0n, height = 0;
  while (reducedIndex > peakIndex) {
    reducedIndex -= (1n << BigInt(height)) - 1n;
    height = mountainHeight(reducedIndex);
    peakIndex = (1n << BigInt(height)) - 1n;
  }
  return height - Number(peakIndex - reducedIndex);
}

/// [leftChild, rightChild] node positions of a parent. LEFT is the whole
/// left-subtree offset, RIGHT is the immediately previous node — the
/// dialect's signature trick, which is why the 1-based interleaving works.
/// Mirrors MMR.sol:361.
export function getChildren(index) {
  const i = B(index);
  const h = heightAt(i);
  const left = i - (1n << BigInt(h - 1));
  const right = i - 1n;
  if (left === right) throw new Error("Not a parent");
  return [left, right];
}

/// True when `index` is a leaf position (height 1). Mirrors MMR.sol:355.
export function isLeaf(index) { return heightAt(B(index)) === 1; }

/// Total node count for a tree holding `width` leaves: 2*width minus the
/// peak count (each peak's shared ancestry saves one slot). MMR.sol:67.
export function getSize(width) { return B(width) * 2n - numOfPeaks(width); }

/// Node position of the leaf with 1-based ordinal `width` — this is the
/// `leafNode` value the blob carries. Mirrors MMR.sol:59.
export function getLeafIndex(width) {
  const w = B(width);
  return w % 2n === 1n ? getSize(w) : getSize(w - 1n) + 1n;
}

/// Number of peaks (= popcount of width; each set bit is one mountain).
/// Returns BIGINT (law 1). Mirrors MMR.sol:379.
export function numOfPeaks(width) {
  let bits = B(width), n = 0;
  while (bits > 0) { if (bits % 2n === 1n) n++; bits >>= 1n; }
  return BigInt(n);
}

/// Node positions of all peaks, LEFTMOST first — the contract's own order
/// (walks i = 255→1; first set bit is the highest mountain), which is also
/// the order the artifact's `peaks` array is stored in and the blob's
/// `peaks` array must be laid out in. Mirrors MMR.sol:366.
export function getPeakIndexes(width) {
  const out = [];
  let size = 0n;
  for (let i = 255; i > 0; i--) {
    if ((B(width) & (1n << BigInt(i - 1))) !== 0n) {
      size += (1n << BigInt(i)) - 1n;
      out.push(size);
    }
  }
  return out;
}

// — Hashing tier —

/// Index-mixed LEAF hash: keccak256(position ++ data). The position input
/// is what makes this dialect incompatible with generic MMR libraries.
/// Mirrors MMR.sol:320.
export function hashLeaf(index, dataHash) {
  return K(__pack(["uint256", "bytes32"], [B(index), dataHash]));
}

/// Index-mixed BRANCH hash: keccak256(position ++ left ++ right).
/// Mirrors MMR.sol:309.
export function hashBranch(index, left, right) {
  return K(__pack(["uint256", "bytes32", "bytes32"], [B(index), left, right]));
}

/// The contract's root fold: keccak(size ++ keccak(size ++ peaks)). The
/// size-prefixed double hash is the one convention NO generic library
/// shares; it also makes the blob's `width` self-checking (width-in-root).
/// Mirrors MMR.sol:153.
export function peakBagging(width, peaks) {
  const size = getSize(width);
  return K(__pack(
    ["uint256", "bytes32"],
    [size, K(__pack(["uint256", ...peaks.map(() => "bytes32")], [size, ...peaks]))],
  ));
}

// — Sign-time tier —

/// THE PRODUCER. Rebuild ONLY the mountain containing `ordinal` (1-based
/// window ordinal), straight from `scheduleData` (the leaf data-hash per
/// window ordinal; index 0 = window 1) and walk its summit down to the
/// leaf, collecting the sibling path in Solidity order. No full tree, no
/// serialRoot contact.
///
/// Refuses to emit a doomed blob (throws instead) when:
///   - `ordinal` is outside the schedule          ("ordinal out of schedule")
///   - `peaks.length` contradicts the schedule    ("stored peaks do not
///                                                 match schedule width")
///   - recomputed summit != the stored peak       ("recomputed summit ...")
/// The third guard is the integrity seal: a corrupt schedule record or a
/// stale peaks array surfaces as a loud refusal at SIGN time, never as a
/// silent revert at VERIFY time.
///
/// Returns { leafPosition, summitPosition, summitHash, siblings } —
/// everything the blob assembler needs except the signature.
///
/// THE LAZY CORE (Dec 22, lean-artifact era): the leaf-hash tier runs
/// through a GETTER whose exact identity is up to the caller:
///   - Array scheduleData → scheduleData[i]      (the old shape; tests)
///   - Function scheduleData → scheduleData(i)   (LAZY: leaf i's leaf-hash
///     computed at need, from the artifact's stem xpub — the schedule
///     memory stays an ~1 KB record and the derivation is one CKDpub step)
/// Memory drops from O(W) to O(1). The 64-second mountain at year width
/// is deferred to the per-window bundle cache (proofBundleFor), not paid
/// per sign.
export function partialMountain(scheduleData, ordinal, peaks) {
  const isFn = typeof scheduleData === "function";
  const width = isFn ? null : scheduleData.length;
  if (typeof scheduleData === "object" && !Array.isArray(scheduleData))
    throw new Error("partialMountain: scheduleData must be an array or a leafAt(i) function carrying .width");
  if (isFn && scheduleData.width === undefined)
    throw new Error("partialMountain: a lazy leafAt must carry { width }");

  const effWidth = isFn ? Number(scheduleData.width) : width;
  if (ordinal < 1 || ordinal > effWidth) throw new Error("ordinal out of schedule");
  const peakIndexes = getPeakIndexes(effWidth);
  if (peaks && peaks.length !== peakIndexes.length)
    throw new Error("stored peaks do not match schedule width");

  // which peak covers `ordinal`, and how many leaves sit left of it
  let summitIdx = -1, leavesBefore = 0;
  for (let i = 0; i < peakIndexes.length; i++) {
    const h = heightAt(peakIndexes[i]);
    const spanLeaves = 1 << (h - 1);
    if (leavesBefore + spanLeaves >= ordinal) { summitIdx = i; break; }
    leavesBefore += spanLeaves;
  }
  if (summitIdx < 0) throw new Error("no peak covers ordinal");
  const P = peakIndexes[summitIdx];
  const h = heightAt(P);
  const lo = P - (1n << BigInt(h)) + 1n; // first position in the mountain

  // positions of the mountain's leaves, in ordinal order
  const leafPositions = [];
  for (let j = lo; j <= P; j++) if (heightAt(j) === 1) leafPositions.push(j);
  const targetPos = leafPositions[ordinal - 1 - leavesBefore];

  // THE LEAF GETTER (lazy core): never materializes the schedule
  const leafDataAt = isFn ? scheduleData : (i) => scheduleData[i];

  // fold bottom-up: compute every node of the mountain
  const node = new Map(); // position -> hash
  for (let i = 0; i < leafPositions.length; i++) {
    const data = leafDataAt(leavesBefore + i);
    node.set(leafPositions[i], hashLeaf(leafPositions[i], data));
  }
  const siblings = []; // siblings[i] = sibling hash at height i+1 going up
  for (let j = lo; j <= P; j++) {
    if (heightAt(j) === 1 || isLeaf(j)) continue;
    const [l, r] = getChildren(j);
    if (!node.has(l) || !node.has(r)) continue; // not ready yet
    node.set(j, hashBranch(j, node.get(l), node.get(r)));
  }
  // walk down from the summit collecting the path siblings
  {
    let cursor = P, height = h;
    while (cursor !== targetPos) {
      height--;
      const [l, r] = getChildren(cursor);
      if (targetPos <= l) { siblings[height - 1] = node.get(r); cursor = l; }
      else { siblings[height - 1] = node.get(l); cursor = r; }
    }
  }
  const summitHash = node.get(P);
  if (peaks) {
    const stored = peaks[summitIdx].toString().toLowerCase();
    if (summitHash.toLowerCase() !== stored)
      throw new Error(`recomputed summit ${summitHash} != stored peak ${stored}`);
  }
  return { leafPosition: targetPos, summitPosition: P, summitHash, siblings };
}

/// THE RE-VERIFIER. Climb back UP from leaf `leafOrdinal` using ONLY the
/// `siblings` path — the JS twin of MMR.inclusionProof's "summit hash
/// climbing up again", and the same arithmetic the dapp's verify button
/// relies on the contract to run. With honest inputs, the climb lands on
/// `expectedPeakHash` at its node position. This exists so the plugin can
/// self-check a blob before shipping it, and so tests can prove producer
/// and verifier are inverses. Siblings must be in Solidity order (see
/// partialMountain).
export function climbUpFromLeaf(leafOrdinal, leafDataHash, siblings, expectedPeakHash) {
  let cursorIndex = getLeafIndex(leafOrdinal);
  let node = hashLeaf(cursorIndex, leafDataHash);
  // climb: at each step the parent's position is determined by the height.
  //
  // THE PARENT LAW (Dec 25, the seal's linear scan removed): the old loop
  // walked j = cursorIndex + 1, +1, … until heightAt(j) > height — for a
  // leaf deep in a 2^20 mountain that is hundreds of thousands of BigInt
  // heightAt calls per level (ordinal 465: 21.5 s in the page; a luckier
  // ordinal: 2 ms). But the parent is arithmetic: a parent of height h+1
  // at position p has children [p − 2^h, p − 1] (getChildren), so a node at
  // cursor c (height h) is either its LEFT child (p = c + 2^h) or its
  // RIGHT child (p = c + 1). Which one is decided by one height test: the
  // left possibility is the one whose height IS h+1. O(1) per level.
  let height = 1; // we start at the leaf
  for (let i = 0; i < siblings.length; i++) {
    const maybeLeft = cursorIndex + (1n << BigInt(height));
    const j = heightAt(maybeLeft) === height + 1 ? maybeLeft : cursorIndex + 1n;
    const [left, right] = getChildren(j);
    if (left === cursorIndex) node = hashBranch(j, node, siblings[i]);
    else node = hashBranch(j, siblings[i], node);
    cursorIndex = j;
    height++;
  }
  return { node, cursorIndex };
}

// — Bulk-build tier (the fold pyramid, Dec 22 sitting) —
//
// The parallel mine's mathematics, promoted from test/lemma.test.js where
// it was proven test-first. Four exports:
//   buildChunk  — fold a leaf slice standalone, with the position shift of
//                 the prefix that will precede it (chunk fold = local + shift)
//   mergeState  — graft one chunk's summit onto a running (width, peaks)
//                 state, through the contract's own peakUpdate algebra.
//                 Takes baseShift: the position lift of the chain's first
//                 leaf (0 at the world's origin — the Dec 22 nets' hidden
//                 premise; REQUIRED nonzero for chains inside a shifted
//                 part — the Dec 23 base-shift discovery, below)
//   decompose   — width -> its power-of-two parts, largest first
//   pyramidFold — full bulk build: decompose, fold chunks, merge the chain
//
// THE ALIGNMENT LAW (lemma.test.js T3b): chunk boundaries must coincide
// with the binary decomposition of the TOTAL width. A chunk straddling a
// mountain boundary builds a different structure than the monolithic tree
// assigns those positions — the composed root will NOT equal the oracle's.
// pyramidFold honors this by construction (each part IS a power of two in
// the expansion); callers hand-rolling chunk lists get what they deserve.
//
// THE SIGN-TIME LAW (T5's red): proofs are produced by partialMountain at
// GLOBAL positions against the MERGED width's peaks. Chunk-local sibling
// paths are intermediates only. The merge contributes exactly one sibling
// per path — the neighbor chunk's summit — so proofs remain worker-local
// reconstructable (see lemma.test.js T5).

/// Fold a slice of leaf data standalone. `shift` = getSize(prefixWidth):
/// every position ARGUMENT is shifted into global space; KEYS stay local.
/// Returns { hashes (local pos -> hash), width, peaks, root }.
export function buildChunk(leafData, shift = 0n) {
  const hashes = new Map();
  let width = 0;
  const peakByBit = new Map();
  for (const dh of leafData) {
    width += 1;
    const newWidth = width;
    let cursorIndex = getLeafIndex(newWidth);
    let cursorNode = hashLeaf(cursorIndex + shift, dh);
    hashes.set(cursorIndex, cursorNode);
    let carried = false;
    for (let height = 1; height <= 255 && !carried; height++) {
      const bitIndex = 255 - height;
      const peakRef = 1n << BigInt(height - 1);
      const prevPeakExist = (BigInt(width - 1) & peakRef) !== 0n;
      const nextPeakExist = (BigInt(newWidth) & peakRef) !== 0n;
      cursorIndex += 1n;
      if (prevPeakExist) {
        cursorNode = hashBranch(cursorIndex + shift, peakByBit.get(bitIndex), cursorNode);
        hashes.set(cursorIndex, cursorNode);
      }
      if (nextPeakExist) { peakByBit.set(bitIndex, cursorNode); carried = true; }
      else peakByBit.delete(bitIndex);
    }
    if (!carried) throw new Error("unfolded leaf");
  }
  const peaks = [];
  for (let height = 255; height >= 1; height--) {
    const bitIndex = 255 - height;
    if (peakByBit.has(bitIndex)) peaks.push(peakByBit.get(bitIndex));
  }
  return { hashes, width: BigInt(width), peaks, root: peakBagging(width, peaks) };
}

/// Graft one chunk onto a running state. `peaks` MSB-first, `summitHash`
/// the chunk's summit (global-shifted), `chunkLeaves` its leaf count.
/// The chunk summit plays ONE oversized leaf in the contract's peakUpdate
/// loop — the same algebra SerialRootBuilder.computeRoot runs per append.
export function mergeState(width, peaks, summitHash, chunkLeaves, baseShift = 0n) {
  // ============================================================================
  // THE BASE-SHIFT DISCOVERY (Dec 23 sitting — the day the merge algebra met
  // a chain not rooted at the world's origin).
  //
  // WHAT baseShift IS: the position lift for this merge chain's "virtual
  // leaf 1" — getSize(globalLeafOffset) of the FIRST leaf of the chunk
  // sequence this state has accumulated. Every position this function
  // derives internally is getLeafIndex/getSize LOCAL arithmetic (positions
  // in a tree that begins at 1); when that tree actually begins at global
  // position getSize(OFF)+1, every derived position must be lifted by
  // getSize(OFF) or each hashBranch receives a position mix from the wrong
  // coordinate frame.
  //
  // WHY IT WAS INVISIBLE: mergeState was born (Dec 22) and proven
  // (lemma.test.js T4/T4b/T4c, T6a/T6b) exclusively on chains starting at
  // leaf offset 0 — the coordinator's parts list, the decomposition
  // sweeps. Every passing net shared one hidden premise: chain root ==
  // global root of position space. baseShift = 0n is the default and
  // reproduces every pinned byte of those nets — NOTHING moves.
  //
  // HOW IT WAS FOUND (the foldRange net, Dec 23): the memory law's
  // sub-chunk folding sent a worker into the 12,600-width shape, part 2
  // (4,096 leaves at global offset 8,192), folded in 1,024-leaf
  // sub-mountains. Sub-chunk 1's summit matched the true tree. The merged
  // summit after sub-chunk 2 did not — and never recovered: 3 of 4
  // sub-merges computed graft-node positions one sub-tree too low (at
  // 8,192's frame, getLeafIndex(2048)=4095-ish instead of
  // getSize(8192)+4095=16383-ish), so every subsequent level mixed the
  // WRONG position into hashBranch. A four-arrangement probe (shift
  // placements × merge modes) eliminated the innocent explanations; the
  // decisive one-line variant — lift the cursor by getSize(OFF) —
  // reproduced the true mountain summit bit-for-bit.
  //
  // THE LAW THIS WRITES DOWN: T4's equality holds for chains rooted at
  // position-space origin; the general law is:
  //
  //   mergeState(w, peaks, summit, k, getSize(off)) ==
  //     the true tree's nodes, whenever (w, peaks) is the true prefix
  //     state at global leaf offset `off` and `summit` was folded with
  //     buildChunk(_, getSize(off + w)).
  //
  // Callers at the origin may omit baseShift. Callers inside a shifted
  // part MUST pass it — and the proof-continuity property (T5) extends
  // unchanged: the summit remains the single cross-boundary sibling.
  // ============================================================================
  const peakMap = new Array(255).fill(null);
  let count = peaks.length;
  for (let height = 1; height <= 255; height++) {
    const bitIndex = 255 - height;
    const peakRef = 1n << BigInt(height - 1);
    if ((BigInt(width) & peakRef) !== 0n) peakMap[bitIndex] = peaks[--count];
    else peakMap[bitIndex] = null;
  }
  if (count !== 0) throw new Error("invalid number of peaks");
  let w = BigInt(width);
  const newWidth = w + BigInt(chunkLeaves);
  let cursorIndex = getLeafIndex(newWidth) + baseShift;
  let cursorNode = summitHash;
  let obtained = false;
  for (let height = 1; height <= 255 && !obtained; height++) {
    const bitIndex = 255 - height;
    const peakRef = 1n << BigInt(height - 1);
    const prevPeakExist = (w & peakRef) !== 0n;
    const nextPeakExist = (newWidth & peakRef) !== 0n;
    cursorIndex += 1n; // each level's node is one higher (the increment the probe missed)
    if (prevPeakExist) cursorNode = hashBranch(cursorIndex, peakMap[bitIndex], cursorNode);
    if (nextPeakExist) { if (!prevPeakExist) peakMap[bitIndex] = cursorNode; obtained = true; }
    else peakMap[bitIndex] = null;
  }
  w = newWidth;
  const newPeaks = [];
  for (let i = 0; i < 255; i++) if (peakMap[i] !== null) newPeaks.push(peakMap[i]);
  if (newPeaks.length !== Number(numOfPeaks(w))) throw new Error("fold emitted wrong peak count");
  return { newRoot: peakBagging(w, newPeaks), newWidth: w, newPeaks };
}

/// Width -> its power-of-two parts, largest first (the binary expansion).
export function decompose(width) {
  const parts = [];
  let bit = 1;
  let n = Number(width);
  while (n > 0) { if (n & bit) { parts.unshift(bit); n -= bit; } bit <<= 1; }
  return parts;
}

/// The full bulk build in one call. Bit-for-bit equal to the incremental
/// append fold over the same leaf order — pinned by lemma.test.js T4/T6.
export function pyramidFold(leafData) {
  const parts = decompose(leafData.length);
  let w = 0, peaks = [], off = 0;
  for (const part of parts) {
    const c = getSize(w);
    const chunk = buildChunk(leafData.slice(off, off + part), c);
    off += part;
    if (w === 0) { w = part; peaks = chunk.peaks; }
    else {
      const m = mergeState(w, peaks, chunk.peaks[0], part);
      w = Number(m.newWidth); peaks = m.newPeaks;
    }
  }
  return { width: w, peaks, root: peakBagging(w, peaks) };
}
