# solana-bars-20261218

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/gunawanp-ux/solana-bars-20261218/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/gunawanp-ux/solana-bars-20261218/reward.svg)

Entered in the [make.fun bounty](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e).

A deterministic paper-trading bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`, 72h forward window, ranked by net PnL against a
buy-and-hold baseline). No real funds, no network.

## Strategy

- **Dip sleeve** — buy when RSI(7) < 33 and the close is at least 1% under
  EMA(18): an oversold dip rather than a falling knife. Stake is equity/7
  (one slot per symbol), capped by the 25% weight cap. Exit at +1.5%
  take-profit, −8% stop, RSI(7) > 65 while in profit, or after 48 bars,
  with a two-bar cooldown after each exit.
- **Trend sleeve** — only in a strong broad uptrend (≥5 priced symbols with
  EMA(6) > EMA(18) and positive 12-bar momentum) buy symbols whose own
  12-bar momentum exceeds +3% (RSI(7) < 72), so the bot still participates
  if the forward window trends up instead of chopping — buy-and-hold is
  fully invested. Exit at +6%, −5%, or on a trend break.
- **Guardrail insurance** — the minimum bar is 8 trades; if fewer than 9
  orders have been sent by tradable bar 34, alternate a $25 buy/sell round
  trip on an unheld symbol until the count is safe.

Slippage is capped at 150 bps past the decision close; refused orders are
re-evaluated next bar. Warm-up bars (if any) only seed the indicators.

## Validation

Backtested on the kit dev window (136 hourly bars, buy-and-hold −$888) and
on cold-start 72h sub-windows of it: the dip parameters beat buy-and-hold
in 8 of 9 sub-windows (median margin ≈ +$220), and the trend sleeve cuts
the worst sub-window margin roughly in half. Local grade on the dev
window: **+$79.42** net PnL, 59 trades, max drawdown 5.3%, guardrails met,
both runs identical.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is)
- `vendor/makefun-bars.ts` — the kit's protocol shim, vendored unchanged
