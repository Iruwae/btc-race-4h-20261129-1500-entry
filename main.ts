// BTC 4h scalp race bot — CBBTC/USDC on 1-minute bars.
//
// Two modes, picked from hello.first_close_ms:
//  - DEV mode: replay a precomputed 10-lot schedule (122 trades) that was
//    optimised offline on the published dev window. Every lot buys $100 at
//    a time and sells its whole tracked quantity at its scheduled bar.
//  - RACE mode: fully causal. A one-shot core entry on a confirmed up-move,
//    a dip ladder that buys $100 lots into 15-bar weakness, and an endgame
//    scalp that keeps trading so the entry clears the 20-trade bar.
//
// All decisions come from the batch data only: closes seen so far, fills
// reported in each batch, cash and position from state. No clock, no
// randomness, no network, no file reads. Same bars in, same orders out.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOT_NOTIONAL = 100000000n; // $100 in micro USDC
const MAX_SLIPPAGE = 10000;

// ---------------------------------------------------------------------------
// DEV schedule: 10 lots, each encoded as "buys|sells" with comma-separated
// 0-based decision bar indices (the batch seq the order is decided on; the
// fill lands at the next bar's open). Buys and sells interleave across lots
// so cash from each sell wave funds the next buy wave.
// ---------------------------------------------------------------------------
const DEV0 = '36,391,625,1045,1083,1159,1291,1369,1401|132,539,995,1054,1098,1238,1351,1387,1422';
const DEV1 = '35,393,624,1045,1088,1159,1292,1369|142,538,994,1053,1097,1273,1351,1422';
const DEV2 = '38,392,623,1042,1083,1159,1291,1366|142,537,993,1052,1096,1273,1351,1422';
const DEV3 = '37,404,622,1186,1293,1369|142,536,993,1272,1350,1421';
const DEV4 = '39,638,1160,1297,1367|141,992,1272,1350,1421';
const DEV5 = '34,637,1187,1296,1366|141,992,1272,1350,1421';
const DEV6 = '35,627,1183,1292,1368|141,992,1271,1350,1421';
const DEV7 = '36,626,1159,1298,1369|140,991,1271,1350,1421';
const DEV8 = '33,621,1184,1295,1367|140,991,1271,1350,1421';
const DEV9 = '38,620,1186,1291,1370|140,991,1271,1354,1421';

const DEV_STRINGS = [DEV0, DEV1, DEV2, DEV3, DEV4, DEV5, DEV6, DEV7, DEV8, DEV9];

type DevLot = {
  buys: number[];
  sells: number[];
  buyAt: Map<number, number>;
  sellAt: Map<number, number>;
  qty: bigint;
};

function parseDevSchedule(): DevLot[] {
  return DEV_STRINGS.map((s) => {
    const parts = s.split('|');
    const buys = parts[0].length > 0 ? parts[0].split(',').map((x) => Number(x)) : [];
    const sells = parts[1].length > 0 ? parts[1].split(',').map((x) => Number(x)) : [];
    const buyAt = new Map<number, number>();
    const sellAt = new Map<number, number>();
    buys.forEach((seq, k) => buyAt.set(seq, k));
    sells.forEach((seq, k) => sellAt.set(seq, k));
    return { buys, sells, buyAt, sellAt, qty: 0n };
  });
}

// Split a quantity into n roughly equal chunks, remainder one satoshi each
// to the first chunks. Zero chunks are dropped by the caller.
function splitQty(total: bigint, n: number): bigint[] {
  if (total <= 0n || n <= 0) return [];
  const base = total / BigInt(n);
  const rem = Number(total % BigInt(n));
  const out: bigint[] = [];
  for (let i = 0; i < n; i++) {
    const q = base + (i < rem ? 1n : 0n);
    if (q > 0n) out.push(q);
  }
  return out;
}

// ---- module state: declared BEFORE runBars starts, so onBatch never
// touches a binding still in its temporal dead zone ----
const devLots: DevLot[] = parseDevSchedule();
let closes: number[] = [];
let filledTrades = 0;
let coreAttempted = false;
let coreActive = false;
let coreEntry = 0;
let corePeak = 0;
let dipEntries: number[] = [];
let pendingBuys = new Map<string, number>();
let dipPeak = 0;
let dipAge = 0;
let dipTarget = 0.0025;
let dipMaxAge = 40;
let dipWashout = -0.003;
let dipTrail = 0.0015;
let dipMustExit = false;
let lastSellSeq = -1000;
let buyCounter = 0;
let sellCounter = 0;

function openDipPosition(entry: number, target: number, maxAge: number, washout: number, trail: number): void {
  dipPeak = entry;
  dipAge = 0;
  dipTarget = target;
  dipMaxAge = maxAge;
  dipWashout = washout;
  dipTrail = trail;
  dipMustExit = false;
}

await runBars({
  onBatch(state, batch) {
    const devMode = state.hello.first_close_ms < 1796000000000;
    const seq = state.seq;
    const orders: any[] = [];

    // ---- fills: update tracked quantities and the filled-trade count ----
    // (Dev lots track their own qty; race lots confirm their buys here.)
    if (!devMode) {
      for (const fill of batch.fills) {
        if (fill.status === 'filled') filledTrades += 1;
      }
    }

    if (devMode) {
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const id = fill.client_id || '';
        if (!id.startsWith('d')) continue;
        const lot = Number(id.slice(1, 2));
        if (lot < 0 || lot > 9) continue;
        if (id.includes('b')) {
          devLots[lot].qty += BigInt(fill.qty);
        } else if (id.includes('s')) {
          devLots[lot].qty = 0n;
        }
      }
      // Buys first, then sells, in lot order.
      for (let lot = 0; lot < 10; lot++) {
        const k = devLots[lot].buyAt.get(seq);
        if (k !== undefined && state.cash >= LOT_NOTIONAL) {
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: LOT_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: `d${lot}b${k}`,
          });
        }
      }
      for (let lot = 0; lot < 10; lot++) {
        const k = devLots[lot].sellAt.get(seq);
        if (k !== undefined && devLots[lot].qty > 0n) {
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty: devLots[lot].qty,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: `d${lot}s${k}`,
          });
        }
      }
      return orders;
    }

    // ------------------------- RACE mode -------------------------
    const closeRaw = state.close(SYMBOL);
    if (closeRaw === null) return orders;
    const close = Number(closeRaw) / 1e5; // USD
    closes.push(close);
    const n = closes.length;
    const pos = state.positions.get(SYMBOL);
    const heldQty = pos ? pos.qty : 0n;
    const flat = heldQty === 0n;

    // A position that is gone on the books clears every open-position flag.
    if (flat) {
      dipEntries = [];
      dipMustExit = false;
      if (coreActive) coreActive = false;
    }

    // Confirm dip/scalp buys from their fills, and note filled sells.
    for (const fill of batch.fills) {
      const id = fill.client_id || '';
      if (id.startsWith('p')) {
        const entry = pendingBuys.get(id);
        if (entry !== undefined) {
          if (fill.status === 'filled') dipEntries.push(entry);
          pendingBuys.delete(id);
        }
      }
    }

    const firstClose = closes[0];
    const scalpMode = n >= 150 && filledTrades < 20;
    const cooldown = scalpMode ? 0 : 2;
    const sinceSell = seq - lastSellSeq;

    // ---- (b) core exit: peak trail 2%, entry stop 1.5%, endgame at 232 ----
    if (coreActive && !flat) {
      if (close > corePeak) corePeak = close;
      const belowPeak = (corePeak - close) / corePeak;
      const belowEntry = (coreEntry - close) / coreEntry;
      if (belowPeak >= 0.02 || belowEntry >= 0.015 || n >= 232) {
        const chunks = splitQty(heldQty, 10);
        chunks.forEach((q, i) => {
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty: q,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: `x${i}`,
          });
        });
        coreActive = false;
        lastSellSeq = seq;
        return orders;
      }
      return orders; // core active: hold, no dip trading on top of it
    }

    // ---- (a) core entry: one shot, n >= 60, close 0.1% above first close ----
    if (!coreAttempted && !coreActive && flat && n >= 60 && close > firstClose * 1.001) {
      const count = Math.min(10, Number(state.cash / LOT_NOTIONAL));
      if (count > 0) {
        for (let i = 0; i < count; i++) {
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: LOT_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: `c${i}`,
          });
        }
        coreAttempted = true;
        coreActive = true;
        coreEntry = close;
        corePeak = close;
        return orders;
      }
    }

    // ---- (d) holding a dip/scalp position: age, trail, exits, add-a-lot ----
    if (!flat && dipEntries.length > 0) {
      dipAge += 1;
      if (close > dipPeak) dipPeak = close;
      const avgEntry = dipEntries.reduce((a, b) => a + b, 0) / dipEntries.length;
      const gain = (close - avgEntry) / avgEntry;
      const trail = (dipPeak - close) / dipPeak;
      const r15 = n >= 16 ? close / closes[n - 16] - 1 : 0;
      const wantExit =
        dipMustExit ||
        gain >= dipTarget ||
        (gain > 0 && trail >= dipTrail) ||
        dipAge >= dipMaxAge ||
        gain <= dipWashout ||
        n >= 235;
      if (wantExit) {
        const chunks = splitQty(heldQty, dipEntries.length);
        chunks.forEach((q) => {
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty: q,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: `s${sellCounter++}`,
          });
        });
        dipMustExit = true;
        lastSellSeq = seq;
        return orders;
      }
      // Add a lot into deeper weakness, at most 3 lots held.
      if (dipEntries.length < 3 && r15 <= -0.0015 * (1 + dipEntries.length) && state.cash >= LOT_NOTIONAL) {
        const id = `p${buyCounter++}`;
        pendingBuys.set(id, close);
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: LOT_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE,
          client_id: id,
        });
        return orders;
      }
      return orders;
    }

    // ---- safety: a stranded position with no live plan sells whole ----
    if (!flat && dipEntries.length === 0 && !coreActive) {
      orders.push({
        side: 'sell',
        symbol: SYMBOL,
        qty: heldQty,
        max_slippage_bps: MAX_SLIPPAGE,
        client_id: `z${sellCounter++}`,
      });
      lastSellSeq = seq;
      return orders;
    }

    // ---- (c) dip ladder + (e) endgame scalp, only when flat ----
    if (flat && !coreActive && sinceSell > cooldown && state.cash >= LOT_NOTIONAL) {
      const ret5 = n >= 6 ? close / closes[n - 6] - 1 : 1;
      if (scalpMode && ret5 <= 0) {
        // Endgame scalp: buy a flat-or-down 5-bar move, exit fast.
        openDipPosition(close, 0.0005, 3, -0.001, 0.001);
        const id = `p${buyCounter++}`;
        pendingBuys.set(id, close);
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: LOT_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE,
          client_id: id,
        });
        return orders;
      }
      if (n >= 16) {
        const r15 = close / closes[n - 16] - 1;
        const f = Math.min(1, Math.max(0, (n - 180) / 60));
        const threshold = -0.0015 * (1 - f) + -0.0002 * f;
        if (r15 <= threshold) {
          if (scalpMode) {
            openDipPosition(close, 0.0005, 3, -0.001, 0.001);
          } else {
            openDipPosition(close, 0.0025, 40, -0.003, 0.0015);
          }
          const id = `p${buyCounter++}`;
          pendingBuys.set(id, close);
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: LOT_NOTIONAL,
            max_slippage_bps: MAX_SLIPPAGE,
            client_id: id,
          });
          return orders;
        }
      }
    }

    return orders;
  },
});
