"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  hashWalletPin,
  walletPinMatches,
  walletPinAttempt,
  MAX_PIN_FAILURES,
  PIN_LOCK_MS
} = require("../wallet-security");

test("wallet PIN hashes are salted and reject mismatches", () => {
  const first = hashWalletPin("123456");
  const second = hashWalletPin("123456");
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.hash, second.hash);
  assert.equal(walletPinMatches("123456", first), true);
  assert.equal(walletPinMatches("654321", first), false);
  assert.equal(Object.hasOwn(first, "pin"), false);
});

test("wallet PIN failures lock on the fifth attempt for fifteen minutes", () => {
  const record = { ...hashWalletPin("2468"), failedAttempts: 0, lockedUntilMs: 0 };
  const now = 1_700_000_000_000;
  let attempt;
  let current = record;
  for (let count = 0; count < MAX_PIN_FAILURES; count += 1) {
    attempt = walletPinAttempt(current, "0000", now);
    current = attempt.record;
  }
  assert.equal(attempt.locked, true);
  assert.equal(attempt.record.failedAttempts, MAX_PIN_FAILURES);
  assert.equal(attempt.lockedUntilMs, now + PIN_LOCK_MS);
  const locked = walletPinAttempt(current, "2468", now + PIN_LOCK_MS - 1);
  assert.equal(locked.valid, false);
  assert.equal(locked.locked, true);
  const expired = walletPinAttempt(current, "2468", now + PIN_LOCK_MS + 1);
  assert.equal(expired.valid, true);
  assert.equal(expired.record.failedAttempts, 0);
});

function fundingHarness() {
  const documents = new Map([
    ["walletFundingRefs/cash-wallet-funding-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      { uid: "buyer", txRef: "cash-wallet-funding-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
    ["cashWallets/buyer", {
      status: "ACTIVE", fundingTxRef: "cash-wallet-funding-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      balanceKobo: 500
    }]
  ]);
  const db = {
    collection(name) {
      return { doc(id) { return { key: `${name}/${id}` }; } };
    },
    async runTransaction(callback) {
      const writes = [];
      const transaction = {
        async get(ref) {
          const value = documents.get(ref.key);
          return { exists: value !== undefined, data: () => value };
        },
        update(ref, value) {
          writes.push(() => documents.set(ref.key, { ...documents.get(ref.key), ...value }));
        },
        create(ref, value) {
          writes.push(() => {
            assert.equal(documents.has(ref.key), false);
            documents.set(ref.key, value);
          });
        }
      };
      const result = await callback(transaction);
      writes.forEach(write => write());
      return result;
    }
  };
  class HttpsError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  const start = source.indexOf("async function fulfillWalletFundingWebhook");
  const end = source.indexOf("\nexports.flutterwaveWebhook", start);
  const context = {
    db,
    HttpsError,
    FieldValue: { serverTimestamp: () => "timestamp" },
    Number,
    walletBalance(snapshot) { return snapshot.data().balanceKobo; }
  };
  vm.runInNewContext(source.slice(start, end), context);
  return { documents, fulfill: context.fulfillWalletFundingWebhook };
}

test("wallet funding credit is idempotent by provider transaction and tx reference", async () => {
  const { documents, fulfill } = fundingHarness();
  const txRef = "cash-wallet-funding-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const payment = { currency: "NGN", status: "successful", amount: 100.25 };
  const first = await fulfill(payment, "12345", txRef);
  const second = await fulfill(payment, "12345", txRef);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  const next = await fulfill(payment, "12346", txRef);
  assert.equal(next.duplicate, false);
  assert.equal(documents.get("cashWallets/buyer").balanceKobo, 20550);
  assert.equal(documents.get("walletProcessedTransactions/12345").txRef, txRef);
});

test("static wallet implementation uses permanent VA fields and safe private collections", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.match(source, /https:\/\/api\.flutterwave\.com\/v3\/virtual-account-numbers/);
  assert.match(source, /is_permanent: true/);
  for (const field of ["email", "phonenumber", "firstname", "lastname", "narration"]) {
    assert.match(source, new RegExp(`\\b${field}\\b`));
  }
  assert.match(source, /\[identifierType\]: identifier/);
  assert.match(source, /walletFundingRefs/);
  assert.match(source, /walletProcessedTransactions/);
  assert.match(source, /pinSet: true/);
  assert.match(source, /accountReference:/);
  assert.match(source, /reconcileCashWalletWithdrawal/);
  assert.match(source, /ge_w_/);
  assert.match(source, /walletWithdrawalRefs/);
  assert.match(source, /withdrawalId\.slice\(0, 35\)/);
  assert.doesNotMatch(source, /transaction\.create\(walletRef,[\s\S]{0,200}\bbvn\b/);
});

test("wallet UI uses server callables and never persists sensitive wallet inputs", () => {
  const root = path.join(__dirname, "..", "..");
  const client = fs.readFileSync(path.join(root, "golden-wallet.js"), "utf8");
  const marketplace = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const marketSquare = fs.readFileSync(path.join(root, "market-square.html"), "utf8");
  for (const callable of [
    "getWalletOverview", "getWalletBanks", "createUserWallet",
    "setWalletPin", "withdrawFromWallet", "payWithWallet"
  ]) {
    assert.match(client, new RegExp(callable));
  }
  assert.match(client, /data-sensitive/);
  assert.doesNotMatch(client, /localStorage|sessionStorage/);
  assert.doesNotMatch(client, /FLW_SECRET|FLWSECK/);
  assert.match(marketplace, /value="CASH_WALLET"/);
  assert.match(marketSquare, /payment=wallet/);
});
