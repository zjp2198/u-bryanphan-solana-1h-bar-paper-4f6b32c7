// Deterministic hourly-bars paper bot: dip-buying core, breadth basket for
// rally insurance (prize requires beating buy-and-hold), pacing probe so the
// minimum-trades guardrail is met even in a flat window. Long only, no shorts.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_RET12 = -0.03;      // 12-bar drop that counts as a dip
const DIP_RET3_MIN = -0.03;   // but not still in freefall
const DIP_SIZE_BPS = 2400n;   // 18% of equity per dip (cap is 25%)
const BASKET_SIZE_BPS = 900n; // 9% each when breadth confirms a rally
const TAKE_PROFIT = 0.08;
const STOP = -0.05;
const MAX_HOLD = 48;
const COOLDOWN = 24;
const SLIP = 10_000;

const closes = new Map<string, number[]>();
const entryAt = new Map<string, { seq: number; px: number }>();
const coolUntil = new Map<string, number>();
let buysSent = 0;

function ret(sym: string, bars: number): number | null {
  const h = closes.get(sym)!;
  if (h.length <= bars) return null;
  const a = h[h.length - 1], b = h[h.length - 1 - bars];
  return b > 0 ? a / b - 1 : null;
}
function buy(state: BarsState, sym: string, bps: bigint): OrderInput | null {
  const cap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  let amt = (bps * state.equity) / BPS;
  if (amt > cap) amt = cap;
  if (amt > state.cash) amt = state.cash;
  if (amt < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  buysSent++;
  const h = closes.get(sym)!;
  entryAt.set(sym, { seq: state.seq, px: h[h.length - 1] });
  return { side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIP };
}

await runBars({
  onBatch(state, batch) {
    const syms = state.hello.symbols.map((s) => s.symbol);
    for (const sym of syms) {
      const h = closes.get(sym) ?? [];
      const c = state.close(sym);
      h.push(c === null ? (h[h.length - 1] ?? 0) : Number(c));
      closes.set(sym, h);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    // exits first
    for (const [sym, p] of state.positions) {
      const e = entryAt.get(sym);
      const h = closes.get(sym)!;
      const px = h[h.length - 1];
      const pnl = e && e.px > 0 ? px / e.px - 1 : 0;
      if (!e || pnl >= TAKE_PROFIT || pnl <= STOP || batch.seq - e.seq >= MAX_HOLD) {
        orders.push({ side: 'sell', symbol: sym, qty: p.qty, max_slippage_bps: SLIP });
        entryAt.delete(sym);
        coolUntil.set(sym, batch.seq + COOLDOWN);
      }
    }
    if (orders.length > 0) return orders;
    const held = new Set(state.positions.keys());
    // breadth basket: most of the universe rising together
    const r12 = syms.map((s) => ret(s, 12)).filter((x): x is number => x !== null);
    const up = r12.filter((x) => x > 0).length;
    const sorted = [...r12].sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    if (r12.length >= 6 && up >= 5 && median >= 0.06) {
      for (const sym of syms) {
        if (held.has(sym) || batch.seq < (coolUntil.get(sym) ?? 0)) continue;
        const o = buy(state, sym, BASKET_SIZE_BPS);
        if (o) orders.push(o);
      }
      if (orders.length) return orders;
    }
    // dip core, deepest first, at most 3 new buys
    const dips = syms
      .filter((s) => !held.has(s) && batch.seq >= (coolUntil.get(s) ?? 0))
      .map((s) => ({ s, r12: ret(s, 12), r3: ret(s, 3) }))
      .filter((x) => x.r12 !== null && x.r12 <= DIP_RET12 && x.r3 !== null && x.r3 >= DIP_RET3_MIN)
      .sort((a, b) => (a.r12! - b.r12!));
    for (const d of dips.slice(0, 3)) {
      const o = buy(state, d.s, DIP_SIZE_BPS);
      if (o) orders.push(o);
    }
    if (orders.length) return orders;
    // pacing probe: guarantee trades in a quiet window
    if (batch.seq >= 30 && buysSent < 10 && batch.seq % 6 === 0) {
      const cand = syms
        .filter((s) => !held.has(s) && batch.seq >= (coolUntil.get(s) ?? 0))
        .map((s) => ({ s, r12: ret(s, 12) }))
        .filter((x) => x.r12 !== null && x.r12 > -0.03)
        .sort((a, b) => b.r12! - a.r12!)[0];
      if (cand) {
        const o = buy(state, cand.s, 600n);
        if (o) orders.push(o);
      }
    }
    return orders;
  },
});
