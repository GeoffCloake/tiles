// assets/js/utils/rng.js
// Seeded randomness for everything that shapes a game (tile draws, starter
// tiles, ids). The generator's whole state is one uint32 kept in plain data
// ({ seed, s }), so it serialises with the game and every device that holds
// the same state draws the same tiles. Not for security.

// A fresh 32-bit seed. Only used when a game is created.
export function randomSeed() {
  if (globalThis.crypto?.getRandomValues) {
    return globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
  }
  return Math.floor(Math.random() * 0x100000000) >>> 0;
}

export function createRng(seed = randomSeed()) {
  const s = seed >>> 0;
  return { seed: s, s };
}

// mulberry32: advances rng.s and returns a float in [0, 1).
export function nextFloat(rng) {
  rng.s = (rng.s + 0x6D2B79F5) >>> 0;
  let t = rng.s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
