function toMinorUnits(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const amount = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return null;
  const [whole, fraction = ""] = amount.split(".");
  const minorUnits = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return Number.isSafeInteger(minorUnits) ? minorUnits : null;
}

function verifyBakongTransaction(transaction, subscription, merchantAccount) {
  if (!transaction || typeof transaction !== "object") {
    return { valid: false, reason: "missing_transaction" };
  }

  if (
    typeof transaction.hash !== "string" ||
    !transaction.hash.trim() ||
    transaction.hash.trim().length > 100
  ) {
    return { valid: false, reason: "missing_transaction_hash" };
  }

  if (
    typeof transaction.toAccountId !== "string" ||
    !merchantAccount ||
    transaction.toAccountId.trim().toLowerCase() !== merchantAccount.trim().toLowerCase()
  ) {
    return { valid: false, reason: "recipient_mismatch" };
  }

  if (
    typeof transaction.currency !== "string" ||
    transaction.currency.toUpperCase() !== String(subscription.currency || "").toUpperCase()
  ) {
    return { valid: false, reason: "currency_mismatch" };
  }

  const transactionAmount = toMinorUnits(transaction.amount);
  const expectedAmount = toMinorUnits(subscription.amount);
  if (transactionAmount === null || expectedAmount === null || transactionAmount !== expectedAmount) {
    return { valid: false, reason: "amount_mismatch" };
  }

  return { valid: true, transactionHash: transaction.hash.trim() };
}

module.exports = { verifyBakongTransaction };
