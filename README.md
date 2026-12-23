# mmr-js

A generic JavaScript Merkle Mountain Range in the **wanseob/solidity-mmr**
dialect — bit-for-bit compatible with the Solidity library, with partial
(sign-time) proofs built in. Any application that commits to an
append-only leaf list and verifies inclusion later can use it.

The library is **bit-for-bit pinned against the Solidity** by forge-exported
vectors (`vectors/forge-vectors.json`, 11 widths including the awkward 5, 6,
7): roots, sizes, leaf positions, and every sibling of every proof must
match the contract exactly. `npm test` fails on a single flipped hash bit.

## Install & test

```bash
npm install   # pulls ethers (^6), the one dependency
npm test      # 24 nets: the forge vectors pin every hash bit-for-bit;
              # lemma.test.js proves the bulk-build tier against the
              # incremental oracle (alignment law included, both directions)
```

## The dialect — what a generic MMR implementer will get wrong

Read this before porting. Every deviation below is normative: a foreign
construction yields proofs the contract rejects.

1. **Index-mixed node hashing.** The node's position is an input to its own
   hash: `hashLeaf(index, dataHash) = keccak256(index ++ dataHash)`,
   `hashBranch(index, l, r) = keccak256(index ++ l ++ r)`. This is what
   makes proofs verifiable from positions alone — the path is
   self-describing, so no side flags are needed.
2. **The leaf tier takes the DATA HASH, not the preimage.** The contract's
   `append(data)` hashes the data once itself; this library's tier starts
   one round higher. Feeding a hash where the library expects a preimage
   double-wraps and shifts every vector by one keccak round. (Law 3 in the
   source comments — paid for live.)
3. **`peakBagging` is size-prefixed and double-hashed:**
   `keccak256(size ++ keccak256(size ++ peaks))`. No generic library shares
   this. It is also what makes the blob's `width` field self-checking:
   a forged width derives the wrong `size`, and the root comparison fails.
4. **1-based node positions** in the conceptual array; leaf *n* lives at
   `getLeafIndex(n)`. The schedule's window *i* (0-based) names ordinal
   *i+1*.
5. **Sibling order is "Solidity order":** `siblings[i]` is the sibling at
   height *i+1* going up — the same direction and fill order as the
   contract's `getMerkleProof`.
6. **BigInt everywhere.** Positions and widths are BigInt (accept Number,
   return BigInt). A Number peak counter explodes `getSize` (law 1, paid
   for live).
7. **Positions come from `getPeakIndexes`, never from the fold walk.** The
   walker's cursor is a logical pen, not a node position; for width 1 it
   "walks" to 2 while the true peak position is 1 (law 2, paid for live).

## API (17 exports)

Structure: `mountainHeight`, `heightAt`, `getChildren`, `isLeaf`,
`getSize`, `getLeafIndex`, `numOfPeaks`, `getPeakIndexes`
Hashing: `hashLeaf`, `hashBranch`, `peakBagging`
Sign time: `partialMountain(scheduleData, ordinal, peaks)` — the producer;
  rebuilds ONLY the mountain containing `ordinal`, refuses (throws) when
  the recomputed summit disagrees with a stored peak (corruption surfaces
  as a loud refusal at sign time, never a silent revert at verify time);
  `climbUpFromLeaf(leafOrdinal, leafDataHash, siblings, expectedPeakHash)`
  — the independent re-verifier.

`partialMountain` accepts `scheduleData` as an array of leaf data-hashes OR
a lazy `leafAt(i)` function carrying `.width` (O(1) memory; the memory-free
shape used by derivation-suffixed wallets).

Bulk build (added Dec 2026; proven test-first in `test/lemma.test.js`):

- `buildChunk(leafData, shift)` — fold a leaf slice standalone, with the
  position shift of the prefix that will precede it. The KEY LEMMA, proven
  node-for-node against the incremental oracle: a chunk folded with shift
  `getSize(prefixWidth)` reproduces the monolithic tree's nodes exactly.
- `mergeState(width, peaks, summitHash, chunkLeaves)` — graft one chunk's
  summit onto a running `(width, peaks)` state, through the contract's own
  peak-update algebra (the summit plays one oversized leaf).
- `decompose(width)` — width → its power-of-two parts, largest first.
- `pyramidFold(leafData)` — the full bulk build in one call. Bit-for-bit
  equal to the incremental append fold over the same leaf order, at any
  width, pinned from width 7 to 12,600 and at 1,024-merge composition depth.

Two laws the nets paid for — read both before parallel use:

1. **The alignment law (T3b, a negative test):** chunk boundaries must
   coincide with the binary decomposition of the TOTAL width. A chunk
   straddling a mountain boundary builds a different structure than the
   monolithic tree assigns those positions, and the composed root will NOT
   equal the oracle's. `pyramidFold` honors this by construction; callers
   handing it custom chunk lists get what they deserve.
2. **The sign-time law (T5):** proofs are produced by `partialMountain` at
   GLOBAL positions against the MERGED width's peaks. Chunk-local sibling
   paths are intermediates only. The merge contributes exactly one sibling
   per path — the neighbor chunk's summit — so proofs remain worker-local
   reconstructable even in a parallel build.

## The base-shift discovery (docketed for investigation)

**Possible prior art, possible novelty — ruled "worth a paper" by the
director, Dec 23; investigation docketed.**

The bulk-build tier's `mergeState` carries a `baseShift` parameter: the
position lift needed when a merge chain is rooted at global leaf offset
> 0 (sub-mountains composed *inside* a shifted part of a parallel fold).
The publishable-sounding shape of the finding:

- Known results decompose an MMR into power-of-two subtrees **of the
  whole tree** (RFC 6962 recursion, Polytope's Algorithm 2) — chains
  rooted at the origin.
- The proven-by-net statement here is the *lifted* version: chunk-summit
  grafting is position-frame-sensitive, and the correction is a single
  additive `getSize(offset)` term on the graft cursor. The commit-history
  premise (all Dec 22 nets passed with chains at the origin) is itself
  part of the finding: the standard recursive construction never
  exercises a chain whose coordinate frame disagrees with its position
  arguments, because it never merges at nonzero offset.
- Candidate contribution: a one-parameter generalization of MMR bulk
  build that supports **arbitrary-offset subtree splicing** with a
  bit-for-bit guarantee against the sequential oracle — relevant to
  parallel construction, resume-from-checkpoint mid-mountain, and
  range-attestation systems.

Investigation owed before any claim: a literature sweep (CT/6962
implementations, ckb-merkle-mountain-range, polytope multiproofs,
university theses on parallel MMR) for any prior statement of the
lifted-graft correction; then a short paper if the field is bare.

## Credits

**This library is substantially Wanseob Lim's work.** The dialect — the
structural math, the hashing tiers, the append and bagging algebra — is a
JavaScript port of his
[solidity-mmr](https://github.com/wanseob/solidity-mmr) (MIT, © 2019
Wanseob Lim), and it remains his construction in a second language. The
MIT license governs the port accordingly (`LICENSE-MMR`); the full MIT text
rides in this repository as the law requires.

What was added on top, in this repository:

- `partialMountain` — the sign-time partial proof (rebuild one mountain,
  refuse on summit mismatch), not present in the upstream library
- `climbUpFromLeaf` — the independent re-verifier (producer/consumer
  inverse check)
- the lazy `leafAt(i)` core (O(1)-memory proving for derivation-suffixed
  wallets)
- the bulk-build tier — `buildChunk`, `mergeState`, `decompose`,
  `pyramidFold` — parallel MMR construction in this dialect (also not
  upstream; the graft-a-subtree operation the dialect implies but never
  exposed). Proven test-first against the incremental oracle; see the two
  bulk-build laws above.
- `pack.js`, the test harness, the forge-vector fixture set, and this
  documentation

Those additions are CC0 (see `LICENSE`); everything that makes the MMR an
MMR is his.

## Provenance

Ported from [wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr)
(the keccak256 variant, migrated to Solidity ^0.8 upstream), forged and
pinned in a private workspace during December 2026 before standing on its
own. The pack encoder (`src/pack.js`) reproduces `solidityPacked` for the
uint256/bytes32 field shapes the dialect uses.

License: the dialect MIT (© 2019 Wanseob Lim, `LICENSE-MMR`); this repo's additions CC0 (`LICENSE`).

