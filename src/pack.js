// pack.js — the packed-encoder, extracted (solidityPacked semantics:
// per-element tight packing, no padding). Tested in vectors.test.js via
// the forge vectors themselves.

export function pack(types, values) {
  let out = "";
  for (let i = 0; i < types.length; i++) {
    const t = types[i], v = values[i];
    if (t === "uint256") out += BigInt(v).toString(16).padStart(64, "0");
    else if (t === "bytes32") out += String(v).replace(/^0x/, "").padStart(64, "0");
    else throw new Error("pack: unsupported type " + t);
  }
  return "0x" + out;
}
