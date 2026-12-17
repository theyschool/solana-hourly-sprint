# Solana Hourly Sprint

[![make.fun bounty](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/theyschool/solana-hourly-sprint/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/theyschool/solana-hourly-sprint/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic trend/momentum trading bot for the
[make.fun](https://make.fun) bounty
[Free Solana Hourly Bars Sprint II](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b):
72 hours of forward Solana hourly bars, long only, paper USDC, scored on
net PnL against the house buy-and-hold baseline.

## How it trades

- **Signal** — each symbol is scored every bar by volatility-normalised
  multi-horizon momentum (6h / 12h / 24h returns blended, divided by
  realised hourly volatility), gated by a 6h-over-18h EMA trend filter
  and a near-18h-high breakout check, so it buys strength, not bounces.
- **Exposure** — total invested fraction follows market breadth: near-full
  when most names trend up, down to a small toe-hold in a falling tape,
  with a confidence ramp over the first bars while history is thin.
- **Sizing** — the top three names by score (held names rank
  with a stickiness bonus, so rotation needs a clearly stronger rival), weighted by score over
  volatility (inverse-volatility sizing), capped under the 25% per-name
  weight limit.
- **Stops** — a volatility-scaled trailing stop, a hard stop, and a
  momentum-rollover exit are checked every bar; a stopped-out name is
  benched for nine bars so the bot does not re-buy a falling knife.
  Winners are left to run (trimmed only at the weight cap), and half of
  a +7% position gain is banked automatically.
- **Costs** — rebalances happen every sixth bar and only outside a 4.5%
  hysteresis band, so fees and slippage are paid for real rotation, not
  noise. Buys refuse to chase a >2% gap at the next open.

No clock, no environment, no randomness: the same bars always produce the
same orders, as the replay requires.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  vendored unchanged.

## Run / grade locally

With the bounty kit unpacked next to this repo:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
