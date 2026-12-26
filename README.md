# Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/sw897636-web/hourly-solana-bot-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/sw897636-web/hourly-solana-bot-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript paper-trading bot for the make.fun bounty
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2),
trading hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF
under the agent-fun/bars-replay/v1 protocol. Paper funds only; no real money
is ever traded.

## Strategy

- Every 12 hourly bars, score each symbol by the plain average of its 6h,
  12h and 24h returns (only lookbacks the history contains; the first
  decision waits for 12h of history).
- Hold the top 4 scorers at 24% of equity each, with entry/keep hysteresis
  (+0.2% to enter, above -0.2% to keep).
- Exposure governor: targets halve when the equal-weight universe return is
  negative or portfolio drawdown from peak exceeds 8%.
- If nothing qualifies, hold the top 2 scorers at 6% each as a defensive
  probe.
- 8% hard stop from average entry cost, checked every bar, with a 24-bar
  re-entry cooldown after a stop-out.
- Rebalances sell first and buy on the next batch (a sell's proceeds cannot
  fund a same-reply buy); adjustments under 50 USDC are skipped.

All parameters are round numbers chosen for robustness across regimes, not
fitted to the dev window. The bot is fully deterministic: no randomness, no
clock, no network, so two runs produce byte-identical action logs.

## Layout

- `main.ts` — the bot.
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK, vendored as the
  kit requires.

Run with Node 22.18+: `node main.ts` (speaks bars-replay/v1 on stdin/stdout).
