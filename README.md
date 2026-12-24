# mmr-js

A JavaScript Merkle Mountain Range in the dialect of
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr), bit-for-bit
compatible with the Solidity library, with partial inclusion proofs built
in. Any application that commits to an append-only list of leaves and
verifies inclusion later can use it.

The library is pinned against the Solidity library by forge-exported test
vectors (`vectors/forge-vectors.json`, 11 widths including the non-powers of
two 5, 6 and 7): roots, sizes, leaf positions and every sibling of every
proof match the contract exactly. `npm test` fails on a single flipped bit.

## Credits and provenance

This library is substantially Wanseob Lim's work. The construction — the
structure of the tree, the hashing rules, the append and bagging algebra —
is a JavaScript port of his
[solidity-mmr](https://github.com/wanseob/solidity-mmr) (MIT, © 2019
Wanseob Lim), and remains his construction in a second language. The MIT
licence governs the port (`LICENSE-MMR`); the full MIT text is included in
this repository.

The provenance of the ported code: it was ported from wanseob/solidity-mmr
(the keccak256 variant, upstream on Solidity ^0.8), pinned against that
library by forge vectors, and established as a standalone repository in
December 2026. The encoder `src/pack.js` reproduces `solidityPacked` for
the uint256/bytes32 field shapes the dialect uses.

What was added here, on top of the port:

- `partialMountain` — the partial inclusion proof (rebuild only the mountain
  containing a given leaf; refuse if the recomputed summit disagrees with a
  stored summit value). Not present upstream.
- `climbUpFromLeaf` — the independent re-verifier (the inverse of
  `partialMountain`). Not present upstream.
- the lazy leaf function core of `partialMountain` (O(1) memory proving for
  wallets that derive leaves from a single extended key).
- the bulk-build functions `buildChunk`, `mergeState`, `decompose`,
  `pyramidFold` (also not upstream; the operation of grafting the summit of
  one subtree onto a running tree state is implied by the dialect but was
  never exposed). Proven by tests against the sequential construction.
- `pack.js`, the test harness, the forge-vector fixture set, and this
  documentation.

Licences: the ported construction is MIT (© 2019 Wanseob Lim, `LICENSE-MMR`);
the additions are dedicated to the public domain (CC0, `LICENSE`).

## Install and test

```bash
npm install   # pulls ethers (^6), the one dependency
npm test      # 25 tests: the forge vectors pin every hash bit-for-bit;
              # lemma.test.js proves the bulk-build functions against the
              # sequential construction (the alignment requirement is tested
              # in both directions)
```

## The dialect — what a generic MMR implementation gets wrong

Read this before porting. Every point below is normative: a different
construction yields proofs that the contract rejects.

1. **Index-mixed node hashing.** The node's position is an input to its own
   hash: `hashLeaf(index, dataHash) = keccak256(index ++ dataHash)`,
   `hashBranch(index, l, r) = keccak256(index ++ l ++ r)`. This is what
   makes proofs verifiable from positions alone — the path is
   self-describing, so no side flags are needed.
2. **The leaf function takes the data hash, not the preimage.** The
   contract's `append(data)` hashes the data once itself; this library's
   layer starts one hash round higher. Feeding a hash where the library
   expects a preimage wraps it a second time and shifts every vector by one
   keccak round.
3. **`peakBagging` is size-prefixed and hashed twice:**
   `keccak256(size ++ keccak256(size ++ peaks))`. No generic library shares
   this. It is also what makes the `width` field of a blob self-checking:
   a forged width derives the wrong `size`, and the root comparison fails.
4. **Node positions are 1-based** in the conceptual array; leaf *n* lives at
   `getLeafIndex(n)`. Window *i* of a schedule (0-based) names ordinal
   *i+1*.
5. **Sibling order is the contract's order:** `siblings[i]` is the sibling
   at height *i+1* going up — the same direction and fill order as the
   contract's `getMerkleProof`.
6. **BigInt everywhere.** Positions and widths are BigInt (accept Number,
   return BigInt). A Number peak counter breaks `getSize` (a BigInt/Number
   mix).
7. **Positions come from `getPeakIndexes`, never from the fold walk.** The
   walker's cursor is a logical pen, not a node position; for width 1 it
   "walks" to 2 while the true peak position is 1.

## API (17 functions)

Each entry gives the function's role, its practical use, a link to the
source, and the test that covers it. Line links point at `src/mmr.js` on
the current branch of the repository.

### Structure

#### `mountainHeight(size)`
- **Role:** the height of the tallest perfect mountain that fits in `size`
  nodes.
- **Practical use:** internal helper behind `heightAt`; useful when
  reasoning about the size of a node's enclosing mountain.
- **Source:** [mmr.js:57](../../blob/master/src/mmr.js#L57) ·
  **Tests:** covered via `heightAt` (see `vectors.test.js`).

#### `heightAt(index)`
- **Role:** the height of the node at position `index` — leaves are 1, a
  parent is one more than its children.
- **Practical use:** the basic structural query; used by every other
  function and by any code that needs to know whether a position is a leaf
  or an internal node.
- **Source:** [mmr.js:65](../../blob/master/src/mmr.js#L65) ·
  **Tests:** `vectors.test.js` ("heightAt and getLeafIndex match the
  contract's structure").

#### `getChildren(index)`
- **Role:** the two child positions `[left, right]` of the parent at
  `index`. `left = index − 2^(h−1)`, `right = index − 1`, where `h` is the
  parent's height.
- **Practical use:** walking a proof path; the sign-time functions use it
  to decide which child is the sibling at each level.
- **Source:** [mmr.js:79](../../blob/master/src/mmr.js#L79) ·
  **Tests:** `vectors.test.js` (through the proof walk).

#### `isLeaf(index)`
- **Role:** true when `index` is a leaf position (height 1).
- **Practical use:** a convenience predicate; rarely needed directly.
- **Source:** [mmr.js:89](../../blob/master/src/mmr.js#L89) ·
  **Tests:** covered through `partialMountain` (see `lemma.test.js`).

#### `getSize(width)`
- **Role:** the total number of node positions in a tree holding `width`
  leaves: `2·width − popcount(width)` (each peak's shared ancestry saves
  one slot).
- **Practical use:** the size of the concept array; the prefix width from
  which a chunk's position shift is computed (`getSize(prefixWidth)`).
- **Source:** [mmr.js:93](../../blob/master/src/mmr.js#L93) ·
  **Tests:** `vectors.test.js` ("width N: size, peaks, root match Solidity
  exactly").

#### `getLeafIndex(width)`
- **Role:** the node position of the leaf with 1-based ordinal `width`.
- **Practical use:** the position a proof starts from; `leafNode` in a
  serial blob is `getLeafIndex(window + 1)`.
- **Source:** [mmr.js:97](../../blob/master/src/mmr.js#L97) ·
  **Tests:** `vectors.test.js` ("heightAt and getLeafIndex match the
  contract's structure").

#### `numOfPeaks(width)`
- **Role:** the number of peaks of a tree of `width` leaves — the
  popcount of `width` (each set bit is one mountain). Returns a BigInt.
- **Practical use:** structural; the peak count is also the expected
  length of a `peaks` array.
- **Source:** [mmr.js:104](../../blob/master/src/mmr.js#L104) ·
  **Tests:** `vectors.test.js` ("width N: size, peaks, root match Solidity
  exactly").

#### `getPeakIndexes(width)`
- **Role:** the node positions of all peaks, leftmost first (the contract's
  own order).
- **Practical use:** the safe way to obtain peak positions (never from the
  fold walk); the positions against which a proof is assembled.
- **Source:** [mmr.js:114](../../blob/master/src/mmr.js#L114) ·
  **Tests:** `vectors.test.js` (through every proof).

### Hashing

#### `hashLeaf(index, dataHash)`
- **Role:** the leaf hash `keccak256(abi.encode(index, dataHash))`.
- **Practical use:** the first step of every proof; the position is mixed
  in so that a leaf hash cannot be moved to another position.
- **Source:** [mmr.js:131](../../blob/master/src/mmr.js#L131) ·
  **Tests:** `vectors.test.js` (all proofs), `lemma.test.js` (oracle
  builds).

#### `hashBranch(index, left, right)`
- **Role:** the internal-node hash `keccak256(abi.encode(index, left,
  right))`.
- **Practical use:** folding a mountain; the position is mixed in so that a
  subtree cannot be moved to another position.
- **Source:** [mmr.js:137](../../blob/master/src/mmr.js#L137) ·
  **Tests:** `vectors.test.js` (all proofs), `lemma.test.js`.

#### `peakBagging(width, peaks)`
- **Role:** the root: `keccak256(abi.encode(size, keccak256(abi.encode(size,
  peaks...))))` where `size = getSize(width)`.
- **Practical use:** computing the tree's single root value from the peak
  list; a stored root can be checked against any reassembled peak list.
- **Source:** [mmr.js:145](../../blob/master/src/mmr.js#L145) ·
  **Tests:** `vectors.test.js` ("peakBagging(root) == vector root"),
  `lemma.test.js` T4–T6 (roots of merged states).

### Sign-time proofs

#### `partialMountain(scheduleData, ordinal, peaks)`
- **Role:** the proof producer. Rebuilds only the mountain containing
  `ordinal` from the leaf data and returns `{ leafPosition,
  summitPosition, summitHash, siblings }`. Throws if the recomputed summit
  differs from the stored peak (named `peaks[summitIdx]`), rather than
  emitting a proof that would fail later.
- **Practical use:** producing an inclusion proof for one leaf; the
  schedule data may be an array of leaf data hashes, or a function
  `leafAt(i)` carrying a `.width` property (lazy; O(1) memory — leaves are
  derived on demand).
- **Source:** [mmr.js:182](../../blob/master/src/mmr.js#L182) ·
  **Tests:** `vectors.test.js` (every leaf of every width, field-for-field
  against the Solidity exporter's proofs);
  `vectors.test.js` ("a single flipped bit in any hash input is
  detectable").

#### `climbUpFromLeaf(leafOrdinal, leafDataHash, siblings, expectedPeakHash)`
- **Role:** the independent re-verifier. Climbs from a leaf up a sibling
  path (Solidity order) and returns the node it lands on and the position
  it lands at. It is the inverse of `partialMountain`.
- **Practical use:** checking a proof before shipping it; the contract's
  `MMR.inclusionProof` performs the same arithmetic on-chain.
- **Source:** [mmr.js:257](../../blob/master/src/mmr.js#L257) ·
  **Tests:** `vectors.test.js` ("every partial proof climbs back to the
  stored peak (the verify walk)").

### Bulk build

#### `buildChunk(leafData, shift = 0n)`
- **Role:** fold a slice of leaf data as a standalone tree, with every
  position argument shifted by `shift`. Returns `{ hashes, width, peaks,
  root }` where `hashes` maps local positions to hashes.
- **Practical use:** the unit of parallel construction: a slice folded with
  `shift = getSize(prefixWidth)` reproduces, node for node, the nodes the
  monolithic tree assigns those positions (the key lemma, `lemma.test.js`
  T2–T3a). With `shift = 0n` it is the ordinary sequential fold of the
  slice.
- **Source:** [mmr.js:315](../../blob/master/src/mmr.js#L315) ·
  **Tests:** `lemma.test.js` T1, T2, T3a, T3b (the negative alignment case:
  a chunk straddling a mountain boundary does not reproduce nodes).

#### `mergeState(width, peaks, summitHash, chunkLeaves, baseShift = 0n)`
- **Role:** graft one chunk's summit onto a running `(width, peaks)` state,
  using the contract's own peak-update algebra (the summit plays the part
  of one oversized leaf). Returns `{ newRoot, newWidth, newPeaks }`.
- **Practical use:** composing chunk states in a merge chain; `baseShift`
  lifts the merge cursor into the global position frame when the chain is
  rooted at a leaf offset greater than zero (`getSize(offset)`); the
  default `0n` is the origin case.
- **Source:** [mmr.js:353](../../blob/master/src/mmr.js#L353) ·
  **Tests:** `lemma.test.js` T4, T4b, T4c (merge chains against the
  sequential oracle), T7 (the base-shift case), T6b (1,024 merges).

#### `decompose(width)`
- **Role:** the power-of-two parts of `width`, largest first (its binary
  expansion).
- **Practical use:** the default part list of a parallel build; parts of
  this list automatically satisfy the alignment requirement.
- **Source:** [mmr.js:431](../../blob/master/src/mmr.js#L431) ·
  **Tests:** `lemma.test.js` T3a, T6a.

#### `pyramidFold(leafData)`
- **Role:** the full bulk build in one call: decompose the width, fold each
  part with the appropriate shift, merge the parts in order. Returns
  `{ width, peaks, root }`.
- **Practical use:** the sequential reference for a parallel build;
  bit-for-bit equal to the incremental append fold over the same leaf
  order (pinned at width 12,600 and at 1,024-merge composition depth).
- **Source:** [mmr.js:441](../../blob/master/src/mmr.js#L441) ·
  **Tests:** `lemma.test.js` T6a ("width 12,600 decomposed fold ==
  sequential oracle"), T6b ("1,024 merges == sequential oracle").

## A worked example: commit, prove, verify

This is the library's practical purpose: sign a single root value, later
prove one leaf against it without touching the rest of the tree.

```js
import { keccak256, AbiCoder, SigningKey, recoverAddress } from "ethers";
import { buildChunk, peakBagging, partialMountain, climbUpFromLeaf } from "./src/mmr.js";

// 1. Four leaves of data, hashed as the dialect expects: the leaf input
//    is a 32-byte hash, here keccak256(abi.encode(value)).
const data = ["alice", "bob", "carol", "dave"].map((s) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(["string"], [s])));

// 2. Build the tree (width 4 is one mountain).
const tree = buildChunk(data);               // shift 0: the whole tree

// 3. A key commits to the tree by signing its root — the bagging of its
//    peaks. Signing the root means "I vouch for this tree".
const key = new SigningKey(keccak256("0x01"));
const root = tree.root;
const signature = key.sign(root).serialized;

// 4. Later, one leaf is proven without the other leaves.
const ordinal = 2;                           // "bob": 1-based
const proof = partialMountain(data, ordinal, tree.peaks);

// 5. Verify the part: climb the proof back to the summit it claims,
//    re-bag the summit into a root, and compare.
const climbed = climbUpFromLeaf(ordinal, data[ordinal - 1], proof.siblings);
const bagged = peakBagging(tree.width, [climbed.node]);

console.log("summit == the claimed peak:", climbed.node === proof.summitHash);
console.log("re-bagged root == signed root:", bagged === root);
console.log("signer (recovered):", recoverAddress(root, signature));
```

The output (Node 22, ethers 6):

```
summit == the claimed peak: true
re-bagged root == signed root: true
signer (recovered): 0x3Eea25034397B249a3eD8614BB4d0533e5b03594
```

What each step does and why:

- **The leaves are hashes before they reach the library** (`hashLeaf` adds
  the last round; see the dialect note 2 above).
- **`buildChunk(data)` with no shift folds the whole leaf list as one tree
  in the origin frame** (its peaks and root match `pyramidFold(data)`).
  `pyramidFold(data)` is the general path — it decomposes any width and
  merges the parts; `buildChunk` returns its width as a BigInt, `pyramidFold`
  as a Number.
- **The root is the value that is signed.** `tree.root` is
  `peakBagging(width, peaks)`; any number of leaves can be proven against
  that single 32-byte value.
- **The proof carries `{ leafPosition, summitPosition, summitHash, siblings }`**
  and is verifiable with `data[ordinal - 1]` and the ordinal alone.
- **`climbUpFromLeaf` returns `{ node, cursorIndex }`** — the node the
  climb lands on and its position. Verification is two checks: the node
  equals the claimed summit, and re-bagging the summit with the same
  width reproduces the signed root.

## A parallel example: folding slices in workers, merging summits

The bulk build splits the leaf list into aligned parts, folds each part
in its own worker (with the position shift of the prefix before it), and
merges the part summits in order. The result is the same root as the
sequential fold.

```js
import { keccak256, AbiCoder } from "ethers";
import { buildChunk, mergeState, getSize, peakBagging, pyramidFold,
         partialMountain, climbUpFromLeaf } from "./src/mmr.js";
import { Worker } from "node:worker_threads";

// 1. 256 leaves, split into 8 equal parts of 32. The part size must be a
//    power of two that divides the width, so every part starts on a
//    boundary of the total width's binary decomposition (here 256 = 8 x 32).
const data = Array.from({ length: 256 }, (_, i) =>
  keccak256(AbiCoder.defaultAbiCoder().encode(["string"], ["leaf-" + i])));
const PART = 32;
const partCount = data.length / PART;

// 2. Each part is folded in its own worker, with the shift of the prefix
//    before it: shift = getSize(leafOffset).
const workerCode = `
  const { parentPort, workerData } = require("node:worker_threads");
  import("file:///.../mmr-js/src/mmr.js").then(({ buildChunk }) => {
    const chunk = buildChunk(workerData.slice, BigInt(workerData.shift));
    parentPort.postMessage(chunk.peaks);
  });
`;
function foldPart(slice, shift) {
  return new Promise((resolve, reject) => {
    const w = new Worker(workerCode, { eval: true,
      workerData: { slice, shift: shift.toString() } });
    w.on("message", (m) => { w.terminate(); resolve(m); });
    w.on("error", reject);
  });
}
const folded = await Promise.all(
  Array.from({ length: partCount }, (_, i) => {
    const off = i * PART;
    return foldPart(data.slice(off, off + PART), getSize(off));
  }));

// 3. Merge the part summits in order. No leaf is touched again.
let w = PART, peaks = folded[0];
for (let i = 1; i < partCount; i++) {
  const m = mergeState(w, peaks, folded[i][0], PART);
  w = Number(m.newWidth); peaks = m.newPeaks;
}
const root = peakBagging(w, peaks);

// 4. The result is identical to the sequential fold.
console.log("parallel root == sequential root:", root === pyramidFold(data).root);
console.log("width:", w, "peaks:", peaks.length);

// 5. Proofs are produced against the merged peaks as usual.
const proof = partialMountain(data, 5, peaks);
const climbed = climbUpFromLeaf(5, data[4], proof.siblings);
console.log("proof climbs to a peak:", climbed.node === proof.summitHash);
```

Output:

```
parallel root == sequential root: true
width: 256 peaks: 1
proof climbs to a peak: true
```

Points a reader should take away:

- **The shift is the whole trick.** A worker folds its slice as a
  standalone tree, but every hash it makes takes a position argument; the
  shift `getSize(leafOffset)` moves those arguments into the global
  coordinate frame, so the worker's nodes are the same nodes the
  sequential fold would have made at those positions.
- **The merge touches no leaves.** `mergeState` grafts each part's summit
  onto the running `(width, peaks)` state; at the end `peakBagging`
  produces the root. This is a handful of hash calls per part.
- **Alignment is required, not optional.** With a width like 45, take the
  parts from `decompose(45)` (32+8+4+1) rather than an arbitrary split:
  a part that straddles a mountain boundary builds a different structure
  and the root will not match (see the alignment requirement below).
- **The proof step is unchanged.** `partialMountain` and
  `climbUpFromLeaf` work the same against the merged peaks; the parallel
  path only changes how the root and peaks are built.
- **The worker receives BigInts as strings** because `postMessage` does
  not carry BigInt through JSON; the worker re-reads them with `BigInt(...)`
  (see the shift argument above). The same applies to any positions you
  pass to a worker.

### What parallelism buys

Measured on a 16-core machine (Node 22), leaves being random hashes (no
key derivation — so the numbers isolate the fold itself), parts of 2,048
leaves folded in 8 persistent workers:

| leaves | sequential | 8 workers | speedup |
|---|---|---|---|
| 65,536 (32 parts) | 1.79 s | 0.49 s | 3.7× |
| 131,072 (64 parts) | 3.53 s | 0.73 s | 4.8× |

Three points behind those numbers:

- **The fold is the only parallel work; the merge is serial and cheap.**
  `mergeState` runs once per part on the main thread and costs a few hash
  calls — at 64 parts that is microseconds against 3.5 s of folding.
  Amdahl's law applies: the speedup tops out near the worker count, and
  the merge and the message passing are the fixed cost.
- **Workers must be persistent or the fold is dominated by startup.**
  Spawning a worker per part and re-importing the module costs ~100 ms
  each; at 32 parts that exceeds the whole fold, and the run is slower
  than sequential (measured: 1.05 s parallel vs 0.89 s sequential at
  32,768 leaves with one worker per part). With a pool of 8 workers
  created once and fed parts by message, the same 32,768-leaf fold takes
  0.28 s. The example above spawns one worker per part for clarity; for
  real use, keep the pool.
- **The shift is not extra work.** It is one addition per hash argument;
  the parallel path costs no more hash calls than the sequential one —
  it only distributes them.

## A small record instead of a leaf list: derive leaves on demand

A tree of many leaves does not have to be kept as a list of leaves. The
leaf hashes can be recomputed on demand from one extended key, so what
you store is a small record, and a proof touches only the leaves of the
mountain that contains the target.

```js
import { keccak256, AbiCoder, HDNodeWallet } from "ethers";
import { buildChunk, peakBagging, partialMountain, climbUpFromLeaf } from "./src/mmr.js";

// The record that is kept: the public key part of one derivation subtree
// (the "stem"), the width, the peaks, and the root.
const seed = keccak256("0x01");                            // a stand-in secret
const stem = HDNodeWallet.fromSeed(seed).deriveChild(0);
const stemXpub = stem.neuter().extendedKey;

// 1. The leaf function: leaf i's hash computed on demand from the key.
//    Nothing is stored per leaf.
const leafAt = (i) => keccak256(AbiCoder.defaultAbiCoder()
  .encode(["address"], [stem.deriveChild(i).address]));
const WIDTH = 8;
leafAt.width = WIDTH;                  // required: the lazy form carries width

// 2. What was mined and kept: build the tree once, keep only the record.
const data = Array.from({ length: WIDTH }, (_, i) => leafAt(i));
const tree = buildChunk(data);
const record = { stemXpub, width: WIDTH, peaks: tree.peaks, root: tree.root };

// 3. Later: a proof for one leaf, from the record alone (no leaf list).
const ordinal = 3;
const proof = partialMountain(leafAt, ordinal, record.peaks);
const climbed = climbUpFromLeaf(ordinal, leafAt(ordinal - 1), proof.siblings);
console.log("proof climbs to a peak:", climbed.node === proof.summitHash);
console.log("re-bagged root == record.root:", peakBagging(record.width, [climbed.node]) === record.root);
```

Output (Node 22, ethers 6):

```
proof climbs to a peak: true
re-bagged root == record.root: true
```

What is going on:

- **The leaf function is the whole schedule.** `partialMountain` accepts
  `scheduleData` either as an array of leaf hashes or as a function
  `leafAt(i)` with a `.width` property. With the function form, the
  mountain covering `ordinal` is rebuilt by calling `leafAt` once per leaf
  of that mountain only — memory stays O(1) in the tree's width, and no
  array of leaves is ever materialised.
- **The record is small and does not grow with the leaf list.** It holds
  the stem extended key, the width, the peak hashes and the root. The
  record above is about 300 bytes. Leaves are derived, not stored; for a
  key-based schedule the derivation is one child-key step and one
  `keccak256(abi.encode(address))` per leaf.
- **The peaks are the only hash values the record needs.** The proof is
  computed at global positions against those peaks, so the record's
  `peaks` and `width` must be the ones the root was bagged from — check
  `peakBagging(width, peaks)` against a root you trust (for example one
  held on-chain) before proving.
- **The worker-side shortcut of the parallel build is not in this
  library.** `buildChunk` returns each part's peaks (its summit first), so
  a parallel build may keep those per-part summits and reuse them; but the
  function that stitches a proof from stored part summits instead of
  re-folding sits in the application layer (PQSidecar's
  `fold-coordinator.js`, `parallelProof` / `verifyStitched`), not here.
  This library's proof producer is `partialMountain`, which always folds
  the target mountain's leaves from `leafAt`.

### What the small record saves

Measured on Node 22, leaf hashes computed from the stem key (0.59 ms per
`deriveChild` + `address`, 29 µs per hash):

- **Memory: the record is a fixed size, the leaf list is not.** The record
  above is ~300 bytes whatever the width. The leaves it stands for would
  be `width` × 32 bytes (plus JS object overhead) — 2 MB at 65,536
  leaves, 67 MB at the genesis width of 2^21 leaves. The record does not
  grow with the leaf count.
- **A proof touches one mountain, not the schedule.** `partialMountain`
  folds only the mountain that contains the ordinal, so the leaf
  function is called for the leaves of that mountain alone. At width
  63,000 (8 mountains: 32,768 + 16,384 + 8,192 + 4,096 + 1,024 + 512 +
  16 + 8 leaves):

  | ordinal | leaves touched | share of the schedule |
  |---|---|---|
  | 1 | 32,768 | 52% |
  | 40,000 | 16,384 | 26% |
  | 63,000 | 8 | 0.01% |

  The cost is proportional to the height of the target's mountain, not
  to the total width. The worst case is the same as the array path: if
  the width is a single mountain (a power of two, e.g. 2^21), any proof
  folds the whole thing.
- **Derivation is the cost of the lazy path.** Each touched leaf costs
  one child-key step (0.59 ms) plus a hash — about 0.6 ms, against
  ~0.03 ms for hashing a leaf already in memory. A lazy proof of a
  32,768-leaf mountain therefore takes ~19 s, where the same proof from
  an in-memory leaf list takes ~1.6 s. The saving is memory — you store
  300 bytes instead of 2 MB — and the price is derivation time. If the
  same leaves are proven many times, caching the derived leaves (or the
  whole schedule) trades the memory back.

## Two requirements for parallel use

1. **The alignment requirement (T3b, a negative test):** chunk boundaries
   must coincide with the binary decomposition of the total width. A chunk
   that straddles a mountain boundary builds a different structure than the
   monolithic tree assigns those positions, and the composed root will not
   equal the sequential root. `pyramidFold` satisfies this by construction;
   callers supplying their own chunk lists must satisfy it themselves.
2. **The proof continuity rule (T5):** proofs are produced by
   `partialMountain` at global positions against the merged width's peaks.
   Sibling paths local to a chunk are intermediate values only. A merge
   contributes exactly one sibling to a path — the neighbouring chunk's
   summit — so proofs remain reconstructable from per-worker data in a
   parallel build.

## The base-shift correction

`mergeState` takes a fifth parameter, `baseShift`, which shifts the
position at which the merge cursor places its hashes:

- **What it is.** Every position that `mergeState` derives internally is
  local arithmetic — positions in a tree that begins at position 1. When
  the tree a chain describes actually begins at global leaf offset `off`
  (its first leaf at global position `getSize(off) + 1`), each derived
  position must be lifted by `getSize(off)`; otherwise each branch hash
  receives a position from the wrong coordinate frame.
- **When it matters.** Only when a merge chain is rooted at a leaf offset
  greater than zero — for example, the sub-mountains of a part of a
  parallel fold. Chains that start at the origin may omit it (`0n` is the
  default and reproduces every origin-based test result).
- **What was observed:** on chains rooted at the origin, merges are
  correct without the parameter. A chain rooted at a nonzero offset
  produces correct lower nodes and then, from the first merge onward,
  nodes that differ from the global tree's. Adding the single term
  `getSize(offset)` to the cursor reproduces the global tree's nodes
  exactly. This is pinned in `lemma.test.js` T7: a 16-leaf part at offset
  32, folded in 8-leaf sub-chunks and merged with `baseShift = getSize(32)`,
  equals the monolithic origin build's node at position 94 — and the
  default `0n` does not.
- **The statement the tests pin:** when `(width, peaks)` is the true tree
  state at global leaf offset `off`, and `summit` was folded with
  `buildChunk(_, getSize(off + width))`, then
  `mergeState(width, peaks, summit, k, getSize(off))` produces the global
  tree's nodes. Whether this is new, and how it relates to other
  constructions, has not been investigated here.
