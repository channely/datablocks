/**
 * Incremental SHA-256 for streamed files. Web Crypto's digest API requires the
 * entire file in memory, so the export keeps one 64-byte block and a word schedule.
 */
const INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotate = (word, bits) => (word >>> bits) | (word << (32 - bits));

export function createSha256() {
  const state = INITIAL.slice();
  const schedule = new Uint32Array(64);
  const block = new Uint8Array(64);
  let buffered = 0;
  let totalBytes = 0;
  let digest;

  function compress(bytes, offset) {
    for (let i = 0; i < 16; i += 1) {
      const start = offset + i * 4;
      schedule[i] =
        (bytes[start] << 24) |
        (bytes[start + 1] << 16) |
        (bytes[start + 2] << 8) |
        bytes[start + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const first = schedule[i - 15];
      const second = schedule[i - 2];
      const small0 = rotate(first, 7) ^ rotate(first, 18) ^ (first >>> 3);
      const small1 = rotate(second, 17) ^ rotate(second, 19) ^ (second >>> 10);
      schedule[i] = schedule[i - 16] + small0 + schedule[i - 7] + small1;
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let i = 0; i < 64; i += 1) {
      const big1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choose = (e & f) ^ (~e & g);
      const first = (h + big1 + choose + CONSTANTS[i] + schedule[i]) >>> 0;
      const big0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      h = g;
      g = f;
      f = e;
      e = (d + first) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (first + big0 + majority) >>> 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
  }

  function update(bytes) {
    if (digest) throw new Error("SHA-256 digest is already finalized");
    totalBytes += bytes.length;
    let offset = 0;
    if (buffered) {
      offset = Math.min(block.length - buffered, bytes.length);
      block.set(bytes.subarray(0, offset), buffered);
      buffered += offset;
      if (buffered < block.length) return;
      compress(block, 0);
      buffered = 0;
    }
    for (; offset + block.length <= bytes.length; offset += block.length) {
      compress(bytes, offset);
    }
    block.set(bytes.subarray(offset), 0);
    buffered = bytes.length - offset;
  }

  function digestHex() {
    if (digest) return digest;
    block[buffered] = 0x80;
    block.fill(0, buffered + 1);
    if (buffered >= 56) {
      compress(block, 0);
      block.fill(0);
    }
    const view = new DataView(block.buffer);
    view.setUint32(56, Math.floor(totalBytes / 0x20000000));
    view.setUint32(60, totalBytes * 8);
    compress(block, 0);
    digest = Array.from(state, (word) => word.toString(16).padStart(8, "0")).join("");
    return digest;
  }

  return { update, digestHex };
}
