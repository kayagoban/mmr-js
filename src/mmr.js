// @serial-mmr/dialect — Merkle Mountain Range in the wanseob/solidity-mmr dialect.
// Extracted from PQSidecar plugin/src/succession_library.js Section VI
// (commit a59dcce, branch serial_sign_personal), and pinned bit-for-bit
// against deps/solidity-mmr/contracts/MMR.sol by the forge vectors
// (11 widths). Provenance and dialect notes: see README.md.

// Three properties of this construction that are easy to get wrong:
//   1. numOfPeaks returns BIGINT. A Number in its place makes getSize throw
//      on the BigInt/Number mix.
//   2. The fold walker's cursor is a logical counter, not a node position.
//      For width 1 it "walks" to 2 while the true peak position is 1.
//      Positions always come from getPeakIndexes(width).
//   3. Leaf data entering these folds is already the data hash:
//      keccak256(abi.encode(...)) — the wrap that Tree.append would do
//      happens upstream. hashLeaf adds the one remaining round. Do not
//      wrap again: appending a 32-byte hash double-wraps (keccak256(H) != H)
//      and shifts every vector by one keccak round.
//
// Shape of the dialect (what the position numbers mean):
//   position 1 = leaf 1, 2 = leaf 2, 3 = parent of 1+2, 4 = leaf 3, ...
//   Leaves are appended left to right; parents interleave; completed
//   "mountains" are perfect binary trees whose roots are the peaks.
//   peakBagging folds the peaks (and the node count) into the root.
//
// Function map (four groups, in the order a reader needs them):
//   Structure   — mountainHeight, heightAt, getChildren, isLeaf, getSize,
//                 getLeafIndex, numOfPeaks, getPeakIndexes
//   Hashing     — hashLeaf, hashBranch, peakBagging
//   Sign time   — partialMountain (the producer: schedule + peaks ->
//                 sibling path), climbUpFromLeaf (the independent
//                 re-verifier: leaf + siblings -> peak)
//   Bulk build  — buildChunk, mergeState, decompose, pyramidFold
//                 (parallel construction; the two requirements at the
//                 group's header below are essential)
// Data conventions: positions and widths are BigInt (accept Number,
// return BigInt); sibling arrays are in the contract's order —
// siblings[i] is the sibling at height i+1 going up, matching the
// contract's getMerkleProof; hashes are 0x-prefixed 32-byte strings.
// ============================================================================

// — Structure group —

// Module-private helpers: BigInt coercion and keccak shorthand.

import { keccak256 as _keccak } from "ethers";
import { pack as __pack } from "./pack.js";

// keccak injection point: the dialect needs exactly one hash. K is bound to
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

/// [leftChild, rightChild] node positions of a parent. The left child is
/// the root of the whole left subtree (offset 2^(h-1) back); the right
/// child is the immediately preceding node. This interleaving of parents
/// among leaves is what the 1-based numbering provides.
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
/// `leafNode` value a blob carries. Mirrors MMR.sol:59.
export function getLeafIndex(width) {
  const w = B(width);
  return w % 2n === 1n ? getSize(w) : getSize(w - 1n) + 1n;
}

/// Number of peaks (= popcount of width; each set bit is one mountain).
/// Returns a BIGINT (property 1). Mirrors MMR.sol:379.
export function numOfPeaks(width) {
  let bits = B(width), n = 0;
  while (bits > 0) { if (bits % 2n === 1n) n++; bits >>= 1n; }
  return BigInt(n);
}

/// Node positions of all peaks, leftmost first — the contract's own order
/// (walks i = 255 down to 1; the first set bit is the highest mountain),
/// which is also the order a stored `peaks` array is laid out in and the
/// order a proof's `peaks` array must follow. Mirrors MMR.sol:366.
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

// — Hashing group —

/// Index-mixed leaf hash: keccak256(position ++ data). The position input
/// is what makes this dialect incompatible with generic MMR libraries.
/// Mirrors MMR.sol:320.
export function hashLeaf(index, dataHash) {
  return K(__pack(["uint256", "bytes32"], [B(index), dataHash]));
}

/// Index-mixed branch hash: keccak256(position ++ left ++ right).
/// Mirrors MMR.sol:309.
export function hashBranch(index, left, right) {
  return K(__pack(["uint256", "bytes32", "bytes32"], [B(index), left, right]));
}

/// The contract's root fold: keccak(size ++ keccak(size ++ peaks)). The
/// size-prefixed double hash is the one convention no generic library
/// shares; it also makes the `width` field of a blob self-checking
/// (the width is bound into the root). Mirrors MMR.sol:153.
export function peakBagging(width, peaks) {
  const size = getSize(width);
  return K(__pack(
    ["uint256", "bytes32"],
    [size, K(__pack(["uint256", ...peaks.map(() => "bytes32")], [size, ...peaks]))],
  ));
}

// — Sign-time group —

/// The proof producer. Rebuilds only the mountain containing `ordinal`
/// (a 1-based window ordinal) from `scheduleData` (the leaf data hash per
/// window ordinal; index 0 = window 1), and walks its summit down to the
/// leaf, collecting the sibling path in the contract's order. No full
/// tree is built and the root is not consulted.
///
/// Throws instead of returning a proof that would fail later, when:
///   - `ordinal` is outside the schedule          ("ordinal out of schedule")
///   - `peaks.length` contradicts the schedule    ("stored peaks do not
///                                                  match schedule width")
///   - recomputed summit != the stored peak       ("recomputed summit ...")
/// The third check is the integrity guard: a corrupt schedule record or a
/// stale peaks array surfaces as an error at sign time, never as a silent
/// revert at verify time.
///
/// Returns { leafPosition, summitPosition, summitHash, siblings } —
/// everything a blob needs except the signature.
///
/// The leaf-hash layer runs through a getter whose form is up to the caller:
///   - array scheduleData    -> scheduleData[i]    (the original shape; tests)
///   - function scheduleData -> scheduleData(i)    (lazy: leaf i's hash
///     computed on demand, from the artifact's stem xpub — the schedule
///     memory stays an ~1 KB record and the derivation is one CKDpub step)
/// Memory drops from O(W) to O(1).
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

  // which peak covers `ordinal`, and how many leaves sit to the left of it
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

  // the leaf getter: never materializes the schedule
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

/// The independent re-verifier. Climbs up from leaf `leafOrdinal` using
/// only the `siblings` path — the same arithmetic as the contract's
/// MMR.inclusionProof and as the dapp's verify button. With correct
/// inputs, the climb lands on `expectedPeakHash` at its node position.
/// This exists so a client can self-check a proof before shipping it, and
/// so tests can prove the producer and the verifier are inverses. Siblings
/// must be in the contract's order (see partialMountain).
export function climbUpFromLeaf(leafOrdinal, leafDataHash, siblings, expectedPeakHash) {
  let cursorIndex = getLeafIndex(leafOrdinal);
  let node = hashLeaf(cursorIndex, leafDataHash);
  // climb: at each step the parent's position is determined by the height.
  //
  // The parent of a node is arithmetic. A parent of height h+1 at position p
  // has children [p - 2^h, p - 1] (getChildren), so a node of height h at
  // cursor c is either the left child (p = c + 2^h) or the right child
  // (p = c + 1). Which one is decided by one height test: the left
  // possibility is the one whose height IS h+1. O(1) per level.
  // (The earlier loop walked j = cursorIndex + 1, +2, ... until
  // heightAt(j) > height — for a leaf deep in a 2^20 mountain that is
  // hundreds of thousands of BigInt heightAt calls per level.)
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

// — Bulk-build group —
//
// The parallel construction's mathematics, promoted from test/lemma.test.js
// where it was proven test-first. Four exports:
//   buildChunk  — fold a leaf slice standalone, with the position shift of
//                 the prefix that will precede it (chunk fold = local + shift)
//   mergeState  — graft one chunk's summit onto a running (width, peaks)
//                 state, through the contract's own peak-update algebra.
//                 Takes baseShift: the position lift of the chain's first
//                 leaf (0 at the origin; required nonzero for chains inside
//                 a shifted part — see the base-shift section below)
//   decompose   — width -> its power-of-two parts, largest first
//   pyramidFold — full bulk build: decompose, fold chunks, merge the chain
//
// THE ALIGNMENT REQUIREMENT (lemma.test.js T3b): chunk boundaries must
// coincide with the binary decomposition of the TOTAL width. A chunk
// straddling a mountain boundary builds a different structure than the
// monolithic tree assigns those positions — the composed root will NOT
// equal the sequential root. pyramidFold satisfies this by construction
// (each part is a power of two in the expansion); callers supplying their
// own chunk lists must satisfy it themselves.
//
// THE PROOF CONTINUITY RULE (T5): proofs are produced by partialMountain at
// global positions against the MERGED width's peaks. Chunk-local sibling
// paths are intermediates only. The merge contributes exactly one sibling
// per path — the neighbouring chunk's summit — so proofs remain
// reconstructable from per-worker data (see lemma.test.js T5).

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

/// Graft one chunk onto a running state. `peaks` are ordered most
/// significant bit first, `summitHash` is the chunk's summit (already
/// shifted into global positions), `chunkLeaves` its leaf count. The
/// chunk summit plays one oversized leaf in the contract's peak-update
/// loop — the same algebra SerialRootBuilder.computeRoot runs per append.
export function mergeState(width, peaks, summitHash, chunkLeaves, baseShift = 0n) {
  // ============================================================================
  // THE BASE-SHIFT CORRECTION.
  //
  // What baseShift is: the position lift for the first leaf of the chunk
  // sequence this state has accumulated — getSize(globalLeafOffset) of
  // that first leaf. Every position this function derives internally is
  // getLeafIndex/getSize LOCAL arithmetic (positions in a tree that begins
  // at 1); when that tree actually begins at global position
  // getSize(OFF) + 1, every derived position must be lifted by getSize(OFF)
  // or each hashBranch receives a position from the wrong coordinate frame.
  //
  // Why it stayed hidden: mergeState was first tested exclusively on chains
  // starting at leaf offset 0 (lemma.test.js T4/T4b/T4c, T6a/T6b) — the
  // coordinator's parts list, the decomposition sweeps. Every passing test
  // shared one unstated premise: the chain's root is the origin of position
  // space. baseShift = 0n is the default and reproduces every result of
  // those tests.
  //
  // How it was observed: folding a part of a wider tree — 4,096 leaves at
  // global offset 8,192, in 1,024-leaf sub-mountains — the first
  // sub-chunk's summit matched the true tree, but the merged summit after
  // the second sub-chunk did not, and never recovered: the graft nodes
  // were placed in a frame one sub-tree too low (local
  // getLeafIndex(2048)-ish positions instead of getSize(8192) plus that),
  // so every later level mixed the wrong position into hashBranch. Lifting
  // the cursor by getSize(OFF) reproduced the true summit bit for bit.
  //
  // The statement the tests pin (lemma.test.js T7):
  //
  //   mergeState(w, peaks, summit, k, getSize(off)) ==
  //     the true tree's nodes, whenever (w, peaks) is the true prefix
  //     state at global leaf offset `off` and `summit` was folded with
  //     buildChunk(_, getSize(off + w)).
  //
  // Callers at the origin may omit baseShift. Callers inside a shifted part
  // must pass it — and the proof-continuity property (T5) extends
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
    cursorIndex += 1n; // each level's node is one position higher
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
