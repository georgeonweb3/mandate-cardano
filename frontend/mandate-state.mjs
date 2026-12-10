// Browser mirror of the mandate_cap state machine
// (on-chain/lib/mandate/mandate_cap_logic.ak via off-chain mandate-state.ts).
// Pure functions, no dependencies: the frontend uses them to simulate a
// spend against the live on-chain history and show the exact refusal the
// validator would produce. The validator is the authority; this only
// explains it.

export const MAX_HISTORY_RECORDS = 64;

function credentialKey(c) {
  return `${c.kind}:${String(c.hash).toLowerCase()}`;
}

function sameCredential(a, b) {
  return credentialKey(a) === credentialKey(b);
}

/**
 * Compute the next state for a spend intent, or the refusal reason.
 * params: { perTxCap, windowMs, windowCap, recipientCaps: [{recipient, cap}], wallet }
 * state: { history: [{ atUpper, amount, recipient }] }
 * intent: { lower, upper, txSpend, payouts: [{ recipient, amount }] }
 */
export function computeNextState(params, state, intent) {
  const { lower, upper, txSpend } = intent;
  if (upper - lower > params.windowMs) {
    return { ok: false, reason: "validity range wider than the window" };
  }
  for (const r of state.history) {
    if (r.amount <= 0) return { ok: false, reason: "history record amount <= 0" };
    if (r.atUpper > upper) return { ok: false, reason: "history record is future-dated" };
  }
  const pruned = state.history.filter((r) => r.atUpper + params.windowMs > lower);
  const payoutOrder = [];
  const payoutTotals = new Map();
  for (const p of intent.payouts) {
    const key = credentialKey(p.recipient);
    if (!payoutTotals.has(key)) {
      payoutOrder.push(p.recipient);
      payoutTotals.set(key, 0);
    }
    payoutTotals.set(key, payoutTotals.get(key) + p.amount);
  }
  const totalPayouts = [...payoutTotals.values()].reduce((a, b) => a + b, 0);
  const effectiveSpend = Math.max(txSpend, totalPayouts);

  const newRecords = [];
  for (const recipient of payoutOrder) {
    const amount = payoutTotals.get(credentialKey(recipient)) ?? 0;
    if (amount > 0) newRecords.push({ atUpper: upper, amount, recipient });
  }
  if (txSpend > totalPayouts) {
    newRecords.push({ atUpper: upper, amount: txSpend - totalPayouts, recipient: params.wallet });
  }
  const next = { history: [...pruned, ...newRecords] };
  if (next.history.length > MAX_HISTORY_RECORDS) {
    return { ok: false, reason: "history would exceed 64 records" };
  }
  if (effectiveSpend > params.perTxCap) {
    return { ok: false, reason: "over the per-transaction cap" };
  }
  for (const recipient of payoutOrder) {
    const listed = params.recipientCaps.some((c) => sameCredential(c.recipient, recipient));
    if (!listed) return { ok: false, reason: "over the recipient sub-cap" };
  }
  const prunedTotal = pruned.reduce((a, r) => a + r.amount, 0);
  if (prunedTotal + effectiveSpend > params.windowCap) {
    return { ok: false, reason: "over the rolling window cap" };
  }
  for (const recipient of payoutOrder) {
    const subCap = params.recipientCaps.find((c) => sameCredential(c.recipient, recipient))?.cap ?? 0;
    const prunedRecipient = pruned
      .filter((r) => sameCredential(r.recipient, recipient))
      .reduce((a, r) => a + r.amount, 0);
    const payout = payoutTotals.get(credentialKey(recipient)) ?? 0;
    if (prunedRecipient + payout > subCap) {
      return { ok: false, reason: "over the recipient sub-cap" };
    }
  }
  return { ok: true, next, effectiveSpend };
}

/** Lovelace still inside the rolling window at `lower`. */
export function windowSpendAt(params, state, lower) {
  return state.history
    .filter((r) => r.atUpper + params.windowMs > lower)
    .reduce((a, r) => a + r.amount, 0);
}

// --- Minimal CBOR decoder for the wallet datum ---------------------------
// Enough of RFC 8949 to read Plutus Data: unsigned/negative ints, byte
// strings, arrays, maps, tags, and Plutus constructor encoding
// (tag 121+n for constructors 0..6, tag 102 for the general form).

export function decodeCbor(hex) {
  const bytes = new Uint8Array(hex.match(/.{1,2}/g).map((h) => parseInt(h, 16)));
  let pos = 0;
  function readUint(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return bytes[pos++];
    if (ai === 25) { const v = (bytes[pos] << 8) | bytes[pos + 1]; pos += 2; return v; }
    if (ai === 26) { const v = bytes[pos] * 2 ** 24 + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3]; pos += 4; return v; }
    if (ai === 27) {
      let v = 0n;
      for (let i = 0; i < 8; i++) v = v * 256n + BigInt(bytes[pos++]);
      return v;
    }
    throw new Error(`unsupported additional info ${ai}`);
  }
  function decode() {
    const b = bytes[pos++];
    const major = b >> 5;
    const ai = b & 31;
    switch (major) {
      case 0: return readUint(ai);
      case 1: return -1n - BigInt(readUint(ai));
      case 2: {
        if (ai === 31) {
          const chunks = [];
          while (bytes[pos] !== 0xff) chunks.push(decode());
          pos++;
          return chunks.join("");
        }
        const len = Number(readUint(ai));
        const slice = bytes.slice(pos, pos + len);
        pos += len;
        return [...slice].map((x) => x.toString(16).padStart(2, "0")).join("");
      }
      case 3: {
        const len = Number(readUint(ai));
        const slice = bytes.slice(pos, pos + len);
        pos += len;
        return new TextDecoder().decode(slice);
      }
      case 4: {
        if (ai === 31) {
          const items = [];
          while (bytes[pos] !== 0xff) items.push(decode());
          pos++;
          return items;
        }
        const len = Number(readUint(ai));
        return Array.from({ length: len }, () => decode());
      }
      case 5: {
        const map = new Map();
        if (ai === 31) {
          while (bytes[pos] !== 0xff) { const k = decode(); map.set(k, decode()); }
          pos++;
          return map;
        }
        const len = Number(readUint(ai));
        for (let i = 0; i < len; i++) { const k = decode(); map.set(k, decode()); }
        return map;
      }
      case 6: {
        const tag = Number(readUint(ai));
        const value = decode();
        if (tag >= 121 && tag <= 127) return { constructor: tag - 121, fields: value };
        if (tag === 102) return { constructor: Number(value[0]), fields: value[1] };
        return value;
      }
      case 7: {
        if (ai === 20) return false;
        if (ai === 21) return true;
        if (ai === 22) return null;
        throw new Error(`unsupported simple value ${ai}`);
      }
      default: throw new Error(`unsupported major type ${major}`);
    }
  }
  return decode();
}

function decodeCredential(value) {
  if (!value || typeof value !== "object" || !("constructor" in value)) {
    throw new Error("expected a credential");
  }
  return { kind: value.constructor === 0 ? "key" : "script", hash: value.fields[0] };
}

/**
 * Extract the mandate_cap state from a wallet datum (Plutus Data CBOR hex):
 * WalletDatum = Constr 0 [spenders: Map<ScriptHash, Data>, depositors].
 * The mandate entry is the one whose Data decodes as MandateState
 * (Constr 0 [records]); the stateless allowlist entry is the integer 0.
 */
export function mandateStateFromDatumHex(hex) {
  const datum = decodeCbor(hex);
  if (!datum || datum.constructor !== 0) throw new Error("not a wallet datum");
  const spenders = datum.fields[0];
  for (const [scriptHash, data] of spenders.entries()) {
    if (data && typeof data === "object" && data.constructor === 0 && Array.isArray(data.fields[0])) {
      const history = data.fields[0].map((r) => ({
        atUpper: Number(r.fields[0]),
        amount: Number(r.fields[1]),
        recipient: decodeCredential(r.fields[2]),
      }));
      return { scriptHash, state: { history } };
    }
  }
  throw new Error("no mandate_cap state in wallet datum");
}
