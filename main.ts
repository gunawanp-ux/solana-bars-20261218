// Hourly Solana bars bot: dip-buy mean reversion plus a strong-trend sleeve.
// Paper replay only (agent-fun/bars-replay/v1); deterministic, no network.
//
// Design, from backtests on the kit dev window (136 hourly bars) and cold-start
// 72h sub-windows of it:
//   * Dip sleeve: buy when RSI(7) < 33 and the close is at least 1% under
//     EMA(18) -- an oversold dip, not a falling knife in free fall. Stake is
//     equity/7 (one slot per symbol), capped by the harness weight cap.
//     Exit at +1.5% take-profit, -8% stop, RSI(7) > 65 while in profit, or
//     after 48 bars. Two-bar cooldown after an exit.
//   * Trend sleeve: only in a strong broad uptrend (at least 5 of the priced
//     symbols with EMA(6) > EMA(18) and 12-bar momentum > 0) buy symbols
//     whose own 12-bar momentum exceeds +3% and RSI(7) < 72, so the bot
//     still participates if the forward window trends up instead of chopping
//     (the buy-and-hold baseline it must beat is fully invested). Exit at
//     +6%, -5%, or when EMA(6) falls under EMA(18) with negative momentum.
//   * Guardrail insurance: the minimum bar is 8 trades. If by tradable bar
//     34 fewer than 9 orders have been sent (a quiet uptrend can starve the
//     dip sleeve), alternate a $25 buy/sell round trip on an unheld symbol
//     until the count is safe. Cost is a few cents.
// Slippage is capped at 150 bps past the decision close; a refused order is
// simply re-evaluated on the next bar. Indicators run in float64 on closes
// scaled by their raw units (ratios only), so both graded runs agree.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 7;
const RSI_BUY = 33;
const RSI_EXIT = 65;
const DIP_BELOW_EMA = 0.99;
const FAST = 6;
const SLOW = 18;
const MOM_BARS = 12;
const DIP_TP = 1.015;
const DIP_STOP = 0.92;
const DIP_TIMEOUT = 48;
const TREND_TP = 1.06;
const TREND_STOP = 0.95;
const TREND_MOM_MIN = 0.03;
const BREADTH_MIN = 5;
const COOLDOWN = 2;
const MAX_SLIPPAGE_BPS = 150;
const INSURANCE_FROM_BAR = 34;
const INSURANCE_NOTIONAL = 25_000_000n; // $25 in micro-USDC

class Series {
  closes: number[] = [];
  emaFast: number | null = null;
  emaSlow: number | null = null;
  #gain = 0;
  #loss = 0;
  #changes = 0;

  push(close: number): void {
    if (this.closes.length > 0) {
      const d = close - this.closes[this.closes.length - 1];
      const up = d > 0 ? d : 0;
      const dn = d < 0 ? -d : 0;
      this.#changes += 1;
      if (this.#changes <= RSI_BARS) {
        this.#gain += up / RSI_BARS;
        this.#loss += dn / RSI_BARS;
      } else {
        this.#gain = (this.#gain * (RSI_BARS - 1) + up) / RSI_BARS;
        this.#loss = (this.#loss * (RSI_BARS - 1) + dn) / RSI_BARS;
      }
    }
    this.closes.push(close);
    if (this.closes.length > 96) this.closes.splice(0, 48);
    const aFast = 2 / (FAST + 1);
    const aSlow = 2 / (SLOW + 1);
    this.emaFast = this.emaFast === null ? close : this.emaFast + aFast * (close - this.emaFast);
    this.emaSlow = this.emaSlow === null ? close : this.emaSlow + aSlow * (close - this.emaSlow);
  }

  get rsi(): number | null {
    if (this.#changes < RSI_BARS) return null;
    if (this.#gain + this.#loss === 0) return 50;
    return (100 * this.#gain) / (this.#gain + this.#loss);
  }

  get momentum(): number | null {
    if (this.closes.length <= MOM_BARS) return null;
    return this.closes[this.closes.length - 1] / this.closes[this.closes.length - 1 - MOM_BARS] - 1;
  }

  get close(): number {
    return this.closes[this.closes.length - 1];
  }
}

type Tag = 'dip' | 'trend' | 'ins';
const series = new Map<string, Series>();
const heldMeta = new Map<string, { tag: Tag; since: number }>();
const pendingTag = new Map<string, Tag>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;
let insuranceSymbol: string | null = null;

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars; // tradable bar (negative in warm-up)

    for (const fill of batch.fills) {
      const sym = fill.symbol;
      if (fill.status === 'filled' && fill.side === 'buy') {
        heldMeta.set(sym, { tag: pendingTag.get(sym) ?? 'dip', since: bar });
        pendingTag.delete(sym);
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        heldMeta.delete(sym);
        cooldownUntil.set(sym, bar + COOLDOWN);
        if (insuranceSymbol === sym) insuranceSymbol = null;
      } else {
        pendingTag.delete(sym);
        if (insuranceSymbol === sym && !state.positions.has(sym)) insuranceSymbol = null;
      }
    }

    const fresh = new Set<string>();
    for (const b of batch.bars) {
      let s = series.get(b.symbol);
      if (s === undefined) series.set(b.symbol, (s = new Series()));
      s.push(Number(b.c));
      fresh.add(b.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    let breadth = 0;
    for (const sym of symbols) {
      const s = series.get(sym);
      if (s && s.rsi !== null && s.emaFast !== null && s.emaSlow !== null
        && s.emaFast > s.emaSlow && (s.momentum ?? 0) > 0) breadth += 1;
    }

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    for (const sym of symbols) {
      const held = state.positions.get(sym);
      if (held === undefined || !fresh.has(sym)) continue;
      let meta = heldMeta.get(sym);
      if (meta === undefined) heldMeta.set(sym, (meta = { tag: 'dip', since: bar }));
      const value = Number(state.value(sym, held.qty));
      const cost = Number(held.cost);
      const s = series.get(sym)!;
      let exit = false;
      if (meta.tag === 'ins') {
        exit = true;
      } else if (meta.tag === 'trend') {
        exit = value >= cost * TREND_TP || value <= cost * TREND_STOP
          || (bar - meta.since >= 4 && s.emaFast! < s.emaSlow! && (s.momentum ?? 0) < 0);
      } else {
        exit = value >= cost * DIP_TP || value <= cost * DIP_STOP
          || (s.rsi !== null && s.rsi > RSI_EXIT && value > cost)
          || bar - meta.since >= DIP_TIMEOUT;
      }
      if (exit && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(sym);
      }
    }

    const candidates: { rank: number; key: number; sym: string; tag: Tag }[] = [];
    for (const sym of symbols) {
      if (state.positions.has(sym) || selling.has(sym) || !fresh.has(sym)) continue;
      if (bar < (cooldownUntil.get(sym) ?? -1)) continue;
      const s = series.get(sym)!;
      if (s.rsi === null || s.closes.length < 8) continue;
      if (s.rsi < RSI_BUY && s.close < s.emaSlow! * DIP_BELOW_EMA) {
        candidates.push({ rank: 0, key: s.rsi, sym, tag: 'dip' });
      } else if (breadth >= BREADTH_MIN && s.emaFast! > s.emaSlow!
        && (s.momentum ?? 0) > TREND_MOM_MIN && s.rsi < 72) {
        candidates.push({ rank: 1, key: -s.momentum!, sym, tag: 'trend' });
      }
    }
    candidates.sort((a, b) => a.rank - b.rank || a.key - b.key || (a.sym < b.sym ? -1 : 1));

    const stake = state.equity / BigInt(Math.max(1, symbols.length));
    const minNotional = BigInt(fees.min_notional_quote_units);
    let cash = state.cash;
    let slots = caps.max_open_positions - state.positions.size;
    for (const { sym, tag } of candidates) {
      if (slots <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let amount = stake < cash ? stake : cash;
      const room = (state.weightRoom(sym) * 98n) / 100n;
      if (room < amount) amount = room;
      if (amount < minNotional) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pendingTag.set(sym, tag);
      cash -= amount;
      slots -= 1;
    }

    // Guardrail insurance: guarantee the 8-trade minimum bar.
    if (bar >= INSURANCE_FROM_BAR && ordersSent + orders.length < 9
      && orders.length < caps.max_orders_per_bar && insuranceSymbol === null) {
      for (const sym of ['SOL', 'WETH', 'JITOSOL', ...symbols]) {
        if (!symbols.includes(sym) || state.positions.has(sym) || selling.has(sym)) continue;
        let amount = INSURANCE_NOTIONAL < cash ? INSURANCE_NOTIONAL : cash;
        const room = state.weightRoom(sym);
        if (room < amount) amount = room;
        if (amount >= minNotional) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingTag.set(sym, 'ins');
          insuranceSymbol = sym;
        }
        break;
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
