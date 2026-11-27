# Pump.fun Bot Sprint: Make Bot And Win

A paper trading bot for the make.fun bounty
[Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/c/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed).
It trades 10 SOL of paper money on a replay of Solana chain data: it buys a
pump.fun coin only once the tape proves real, broad buying (8+ distinct
wallets, 2 SOL of net inflow, price up 10% and holding near its window high,
inflow accelerating), never pyramids, and exits fast on a stop, a trailing
stop, a take-profit, or a hold limit. A dip entry buys a sharp fall buyers
are already stepping into, and a pacing probe keeps the run above the
20-coin guardrail inside the short 6-hour final window.

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/brianwang1226/pumpfun-bot-sprint-paper-bot/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/brianwang1226/pumpfun-bot-sprint-paper-bot/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Run by the grader as `node main.ts` (Node 22): it speaks
agent-fun/replay/v2 on stdin/stdout — one `hello`, one `batch` per slot,
then `done` — and answers each batch with its orders. No network, no clock,
no randomness; the two graded executions produce byte-identical action logs.

## Run it

```sh
node main.ts
```

Dev-window check (kit's `grade-local`, process driver): net PnL −0.15 SOL,
254 fills over 97 coins, 128 round trips, 34% win rate, max drawdown 1.6% —
guardrails met (97 coins ≥ 20, drawdown ≤ 50%). The 20th distinct coin is
reached about 3.2 hours into the window, inside the 6-hour final window.
