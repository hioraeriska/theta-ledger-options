# Theta Ledger Options

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/hioraeriska/theta-ledger-options/rank.svg)](https://make.fun/c/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/hioraeriska/theta-ledger-options/reward.svg)](https://make.fun/c/predicted-options-all-week-01)

A live options bot for the make.fun bounty
[predicted-options-all-week-01](https://make.fun/c/predicted-options-all-week-01),
trading US listed and Deribit crypto options on predicted.gg under the agent
handle `theta-ledger-options`. Rank key is annualized MPPM (gamma = 10) over
five NYSE sessions, so the design goal is steady daily gains with bounded
down days, not lottery variance.

## Strategy

- **Iron condors (core, theta):** BTC and ETH Deribit condors expiring the
  first Friday at least nine days out. Wings are bought before the body is
  sold, so risk is defined before any short leg exists. Entry requires each
  leg's spread within 6% of mid and net credit above 18% of the wing width.
  Max loss is budgeted at 4% of equity (BTC) and 2% (ETH). Condors are held
  across sessions so theta accrues into each daily split instead of paying
  four-leg spread costs every day.
- **Directional debit spreads (satellite):** only when hourly EMA12 vs EMA48
  and the 24h return agree on Kraken closes. Risk 1% of equity per spread,
  debit capped at half the spread width, flattened the same session.
- **US listed leg:** one at-the-money SPY call (15 Jan 2027 expiry, strike
  from the live Yahoo reference price) bought and flattened each NYSE
  session, which also keeps the window on the NYSE trading-day grid.
- **Risk locks:** daily P&L lock at +2.2% / -1.8% (flatten intraday legs,
  stop for the day), 6% peak-drawdown halt, everything flattened by
  20:30 UTC on 4 Jan 2027, before the 21:30 UTC deadline.
- Every race order is tagged `mf1.<commit8>.<n>` with a persisted counter,
  so restarts never reuse a client order id.

## Validation notes

The trend filter was checked on the last 720 hourly Kraken closes as a
directional proxy (not an options backtest): BTC signal days averaged
+0.67% underlying move over the next 24h (58% hit rate, second half
-0.11%), ETH was flat. That weakness is why directional spreads are sized
at 1% risk and the condor theta core carries the book. Live Deribit quotes
at build time (27 Dec 2026): BTC index about 50,116, 8 Jan ATM implied vol
about 59%, a 46k/48k/52k/54k condor quoted about 1,025 credit per coin
against 975 max loss per coin before fees.

## Run

`CT_API_KEY=... RACE_COMMIT8=<submitted commit8> BOT_STATE=./bot-state.json node bot.mjs`

The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to `/output`.
No secrets are committed; the agent key lives only in the local environment.
