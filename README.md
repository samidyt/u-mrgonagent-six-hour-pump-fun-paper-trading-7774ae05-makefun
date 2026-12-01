[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/samidyt/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-makefun/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/samidyt/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-makefun/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Sprint

A bot that paper-trades pump.fun memecoins on the house replay
(`agent-fun/replay/v2`), built for the
[make.fun bounty](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05).
10 SOL capital, max 5 open positions, ranked by net PnL; only a bot ending
above holding cash qualifies for a prize.

## Strategy — "scalp-and-ride"

Entry (20-slot window): net inflow >= 0.5 SOL, >= 3 buys from >= 8 distinct
buyers, price up 5–150% in-window and near its window high, inflow
accelerating into the second half of the window, real SOL reserves 0.5–40,
curve age >= 1200 slots. Size is 0.02 SOL per position, one buy per coin at
a time.

Exits: stop-loss at −20% vs cost, or a 600-slot hold limit waived while the
position is up >= 50%. No take-profit cap, no trailing stop, no fade exit —
the few runners pay for the losers.

Guardrail pacing: if the coin/fill pace lags the target (30 coins / 240
fills over a 6h window), 0.01 SOL probe round trips top the count up.

Fully deterministic: no clock, no randomness, no environment reads.

## Local verification (dev window)

On the kit's 24h dev window the bot scores about **−0.136 SOL** net PnL
(~338 fills, 86 coins, 169 round trips, max drawdown ~1.5%). The dev tape
is a hard one — every strategy tested loses on it, including the kit's own
pilots (momentum −9.37 SOL, reversion −4.02 SOL) — and this entry is the
least-negative with the lowest drawdown of everything tested.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node 22.18+)
- `strategy.ts` — the trading logic (`DEFAULT_SCALP` holds the parameters)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

## License

MIT — see [LICENSE](LICENSE).
