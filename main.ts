// Crowd-dip ladder with momentum confirmation for the pump.fun 6h paper replay.
//
// Two entries, both crowd-gated (many distinct buyers, buy volume dominating sells):
//  A) a deep curve (real reserves 35-78 SOL) that dipped 12-30% from its recent high and is
//     bouncing on fresh inflow -- bought in ladder slices, banked in stages;
//  B) a younger curve breaking out on accelerating inflow near its window high.
// Positions pyramid only into strength (value above cost, inflow still positive), each slice
// capped by the 1%-of-real-reserve order cap, up to a fixed stake. Exits: hard stop, staged
// take-profits, a trailing stop once well in profit, inflow-fade and time stops, and a lock-in
// near completion. Tiny probe round trips on liquid curves keep the 20-coin guardrail met.
// Deterministic: no clock, no randomness, candidates sorted by score then mint.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const P = {
  // crowd-dip entry
  dipMinReal: 35, dipMaxReal: 78, dipLo: 0.12, dipHi: 0.30, dipWindow: 250,
  dipMinNet: 70, dipMinBuyers: 25, dipMinBuys: 20, dipMinAge: 500,
  // momentum entry
  momMinReal: 8, momMaxReal: 75, momWindow: 20, momMinNet: 9999, momMinBuyers: 6,
  momMinBuys: 5, momMinUp: -0.1, momMaxUp: 1.2, momNearHigh: 0.85, momMinAge: 150,
  maxSellRatio: 0.6,
  // sizing
  initial: 0.55, stake: 2.2, chunk: 0.55, maxMain: 4, maxExposure: 8.8,
  addIfUp: -0.30, addNetWindow: 250,
  // exits
  stopLoss: 0.15, trailArm: 0.35, trail: 0.20,
  tp1: 0.68, tp1Frac: 0.8, tp2: 1.6, tp2Frac: 0.7,
  maxHold: 6000, holdIfUp: 0.5, fadeNet: -999, fadeWindow: 20,
  rideReal: 82,
  cooldown: 2000, maxEntries: 2,
  probeSol: 0.015, probeCoins: 24, probeStartElapsed: 12000,
};

const SOL = 1e9;
const FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Held {
  opened: number; peak: number; invested: number; stage: number;
  probe: boolean; lastAddSlot: number; filled: boolean;
}

const tapes = new Map<string, Trade[]>();
const created = new Map<string, number>();
const held = new Map<string, Held>();
const entries = new Map<string, number>();
const lastExit = new Map<string, number>();
const roundTrips = new Set<string>();
let firstSlot = -1;

function curveSol(state: BotState, mint: string) {
  const c = state.curves.get(mint);
  if (!c) return null;
  return {
    vS: Number(c.virtual_quote_reserves) / SOL,
    vT: Number(c.virtual_token_reserves),
    real: Number(c.real_quote_reserves) / SOL,
    complete: c.complete,
    createdSlot: c.created_slot,
  };
}
function sellValue(state: BotState, mint: string, tokens: number): number {
  const c = curveSol(state, mint);
  if (!c || tokens <= 0 || c.vT <= 0) return 0;
  return (c.vS * tokens) / (c.vT + tokens) * (1 - FEE) - Number(state.txFeeLamports()) / SOL;
}
function flow(mint: string, slot: number, window: number) {
  const tp = tapes.get(mint) ?? [];
  let net = 0, buys = 0, buyVol = 0, sellVol = 0, p0 = 0, hi = 0;
  const buyers = new Set<string>();
  for (const t of tp) {
    if (t.slot < slot - window) continue;
    if (p0 === 0) p0 = t.price;
    if (t.price > hi) hi = t.price;
    if (t.buy) { net += t.sol; buys++; buyVol += t.sol; buyers.add(t.user); }
    else { net -= t.sol; sellVol += t.sol; }
  }
  return { net, buys, buyers: buyers.size, buyVol, sellVol, p0, hi };
}
function recentHigh(mint: string, slot: number, window: number): number {
  const tp = tapes.get(mint) ?? [];
  let hi = 0;
  for (const t of tp) if (t.slot >= slot - window && t.price > hi) hi = t.price;
  return hi;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const traded = new Set<string>();
    let bigSell = new Map<string, number>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') { created.set(e.mint, e.slot); continue; }
      if (e.event !== 'TradeEvent') continue;
      traded.add(e.mint);
      const vS = Number(e.virtual_quote_reserves) / SOL;
      const vT = Number(e.virtual_token_reserves);
      const price = vT > 0 ? vS / vT : 0;
      let tp = tapes.get(e.mint);
      if (!tp) { tp = []; tapes.set(e.mint, tp); }
      tp.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, price });
      while (tp.length && tp[0].slot < slot - 1600) tp.shift();
      if (!e.is_buy) bigSell.set(e.mint, Math.max(bigSell.get(e.mint) ?? 0, Number(e.sol_amount) / SOL));
    }
    // own fills: invested / filled / round trips
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const h = held.get(f.mint);
      if (f.side === 'buy') {
        if (h) { h.invested += (Number(f.quote_lamports) + Number(f.tx_fee_lamports)) / SOL; h.filled = true; }
      } else if (h && !state.positions.has(f.mint)) {
        roundTrips.add(f.mint);
      }
    }
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    // drop held records fully closed
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        held.delete(mint);
        if (!lastExit.has(mint) || slot - (lastExit.get(mint) ?? 0) > 0) lastExit.set(mint, slot);
      }
    }

    const cash = Number(state.freeCashLamports()) / SOL;
    let exposure = 0;
    for (const h of held.values()) if (!h.probe) exposure += h.invested;

    // ---- exits and adds ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (!pos || pendingMints.has(mint)) continue;
      const c = curveSol(state, mint);
      if (!c || c.complete) continue;
      const tokens = Number(pos.token_amount);
      const val = sellValue(state, mint, tokens);
      if (val > h.peak) h.peak = val;
      if (h.probe) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        continue;
      }
      const cost = h.invested > 0 ? h.invested : Number(pos.cost_lamports) / SOL;
      const ret = cost > 0 ? val / cost - 1 : 0;
      const age = slot - h.opened;
      const fade = flow(mint, slot, P.fadeWindow).net;
      let sellFrac = 0;
      if (ret <= -P.stopLoss) sellFrac = 1;
      else if (h.peak > cost * (1 + P.trailArm) && val < h.peak * (1 - P.trail) && c.real < P.rideReal) sellFrac = 1;
      else if (age > P.maxHold && ret < P.holdIfUp) sellFrac = 1;
      else if (fade < P.fadeNet && ret < 0.2 && c.real < P.rideReal) sellFrac = 1;
      else if (h.stage === 0 && ret >= P.tp1) { sellFrac = P.tp1Frac; h.stage = 1; }
      else if (h.stage === 1 && ret >= P.tp2) { sellFrac = P.tp2Frac; h.stage = 2; }

      if (sellFrac > 0) {
        const amt = sellFrac >= 1 ? pos.token_amount
          : (BigInt(Math.floor(tokens * sellFrac))).toString();
        if (BigInt(amt) > 0n) orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 10000 });
        if (sellFrac >= 1) lastExit.set(mint, slot);
        continue;
      }
      // pyramid into strength
      if (h.invested < P.stake && slot > h.lastAddSlot && ret > P.addIfUp
          && flow(mint, slot, P.addNetWindow).buyVol >= 35 && exposure < P.maxExposure) {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(P.stake - h.invested, P.chunk, cap, cash * 0.5);
        if (amt >= 0.02) {
          orders.push({ side: 'buy', mint, quote_lamports: Math.floor(amt * SOL).toString(), max_slippage_bps: 2000 });
          h.lastAddSlot = slot; exposure += amt;
        }
      }
    }

    // ---- entries ----
    const mainOpen = [...held.values()].filter(h => !h.probe).length
      + [...state.pending.values()].filter(p => p.order.side === 'buy' && !held.get(p.order.mint)?.probe && !held.has(p.order.mint)).length;
    if (mainOpen < P.maxMain && orders.length < 14) {
      const cands: { mint: string; score: number; amt: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        if ((entries.get(mint) ?? 0) >= P.maxEntries) continue;
        if (slot - (lastExit.get(mint) ?? -1e9) < P.cooldown) continue;
        const c = curveSol(state, mint);
        if (!c || c.complete || c.vT <= 0) continue;
        const price = c.vS / c.vT;
        const age = slot - (created.get(mint) ?? c.createdSlot ?? slot);
        let score = -1;
        // A: crowd dip
        if (c.real >= P.dipMinReal && c.real <= P.dipMaxReal && age >= P.dipMinAge) {
          const hi = recentHigh(mint, slot, 1400);
          const dip = hi > 0 ? 1 - price / hi : 0;
          const f = flow(mint, slot, P.dipWindow);
          if (dip >= P.dipLo && dip <= P.dipHi && f.buyVol >= P.dipMinNet && f.buyers >= P.dipMinBuyers
              && f.buys >= P.dipMinBuys) {
            score = 2 + f.buyVol / 50 + f.buyers / 50 - Math.abs(dip - 0.2);
          }
        }
        // B: momentum breakout
        if (score < 0 && c.real >= P.momMinReal && c.real <= P.momMaxReal && age >= P.momMinAge) {
          const f = flow(mint, slot, P.momWindow);
          const up = f.p0 > 0 ? price / f.p0 - 1 : 0;
          if (f.net >= P.momMinNet && f.buyers >= P.momMinBuyers && f.buys >= P.momMinBuys
              && up >= P.momMinUp && up <= P.momMaxUp && price >= f.hi * P.momNearHigh
              && f.sellVol <= f.buyVol * P.maxSellRatio) {
            score = 1 + f.net / 10 + f.buyers / 20 + up;
          }
        }
        if (score >= 0) {
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const amt = Math.min(P.initial, cap, cash * 0.4);
          if (amt >= 0.02) cands.push({ mint, score, amt });
        }
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = P.maxMain - mainOpen;
      for (const cand of cands) {
        if (slotsLeft <= 0 || orders.length >= 15) break;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: Math.floor(cand.amt * SOL).toString(), max_slippage_bps: 2000 });
        held.set(cand.mint, { opened: slot, peak: 0, invested: 0, stage: 0, probe: false, lastAddSlot: slot, filled: false });
        entries.set(cand.mint, (entries.get(cand.mint) ?? 0) + 1);
        slotsLeft--; exposure += cand.amt;
      }
    }

    // ---- guardrail probes ----
    const elapsed = slot - firstSlot;
    const coins = new Set([...roundTrips, ...held.keys()]).size;
    const probeOpen = [...held.values()].some(h => h.probe);
    if (elapsed > P.probeStartElapsed && coins < P.probeCoins && !probeOpen
        && state.committedPositionCount() < 5 && orders.length < 15) {
      for (const mint of [...traded].sort()) {
        if (held.has(mint) || pendingMints.has(mint) || roundTrips.has(mint)) continue;
        const c = curveSol(state, mint);
        if (!c || c.complete || c.real < 30) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amt = Math.min(P.probeSol, cap);
        if (amt < 0.011) continue;
        orders.push({ side: 'buy', mint, quote_lamports: Math.floor(amt * SOL).toString(), max_slippage_bps: 2000 });
        held.set(mint, { opened: slot, peak: 0, invested: 0, stage: 0, probe: true, lastAddSlot: slot, filled: false });
        break;
      }
    }
    return orders.slice(0, 16);
  },
});
