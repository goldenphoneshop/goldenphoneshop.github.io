"use strict";

const crypto = require("node:crypto");

const SCRYPT_OPTIONS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024
});
const PIN_LOCK_MS = 15 * 60 * 1000;
const MAX_PIN_FAILURES = 5;

function assertPin(pin) {
  if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) {
    throw new TypeError("PIN must contain 4 to 6 digits.");
  }
  return pin;
}

function hashWalletPin(pin) {
  assertPin(pin);
  const salt = crypto.randomBytes(32);
  const hash = crypto.scryptSync(pin, salt, 64, SCRYPT_OPTIONS);
  return { hash: hash.toString("base64"), salt: salt.toString("base64") };
}

function walletPinMatches(pin, record) {
  assertPin(pin);
  if (typeof record?.hash !== "string" || typeof record?.salt !== "string") return false;
  let actual;
  let expected;
  try {
    actual = crypto.scryptSync(pin, Buffer.from(record.salt, "base64"), 64, SCRYPT_OPTIONS);
    expected = Buffer.from(record.hash, "base64");
  } catch (error) {
    return false;
  }
  return actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected);
}

function walletPinAttempt(record, pin, nowMs = Date.now()) {
  const existing = record || {};
  const lockedUntilMs = Number(existing.lockedUntilMs) || 0;
  if (lockedUntilMs > nowMs) {
    return { valid: false, locked: true, lockedUntilMs, changed: false, record: existing };
  }
  const failures = lockedUntilMs > 0 ? 0 : Math.max(0, Number(existing.failedAttempts) || 0);
  if (walletPinMatches(pin, existing)) {
    return {
      valid: true,
      locked: false,
      changed: failures !== 0 || lockedUntilMs !== 0,
      record: { ...existing, failedAttempts: 0, lockedUntilMs: 0 }
    };
  }
  const failedAttempts = failures + 1;
  const newLockedUntilMs = failedAttempts >= MAX_PIN_FAILURES
    ? nowMs + PIN_LOCK_MS
    : 0;
  return {
    valid: false,
    locked: newLockedUntilMs > 0,
    lockedUntilMs: newLockedUntilMs,
    changed: true,
    record: { ...existing, failedAttempts, lockedUntilMs: newLockedUntilMs }
  };
}

module.exports = {
  MAX_PIN_FAILURES,
  PIN_LOCK_MS,
  SCRYPT_OPTIONS,
  assertPin,
  hashWalletPin,
  walletPinAttempt,
  walletPinMatches
};
