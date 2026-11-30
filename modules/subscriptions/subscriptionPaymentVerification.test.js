const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyBakongTransaction } = require("./subscriptionPaymentVerification");

const now = Date.UTC(2026, 0, 1, 12);
const subscription = {
  amount: "0.01",
  currency: "USD",
  created_at: new Date(now - 60_000),
  qr_expires_at: new Date(now + 120_000),
};
const transaction = {
  hash: "bakong-transaction-reference",
  toAccountId: "merchant@bank",
  amount: 0.01,
  currency: "USD",
  createDateMs: now - 30_000,
  acknowledgeDateMs: now - 20_000,
};

test("accepts a valid transaction without assuming its hash equals the QR MD5", () => {
  assert.deepEqual(
    verifyBakongTransaction(transaction, subscription, "MERCHANT@BANK"),
    { valid: true, transactionHash: transaction.hash },
  );
});

test("rejects a payment sent to another account", () => {
  assert.equal(
    verifyBakongTransaction({ ...transaction, toAccountId: "another@bank" }, subscription, "merchant@bank").reason,
    "recipient_mismatch",
  );
});

test("rejects amount and currency mismatches", () => {
  assert.equal(
    verifyBakongTransaction({ ...transaction, amount: 0.02 }, subscription, "merchant@bank").reason,
    "amount_mismatch",
  );
  assert.equal(
    verifyBakongTransaction({ ...transaction, currency: "KHR" }, subscription, "merchant@bank").reason,
    "currency_mismatch",
  );
  assert.equal(
    verifyBakongTransaction({ ...transaction, amount: "1e-2" }, subscription, "merchant@bank").reason,
    "amount_mismatch",
  );
});

test("rejects missing transaction references", () => {
  assert.equal(
    verifyBakongTransaction({ ...transaction, hash: "" }, subscription, "merchant@bank").reason,
    "missing_transaction_hash",
  );
});

test("accepts Bakong-confirmed payments even if provider timestamps differ from the QR clock", () => {
  const result = verifyBakongTransaction(
    { ...transaction, createDateMs: now + 190_000, acknowledgeDateMs: now + 200_000 },
    subscription,
    "merchant@bank",
  );
  assert.deepEqual(result, { valid: true, transactionHash: transaction.hash });
});
