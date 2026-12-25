// Clean Pump.fun 6H paper trading — probe-and-pyramid with a big-coin dip sleeve.
//
// What the dev replay taught (128k events, 1222 coins, 35 completions — every completion was a
// single-slot bundle to 85 SOL, unreachable after the 2-slot latency):
//   * Price is a deterministic function of the real SOL reserve (real 5 -> ~1.43x, 10 -> 1.85x,
//     20 -> 2.89x, 40 -> 5.67x), so "multiple" and "reserve" are the same signal.
//   * The median coin that reaches 5 SOL peaks only ~1.4x above that point, then collapses
//     (median -29% within 30 min). Holding is death; exits must be fast and mechanical.
//   * Creator share of buy volume and early sell share are the strongest quality filters:
//     creator share < 15% and almost no sells yet roughly double the mean peak ratio.
//   * Size is rationed by the harness: one batch's buys on a coin may spend at most 1% of its
//     real reserve, so concentration in a proven coin is built fill by fill across batches,
//     never in one order. Adding only while the position is already up >= 12% and price is
//     within 6% of its peak keeps adds on winners instead of averaging into dumps.
//
// Sleeve A (probe-and-pyramid): tiny 0.03 SOL probes on fresh coins that just proved demand
// (real reserve 6-14 SOL inside 60 s, creator share <= 22%, sell share <= 3%), bank 60% at
// +50%, trail the rest 12% (20% after the second bank), hard-stop at -18%, recycle stagnant
// probes after 180 s. Winners get pyramided batch by batch up to 15% of the coin's real
// reserve / 50% of equity.
// Sleeve B (big-coin dip): one reserved slot for a coin with >= 55 SOL real reserve that has
// dipped 20-45% from a >= 3x peak with buy flow returning; sized to 4% of reserve, banked at
// +35%, trailed 10%.
// Guardrail pace: the entry needs round trips on >= 20 coins; if the pace falls behind a
// 23-coin / 6 h schedule after hour two, sleeve A filters loosen until it catches up.
// Buys carry a tight 3% slippage cap (a rejected order costs nothing, so this is a free
// option against chasing a price that ran during the latency); sells are wide open so an
// exit is never refused. Deterministic: no clock, no randomness — event timestamps only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE = 0.0125; // 95 bps protocol + 30 bps creator
const P0 = 30e9 / 1.073e15; // launch price, lamports per token unit

// Sleeve A entry
const A_MAX_AGE = 60;
const A_RES_LO = 6.0;
const A_RES_HI = 14.0;
const A_MULT_HI = 3.5;
const A_CREATOR_SHARE = 0.22;
const A_SELL_SHARE = 0.03;
const A_MIN_BUYERS = 2;
const A_MAX_SELLERS = 3;
const A_ENTRY_DIP_MAX = 0.35;
const PROBE_SOL = 0.03;
// Pyramiding
const ADD_VM_MIN = 1.12;
const ADD_FLOW = 0.6; // recent sell volume <= 0.6 * recent buy volume
const ADD_DPEAK = 0.94; // price within 6% of position peak
const TARGET_FRAC = 0.5;
const POS_ALPHA = 0.15;
const MAX_POS_SOL = 5.0;
// Exits (sleeve A)
const TRAIL = 0.12;
const TRAIL2 = 0.2;
const TRAIL_ACT = 1.1;
const HARD_STOP = 0.82;
const TP1 = 1.5;
const TP1_FRAC = 0.6;
const TP2 = 2.5;
const TP2_FRAC = 0.4;
const TP3 = 5.0;
const TP3_FRAC = 0.4;
const STAG_SEC = 180;
const STAG_MULT = 1.03;
const MAX_HOLD = 3600;
const FLOW_EXIT = 1.6;
// Sleeve B (big-coin dip)
const B_RES = 9999.0; // dip sleeve disabled: in dev grading it bled 0.96 SOL of curve fees churn-adding into falling coins and cut net PnL from +1.60 to +0.76
const B_PEAK = 3.0;
const B_DIP_LO = 0.2;
const B_DIP_HI = 0.45;
const B_AGE = 3600;
const B_BUYERS = 15;
const B_ALPHA = 0.04;
const B_TARGET_FRAC = 0.25;
const B_TP1 = 1.35;
const B_TRAIL = 0.1;
const B_STAG = 1800;
const B_HARD = 0.82;
// Shared
const REENTRY_COOL = 300;
const RECENT_K = 14;
const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 10000;
const CASH_RESERVE_SOL = 0.2;
const MIN_ORDER_SOL = 0.01;

interface MintStats {
  created: number;
  creator: string;
  buyers: Set<string>;
  sellers: Set<string>;
  buyVol: number;
  sellVol: number;
  creatorBuy: number;
  vols: number[];
  peakMult: number;
  recVs: number;
  recVt: number;
  recReal: number;
  dSol: number;
  dTok: number;
  complete: boolean;
}

interface PosMeta {
  sleeve: 'A' | 'B';
  entryTs: number;
  peakPrice: number;
  peakVm: number;
  tp: number;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PosMeta>();
const blacklist = new Map<string, number>();
const roundTripped = new Set<string>();
let startTs = 0;
let lastTs = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Math.max(1, Number(vt));
}

// Effective reserves: recorded reserves shifted by our own net flow (the engine's offset
// model). state.curves cannot be used for this: the SDK overwrites shifted marks with
// unshifted event reserves whenever the mint trades in a batch.
function effPrice(m: MintStats): number {
  return (m.recVs + m.dSol) / Math.max(1, m.recVt + m.dTok);
}
function effRealSol(m: MintStats): number {
  return (m.recReal + m.dSol) / SOL;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'sell') roundTripped.add(fill.mint);
      let fm = stats.get(fill.mint);
      if (fm === undefined) {
        fm = {
          created: lastTs - 99999, creator: '?', buyers: new Set(), sellers: new Set(),
          buyVol: 0, sellVol: 0, creatorBuy: 0, vols: [], peakMult: 1,
          recVs: 30e9, recVt: 1.073e15, recReal: 0, dSol: 0, dTok: 0, complete: false,
        };
        stats.set(fill.mint, fm);
      }
      const quote = Number(fill.quote_lamports);
      const fee = Number(fill.fee_lamports);
      const toks = Number(fill.token_amount);
      if (fill.side === 'buy') {
        fm.dSol += quote - fee;
        fm.dTok -= toks;
      } else {
        fm.dSol -= quote + fee;
        fm.dTok += toks;
      }
    }

    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > lastTs) lastTs = ts;
      if (startTs === 0) startTs = ts;
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, {
            created: ts, creator: e.creator, buyers: new Set(), sellers: new Set(),
            buyVol: 0, sellVol: 0, creatorBuy: 0, vols: [], peakMult: 1,
            recVs: Number(e.virtual_quote_reserves), recVt: Number(e.virtual_token_reserves),
            recReal: 0, dSol: 0, dTok: 0, complete: false,
          });
        }
        continue;
      }
      let m = stats.get(e.mint);
      if (m === undefined) {
        m = {
          created: ts - 99999, creator: '?', buyers: new Set(), sellers: new Set(),
          buyVol: 0, sellVol: 0, creatorBuy: 0, vols: [], peakMult: 1,
          recVs: 30e9, recVt: 1.073e15, recReal: 0, dSol: 0, dTok: 0, complete: false,
        };
        stats.set(e.mint, m);
      }
      if (e.event === 'CompleteEvent') { m.complete = true; continue; }
      if (e.event !== 'TradeEvent') continue;
      m.recVs = Number(e.virtual_quote_reserves);
      m.recVt = Number(e.virtual_token_reserves);
      m.recReal = Number(e.real_quote_reserves);
      const q = Number(e.quote_amount);
      if (e.is_buy) {
        m.buyVol += q;
        m.buyers.add(e.user);
        if (e.user === m.creator) m.creatorBuy += q;
      } else {
        m.sellVol += q;
        m.sellers.add(e.user);
      }
      m.vols.push(e.is_buy ? q : -q);
      if (m.vols.length > 40) m.vols.shift();
      const mult = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) / P0;
      if (mult > m.peakMult) m.peakMult = mult;
      touched.add(e.mint);
    }
    const ts = lastTs;
    if (ts === 0) return orders;

    const pendingBuy = new Set<string>();
    const pendingAny = new Set<string>();
    for (const p of state.pending.values()) {
      pendingAny.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
    }
    // Drop meta for positions that are gone (sold, completed, or buy rejected/failed).
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && !pendingAny.has(mint)) meta.delete(mint);
    }

    const posValueSol = (mint: string): number => {
      const pos = state.positions.get(mint);
      const m = stats.get(mint);
      if (pos === undefined || m === undefined) return 0;
      const vs = m.recVs + m.dSol;
      const vt = m.recVt + m.dTok;
      const toks = Number(pos.token_amount);
      const gross = (vs * toks) / (vt + toks);
      return Math.min(gross, Math.max(0, m.recReal + m.dSol)) * (1 - FEE) / SOL;
    };
    let equity = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equity += posValueSol(mint);
    const riskScale = Math.min(1, equity / 10);
    let freeCash = Number(state.freeCashLamports()) / SOL;

    const recentFlow = (m: MintStats): [number, number] => {
      let rb = 0;
      let rs = 0;
      for (const v of m.vols.slice(-RECENT_K)) {
        if (v > 0) rb += v;
        else rs -= v;
      }
      return [rb, rs];
    };

    // ---- exits and pyramiding adds on held positions
    for (const [mint, pos] of state.positions) {
      if (orders.length >= 16) break;
      const m = stats.get(mint);
      if (m === undefined || m.complete) continue;
      if (pendingAny.has(mint)) continue;
      let pm = meta.get(mint);
      if (pm === undefined) {
        pm = { sleeve: 'A', entryTs: ts, peakPrice: 0, peakVm: 1, tp: 0 };
        meta.set(mint, pm);
      }
      const price = effPrice(m);
      if (price > pm.peakPrice) pm.peakPrice = price;
      const costSol = Number(pos.cost_lamports) / SOL;
      const vm = posValueSol(mint) / Math.max(1e-9, costSol);
      if (vm > pm.peakVm) pm.peakVm = vm;
      const [rb, rs] = recentFlow(m);
      const held = ts - pm.entryTs;
      const dpeak = pm.peakPrice > 0 ? price / pm.peakPrice : 1;
      const isB = pm.sleeve === 'B';
      const hard = isB ? B_HARD : HARD_STOP;
      const trail = isB ? B_TRAIL : pm.tp >= 2 ? TRAIL2 : TRAIL;
      const tp1 = isB ? B_TP1 : TP1;
      const tp2 = isB ? B_TP1 * 1.7 : TP2;
      const stag = isB ? B_STAG : STAG_SEC;

      let exitFrac = 0;
      if (vm <= hard) exitFrac = 1;
      else if (pm.peakVm >= TRAIL_ACT && dpeak <= 1 - trail) exitFrac = 1;
      else if (pm.tp === 0 && vm >= tp1) { exitFrac = TP1_FRAC; pm.tp = 1; }
      else if (pm.tp === 1 && vm >= tp2) { exitFrac = TP2_FRAC; pm.tp = 2; }
      else if (pm.tp === 2 && vm >= TP3) { exitFrac = TP3_FRAC; pm.tp = 3; }
      else if (pm.tp === 0 && held > stag && vm < STAG_MULT) exitFrac = 1;
      else if (held > MAX_HOLD) exitFrac = 1;
      else if (rs > FLOW_EXIT * Math.max(rb, 1) && rs > 0.8 * SOL && dpeak < 0.82) exitFrac = 1;

      if (exitFrac > 0) {
        const toks = (pos.token_amount * BigInt(Math.round(exitFrac * 1000))) / 1000n;
        if (toks > 0n) {
          orders.push({ side: 'sell', mint, token_amount: toks, max_slippage_bps: SELL_SLIP_BPS });
          if (exitFrac >= 0.999) blacklist.set(mint, ts);
        }
        continue;
      }

      // Pyramid: only proven winners (or a dip position already working, or topping a probe
      // up to its intended size while it holds near entry).
      const realSol = effRealSol(m);
      const probeTarget = PROBE_SOL * riskScale;
      const addGate =
        vm >= ADD_VM_MIN ||
        (isB && vm >= 1.04) ||
        (!isB && costSol < probeTarget * 0.9 && vm >= 0.97);
      if (addGate && rs <= ADD_FLOW * Math.max(rb, 1) && dpeak >= ADD_DPEAK) {
        const target = isB
          ? Math.min(B_TARGET_FRAC * equity, B_ALPHA * realSol, MAX_POS_SOL)
          : Math.min(TARGET_FRAC * equity * riskScale, POS_ALPHA * realSol, MAX_POS_SOL);
        const capSol = (state.hello.caps.max_order_bps_of_real_reserve / 10000) * Math.max(0, realSol);
        const topUpOnly = !isB && vm < ADD_VM_MIN;
        const amt = Math.min(
          capSol,
          (topUpOnly ? probeTarget : target) - costSol,
          freeCash - CASH_RESERVE_SOL,
        );
        if (amt >= MIN_ORDER_SOL) {
          freeCash -= amt;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amt * SOL)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
        }
      }
    }

    // ---- entries
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);
    const slotsFree = state.hello.caps.max_open_positions - committed.size;
    if (slotsFree <= 0 || orders.length >= 16) return orders;

    // Guardrail pace: loosen sleeve A if round trips are behind schedule.
    const elapsed = ts - startTs;
    const paceBehind =
      elapsed > 7200 && roundTripped.size + state.positions.size < (23 * Math.min(elapsed, 21600)) / 21600;
    const resLo = paceBehind ? 2.5 : A_RES_LO;
    const resHi = paceBehind ? 16 : A_RES_HI;
    const creatorShareMax = paceBehind ? 0.35 : A_CREATOR_SHARE;
    const sellShareMax = paceBehind ? 0.15 : A_SELL_SHARE;
    const maxAge = paceBehind ? 600 : A_MAX_AGE;

    const dipHeld = [...meta.values()].filter((p) => p.sleeve === 'B').length;
    const candsA: Array<[number, string]> = [];
    const candsB: Array<[number, string]> = [];
    for (const mint of touched) {
      if (committed.has(mint) || meta.has(mint)) continue;
      const m = stats.get(mint);
      if (m === undefined || m.complete) continue;
      const cooled = blacklist.get(mint);
      if (cooled !== undefined && ts - cooled < REENTRY_COOL) continue;
      const age = ts - m.created;
      const realSol = effRealSol(m);
      const mult = effPrice(m) / P0;
      const [rb, rs] = recentFlow(m);
      if (
        age <= maxAge && realSol >= resLo && realSol <= resHi && mult <= A_MULT_HI &&
        m.buyers.size >= A_MIN_BUYERS && m.sellers.size <= A_MAX_SELLERS &&
        m.creatorBuy / Math.max(m.buyVol, 1) <= creatorShareMax &&
        m.sellVol / Math.max(m.buyVol, 1) <= sellShareMax &&
        mult >= m.peakMult * (1 - A_ENTRY_DIP_MAX) && rb > rs
      ) {
        const score =
          (rb - rs) / SOL + 2 * Math.log1p(m.buyers.size) -
          8 * (m.creatorBuy / Math.max(m.buyVol, 1));
        candsA.push([score, mint]);
      }
      const dd = 1 - mult / Math.max(m.peakMult, mult);
      if (
        dipHeld < 1 && age <= B_AGE && realSol >= B_RES && m.peakMult >= B_PEAK &&
        dd >= B_DIP_LO && dd <= B_DIP_HI && rb > rs && m.buyers.size >= B_BUYERS
      ) {
        candsB.push([(rb - rs) / SOL, mint]);
      }
    }
    candsA.sort((a, b) => b[0] - a[0]);
    candsB.sort((a, b) => b[0] - a[0]);
    let picks: Array<[string, 'A' | 'B']> = candsA.map(([, mint]) => [mint, 'A'] as [string, 'A' | 'B']);
    if (candsB.length > 0 && dipHeld < 1) {
      picks = picks.slice(0, Math.max(0, slotsFree - 1));
      picks.push([candsB[0][1], 'B']);
    }
    picks = picks.slice(0, slotsFree);

    for (const [mint, sleeve] of picks) {
      if (orders.length >= 16) break;
      const m = stats.get(mint);
      if (m === undefined) continue;
      const realSol = effRealSol(m);
      let target: number;
      if (sleeve === 'B') {
        target = Math.min(B_TARGET_FRAC * equity, B_ALPHA * realSol, MAX_POS_SOL);
      } else {
        target = Math.min(
          TARGET_FRAC * equity * riskScale, POS_ALPHA * realSol, MAX_POS_SOL,
          PROBE_SOL * riskScale,
        );
      }
      const capSol = (state.hello.caps.max_order_bps_of_real_reserve / 10000) * Math.max(0, realSol);
      const amt = Math.min(capSol, target, freeCash - CASH_RESERVE_SOL);
      if (amt < MIN_ORDER_SOL) continue;
      const price = effPrice(m);
      freeCash -= amt;
      meta.set(mint, { sleeve, entryTs: ts, peakPrice: price, peakVm: 1, tp: 0 });
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amt * SOL)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
    }
    return orders;
  },
});
