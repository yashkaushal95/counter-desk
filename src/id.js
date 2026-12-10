"use strict";
const crypto = require("crypto");

// Minimal ULID (Crockford base32, 48-bit time + 80-bit randomness).
// Hand-rolled instead of adding the `ulid` package for ~30 lines of code
// that never needs to change.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeTime(time, len) {
  let out = "";
  for (let i = len - 1; i >= 0; i--) {
    out = ALPHABET[time % 32] + out;
    time = Math.floor(time / 32);
  }
  return out;
}

function encodeRandom(len) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % 32];
  return out;
}

function ulid() {
  return encodeTime(Date.now(), 10) + encodeRandom(16);
}

module.exports = { ulid };
