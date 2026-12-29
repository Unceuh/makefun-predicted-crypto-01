# Nusantara Steady Trend

[![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Unceuh/makefun-predicted-crypto-01/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Unceuh/makefun-predicted-crypto-01/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

A live spot crypto bot racing on predicted.gg for the make.fun bounty
[Race a live crypto bot, spot or perps, on predicted.gg for a week](https://make.fun/bounty/predicted-crypto-week-02).

## Strategy

Scoring is MPPM(gamma=10), which punishes variance hard, so the bot trades
small, diversified, volatility-targeted spot exposure and nothing else:

- BTC/ETH/SOL spot only — no leverage, no perpetuals, no liquidation risk.
- Per-symbol caps of 18/14/10% of equity, total exposure cap 42%.
- Signal blends regime and dip-buying: 7-day momentum sets base exposure,
  while 24h return and EMA(12/48) spread are faded (buy dips, trim spikes).
- Volatility targeting scales weights down when realized daily vol rises.
- Drawdown guard halves targets below 97% of starting equity and goes flat
  below 94%; exposure winds down on the final race day.
- Stateless across restarts: hourly price history is re-fetched from
  Kraken's public API each cycle; positions come from predicted.gg.
- Orders are tagged `mf1.<commit8>.<n>`, tranched at 6% of equity, and
  only sent when the gap to target exceeds 1.2% of equity.

Backtest on the choppy month before the race (Kraken hourly, 21 days):
+1.75% total, MPPM(10) +0.15, versus -1.30% for pure trend following.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file for the predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).

## Running the bot

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> \
  node node/bot.mjs
```

Optional: `POLL_INTERVAL_SEC` (default 900), `ONCE=1`, `DRY_RUN=1`.
The API key is never committed; local state (order counter, peak equity)
lives in `~/.predicted-crypto/state.json`.
