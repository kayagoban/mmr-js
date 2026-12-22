# mmr-js

A generic JavaScript Merkle Mountain Range in the **wanseob/solidity-mmr**
dialect — bit-for-bit compatible with the Solidity library, with partial
(sign-time) proofs built in. Originally forged as the reference
implementation for the *Block-Clock Signature Schedule* ERC (ERC-TBD, draft
in the PQSidecar repository), but the construction itself is generic: any
application that commits to an append-only leaf list and verifies inclusion
later can use it.

## Why this exists

The Block-Clock scheme commits every future message-signing key to one
on-chain Merkle root. Wallets must produce, at signing time, the sibling
path from a key's leaf up to its mountain summit — **partial-tree state the
chain does not store** — and the chain must be able to verify that path
against the root, bit-for-bit, from any implementation. Stating the
construction once, in a testable form, is what keeps independent wallet
implementations from diverging.

This library is **bit-for-bit pinned against the Solidity** by forge-exported
vectors (`vectors/forge-vectors.json`, 11 widths including the awkward 5, 6,
7): roots, sizes, leaf positions, and every sibling of every proof must
match the contract exactly. `npm test` fails on a single flipped hash bit.

## Install & test

```bash
npm install   # pulls ethers (^6.13.0), the one dependency
npm test      # 13 nets: the forge vectors pin every hash bit-for-bit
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

## API (13 exports)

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

## Credits

**This library is substantially Wanseob Lim's work.** The dialect — the
structural math, the hashing tiers, the append and bagging algebra — is a
JavaScript port of his
[solidity-mmr](https://github.com/wanseob/solidity-mmr) (MIT, © 2019
Wanseob Lim), and it remains his construction in a second language. The
MIT license governs the port accordingly (`LICENSE-MMR`); the full MIT text
rides in this repository as the law requires.

What was added on top, in this repository and in the PQSidecar workspace
that forged it:

- `partialMountain` — the sign-time partial proof (rebuild one mountain,
  refuse on summit mismatch), not present in the upstream library
- `climbUpFromLeaf` — the independent re-verifier (producer/consumer
  inverse check)
- the lazy `leafAt(i)` core (O(1)-memory proving for derivation-suffixed
  wallets)
- `pack.js`, the test harness, the forge-vector fixture set, and this
  documentation

Those additions are CC0 (see `LICENSE`); everything that makes the MMR an
MMR is his.

## Provenance

Extracted from the PQSidecar repository
(`plugin/src/succession_library.js` Section VI, commit `a59dcce`, branch
`serial_sign_personal`, Dec 22 2026), where it was forged against
[wanseob/solidity-mmr](https://github.com/wanseob/solidity-mmr) (keccak256
variant, vendored at `deps/solidity-mmr`, migrated to Solidity ^0.8).
The pack encoder (`src/pack.js`) reproduces `solidityPacked` for the
uint256/bytes32 field shapes the dialect uses.

License: the dialect MIT (© 2019 Wanseob Lim, `LICENSE-MMR`); this repo's additions CC0 (`LICENSE`).

