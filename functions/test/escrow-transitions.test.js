const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { calculateEscrowFee } = require("../escrow-fee");

function setup(fetchMock, mailSendMock) {
  const documents = new Map();
  const bindings = new WeakMap();
  class HttpsError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  function makeQuery(name, filters) {
    let after = null;
    let maximum = Infinity;
    const query = {
      where(field, operator, value) { return makeQuery(name, [...filters, { field, operator, value }]); },
      orderBy() { return this; },
      limit(value) { maximum = value; return this; },
      startAfter(value) { after = typeof value === "string" ? value : value.id; return this; },
      async get() {
        const docs = [...documents.entries()]
          .filter(([key, data]) => key.startsWith(`${name}/`) && filters.every(filter => {
            const actual = filter.field.split(".").reduce((value, part) => value?.[part], data);
            return filter.operator === "in" ? filter.value.includes(actual) : actual === filter.value;
          }))
          .map(([key, value]) => ({
            id: key.slice(name.length + 1),
            data: () => value,
            ref: db.collection(name).doc(key.slice(name.length + 1))
          }))
          .sort((a, b) => a.id.localeCompare(b.id))
          .filter(doc => !after || doc.id > after).slice(0, maximum);
        return { empty: docs.length === 0, docs };
      },
      count() {
        return { async get() { const snapshot = await query.get(); return { data: () => ({ count: snapshot.docs.length }) }; } };
      },
      aggregate(fields) {
        return { async get() {
          const snapshot = await query.get();
          const data = {};
          const sumFields = Object.values(fields).filter(field => field.type === "sum");
          const docs = snapshot.docs.filter(doc => sumFields.every(field =>
            Object.hasOwn(doc.data(), field.field)));
          for (const [key, field] of Object.entries(fields)) {
            data[key] = field.type === "count" ? docs.length :
              docs.reduce((sum, doc) => sum + (doc.data()[field.field] || 0), 0);
          }
          return { data: () => data };
        } };
      }
    };
    return query;
  }
  const db = {
    async getAll(...refs) {
      return refs.map(ref => {
        const value = documents.get(ref.key);
        return { exists: value !== undefined, data: () => value };
      });
    },
    collection(name) {
      return { where: (field, operator, value) => makeQuery(name, [{ field, operator, value }]), doc: id => ({
        key: `${name}/${id}`,
        async get() {
          const value = documents.get(this.key);
          return { exists: value !== undefined, data: () => value };
        },
        async create(value) {
          assert.equal(documents.has(this.key), false);
          documents.set(this.key, value);
        },
        async update(value) {
          assert.equal(documents.has(this.key), true);
          documents.set(this.key, { ...documents.get(this.key), ...value });
        },
        async set(value, options) {
          documents.set(this.key,
            options?.merge ? { ...documents.get(this.key), ...value } : value);
        }
      }) };
    },
    runTransaction(callback) {
      const run = queue.then(async () => {
        const writes = [];
        const transaction = {
          async get(ref) {
            const value = documents.get(ref.key);
            return { exists: value !== undefined, data: () => value };
          },
          update(ref, data) {
            writes.push(() => {
              assert.ok(documents.has(ref.key));
              documents.set(ref.key, { ...documents.get(ref.key), ...data });
            });
          },
          set(ref, data, options) {
            writes.push(() => documents.set(ref.key,
              options?.merge ? { ...documents.get(ref.key), ...data } : data));
          },
          create(ref, data) {
            writes.push(() => {
              assert.equal(documents.has(ref.key), false);
              documents.set(ref.key, data);
            });
          }
        };
        const result = await callback(transaction);
        writes.forEach(write => write());
        return result;
      });
      queue = run.catch(() => {});
      return run;
    }
  };
  let queue = Promise.resolve();
  const source = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  function extract(start, end) {
    const first = source.indexOf(start);
    const last = source.indexOf(end, first);
    assert.ok(first >= 0 && last > first);
    return source.slice(first, last);
  }
  const context = {
    db,
    HttpsError,
    exports: {},
    FieldValue: { serverTimestamp: () => "time", delete: () => "__delete__" },
    FieldPath: { documentId: () => "__name__" },
    AggregateField: { count: () => ({ type: "count" }), sum: field => ({ type: "sum", field }) },
    FLW_SECRET_KEY: { value: () => "FLWSECK_TEST-test" },
    FLW_SECRET_HASH: { value: () => "test-webhook-hash" },
    FLUTTERWAVE_SECRET_KEY: { value: () => "FLWSECK_TEST-wallet" },
    FLUTTERWAVE_WEBHOOK_HASH: { value: () => "wallet-webhook-hash" },
    GEMINI_API_KEY: { value: () => "test-ai-key" },
    GOLDEN_AI_SERVICE_ACCOUNT: "test-ai-service-account",
    PAYMENT_REDIRECT_URL: "https://goldenphoneshop.github.io/index.html",
    onCall: (...args) => {
      const handler = args.at(-1);
      bindings.set(handler, args.length > 1 ? args[0] : {});
      return handler;
    },
    onRequest: (...args) => args.at(-1),
    onSchedule: (...args) => {
      const handler = args.at(-1);
      bindings.set(handler, args[0]);
      return handler;
    },
    URLSearchParams,
    URL,
    AbortSignal,
    Buffer,
    crypto,
    calculateEscrowFee,
    escrowFulfillment: require("../escrow-fulfillment"),
    process: { env: {
      GCLOUD_PROJECT: "escrow-test", ESCROW_TEST_PROJECT_ID: "escrow-test",
      ESCROW_TEST_REDIRECT_URL: "https://escrow-test.example.test/"
    } },
    require: name => {
      assert.equal(name, "nodemailer");
      return { createTransport: () => ({
        sendMail: mailSendMock || (async () => ({ accepted: ["buyer@example.test"] }))
      }) };
    },
    getAuth: () => ({
      getUser: async uid => ({
        email: documents.get(`users/${uid}`)?.email || `${uid}@example.test`
      })
    }),
    fetch: fetchMock,
    logger: { error() {}, warn() {}, info() {} }
  };
  context.walletCalls = [];
  context.ensurePurchaseIsVerified = async (...args) => { context.walletCalls.push(args); };
  vm.runInNewContext(
    extract("const OWNER_ADMIN_UID", "function requireVerifiedUser") +
    extract("function requireVerifiedUser", "function requireQuizAdmin") +
    extract("exports.flutterwaveWalletWebhook", "function escrowAmountKobo") +
    extract("function escrowAmountKobo", "exports.getOrCreateGoldenChat"),
    context
  );
  return { documents, functions: context.exports, findVendorPayoutQuote: context.findVendorPayoutQuote, context, bindings };
}

function request(uid, data = {}, admin = false) {
  return {
    auth: { uid: admin ? "LROHsLUXfEPnC6bDmSvy3vcRnNE3" : uid,
      token: { email_verified: true, firebase: {}, admin } },
    data: { orderId: "order1", ...((data.productId || data.items)
      ? { fulfillment: { method: "pickup", stationId: "oshodi" } } : {}), ...data }
  };
}

function heldOrder() {
  return {
    buyerUid: "buyer",
    vendorUid: "vendor",
    status: "HELD_IN_ESCROW",
    productPrice: 7500,
    platformFee: 1375,
    totalPaid: 8875
  };
}

test("only the vendor can ship and only the buyer can release after shipment", async () => {
  const { documents, functions } = setup();
  documents.set("escrowOrders/order1", heldOrder());
  documents.set("quizWallets/vendor", { coins: 7.5 });
  await assert.rejects(functions.markOrderShipped(request("other")),
    error => error.code === "permission-denied");
  await assert.rejects(functions.confirmDeliveryAndRelease(request("buyer")),
    error => error.code === "failed-precondition");
  await functions.markOrderShipped(request("vendor"));
  await assert.rejects(functions.confirmDeliveryAndRelease(request("other")),
    error => error.code === "permission-denied");
  const results = await Promise.all([
    functions.confirmDeliveryAndRelease(request("buyer")),
    functions.confirmDeliveryAndRelease(request("buyer"))
  ]);
  assert.equal(results.filter(result => !result.alreadyUpdated).length, 1);
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 750000);
  assert.equal(documents.get("quizWallets/vendor").coins, 7.5);
  assert.equal(documents.get("escrowPlatformAccounting/revenue").retainedKobo, 137500);
  assert.equal(documents.get("escrowOrders/order1").status, "RELEASED");
  assert.equal(documents.get("escrowReleases/order1").productKobo, 750000);
});

test("disputes block buyer release and only an administrator can release a disputed order", async () => {
  const { documents, functions } = setup();
  documents.set("escrowOrders/order1", heldOrder());
  await functions.openEscrowDispute(request("buyer", { reason: "Item not received" }));
  await assert.rejects(functions.confirmDeliveryAndRelease(request("buyer")),
    error => error.code === "failed-precondition");
  await assert.rejects(functions.resolveEscrowDispute(request("vendor", { decision: "release" })),
    error => error.code === "permission-denied");
  await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true)),
    error => error.code === "failed-precondition");
  assert.equal(documents.get("escrowOrders/order1").status, "DISPUTED");
  await functions.resolveEscrowDispute(request("admin", { decision: "release" }, true));
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 750000);
});

test("invalid amounts and duplicate ledger entries prevent any release", async () => {
  const { documents, functions } = setup();
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "SHIPPED", totalPaid: 1 });
  await assert.rejects(functions.confirmDeliveryAndRelease(request("buyer")),
    error => error.code === "failed-precondition");
  assert.equal(documents.has("vendorPayoutBalances/vendor"), false);
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "SHIPPED" });
  documents.set("escrowReleases/order1", { productKobo: 750000 });
  await assert.rejects(functions.confirmDeliveryAndRelease(request("buyer")),
    error => error.code === "failed-precondition");
  assert.equal(documents.get("escrowOrders/order1").status, "SHIPPED");
});

test("a dispute racing a release cannot credit a disputed order", async () => {
  const { documents, functions } = setup();
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "SHIPPED" });
  const results = await Promise.allSettled([
    functions.openEscrowDispute(request("buyer", { reason: "Wrong item" })),
    functions.confirmDeliveryAndRelease(request("buyer"))
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal(documents.get("escrowOrders/order1").status, "DISPUTED");
  assert.equal(documents.has("vendorPayoutBalances/vendor"), false);
});

test("unverified users cannot update orders", async () => {
  const { documents, functions } = setup();
  documents.set("escrowOrders/order1", heldOrder());
  const vendor = request("vendor");
  vendor.auth.token.email_verified = false;
  await assert.rejects(functions.markOrderShipped(vendor),
    error => error.code === "permission-denied");
  assert.equal(documents.get("escrowOrders/order1").status, "HELD_IN_ESCROW");
});

test("withdrawal quote adds fees to the amount sent to the bank", async () => {
  const { findVendorPayoutQuote } = setup();
  const providerFee = async amount => amount <= 5000 ? 1075 : amount <= 50000 ? 2688 : 5375;
  const quote = await findVendorPayoutQuote(200000, providerFee);
  assert.equal(quote.baseFeeKobo, 50000);
  assert.equal(quote.commissionKobo, 3000);
  assert.equal(quote.providerFeeKobo, 1075);
  assert.equal(quote.netKobo, 200000);
  assert.equal(quote.debitedKobo, 254075);
  assert.equal(quote.grossKobo, quote.debitedKobo);
  await assert.rejects(findVendorPayoutQuote(199999, providerFee),
    error => error.code === "invalid-argument");
  await assert.rejects(findVendorPayoutQuote(200001, providerFee),
    error => error.code === "invalid-argument");
});

test("withdrawal commission changes at each configured threshold", async () => {
  const { findVendorPayoutQuote } = setup();
  const providerFee = async () => 0;
  for (const [amountKobo, expected] of [
    [999900, 14999], [1000000, 25000],
    [4999900, 124998], [5000000, 175000],
    [19999900, 699997], [20000000, 1000000]
  ]) {
    const quote = await findVendorPayoutQuote(amountKobo, providerFee);
    assert.equal(quote.commissionKobo, expected);
  }
});

test("the callable checks ownership and uses a Flutterwave quote for the net amount", async () => {
  const amounts = [];
  const { documents, functions } = setup(async url => {
    const parsed = new URL(url);
    amounts.push(Number(parsed.searchParams.get("amount")));
    return {
      ok: true,
      json: async () => ({
        status: "success",
        data: [{ currency: "NGN", fee_type: "value", fee: 26.875 }]
      })
    };
  });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 1077688 });
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 10000 }));
  assert.equal(quote.providerFeeKobo, 2688);
  assert.ok(amounts.includes(quote.netKobo / 100));
  assert.equal(quote.debitedKobo, 1077688);
  await assert.rejects(functions.getVendorPayoutQuote(request("other", { amount: 2000 })),
    error => error.code === "permission-denied");
  await assert.rejects(functions.getVendorPayoutQuote(request("vendor", { amount: 10001 })),
    error => error.code === "failed-precondition");
});

function payoutProvider() {
  let transfer;
  let transferCount = 0;
  let transferStatus = "NEW";
  let failTransfer = false;
  return {
    async fetch(url, options = {}) {
      if (url.includes("/transfers/fee?")) {
        return { ok: true, json: async () => ({
          status: "success", data: [{ currency: "NGN", fee_type: "value", fee: 10.75 }]
        }) };
      }
      if (url.endsWith("/accounts/resolve")) {
        const account = JSON.parse(options.body);
        return { ok: true, json: async () => ({
          status: "success", data: { account_number: account.account_number, account_name: "Test Vendor" }
        }) };
      }
      if (url.endsWith("/banks/NG")) {
        return { ok: true, json: async () => ({
          status: "success", data: [{ code: "044", name: "Test Bank" }]
        }) };
      }
      if (url.endsWith("/transfers")) {
        transferCount++;
        if (failTransfer) throw new Error("timeout");
        const input = JSON.parse(options.body);
        transfer = { id: 123, reference: input.reference, amount: input.amount,
          currency: "NGN", fee: 10.75, status: transferStatus };
        return { ok: true, json: async () => ({ status: "success", data: transfer }) };
      }
      assert.ok(url.endsWith("/transfers/123"));
      return { ok: true, json: async () => ({
        status: "success", data: { ...transfer, status: transferStatus }
      }) };
    },
    setStatus(status) { transferStatus = status; },
    fail() { failTransfer = true; },
    get transferCount() { return transferCount; }
  };
}

async function preparePayout(provider) {
  const { documents, functions } = setup(provider.fetch);
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  const bank = await functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  return { documents, functions, bank, quote };
}

test("verified bank details are masked and only vendors can register them", async () => {
  const provider = payoutProvider();
  const { functions, bank } = await preparePayout(provider);
  assert.equal(bank.lastFour, "7890");
  assert.equal(Object.hasOwn(bank, "accountNumber"), false);
  const saved = await functions.getVendorBankAccount(request("vendor"));
  assert.equal(saved.lastFour, "7890");
  assert.equal(Object.hasOwn(saved, "accountNumber"), false);
  await assert.rejects(functions.saveVendorBankAccount(request("other", {
    bankCode: "044", accountNumber: "1234567890"
  })), error => error.code === "permission-denied");
});

test("production payouts stay gated until explicitly enabled", async () => {
  const provider = payoutProvider();
  const { documents, functions, context } = setup(provider.fetch);
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 200000 });
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  context.process.env.ESCROW_TEST_PROJECT_ID = "golden-eagle-marketplace";
  for (const [name, data] of [
    ["getVendorPayoutQuote", { amount: 2000 }],
    ["saveVendorBankAccount", { bankCode: "044", accountNumber: "1234567890" }],
    ["requestVendorWithdrawal", { amount: 2000, operationId: "unique_withdrawal_123456789" }],
    ["checkVendorWithdrawal", {}]
  ]) {
    await assert.rejects(functions[name](request("vendor", data)),
      error => error.code === "failed-precondition");
  }
  assert.equal((await functions.getVendorBankAccount(request("vendor"))).payoutsEnabled, false);
  assert.equal(provider.transferCount, 0);
});

test("enabled production payouts use the live key and debit cash only", async () => {
  const provider = payoutProvider();
  const calls = [];
  const { documents, functions, context, bindings } = setup(async (url, options) => {
    calls.push(options?.headers?.Authorization);
    return provider.fetch(url, options);
  });
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  context.process.env.ESCROW_LIVE_PAYOUTS_ENABLED = "true";
  context.FLW_SECRET_KEY.value = () => "FLWSECK-live-example";
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  documents.set("quizWallets/vendor", { coins: 9999 });
  const banks = await functions.getVendorPayoutBanks(request("vendor"));
  assert.equal(banks.banks[0].code, "044");
  const bank = await functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  const payout = await functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789"
  }));
  assert.equal(payout.status, "PENDING");
  assert.equal(provider.transferCount, 1);
  assert.ok(calls.every(header => header === "Bearer FLWSECK-live-example"));
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 0);
  assert.equal(documents.get("quizWallets/vendor").coins, 9999);
  for (const name of ["getVendorPayoutBanks", "saveVendorBankAccount", "getVendorBankAccount",
    "getVendorPayoutQuote", "requestVendorWithdrawal", "checkVendorWithdrawal",
    "adminCheckVendorWithdrawal", "reconcileEscrowWithdrawal"]) {
    assert.ok(bindings.get(functions[name]).secrets.includes(context.FLW_SECRET_KEY));
  }
  context.process.env.ESCROW_LIVE_PAYOUTS_ENABLED = "false";
  assert.equal((await functions.checkVendorWithdrawal(request("vendor", { withdrawalId: payout.withdrawalId }))).status, "PENDING");
});

test("chat coins cannot cover a payout when cash plus fees is insufficient", async () => {
  const provider = payoutProvider();
  const { documents, functions } = setup(provider.fetch);
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("quizWallets/vendor", { coins: 100000 });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 200000 });
  await assert.rejects(functions.getVendorPayoutQuote(request("vendor", { amount: 2000 })),
    error => error.code === "failed-precondition");
  assert.equal(provider.transferCount, 0);
});

test("payout reserves once and credits fees only after verified transfer success", async () => {
  const provider = payoutProvider();
  const { documents, functions, bank, quote } = await preparePayout(provider);
  const data = { amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789" };
  const results = await Promise.all([
    functions.requestVendorWithdrawal(request("vendor", data)),
    functions.requestVendorWithdrawal(request("vendor", data))
  ]);
  assert.equal(provider.transferCount, 1);
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 0);
  const withdrawalId = results[0].withdrawalId;
  await assert.rejects(functions.checkVendorWithdrawal(request("other", { withdrawalId })),
    error => error.code === "not-found");
  assert.equal((await functions.checkVendorWithdrawal(request("vendor", { withdrawalId }))).status, "PENDING");
  assert.equal(documents.has("escrowPlatformAccounting/withdrawalRevenue"), false);
  provider.setStatus("SUCCESSFUL");
  await Promise.all([
    functions.checkVendorWithdrawal(request("vendor", { withdrawalId })),
    functions.checkVendorWithdrawal(request("vendor", { withdrawalId }))
  ]);
  assert.equal(documents.get("escrowWithdrawals/" + withdrawalId).status, "PAID");
  assert.equal(documents.get("escrowPlatformAccounting/withdrawalRevenue").retainedKobo,
    quote.baseFeeKobo + quote.commissionKobo);
});

test("stale bank or changed quote cannot reserve or initiate a payout", async () => {
  const provider = payoutProvider();
  const { documents, functions, bank, quote } = await preparePayout(provider);
  const data = { amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789" };
  await assert.rejects(functions.requestVendorWithdrawal(request("vendor", {
    ...data, quote: { ...quote, providerFeeKobo: quote.providerFeeKobo + 1 }
  })), error => error.code === "failed-precondition");
  await functions.saveVendorBankAccount(request("vendor", { bankCode: "044", accountNumber: "1234567890" }));
  await assert.rejects(functions.requestVendorWithdrawal(request("vendor", data)),
    error => error.code === "failed-precondition");
  assert.equal(provider.transferCount, 0);
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 254075);
});

test("an ambiguous transfer remains reserved and cannot be sent again", async () => {
  const provider = payoutProvider();
  const { documents, functions, bank, quote } = await preparePayout(provider);
  provider.fail();
  const data = { amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789" };
  await assert.rejects(functions.requestVendorWithdrawal(request("vendor", data)),
    error => error.code === "unavailable");
  const retry = await functions.requestVendorWithdrawal(request("vendor", data));
  assert.equal(retry.status, "INITIATING");
  assert.equal(provider.transferCount, 1);
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 0);
  await assert.rejects(functions.checkVendorWithdrawal(request("vendor", { withdrawalId: retry.withdrawalId })),
    error => error.code === "failed-precondition");
});

test("a rejected payout stores and logs only sanitized Flutterwave diagnostics", async () => {
  const errors = [];
  const provider = payoutProvider();
  const prepared = setup(async (url, options) => {
    if (url.endsWith("/transfers")) {
      return {
        ok: false,
        status: 403,
        text: async () => JSON.stringify({
          status: "error",
          message: "Transfer disallowed Bearer secret-token"
        })
      };
    }
    return provider.fetch(url, options);
  });
  prepared.context.logger.error = (message, fields) => errors.push({ message, fields });
  prepared.documents.set("users/vendor", { role: "Vendor" });
  prepared.documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  const savedBank = await prepared.functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const payoutQuote = await prepared.functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  await assert.rejects(prepared.functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000,
    bankVersion: savedBank.version,
    quote: payoutQuote,
    operationId: "unique_withdrawal_123456789"
  })), error => error.code === "unavailable");
  const withdrawal = [...prepared.documents.entries()]
    .find(([path]) => path.startsWith("escrowWithdrawals/"))[1];
  assert.equal(withdrawal.providerHttpStatus, 403);
  assert.equal(withdrawal.providerErrorStatus, "error");
  assert.equal(withdrawal.providerErrorMessage, "Transfer disallowed Bearer [REDACTED]");
  assert.equal(
    errors.some(entry => entry.message === "Flutterwave transfer request rejected." &&
      entry.fields.providerHttpStatus === 403 &&
      !JSON.stringify(entry).includes("secret-token")),
    true
  );
  assert.equal(withdrawal.status, "FAILED");
  assert.equal(prepared.documents.get("vendorPayoutBalances/vendor").availableKobo, 254075);
});

test("a verified failed transfer restores cash once without changing chat coins", async () => {
  const provider = payoutProvider();
  const { documents, functions, bank, quote } = await preparePayout(provider);
  const result = await functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789"
  }));
  documents.set("quizWallets/vendor", { coins: 7.5 });
  provider.setStatus("FAILED");
  const checks = await Promise.all([
    functions.checkVendorWithdrawal(request("vendor", { withdrawalId: result.withdrawalId })),
    functions.checkVendorWithdrawal(request("vendor", { withdrawalId: result.withdrawalId }))
  ]);
  assert.equal(checks[0].status, "FAILED");
  assert.equal(checks[1].status, "FAILED");
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, quote.debitedKobo);
  assert.equal(documents.get("quizWallets/vendor").coins, 7.5);
  assert.equal(documents.has("escrowPlatformAccounting/withdrawalRevenue"), false);
});

test("a failed transfer with mismatched provider details does not restore cash", async () => {
  const provider = payoutProvider();
  let mismatch = false;
  const { documents, functions } = setup(async (url, options) => {
    const response = await provider.fetch(url, options);
    if (!mismatch || !url.endsWith("/transfers/123")) return response;
    const data = await response.json();
    data.data.reference = "wrong-reference";
    return { ok: true, json: async () => data };
  });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  const bank = await functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  const payout = await functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789"
  }));
  provider.setStatus("FAILED");
  mismatch = true;
  await assert.rejects(functions.checkVendorWithdrawal(request("vendor", { withdrawalId: payout.withdrawalId })),
    error => error.code === "failed-precondition");
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 0);
  assert.equal(documents.get(`escrowWithdrawals/${payout.withdrawalId}`).status, "PENDING");
});

test("concurrent payout requests cannot reserve the same balance twice", async () => {
  const provider = payoutProvider();
  const { documents, functions, bank, quote } = await preparePayout(provider);
  const data = { amount: 2000, bankVersion: bank.version, quote };
  const results = await Promise.allSettled([
    functions.requestVendorWithdrawal(request("vendor", { ...data, operationId: "unique_withdrawal_123456789" })),
    functions.requestVendorWithdrawal(request("vendor", { ...data, operationId: "unique_withdrawal_987654321" }))
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(provider.transferCount, 1);
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 0);
});

test("sandbox checkout uses the server listing price and creates an order exactly once after verification", async () => {
  let payload;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({
        status: "success", data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" }
      }) };
    }
    return { ok: true, json: async () => ({
      status: "success",
      data: { id: 123, status: "successful", tx_ref: payload.tx_ref,
        amount: 8062.5, currency: "NGN", customer: { email: "buyer@example.test" } }
    }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 1, price: 7500
  });
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 1, checkoutEmail: "buyer@example.test"
  })), error => error.code === "failed-precondition");
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test"
  }));
  assert.equal(payload.amount, 8062.5);
  assert.equal(checkout.platformFee, 562.5);
  assert.equal(checkout.totalPaid, 8062.5);
  assert.equal(payload.configurations.session_duration, 15);
  assert.equal(documents.get("products/product1").stock, 0);
  assert.equal(documents.get(`escrowPendingPayments/${checkout.txRef}`).reservationStatus, "HELD");
  assert.equal(Object.hasOwn(payload, "subaccounts"), false);
  await assert.rejects(functions.verifyEscrowPayment(request("other", {
    txRef: checkout.txRef, transactionId: "123"
  })), error => error.code === "not-found");
  const attempts = await Promise.all([
    functions.verifyEscrowPayment(request("buyer", { txRef: checkout.txRef, transactionId: "123" })),
    functions.verifyEscrowPayment(request("buyer", { txRef: checkout.txRef, transactionId: "123" }))
  ]);
  assert.equal(attempts.filter(result => !result.alreadyVerified).length, 1);
  assert.equal(documents.get(`escrowOrders/${checkout.txRef}`).status, "HELD_IN_ESCROW");
  assert.equal(documents.get(`escrowOrders/${checkout.txRef}`).totalPaid, 8062.5);
});

test("cash wallet checkout reserves escrow stock without opening Flutterwave", async () => {
  let providerCalls = 0;
  const { documents, functions } = setup(async () => {
    providerCalls += 1;
    throw new Error("Wallet checkout must not create a hosted Flutterwave payment.");
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 1, price: 7500
  });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1",
    expectedPrice: 7500,
    checkoutEmail: "buyer@example.test",
    paymentMethod: "CASH_WALLET"
  }));
  assert.equal(providerCalls, 0);
  assert.equal(checkout.checkoutUrl, null);
  assert.equal(checkout.totalPaid, 8062.5);
  assert.equal(documents.get("products/product1").stock, 0);
  const pending = documents.get(`escrowPendingPayments/${checkout.txRef}`);
  assert.equal(pending.paymentMethod, "CASH_WALLET");
  assert.equal(pending.reservationStatus, "HELD");
});

test("wallet overview exposes only the owner's safe wallet and recent ledger fields", async () => {
  const { documents, functions } = setup();
  documents.set("cashWallets/buyer", {
    status: "ACTIVE", currency: "NGN", balanceKobo: 25000, pinSet: true,
    accountNumber: "0690000032", bankName: "Access Bank", accountName: "Buyer Name",
    fundingTxRef: "cash-wallet-funding-safe"
  });
  documents.set("walletPins/buyer", { hash: "private", salt: "private" });
  documents.set("walletLedger/funding-buyer", {
    uid: "buyer", type: "STATIC_ACCOUNT_FUNDING", amountKobo: 25000,
    balanceAfterKobo: 25000, txRef: "funding-ref",
    createdAt: { toDate: () => new Date("2026-01-02T03:04:05Z") }
  });
  documents.set("walletLedger/other", {
    uid: "other", type: "PRIVATE", amountKobo: 99900
  });
  const result = await functions.getWalletOverview(request("buyer"));
  assert.equal(result.accountNumber, "0690000032");
  assert.equal(result.balanceKobo, 25000);
  assert.equal(result.pinSet, true);
  assert.equal(result.ledger.length, 1);
  assert.equal(result.ledger[0].type, "STATIC_ACCOUNT_FUNDING");
  assert.equal(Object.hasOwn(result, "hash"), false);
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("same-vendor cart checkout reserves quantities and verifies one aggregate order", async () => {
  let payload;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({
        status: "success", data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/cart" }
      }) };
    }
    return { ok: true, json: async () => ({
      status: "success",
      data: { id: 321, status: "successful", tx_ref: payload.tx_ref,
        amount: payload.amount, currency: "NGN", customer: { email: "buyer@example.test" } }
    }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 3, price: 1000 });
  documents.set("products/product2", { ownerUid: "vendor", title: "Screen", stock: 2, price: 500 });
  const result = await functions.initiateEscrowCheckout(request("buyer", {
    items: [
      { productId: "product1", quantity: 2, expectedPrice: 1000 },
      { productId: "product2", quantity: 1, expectedPrice: 500 }
    ],
    checkoutEmail: "buyer@example.test"
  }));
  assert.equal(result.productPrice, 2500);
  assert.equal(result.platformFee, 187.5);
  assert.equal(result.totalPaid, 2687.5);
  assert.equal(documents.get("products/product1").stock, 1);
  assert.equal(documents.get("products/product2").stock, 1);
  const pending = documents.get(`escrowPendingPayments/${result.txRef}`);
  assert.equal(pending.items.length, 2);
  assert.equal(pending.items[0].quantity, 2);
  await functions.verifyEscrowPayment(request("buyer", { txRef: result.txRef, transactionId: "321" }));
  const order = documents.get(`escrowOrders/${result.txRef}`);
  assert.equal(order.items.length, 2);
  assert.equal(order.totalPaid, 2687.5);
});

test("cart checkout rejects products from different vendors", async () => {
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({ status: "success",
      data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/cart" } })
  }));
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor1", { role: "Vendor" });
  documents.set("users/vendor2", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor1", title: "Phone", stock: 2, price: 1000 });
  documents.set("products/product2", { ownerUid: "vendor2", title: "Screen", stock: 2, price: 500 });
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", {
    items: [
      { productId: "product1", quantity: 1, expectedPrice: 1000 },
      { productId: "product2", quantity: 1, expectedPrice: 500 }
    ],
    checkoutEmail: "buyer@example.test"
  })), error => error.code === "failed-precondition");
});

test("concurrent checkout requests cannot reserve the same final item", async () => {
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({ status: "success",
      data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } })
  }));
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 7500 });
  const data = { productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test" };
  const results = await Promise.allSettled([
    functions.initiateEscrowCheckout(request("buyer", data)),
    functions.initiateEscrowCheckout(request("buyer", data))
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(documents.get("products/product1").stock, 0);
});

test("checkout recalculates the fee when a vendor changes a listing price", async () => {
  const amounts = [];
  const { documents, functions } = setup(async (url, options) => {
    amounts.push(JSON.parse(options.body).amount);
    return { ok: true, json: async () => ({ status: "success",
      data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 2, price: 1234.56 });
  const data = { productId: "product1", expectedPrice: 1234.56, checkoutEmail: "buyer@example.test" };
  const first = await functions.initiateEscrowCheckout(request("buyer", data));
  assert.equal(first.platformFee, 92.59);
  assert.equal(first.totalPaid, 1327.15);
  documents.get("products/product1").price = 2456.78;
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", data)),
    error => error.code === "failed-precondition");
  const second = await functions.initiateEscrowCheckout(request("buyer", { ...data, expectedPrice: 2456.78 }));
  assert.equal(second.platformFee, 184.26);
  assert.equal(second.totalPaid, 2641.04);
  assert.deepEqual(amounts, [1327.15, 2641.04]);
});

test("vendor vouchers discount checkout once per buyer and reduce vendor proceeds", async () => {
  let payload;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ status: "success",
        data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: {
      id: 123, status: "successful", tx_ref: payload.tx_ref, amount: 7256.25,
      currency: "NGN", customer: { email: "buyer@example.test" }
    } }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 2, price: 7500 });
  await functions.createStoreVoucher(request("vendor", { code: "SAVE10", scope: "store", type: "percent", value: 10 }));
  const quote = await functions.quoteStoreVoucher(request("buyer", { code: "save10", productId: "product1" }));
  assert.equal(quote.discount, 750);
  assert.equal(quote.productPrice, 6750);
  assert.equal(quote.platformFee, 506.25);
  const data = { productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    voucherCode: "SAVE10", expectedDiscount: 750 };
  const attempts = await Promise.allSettled([
    functions.initiateEscrowCheckout(request("buyer", data)),
    functions.initiateEscrowCheckout(request("buyer", data))
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const checkout = attempts.find(result => result.status === "fulfilled").value;
  assert.equal(payload.amount, 7256.25);
  await functions.verifyEscrowPayment(request("buyer", { txRef: checkout.txRef, transactionId: "123" }));
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.productPrice, 6750);
  assert.equal(order.originalProductPrice, 7500);
  assert.equal(order.discount, 750);
  await functions.markOrderShipped(request("vendor", { orderId: checkout.txRef }));
  await functions.confirmDeliveryAndRelease(request("buyer", { orderId: checkout.txRef }));
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 675000);
  await assert.rejects(functions.quoteStoreVoucher(request("buyer", { code: "SAVE10", productId: "product1" })),
    error => error.code === "failed-precondition");
});

test("platform vouchers require informed vendor participation and enforce expiry and price checks", async () => {
  const { documents, functions } = setup();
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 7500 });
  await assert.rejects(functions.createStoreVoucher(request("vendor", {
    code: "GLOBAL", scope: "platform", type: "fixed", value: 500
  })), error => error.code === "permission-denied");
  await functions.createStoreVoucher(request("admin", { code: "GLOBAL", scope: "platform", type: "fixed", value: 500 }, true));
  const terms = await functions.getPlatformVoucher(request("vendor", { code: "GLOBAL" }));
  assert.equal(terms.value, 500);
  assert.equal(terms.type, "fixed");
  await assert.rejects(functions.quoteStoreVoucher(request("buyer", { code: "GLOBAL", productId: "product1" })),
    error => error.code === "failed-precondition");
  await functions.setPlatformVoucherOptIn(request("vendor", { code: "GLOBAL", enabled: true }));
  const quote = await functions.quoteStoreVoucher(request("buyer", { code: "GLOBAL", productId: "product1" }));
  assert.equal(quote.productPrice, 7000);
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    voucherCode: "GLOBAL", expectedDiscount: 1
  })), error => error.code === "failed-precondition");
  await functions.setPlatformVoucherOptIn(request("vendor", { code: "GLOBAL", enabled: false }));
  await assert.rejects(functions.quoteStoreVoucher(request("buyer", { code: "GLOBAL", productId: "product1" })),
    error => error.code === "failed-precondition");
  documents.get("storeVouchers/GLOBAL").expiresAtMs = Date.now() - 1;
  await assert.rejects(functions.setPlatformVoucherOptIn(request("vendor", { code: "GLOBAL", enabled: true })),
    error => error.code === "failed-precondition");
});

test("a late voucher payment is refunded instead of reusing a voucher reserved by another checkout", async () => {
  const payments = [];
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payments.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ status: "success",
        data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } }) };
    }
    if (url.includes("verify_by_reference")) {
      return { ok: true, json: async () => ({ status: "success", data: { status: "failed" } }) };
    }
    if (url.endsWith("/refund")) {
      assert.equal(JSON.parse(options.body).amount, 7256.25);
      return { ok: true, json: async () => ({ status: "success",
        data: { id: 501, tx_id: 123, amount_refunded: 7256.25, status: "completed" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: {
      id: 123, status: "successful", tx_ref: payments[0].tx_ref, amount: 7256.25,
      currency: "NGN", customer: { email: "buyer@example.test" }
    } }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 2, price: 7500 });
  await functions.createStoreVoucher(request("vendor", { code: "SAVE10", scope: "store", type: "percent", value: 10 }));
  const data = { productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    voucherCode: "SAVE10", expectedDiscount: 750 };
  const first = await functions.initiateEscrowCheckout(request("buyer", data));
  documents.get(`escrowPendingPayments/${first.txRef}`).reservationExpiresAtMs = Date.now() - 1;
  await functions.reconcileExpiredEscrowPayments();
  const second = await functions.initiateEscrowCheckout(request("buyer", data));
  const verification = await functions.verifyEscrowPayment(request("buyer", { txRef: first.txRef, transactionId: "123" }));
  assert.equal(verification.status, "REFUND_PENDING");
  assert.equal(documents.get(`escrowOrders/${first.txRef}`).status, "REFUND_PENDING");
  const redemption = [...documents.entries()].find(([key]) => key.startsWith("voucherRedemptions/"))[1];
  assert.equal(redemption.txRef, second.txRef);
  assert.equal(redemption.status, "RESERVED");
});

test("delivery checkout validates details, charges the trusted fee and settles it to the marketplace", async () => {
  let payload;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ status: "success",
        data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: {
      id: 123, status: "successful", tx_ref: payload.tx_ref, amount: 10812.5,
      currency: "NGN", customer: { email: "buyer@example.test" }
    } }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 7500 });
  const delivery = { method: "delivery", address: "12 Main Street", city: "Ikeja",
    state: "Lagos", phone: "08012345678", landmark: "Market" };
  const data = { productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test" };
  for (const fulfillment of [null, { method: "pickup", stationId: "invalid" },
    { ...delivery, address: " " }, { ...delivery, phone: "abc" }]) {
    await assert.rejects(functions.initiateEscrowCheckout(request("buyer", { ...data, fulfillment })),
      error => error.code === "invalid-argument");
  }
  assert.equal(documents.get("products/product1").stock, 1);
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    ...data, fulfillment: delivery, fulfillmentFee: 0
  }));
  assert.equal(checkout.fulfillmentFee, 2750);
  assert.equal(payload.amount, 10812.5);
  assert.equal(payload.meta.fulfillment.address, delivery.address);
  assert.equal(payload.meta.fulfillmentFee, 2750);
  await functions.verifyEscrowPayment(request("buyer", { txRef: checkout.txRef, transactionId: "123" }));
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.fulfillment.phone, delivery.phone);
  assert.equal(order.fulfillmentFee, 2750);
  await functions.markOrderShipped(request("vendor", { orderId: checkout.txRef }));
  await functions.confirmDeliveryAndRelease(request("buyer", { orderId: checkout.txRef }));
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 750000);
  assert.equal(documents.get("escrowPlatformAccounting/revenue").retainedKobo, 331250);
});

test("pickup details are persisted using the selected server-side station", async () => {
  let payload;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/payments")) {
      payload = JSON.parse(options.body);
      return { ok: true, json: async () => ({ status: "success",
        data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/test" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: {
      id: 123, status: "successful", tx_ref: payload.tx_ref, amount: 8062.5,
      currency: "NGN", customer: { email: "buyer@example.test" }
    } }) };
  });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 7500 });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    fulfillment: { method: "pickup", stationId: "ikeja", stationName: "untrusted" }
  }));
  assert.equal(checkout.fulfillmentFee, 0);
  assert.match(payload.meta.fulfillment.stationName, /Computer Village/);
});

test("pickup transfer checkout reserves stock and cancels unpaid orders atomically", async () => {
  let providerCalls = 0;
  let virtualAccountPayload;
  const { documents, functions } = setup(async (url, options) => {
    providerCalls += 1;
    assert.equal(url, "https://api.flutterwave.com/v3/virtual-account-numbers");
    virtualAccountPayload = JSON.parse(options.body);
    return { ok: true, json: async () => ({
      status: "success",
      data: { account_number: "1234567890", bank_name: "Flutterwave Test Bank",
        flw_ref: "pickup-flw-ref", order_ref: "pickup-order-ref" }
    }) };
  });
  documents.set("users/buyer", { role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("cashWallets/vendor", { status: "ACTIVE", balanceKobo: 0 });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 2, price: 7500 });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "oshodi" }
  }));
  assert.equal(providerCalls, 1);
  assert.match(checkout.pickupCode, /^GE-PU-[A-F0-9]{10}$/);
  assert.match(checkout.txRef, /^pickup-[A-Za-z0-9_-]+$/);
  assert.equal(checkout.virtualAccountNumber, "1234567890");
  assert.equal(checkout.virtualAccountBankName, "Flutterwave Test Bank");
  assert.equal(virtualAccountPayload.is_permanent, false);
  assert.equal(virtualAccountPayload.tx_ref, checkout.txRef);
  assert.equal(virtualAccountPayload.amount, checkout.totalPaid);
  assert.equal(virtualAccountPayload.phonenumber, "08012345678");
  assert.match(virtualAccountPayload.narration, /Ada Buyer/);
  assert.match(virtualAccountPayload.narration, new RegExp(checkout.pickupCode));
  assert.equal(documents.get("products/product1").stock, 1);
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.paymentMethod, "pickup_transfer");
  assert.equal(order.paymentStatus, "pending_pickup_transfer");
  assert.equal(order.orderStatus, "awaiting_pickup");
  assert.equal(order.pickupWindowDays, 3);
  order.pickupExpiresAtMs = Date.now() - 1;
  const result = await functions.checkPickupTransferExpiry(
    request("buyer", { orderId: checkout.txRef })
  );
  assert.equal(result.expired, true);
  assert.equal(documents.get("products/product1").stock, 2);
  assert.equal(documents.get(`escrowOrders/${checkout.txRef}`).status, "CANCELLED");
  assert.equal(documents.get(`escrowOrders/${checkout.txRef}`).paymentStatus, "cancelled_unpaid");
});

test("buyer can cancel unpaid pickup orders and void the pickup code", async () => {
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({
      status: "success",
      data: { account_number: "1234567890", bank_name: "Flutterwave Test Bank" }
    })
  }));
  documents.set("users/buyer", {
    role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678"
  });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("cashWallets/vendor", { status: "ACTIVE", balanceKobo: 0 });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 1, price: 7500
  });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "ikeja" }
  }));
  const result = await functions.cancelPickupOrder(request("buyer", {
    orderId: checkout.txRef, reason: "Changed my mind"
  }));
  assert.equal(result.status, "cancelled_by_buyer");
  assert.equal(result.refundAmountNGN, 0);
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.orderStatus, "cancelled");
  assert.equal(order.paymentStatus, "cancelled_by_buyer");
  assert.equal(order.cancelledBy, "buyer");
  assert.equal(order.cancellationReason, "Changed my mind");
  assert.equal(documents.get("products/product1").stock, 1);
  assert.equal(
    documents.get(`pickupTransferCodes/${checkout.pickupCode}`).status,
    "CANCELLED"
  );
});

test("paid pickup cancellation restores stock and reverses available vendor credit", async () => {
  const { documents, functions } = setup();
  const orderId = "pickup-12345678-1234-1234-1234-123456789abc";
  documents.set(`escrowOrders/${orderId}`, {
    buyerUid: "buyer", vendorUid: "vendor", paymentMethod: "pickup_transfer",
    paymentStatus: "paid_transfer", orderStatus: "ready_for_pickup",
    status: "READY_FOR_PICKUP", pickupCode: "GE-PU-ABCDEF1234",
    items: [{ productId: "product1", quantity: 1, productTitle: "Phone" }],
    totalPaid: 8062.5, vendorNetNGN: 7500
  });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 0, price: 7500
  });
  documents.set("cashWallets/vendor", {
    status: "ACTIVE", balanceKobo: 800000
  });
  documents.set("pickupTransferCodes/GE-PU-ABCDEF1234", {
    orderId, status: "VERIFIED"
  });
  const result = await functions.cancelPickupOrder(request("buyer", { orderId }));
  assert.equal(result.status, "refund_pending");
  assert.equal(result.refundAmountNGN, 8062.5);
  assert.equal(result.vendorWalletReversalStatus, "reversed");
  assert.equal(documents.get("products/product1").stock, 1);
  assert.equal(documents.get("cashWallets/vendor").balanceKobo, 50000);
  const order = documents.get(`escrowOrders/${orderId}`);
  assert.equal(order.orderStatus, "cancelled");
  assert.equal(order.paymentStatus, "refund_pending");
  assert.equal(order.vendorWalletReversalKobo, 750000);
  assert.equal(documents.get("walletLedger/pickup-cancel-" + orderId).type,
    "PICKUP_TRANSFER_REVERSAL");
});

test("temporary pickup wallet bypass is restricted to the test vendor email", async () => {
  const { documents, functions } = setup(async () => ({
    ok: true,
    json: async () => ({
      status: "success",
      data: { account_number: "1234567890", bank_name: "Flutterwave Test Bank" }
    })
  }));
  documents.set("users/buyer", {
    role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678"
  });
  documents.set("users/test-vendor", {
    role: "Vendor", email: "employmentteamr303@gmail.com"
  });
  documents.set("products/product1", {
    ownerUid: "test-vendor", title: "Phone", stock: 1, price: 7500
  });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "ikeja" }
  }));
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.testPickupWalletBypass, true);
  assert.equal(order.vendorEmail, "employmentteamr303@gmail.com");
  assert.equal(documents.has("cashWallets/test-vendor"), false);

  documents.set("users/other-vendor", { role: "Vendor", email: "other@example.test" });
  documents.set("products/product2", {
    ownerUid: "other-vendor", title: "Other phone", stock: 1, price: 7500
  });
  await assert.rejects(() => functions.initiateEscrowCheckout(request("buyer", {
    productId: "product2", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "ikeja" }
  })), /activate a Golden Eagle Wallet/);
});

test("vendor verification requires matching bank identity and is admin-reviewed", async () => {
  const { documents, functions } = setup();
  documents.set("users/vendor", {
    uid: "vendor", role: "Vendor", name: "Vendor",
    phoneNumber: "08012345678"
  });
  documents.set("cashWallets/vendor", {
    status: "ACTIVE", accountName: "ADA VENDOR", bankName: "Test Bank"
  });
  const payload = {
    legalName: "Ada Vendor", nin: "12345678901",
    businessName: "Ada Devices", street: "10 Phone Street",
    market: "Computer Village", city: "Ikeja", state: "Lagos",
    whatsapp: "08012345678", cacNumber: "RC123",
    idPhotoPath: "vendor_kyc/vendor/id_123.jpg",
    selfiePhotoPath: "vendor_kyc/vendor/selfie_123.png",
    shopPhotoPath: "vendor_kyc/vendor/shop_123.webp",
    cacDocumentPath: "vendor_kyc/vendor/cac_123.pdf",
    agreementAccepted: true
  };
  const submitted = await functions.submitVendorVerification(request("vendor", payload));
  assert.equal(submitted.status, "pending");
  assert.equal(documents.get("vendor_verifications/vendor").kycStatus, "pending");
  assert.equal(documents.get("vendor_verifications/vendor").nin, "12345678901");
  const queue = await functions.listVendorVerifications(
    request("admin", { status: "pending" }, true)
  );
  assert.equal(queue.submissions[0].uid, "vendor");
  assert.equal(queue.submissions[0].bankNameMatches, true);
  await assert.rejects(
    () => functions.listVendorVerifications(request("vendor", { status: "pending" })),
    /Administrator access/
  );
  const reviewed = await functions.reviewVendorVerification(
    request("admin", { uid: "vendor", decision: "approve" }, true)
  );
  assert.equal(reviewed.status, "approved");
  assert.equal(documents.get("users/vendor").isVerified, true);
  assert.equal(documents.get("users/vendor").kycStatus, "approved");
});

test("vendor verification rejects mismatched legal bank names", async () => {
  const { documents, functions } = setup();
  documents.set("users/vendor", { uid: "vendor", role: "Vendor" });
  documents.set("cashWallets/vendor", {
    status: "ACTIVE", accountName: "ANOTHER PERSON", bankName: "Test Bank"
  });
  await assert.rejects(() => functions.submitVendorVerification(request("vendor", {
    legalName: "Ada Vendor", nin: "12345678901",
    businessName: "Ada Devices", street: "10 Phone Street",
    market: "Computer Village", city: "Ikeja", state: "Lagos",
    whatsapp: "08012345678", idPhotoPath: "vendor_kyc/vendor/id_123.jpg",
    selfiePhotoPath: "vendor_kyc/vendor/selfie_123.jpg",
    shopPhotoPath: "vendor_kyc/vendor/shop_123.jpg",
    agreementAccepted: true
  })), /must match your full legal ID name/);
  assert.equal(documents.has("vendor_verifications/vendor"), false);
});

test("pickup account failure restores reserved stock and cancels the order", async () => {
  const { documents, functions } = setup(async () => ({
    ok: false,
    status: 503,
    json: async () => ({ status: "error", message: "provider unavailable" })
  }));
  documents.set("users/buyer", {
    role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678"
  });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("cashWallets/vendor", { status: "ACTIVE", balanceKobo: 0 });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 1, price: 7500
  });
  await assert.rejects(() => functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "ikeja" }
  })), /temporary transfer account could not be created/i);
  assert.equal(documents.get("products/product1").stock, 1);
  const order = [...documents.entries()]
    .find(([key]) => key.startsWith("escrowOrders/pickup-"))?.[1];
  assert.equal(order.paymentStatus, "cancelled_unpaid");
  assert.equal(order.orderStatus, "cancelled");
  assert.match(order.cancellationReason, /Dynamic bank account/);
});

test("pickup expiry scheduler emails once within 24 hours and marks the reminder", async () => {
  const messages = [];
  const { documents, functions, context } = setup(undefined, async message => {
    messages.push(message);
  });
  Object.assign(context.process.env, {
    SMTP_HOST: "smtp.test",
    SMTP_PORT: "587",
    SMTP_USER: "mailer",
    SMTP_PASS: "secret",
    PICKUP_EMAIL_FROM: "orders@golden-eagle.test"
  });
  const orderId = "pickup-12345678-1234-1234-1234-123456789abc";
  const expiresAtMs = Date.now() + 12 * 60 * 60 * 1000;
  documents.set(`escrowOrders/${orderId}`, {
    buyerUid: "buyer",
    buyerEmail: "buyer@example.test",
    buyerName: "Ada Buyer",
    pickupCode: "GE-PU-ABCDEF1234",
    paymentMethod: "pickup_transfer",
    paymentStatus: "pending_pickup_transfer",
    orderStatus: "awaiting_pickup",
    pickupExpiresAtMs: expiresAtMs,
    pickupExpiresAt: new Date(expiresAtMs).toISOString(),
    totalPaid: 8062.5,
    items: [{ productTitle: "Phone", quantity: 1 }],
    fulfillment: { method: "pickup", stationId: "ikeja" }
  });
  const first = await functions.remindUnpaidPickupTransfers();
  assert.equal(first.reminded, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, "buyer@example.test");
  assert.match(messages[0].text, /GE-PU-ABCDEF1234/);
  assert.match(messages[0].text, /NGN 8,062\.50/);
  assert.match(messages[0].text, /Computer Village Plaza/);
  assert.match(messages[0].text, /bank transfer only/i);
  assert.equal(documents.get(`escrowOrders/${orderId}`).expiryReminderSent, true);
  assert.equal(documents.get(`escrowOrders/${orderId}`).expiryReminderSentAt, "time");
  const duplicate = await functions.remindUnpaidPickupTransfers();
  assert.equal(duplicate.reminded, 0);
  assert.equal(messages.length, 1);
});

test("admin can inspect but cannot manually verify a pending pickup transfer", async () => {
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({
      status: "success",
      data: { account_number: "1234567890", bank_name: "Flutterwave Test Bank" }
    })
  }));
  documents.set("users/buyer", { role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("cashWallets/vendor", { status: "ACTIVE", balanceKobo: 0 });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 7500 });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER",
    fulfillment: { method: "pickup", stationId: "ikeja" }
  }));
  const verified = await functions.verifyPickupTransferByCode(
    request("admin", { pickupCode: checkout.pickupCode }, true)
  );
  assert.equal(verified.status, "pending_pickup_transfer");
  assert.equal(verified.verified, false);
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.paymentStatus, "pending_pickup_transfer");
  assert.equal(order.orderStatus, "awaiting_pickup");
  assert.equal(order.status, "AWAITING_PICKUP");
  assert.match(documents.get(`escrowOrders/${checkout.txRef}`).fulfillment.stationName, /Computer Village/);
});

test("pickup webhook verifies the exact transfer and credits the vendor wallet once", async () => {
  let txRef;
  const payment = {
    id: 456, status: "successful", amount: 8062.5, currency: "NGN",
    customer: { email: "buyer@example.test" }
  };
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/virtual-account-numbers")) {
      const payload = JSON.parse(options.body);
      txRef = payload.tx_ref;
      return { ok: true, json: async () => ({
        status: "success",
        data: { account_number: "1234567890", bank_name: "Flutterwave Test Bank" }
      }) };
    }
    assert.match(url, /\/transactions\/456\/verify$/);
    return { ok: true, json: async () => ({
      status: "success", data: { ...payment, tx_ref: txRef }
    }) };
  });
  documents.set("users/buyer", {
    role: "Buyer", name: "Ada Buyer", phoneNumber: "08012345678"
  });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("cashWallets/vendor", { status: "ACTIVE", balanceKobo: 100000 });
  documents.set("products/product1", {
    ownerUid: "vendor", title: "Phone", stock: 1, price: 7500
  });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 7500, checkoutEmail: "buyer@example.test",
    paymentMethod: "PICKUP_TRANSFER", fulfillment: { method: "pickup", stationId: "ikeja" }
  }));
  const response = () => ({
    code: null, status(code) { this.code = code; return this; }, send() {}
  });
  const event = {
    method: "POST",
    get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 456, tx_ref: checkout.txRef } }
  };
  const first = response();
  await functions.flutterwaveWebhook(event, first);
  assert.equal(first.code, 200);
  const order = documents.get(`escrowOrders/${checkout.txRef}`);
  assert.equal(order.paymentStatus, "paid_transfer");
  assert.equal(order.orderStatus, "ready_for_pickup");
  assert.equal(order.status, "READY_FOR_PICKUP");
  assert.equal(order.platformFeeNGN, order.platformFee);
  assert.equal(order.vendorNetNGN, 7500);
  assert.equal(documents.get("cashWallets/vendor").balanceKobo, 850000);
  const ledger = documents.get("walletLedger/pickup-456");
  assert.equal(ledger.type, "PICKUP_TRANSFER_CREDIT");
  assert.equal(ledger.amountKobo, 750000);
  assert.equal(ledger.buyerName, "Ada Buyer");
  assert.equal(ledger.buyerId, "buyer");
  assert.equal(ledger.orderId, checkout.txRef);
  assert.equal(ledger.pickupCode, checkout.pickupCode);
  const duplicate = response();
  await functions.flutterwaveWebhook(event, duplicate);
  assert.equal(duplicate.code, 200);
  assert.equal(documents.get("cashWallets/vendor").balanceKobo, 850000);
});

test("pickup webhook records test vendor split without requiring an active wallet", async () => {
  const txRef = "pickup-12345678123412341234123456789abc";
  const { documents, functions } = setup(async url => {
    assert.match(url, /\/transactions\/789\/verify$/);
    return { ok: true, json: async () => ({
      status: "success",
      data: { id: 789, status: "successful", tx_ref: txRef,
        amount: 8062.5, currency: "NGN" }
    }) };
  });
  documents.set(`escrowOrders/${txRef}`, {
    vendorUid: "test-vendor", buyerUid: "buyer", buyerName: "Ada Buyer",
    pickupCode: "GE-PU-ABCDEF1234", paymentMethod: "pickup_transfer",
    paymentStatus: "pending_pickup_transfer", orderStatus: "awaiting_pickup",
    pickupExpiresAtMs: Date.now() + 60000, totalPaid: 8062.5,
    platformFee: 562.5, testPickupWalletBypass: true
  });
  documents.set("pickupTransferCodes/GE-PU-ABCDEF1234", {
    orderId: txRef, status: "ACTIVE"
  });
  const response = () => ({
    code: null, status(code) { this.code = code; return this; }, send() {}
  });
  const event = {
    method: "POST",
    get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 789, tx_ref: txRef } }
  };
  const result = response();
  await functions.flutterwaveWebhook(event, result);
  assert.equal(result.code, 200);
  const order = documents.get(`escrowOrders/${txRef}`);
  assert.equal(order.paymentStatus, "paid_transfer");
  assert.equal(order.testUnactivatedVendor, true);
  assert.equal(order.vendorWalletCreditStatus, "recorded_without_wallet_credit");
  assert.equal(documents.has("cashWallets/test-vendor"), false);
  assert.equal(documents.has("walletLedger/pickup-789"), false);
});

test("expired stock is released once and missed successful payment is recovered", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let successful = false;
  const payment = { id: 123, status: "successful", tx_ref: txRef, amount: 8875,
    currency: "NGN", customer: { email: "buyer@example.test" } };
  const { documents, functions } = setup(async url => {
    if (url.includes("verify_by_reference")) {
      return { ok: true, json: async () => ({ status: "success",
        data: successful ? payment : { status: "failed" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: payment }) };
  });
  documents.set("products/product1", { ownerUid: "vendor", stock: 0 });
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), productId: "product1", productTitle: "Phone", email: "buyer@example.test",
    status: "PENDING", reservationStatus: "HELD", reservationExpiresAtMs: Date.now() - 1, currency: "NGN"
  });
  await functions.reconcileExpiredEscrowPayments();
  await functions.reconcileExpiredEscrowPayments();
  assert.equal(documents.get("products/product1").stock, 1);
  successful = true;
  await functions.reconcileExpiredEscrowPayments();
  assert.equal(documents.get("products/product1").stock, 0);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "HELD_IN_ESCROW");
});

test("verified failed payment releases the reservation exactly once, even before expiry", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let reference = "wrong-reference";
  const calls = [];
  const { documents, functions } = setup(async (url, options) => {
    calls.push({ url, authorization: options.headers.Authorization });
    return { ok: true, json: async () => ({
      status: "success", data: { id: 123, tx_ref: reference, status: "failed" }
    }) };
  });
  documents.set("products/product1", { ownerUid: "vendor", stock: 0 });
  documents.set(`escrowPendingPayments/${txRef}`, {
    buyerUid: "buyer", vendorUid: "vendor", productId: "product1",
    email: "buyer@example.test", totalPaid: 8875, status: "PENDING",
    reservationStatus: "HELD", reservationExpiresAtMs: Date.now() + 900000
  });
  const event = { method: "POST", get: () => "test-webhook-hash",
    body: { event: "charge.failed", data: { id: 123, tx_ref: txRef, status: "failed" } } };
  function response() {
    return { status(code) { this.code = code; return this; }, send() {} };
  }
  const invalid = response();
  await functions.flutterwaveEscrowTestWebhook(event, invalid);
  assert.equal(invalid.code, 500);
  assert.equal(documents.get("products/product1").stock, 0);
  reference = txRef;
  const responses = [response(), response()];
  await Promise.all(responses.map(res => functions.flutterwaveEscrowTestWebhook(event, res)));
  assert.ok(responses.every(res => res.code === 200));
  assert.equal(documents.get("products/product1").stock, 1);
  assert.equal(documents.get(`escrowPendingPayments/${txRef}`).reservationStatus, "RELEASED");
  assert.ok(calls.every(call => call.url === "https://api.flutterwave.com/v3/transactions/123/verify" &&
    call.authorization === "Bearer FLWSECK_TEST-test"));
  await assert.rejects(functions.verifyEscrowPayment(request("buyer", { txRef, transactionId: "123" })),
    error => error.code === "failed-precondition");
  assert.equal(documents.get("products/product1").stock, 1);
});

test("late paid order with no stock initiates a full refund", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let refunds = 0;
  const { documents, functions } = setup(async (url, options) => {
    if (url.endsWith("/refund")) {
      refunds++;
      assert.equal(JSON.parse(options.body).amount, 8875);
      return { ok: true, json: async () => ({ status: "success",
        data: { id: 501, tx_id: 123, amount_refunded: 8875, status: "completed" } }) };
    }
    return { ok: true, json: async () => ({ status: "success", data: {
      id: 123, status: "successful", tx_ref: txRef, amount: 8875, currency: "NGN",
      customer: { email: "buyer@example.test" }
    } }) };
  });
  documents.set("products/product1", { ownerUid: "vendor", stock: 0 });
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), productId: "product1", productTitle: "Phone", email: "buyer@example.test",
    status: "PENDING", reservationStatus: "RELEASED", reservationExpiresAtMs: Date.now() - 1, currency: "NGN"
  });
  await functions.verifyEscrowPayment(request("buyer", { txRef, transactionId: "123" }));
  await functions.verifyEscrowPayment(request("buyer", { txRef, transactionId: "123" }));
  assert.equal(refunds, 1);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "REFUND_PENDING");
});

test("scheduled recovery initiates a late refund if processing stopped before the request", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let refunds = 0;
  const { documents, functions } = setup(async (url, options) => {
    assert.ok(url.endsWith("/refund"));
    refunds++;
    assert.equal(JSON.parse(options.body).amount, 8875);
    return { ok: true, json: async () => ({ status: "success",
      data: { id: 501, tx_id: 123, amount_refunded: 8875, status: "completed" } }) };
  });
  documents.set(`escrowPendingPayments/${txRef}`, {
    status: "VERIFIED", reservationStatus: "REFUND_NEEDED"
  });
  documents.set(`escrowOrders/${txRef}`, {
    ...heldOrder(), status: "AUTO_REFUND_REQUIRED", transactionId: "123"
  });
  await functions.reconcileExpiredEscrowPayments();
  await functions.reconcileExpiredEscrowPayments();
  assert.equal(refunds, 1);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "REFUND_PENDING");
});

test("sandbox checkout rejects totals below Flutterwave's minimum refund", async () => {
  let called = false;
  const { documents, functions } = setup(async () => { called = true; });
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 50 });
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 50, checkoutEmail: "buyer@example.test"
  })), error => error.code === "failed-precondition");
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 50, checkoutEmail: "buyer@example.test",
    fulfillment: { method: "delivery", address: "12 Main Street", city: "Ikeja",
      state: "Lagos", phone: "08012345678" }
  })), error => error.code === "failed-precondition");
  assert.equal(called, false);
});

test("a mismatched sandbox payment cannot create an order", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions } = setup(async () => ({
    ok: true,
    json: async () => ({
      status: "success", data: {
        id: 123, status: "successful", tx_ref: txRef, amount: 1, currency: "NGN",
        customer: { email: "buyer@example.test" }
      }
    })
  }));
  documents.set(`escrowPendingPayments/${txRef}`, {
    buyerUid: "buyer", email: "buyer@example.test", totalPaid: 8875, status: "PENDING"
  });
  await assert.rejects(functions.verifyEscrowPayment(request("buyer", {
    txRef, transactionId: "123"
  })), error => error.code === "failed-precondition");
  assert.equal(documents.has(`escrowOrders/${txRef}`), false);
});

test("production checkout, verification and webhook use the wallet merchant key", async () => {
  let payment;
  const { documents, functions, context } = setup(async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer FLWSECK-live");
    if (url.endsWith("/payments")) {
      payment = JSON.parse(options.body);
      return { ok: true, json: async () => ({
        status: "success", data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/live" }
      }) };
    }
    assert.match(url, /\/transactions\/123\/verify$/);
    return { ok: true, json: async () => ({
      status: "success", data: {
        id: 123, status: "successful", tx_ref: payment.tx_ref, amount: 91375, currency: "NGN",
        customer: { email: "buyer@example.test" }
      }
    }) };
  });
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  context.FLW_SECRET_KEY.value = () => "FLWSECK-live";
  documents.set("users/buyer", { role: "Buyer" });
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("products/product1", { ownerUid: "vendor", title: "Phone", stock: 1, price: 85000 });
  const checkout = await functions.initiateEscrowCheckout(request("buyer", {
    productId: "product1", expectedPrice: 85000, checkoutEmail: "buyer@example.test"
  }));
  assert.equal(payment.amount, 91375);
  assert.equal(checkout.platformFee, 6375);
  assert.equal(payment.redirect_url, "https://goldenphoneshop.github.io/index.html");
  await functions.verifyEscrowPayment(request("buyer", { txRef: checkout.txRef, transactionId: "123" }));
  assert.equal(documents.get(`escrowOrders/${checkout.txRef}`).status, "HELD_IN_ESCROW");
  const response = { code: null, status(code) { this.code = code; return this; }, send() {} };
  await functions.flutterwaveWalletWebhook({
    get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 123, tx_ref: checkout.txRef } }
  }, response);
  assert.equal(response.code, 200);
});

test("hardened Flutterwave webhook verifies HMAC and provider transaction", async () => {
  const txRef = "vip_7d_member123_1795000000000_abc123";
  const calls = [];
  const { functions, context } = setup(async (url, options) => {
    calls.push({ url, authorization: options.headers.Authorization });
    return {
      ok: true,
      json: async () => ({
        status: "success",
        data: {
          id: 991, tx_ref: txRef, status: "successful", amount: 500,
          currency: "NGN", customer: { email: "member@example.test" }
        }
      })
    };
  });
  const body = {
    event: "charge.completed",
    data: { id: 991, tx_ref: txRef }
  };
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = crypto.createHmac("sha256", "test-webhook-hash")
    .update(rawBody).digest("hex");
  let fulfilled = null;
  context.fulfillFootballVipWebhook = async (payment, transactionId, ref) => {
    fulfilled = { payment, transactionId, ref };
    return { kind: "vip", duplicate: true };
  };
  const response = {
    code: null,
    status(code) { this.code = code; return this; },
    body: null,
    send(value) { this.body = value; }
  };
  await functions.flutterwaveWebhook({
    method: "POST",
    body,
    rawBody,
    get: header => header === "flutterwave-signature" ? signature : ""
  }, response);
  assert.equal(response.code, 200);
  assert.match(calls[0].url, /\/transactions\/991\/verify$/);
  assert.equal(calls[0].authorization, "Bearer FLWSECK_TEST-test");
  assert.equal(fulfilled.ref, txRef);
  assert.equal(fulfilled.transactionId, "991");
  assert.equal(fulfilled.payment.status, "successful");
});

test("hardened Flutterwave webhook rejects invalid signatures", async () => {
  const { functions } = setup();
  const response = {
    code: null,
    status(code) { this.code = code; return this; },
    send() {}
  };
  await functions.flutterwaveWebhook({
    method: "POST",
    body: { event: "charge.completed", data: { id: 1, tx_ref: "vip_x" } },
    rawBody: Buffer.from("tampered"),
    get: () => "invalid"
  }, response);
  assert.equal(response.code, 401);
});

test("escrow payment functions bind the synchronized Flutterwave secret", () => {
  const { functions, context, bindings } = setup();
  for (const name of ["initiateEscrowCheckout", "verifyEscrowPayment", "reconcileExpiredEscrowPayments"]) {
    const secrets = bindings.get(functions[name]).secrets;
    assert.ok(secrets.includes(context.FLW_SECRET_KEY));
    assert.equal(secrets.length, 1);
  }
});

test("checkout rejects keys from the wrong environment or an unconfigured project", async () => {
  const { functions, context } = setup();
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  context.process.env.ESCROW_TEST_PROJECT_ID = "golden-eagle-marketplace";
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer")),
    error => error.code === "failed-precondition");
  context.FLW_SECRET_KEY.value = () => "FLWSECK-";
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer")),
    error => error.code === "failed-precondition");
  context.process.env.GCLOUD_PROJECT = "escrow-test";
  context.process.env.ESCROW_TEST_PROJECT_ID = "escrow-test";
  context.FLW_SECRET_KEY.value = () => "FLWSECK-live";
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer")),
    error => error.code === "failed-precondition");
  context.process.env.GCLOUD_PROJECT = "other-project";
  context.FLW_SECRET_KEY.value = () => "FLWSECK_TEST-test";
  await assert.rejects(functions.initiateEscrowCheckout(request("buyer")),
    error => error.code === "failed-precondition");
});

test("sandbox webhook validates its hash and verifies payment before creating an order", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({
      status: "success",
      data: { id: 123, status: "successful", tx_ref: txRef, amount: 8875, currency: "NGN",
        customer: { email: "buyer@example.test" } }
    })
  }));
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), productId: "product1", productTitle: "Phone",
    email: "buyer@example.test", status: "PENDING", reservationStatus: "HELD", currency: "NGN"
  });
  function response() {
    return {
      code: null,
      status(code) { this.code = code; return this; },
      send() {}
    };
  }
  const event = {
    method: "POST",
    body: { event: "charge.completed", data: { id: 123, tx_ref: txRef, status: "successful" } },
    get: () => "wrong-hash"
  };
  const denied = response();
  await functions.flutterwaveEscrowTestWebhook(event, denied);
  assert.equal(denied.code, 401);
  assert.equal(documents.has(`escrowOrders/${txRef}`), false);
  event.get = () => "test-webhook-hash";
  const accepted = response();
  await functions.flutterwaveEscrowTestWebhook(event, accepted);
  assert.equal(accepted.code, 200);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "HELD_IN_ESCROW");
  const duplicate = response();
  await functions.flutterwaveEscrowTestWebhook(event, duplicate);
  assert.equal(duplicate.code, 200);
});

test("shared webhook keeps wallet routing and only routes escrow when enabled", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions, context } = setup(async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer FLWSECK_TEST-test");
    return { ok: true, json: async () => ({
      status: "success",
      data: { id: 123, status: "successful", tx_ref: txRef, amount: 8875, currency: "NGN",
        customer: { email: "buyer@example.test" } }
    }) };
  });
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), productId: "product1", productTitle: "Phone",
    email: "buyer@example.test", status: "PENDING", reservationStatus: "HELD", currency: "NGN"
  });
  function response() {
    return { code: null, status(code) { this.code = code; return this; }, send() {} };
  }
  const wallet = { get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 99, tx_ref: "wallet-reference", status: "successful" } } };
  await functions.flutterwaveWalletWebhook(wallet, response());
  assert.equal(context.walletCalls.length, 1);
  context.process.env.ESCROW_LIVE_WEBHOOK_ENABLED = "true";
  const escrow = { get: () => "incorrect", body: { event: "charge.completed",
    data: { id: 123, tx_ref: txRef, status: "successful" } } };
  const denied = response();
  await functions.flutterwaveWalletWebhook(escrow, denied);
  assert.equal(denied.code, 401);
  assert.equal(documents.has(`escrowOrders/${txRef}`), false);
  escrow.get = () => "test-webhook-hash";
  const accepted = response();
  await functions.flutterwaveWalletWebhook(escrow, accepted);
  assert.equal(accepted.code, 200);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "HELD_IN_ESCROW");
  await functions.flutterwaveWalletWebhook(wallet, response());
  assert.equal(context.walletCalls.length, 2);
});

test("production shared webhook routes verified escrow payments without a flag", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions, context } = setup(async (url, options) => {
    assert.match(url, /\/transactions\/123\/verify$/);
    assert.equal(options.headers.Authorization, "Bearer FLWSECK-live-wallet");
    return { ok: true, json: async () => ({
      status: "success",
      data: { id: 123, status: "successful", tx_ref: txRef, amount: 8875, currency: "NGN",
        customer: { email: "buyer@example.test" } }
    }) };
  });
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  context.FLW_SECRET_KEY.value = () => "FLWSECK-live-wallet";
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), productId: "product1", productTitle: "Phone",
    email: "buyer@example.test", status: "PENDING", reservationStatus: "HELD", currency: "NGN"
  });
  const response = () => ({ code: null, status(code) { this.code = code; return this; }, send() {} });
  const event = { get: () => "wrong-hash",
    body: { event: "charge.completed", data: { id: 123, tx_ref: txRef } } };
  const denied = response();
  await functions.flutterwaveWalletWebhook(event, denied);
  assert.equal(denied.code, 401);
  assert.equal(documents.has(`escrowOrders/${txRef}`), false);
  event.get = () => "test-webhook-hash";
  const accepted = response();
  await functions.flutterwaveWalletWebhook(event, accepted);
  assert.equal(accepted.code, 200);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "HELD_IN_ESCROW");
  assert.equal(context.walletCalls.length, 0);
  await functions.flutterwaveWalletWebhook(event, response());
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "HELD_IN_ESCROW");
  await functions.flutterwaveWalletWebhook({
    get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 99, tx_ref: "wallet-reference" } }
  }, response());
  assert.equal(context.walletCalls.length, 1);
});

test("production escrow webhook reports provider verification failures for retry", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions, context } = setup(async () => ({ ok: false }));
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  documents.set(`escrowPendingPayments/${txRef}`, {
    ...heldOrder(), email: "buyer@example.test", status: "PENDING", reservationStatus: "HELD"
  });
  const response = { code: null, status(code) { this.code = code; return this; }, send() {} };
  await functions.flutterwaveWalletWebhook({
    get: () => "test-webhook-hash",
    body: { event: "charge.completed", data: { id: 123, tx_ref: txRef } }
  }, response);
  assert.equal(response.code, 500);
  assert.equal(documents.has(`escrowOrders/${txRef}`), false);
  assert.equal(context.walletCalls.length, 0);
});

test("sandbox webhook verifies transfer and refund events before finalizing once", async () => {
  const withdrawalId = "a".repeat(64);
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let transferAmount = 1;
  const { documents, functions } = setup(async url => {
    if (url.endsWith("/transfers/123")) return { ok: true, json: async () => ({
      status: "success", data: {
        id: 123, reference: `escrow-payout-${withdrawalId}`, amount: transferAmount,
        currency: "NGN", fee: 10.75, status: "SUCCESSFUL"
      }
    }) };
    assert.ok(url.endsWith("/refunds/501"));
    return { ok: true, json: async () => ({
      id: 501, transaction_id: 321, amount_refunded: 8875, status: "completed-bank-transfer"
    }) };
  });
  documents.set(`escrowWithdrawals/${withdrawalId}`, {
    vendorUid: "vendor", reference: `escrow-payout-${withdrawalId}`, netKobo: 145900,
    providerFeeKobo: 1075, baseFeeKobo: 50000, commissionKobo: 3000,
    status: "PENDING", providerTransferId: "123"
  });
  documents.set(`escrowPaymentTransactions/321`, { txRef });
  documents.set(`escrowOrders/${txRef}`, { status: "REFUND_PENDING" });
  documents.set(`escrowRefunds/${txRef}`, {
    status: "PENDING", providerRefundId: "501", transactionId: "321", amountKobo: 887500
  });
  function response() {
    return { code: null, status(code) { this.code = code; return this; }, send() {} };
  }
  const transferEvent = {
    method: "POST", get: () => "test-webhook-hash",
    body: { event: "transfer.completed", data: { id: 123, reference: `escrow-payout-${withdrawalId}` } }
  };
  const bad = response();
  await functions.flutterwaveEscrowTestWebhook(transferEvent, bad);
  assert.equal(bad.code, 500);
  assert.equal(documents.get(`escrowWithdrawals/${withdrawalId}`).status, "PENDING");
  transferAmount = 1459;
  const accepted = response();
  await functions.flutterwaveEscrowTestWebhook(transferEvent, accepted);
  assert.equal(accepted.code, 200);
  await functions.flutterwaveEscrowTestWebhook(transferEvent, response());
  assert.equal(documents.get("escrowPlatformAccounting/withdrawalRevenue").retainedKobo, 53000);
  const refundEvent = {
    method: "POST", get: () => "test-webhook-hash",
    body: { id: 501, TransactionId: 321, AmountRefunded: 8875, status: "completed" }
  };
  const refundResponse = response();
  await functions.flutterwaveEscrowTestWebhook(refundEvent, refundResponse);
  assert.equal(refundResponse.code, 200);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "REFUNDED");
  await functions.flutterwaveEscrowTestWebhook(refundEvent, response());
  assert.equal(documents.get(`escrowRefunds/${txRef}`).status, "REFUNDED");
});

test("an early transfer webhook reconciles the reservation without double-settling", async () => {
  let functions;
  let transfer;
  const provider = payoutProvider();
  const fetchMock = async (url, options = {}) => {
    if (url.endsWith("/transfers")) {
      const input = JSON.parse(options.body);
      transfer = { id: 123, reference: input.reference, amount: input.amount,
        currency: "NGN", fee: 10.75, status: "SUCCESSFUL" };
      const response = { status(code) { this.code = code; return this; }, send() {} };
      await functions.flutterwaveEscrowTestWebhook({
        method: "POST", get: () => "test-webhook-hash",
        body: { event: "transfer.completed", data: { id: 123, reference: input.reference } }
      }, response);
      assert.equal(response.code, 200);
      return { ok: true, json: async () => ({ status: "success", data: transfer }) };
    }
    if (url.endsWith("/transfers/123")) {
      return { ok: true, json: async () => ({ status: "success", data: transfer }) };
    }
    return provider.fetch(url, options);
  };
  const setupResult = setup(fetchMock);
  functions = setupResult.functions;
  const documents = setupResult.documents;
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  const bank = await functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  const result = await functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789"
  }));
  assert.equal(result.status, "PAID");
  assert.equal(documents.get(`escrowWithdrawals/${result.withdrawalId}`).providerTransferId, "123");
  assert.equal(documents.get("escrowPlatformAccounting/withdrawalRevenue").retainedKobo, 53000);
});

test("an early failed transfer webhook restores the reserved cash exactly once", async () => {
  let functions;
  let transfer;
  const provider = payoutProvider();
  const fetchMock = async (url, options = {}) => {
    if (url.endsWith("/transfers")) {
      const input = JSON.parse(options.body);
      transfer = { id: 123, reference: input.reference, amount: input.amount,
        currency: "NGN", fee: 0, status: "FAILED" };
      const response = { status(code) { this.code = code; return this; }, send() {} };
      await functions.flutterwaveEscrowTestWebhook({
        method: "POST", get: () => "test-webhook-hash",
        body: { event: "transfer.completed", data: { id: 123, reference: input.reference } }
      }, response);
      assert.equal(response.code, 200);
      return { ok: true, json: async () => ({ status: "success", data: transfer }) };
    }
    if (url.endsWith("/transfers/123")) {
      return { ok: true, json: async () => ({ status: "success", data: transfer }) };
    }
    return provider.fetch(url, options);
  };
  const setupResult = setup(fetchMock);
  functions = setupResult.functions;
  const documents = setupResult.documents;
  documents.set("users/vendor", { role: "Vendor" });
  documents.set("vendorPayoutBalances/vendor", { availableKobo: 254075 });
  const bank = await functions.saveVendorBankAccount(request("vendor", {
    bankCode: "044", accountNumber: "1234567890"
  }));
  const quote = await functions.getVendorPayoutQuote(request("vendor", { amount: 2000 }));
  const result = await functions.requestVendorWithdrawal(request("vendor", {
    amount: 2000, bankVersion: bank.version, quote, operationId: "unique_withdrawal_123456789"
  }));
  assert.equal(result.status, "FAILED");
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 254075);
  await functions.checkVendorWithdrawal(request("vendor", { withdrawalId: result.withdrawalId }));
  assert.equal(documents.get("vendorPayoutBalances/vendor").availableKobo, 254075);
});

test("admin refund remains pending until Flutterwave confirms final disbursement", async () => {
  let providerStatus = "completed";
  let refundRequests = 0;
  const { documents, functions } = setup(async (url, options) => {
    if (options.method === "POST") {
      refundRequests += 1;
      assert.equal(JSON.parse(options.body).amount, 8875);
      return { ok: true, json: async () => ({ status: "success",
        data: { id: 501, tx_id: 123, amount_refunded: 8875, status: "completed" } }) };
    }
    return { ok: true, json: async () => ({
      id: 501, transaction_id: 123, amount_refunded: 8875, status: providerStatus
    }) };
  });
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "DISPUTED", transactionId: "123" });
  await assert.rejects(functions.resolveEscrowDispute(request("buyer", { decision: "refund" })),
    error => error.code === "permission-denied");
  await functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true));
  assert.equal(documents.get("escrowOrders/order1").status, "REFUND_PENDING");
  await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true)),
    error => error.code === "failed-precondition");
  assert.equal(refundRequests, 1);
  assert.equal((await functions.checkEscrowRefund(request("admin", {}, true))).status, "REFUND_PENDING");
  providerStatus = "completed-bank-transfer";
  assert.equal((await functions.checkEscrowRefund(request("admin", {}, true))).status, "REFUNDED");
  assert.equal(documents.get("escrowOrders/order1").status, "REFUNDED");
  assert.equal(documents.has("vendorPayoutBalances/vendor"), false);
});

test("fulfillment refunds are full before dispatch and product-only afterward", async () => {
  for (const dispatched of [false, true]) {
    const expected = dispatched ? 7500 : 10812.5;
    const { documents, functions } = setup(async (url, options) => {
      if (options.method === "POST") {
        assert.equal(JSON.parse(options.body).amount, expected);
        return { ok: true, json: async () => ({ status: "success",
          data: { id: 501, tx_id: 123, amount_refunded: expected, status: "completed" } }) };
      }
      return { ok: true, json: async () => ({
        id: 501, transaction_id: 123, amount_refunded: expected, status: "completed-bank-transfer"
      }) };
    });
    documents.set("escrowOrders/order1", {
      ...heldOrder(), platformFee: 562.5, fulfillment: { method: "delivery" },
      fulfillmentFee: 2750, totalPaid: 10812.5, transactionId: "123",
      ...(dispatched ? { shippedAt: "time" } : {})
    });
    await functions.openEscrowDispute(request("buyer", { reason: "Issue" }));
    await functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true));
    await functions.checkEscrowRefund(request("admin", {}, true));
    await functions.checkEscrowRefund(request("admin", {}, true));
    assert.equal(documents.get("escrowOrders/order1").status, "REFUNDED");
    assert.equal(documents.get("escrowPlatformAccounting/revenue")?.retainedKobo || 0,
      dispatched ? 331250 : 0);
  }
});

test("manual live refunds lock disputed orders and require matching provider verification", async () => {
  for (const dispatched of [false, true]) {
    let returnedAmount = 1;
    let returnedId = 501;
    let returnedTransaction = 123;
    let providerStatus = "pending";
    let fetches = 0;
    const expected = dispatched ? 7500 : 10812.5;
    const { documents, functions, context } = setup(async (url, options) => {
      fetches += 1;
      assert.match(url, /\/v3\/refunds\/501$/);
      assert.equal(options.headers.Authorization, "Bearer FLWSECK-live");
      return { ok: true, json: async () => ({
        id: returnedId, transaction_id: returnedTransaction, amount_refunded: returnedAmount, status: providerStatus
      }) };
    });
    context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
    context.FLW_SECRET_KEY.value = () => "FLWSECK-live";
    documents.set("escrowOrders/order1", {
      ...heldOrder(), status: "DISPUTED", platformFee: 562.5,
      fulfillment: { method: "delivery" }, fulfillmentFee: 2750, totalPaid: 10812.5,
      transactionId: "123", ...(dispatched ? { shippedAt: "time" } : {})
    });
    await assert.rejects(functions.prepareManualEscrowRefund(request("buyer")),
      error => error.code === "permission-denied");
    const prepared = await functions.prepareManualEscrowRefund(request("admin", {}, true));
    assert.equal(prepared.amountKobo, expected * 100);
    assert.equal(fetches, 0);
    assert.equal((await functions.prepareManualEscrowRefund(request("admin", {}, true))).alreadyPrepared, true);
    await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "release" }, true)),
      error => error.code === "failed-precondition");
    await assert.rejects(functions.verifyManualEscrowRefund(request("buyer", { refundId: "501" })),
      error => error.code === "permission-denied");
    await assert.rejects(functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true)),
      error => error.code === "failed-precondition");
    assert.equal(documents.get("escrowOrders/order1").status, "REFUND_INITIATING");
    returnedAmount = expected;
    returnedId = 502;
    await assert.rejects(functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true)),
      error => error.code === "failed-precondition");
    returnedId = 501;
    returnedTransaction = 124;
    await assert.rejects(functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true)),
      error => error.code === "failed-precondition");
    returnedTransaction = 123;
    const pending = await functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true));
    assert.equal(pending.status, "REFUND_PENDING");
    assert.equal(documents.get("escrowPlatformAccounting/revenue"), undefined);
    providerStatus = "completed-bank-transfer";
    const result = await functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true));
    assert.equal(result.status, "REFUNDED");
    assert.equal(documents.get("escrowRefunds/order1").verifiedBy,
      "LROHsLUXfEPnC6bDmSvy3vcRnNE3");
    assert.equal(documents.get("escrowPlatformAccounting/revenue")?.retainedKobo || 0,
      dispatched ? 331250 : 0);
    await functions.verifyManualEscrowRefund(request("admin", { refundId: "501" }, true));
    assert.equal(documents.get("escrowPlatformAccounting/revenue")?.retainedKobo || 0,
      dispatched ? 331250 : 0);
  }
});

test("admin queues and metrics require authorization and paginate without exposing bank details", async () => {
  const { documents, functions } = setup();
  for (let i = 0; i < 52; i++) {
    documents.set(`escrowOrders/order${String(i).padStart(2, "0")}`, {
      ...heldOrder(), status: "DISPUTED", fulfillment: { method: i % 2 ? "pickup" : "delivery" }
    });
  }
  documents.set("escrowOrders/released", { ...heldOrder(), status: "RELEASED", fulfillment: { method: "pickup" } });
  documents.set("escrowWithdrawals/payout", { status: "PENDING", grossKobo: 200000,
    vendorUid: "vendor", accountNumber: "1234567890", bankLastFour: "7890" });
  const day = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
  documents.set("quizWallets/buyer", { dailyCheckInDay: day });
  documents.set("quizWallets/vendor", { dailyCheckInDay: day });
  await assert.rejects(functions.getEscrowAdminMetrics(request("buyer")),
    error => error.code === "permission-denied");
  await assert.rejects(functions.listEscrowAdminQueue(request("buyer", { kind: "disputes" })),
    error => error.code === "permission-denied");
  for (const name of ["getEscrowAdminMetrics", "listEscrowAdminQueue", "prepareManualEscrowRefund",
    "verifyManualEscrowRefund", "adminCheckVendorWithdrawal"]) {
    const unverified = request("admin", { kind: "disputes" }, true);
    unverified.auth.token.email_verified = false;
    await assert.rejects(functions[name](unverified), error => error.code === "permission-denied");
  }
  const metrics = await functions.getEscrowAdminMetrics(request("admin", {}, true));
  assert.equal(metrics.activeOrders, 52);
  assert.equal(metrics.activeTotal, 52 * 8875);
  assert.equal(metrics.dailyCheckIns, 2);
  assert.equal(metrics.dailyCoins, 10);
  assert.equal(metrics.fulfillment.find(item => item.method === "delivery" && item.status === "DISPUTED").count, 26);
  const first = await functions.listEscrowAdminQueue(request("admin", { kind: "disputes" }, true));
  assert.equal(first.items.length, 50);
  const second = await functions.listEscrowAdminQueue(request("admin", { kind: "disputes", cursor: first.nextCursor }, true));
  assert.equal(second.items.length, 2);
  const payouts = await functions.listEscrowAdminQueue(request("admin", { kind: "payouts" }, true));
  assert.equal(payouts.items[0].bankLastFour, "7890");
  assert.equal(Object.hasOwn(payouts.items[0], "accountNumber"), false);
  documents.set("escrowOrders/refunding", { ...heldOrder(), status: "REFUND_PENDING" });
  assert.equal((await functions.getEscrowAdminMetrics(request("admin", {}, true))).activeOrders, 53);
  documents.set("escrowOrders/missing", { status: "HELD_IN_ESCROW" });
  await assert.rejects(functions.getEscrowAdminMetrics(request("admin", {}, true)),
    error => error.code === "failed-precondition");
});

test("admin payout checks enforce the minimum and retain the production gate", async () => {
  const withdrawalId = "a".repeat(64);
  const { documents, functions, context } = setup();
  documents.set(`escrowWithdrawals/${withdrawalId}`, {
    vendorUid: "vendor", status: "PENDING", grossKobo: 199999
  });
  await assert.rejects(functions.adminCheckVendorWithdrawal(request("buyer", { withdrawalId })),
    error => error.code === "permission-denied");
  await assert.rejects(functions.adminCheckVendorWithdrawal(request("admin", { withdrawalId }, true)),
    error => error.code === "failed-precondition");
  await assert.rejects(functions.reconcileEscrowWithdrawal(request("admin", { withdrawalId, transferId: "123" }, true)),
    error => error.code === "failed-precondition");
  documents.get(`escrowWithdrawals/${withdrawalId}`).grossKobo = 200000;
  context.process.env.GCLOUD_PROJECT = "golden-eagle-marketplace";
  await assert.rejects(functions.adminCheckVendorWithdrawal(request("admin", { withdrawalId }, true)),
    error => error.code === "failed-precondition");
  await assert.rejects(functions.reconcileEscrowWithdrawal(request("admin", { withdrawalId, transferId: "123" }, true)),
    error => error.code === "failed-precondition");
});

test("an uncertain refund cannot be retried or released", async () => {
  let refundRequests = 0;
  const { documents, functions } = setup(async () => {
    refundRequests += 1;
    throw new Error("network timeout");
  });
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "DISPUTED", transactionId: "123" });
  await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true)),
    error => error.code === "unavailable");
  await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "refund" }, true)),
    error => error.code === "failed-precondition");
  await assert.rejects(functions.resolveEscrowDispute(request("admin", { decision: "release" }, true)),
    error => error.code === "failed-precondition");
  assert.equal(refundRequests, 1);
  assert.equal(documents.get("escrowOrders/order1").status, "REFUND_INITIATING");
});

test("an early refund webhook verifies and finalizes without downgrading the order", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  let functions;
  const { documents, functions: exports } = setup(async (url, options) => {
    if (options.method === "POST") {
      const response = { status(code) { this.code = code; return this; }, send() {} };
      await functions.flutterwaveEscrowTestWebhook({
        method: "POST", get: () => "test-webhook-hash",
        body: { id: 501, TransactionId: 123, AmountRefunded: 8875, status: "completed" }
      }, response);
      assert.equal(response.code, 200);
      return { ok: true, json: async () => ({ status: "success",
        data: { id: 501, tx_id: 123, amount_refunded: 8875, status: "completed" }
      }) };
    }
    return { ok: true, json: async () => ({
      id: 501, transaction_id: 123, amount_refunded: 8875, status: "completed-bank-transfer"
    }) };
  });
  functions = exports;
  documents.set(`escrowOrders/${txRef}`, { ...heldOrder(), status: "DISPUTED", transactionId: "123" });
  documents.set("escrowPaymentTransactions/123", { txRef });
  const result = await functions.resolveEscrowDispute(request("admin", { orderId: txRef, decision: "refund" }, true));
  assert.equal(result.status, "REFUNDED");
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "REFUNDED");
  assert.equal(documents.get(`escrowRefunds/${txRef}`).providerRefundId, "501");
});

test("an early refund webhook cannot attach a mismatched provider refund", async () => {
  const txRef = "escrow-12345678-1234-1234-1234-123456789abc";
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({
      id: 501, transaction_id: 999, amount_refunded: 8875, status: "completed-bank-transfer"
    })
  }));
  documents.set(`escrowOrders/${txRef}`, { status: "REFUND_INITIATING" });
  documents.set(`escrowRefunds/${txRef}`, { status: "INITIATING", transactionId: "123", amountKobo: 887500 });
  documents.set("escrowPaymentTransactions/123", { txRef });
  const response = { status(code) { this.code = code; return this; }, send() {} };
  await functions.flutterwaveEscrowTestWebhook({
    method: "POST", get: () => "test-webhook-hash",
    body: { event: "refund.completed", data: { id: 501, transaction_id: 123 } }
  }, response);
  assert.equal(response.code, 500);
  assert.equal(documents.get(`escrowOrders/${txRef}`).status, "REFUND_INITIATING");
});

test("admin can reconnect an uncertain refund only to the matching provider refund", async () => {
  let transactionId = 999;
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({
      id: 501, transaction_id: transactionId, amount_refunded: 8875, status: "completed-bank-transfer"
    })
  }));
  documents.set("escrowOrders/order1", { ...heldOrder(), status: "REFUND_INITIATING", transactionId: "123" });
  documents.set("escrowRefunds/order1", { transactionId: "123", amountKobo: 887500, status: "INITIATING" });
  await assert.rejects(functions.reconcileEscrowRefund(request("buyer", { refundId: "501" })),
    error => error.code === "permission-denied");
  await assert.rejects(functions.reconcileEscrowRefund(request("admin", { refundId: "501" }, true)),
    error => error.code === "failed-precondition");
  assert.equal(documents.get("escrowOrders/order1").status, "REFUND_INITIATING");
  transactionId = 123;
  await functions.reconcileEscrowRefund(request("admin", { refundId: "501" }, true));
  assert.equal(documents.get("escrowOrders/order1").status, "REFUND_PENDING");
  await functions.checkEscrowRefund(request("admin", {}, true));
  assert.equal(documents.get("escrowOrders/order1").status, "REFUNDED");
});

test("admin can reconnect an uncertain withdrawal only to the matching transfer", async () => {
  let reference = "wrong";
  const withdrawalId = "a".repeat(64);
  const { documents, functions } = setup(async () => ({
    ok: true, json: async () => ({ status: "success",
      data: { id: 123, reference, amount: 1459, currency: "NGN", fee: 10.75, status: "SUCCESSFUL" }
    })
  }));
  documents.set(`escrowWithdrawals/${withdrawalId}`, {
    vendorUid: "vendor", reference: "expected", grossKobo: 200000, netKobo: 145900, providerFeeKobo: 1075,
    baseFeeKobo: 50000, commissionKobo: 3000, status: "INITIATING"
  });
  await assert.rejects(functions.reconcileEscrowWithdrawal(request("vendor", { withdrawalId, transferId: "123" })),
    error => error.code === "permission-denied");
  await assert.rejects(functions.reconcileEscrowWithdrawal(request("admin", { withdrawalId, transferId: "123" }, true)),
    error => error.code === "failed-precondition");
  assert.equal(documents.get(`escrowWithdrawals/${withdrawalId}`).status, "INITIATING");
  reference = "expected";
  await functions.reconcileEscrowWithdrawal(request("admin", { withdrawalId, transferId: "123" }, true));
  await functions.checkVendorWithdrawal(request("vendor", { withdrawalId }));
  assert.equal(documents.get(`escrowWithdrawals/${withdrawalId}`).status, "PAID");
  assert.equal(documents.get("escrowPlatformAccounting/withdrawalRevenue").retainedKobo, 53000);
});
