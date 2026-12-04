// Exact SplitMix64 PRNG matching Engine/engine/config.hpp using 64-bit BigInt arithmetic
// so any seed + size produces the byte-identical map as the C++ engine on every OS/browser.

const MULT_SEED = 0x2545F4914F6CDD1Dn;
const INC = 0x9E3779B97F4A7C15n;
const M1 = 0xBF58476D1CE4E5B9n;
const M2 = 0x94D049BB133111EBn;

export class Rng {
  private s: bigint;

  constructor(seed: number | bigint) {
    const bSeed = BigInt.asUintN(64, BigInt(seed));
    this.s = BigInt.asUintN(64, bSeed * MULT_SEED + INC);
  }

  next(): bigint {
    this.s = BigInt.asUintN(64, this.s + INC);
    let z = this.s;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * M1);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * M2);
    return BigInt.asUintN(64, z ^ (z >> 31n));
  }

  range(lo: number, hi: number): number {
    const span = BigInt(hi - lo + 1);
    return lo + Number(this.next() % span);
  }

  pct(): number {
    return this.range(0, 99);
  }
}
