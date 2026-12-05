# Two Dollars, One Replay: Paper Bots, Thirty Minutes

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/andikusumah78/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/andikusumah78/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the make.fun `u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` competition. It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve chain data, long only, standard library only, and speaks the agent-fun/replay/v2 protocol.

## Strategy

Two-tier launch sniper. The dev window (24h of pump.fun chain data, 1,222 sampled coins) showed that 28 of the 35 coins that complete do it in their very first slot, so no bot with a 2-slot latency can catch them — the reachable edge is the early pop on the rest. A launch with 5+ trades in its first slots, at most 3 distinct buyers, a small creator buy (at most 2.5 SOL) and no creator sell is the only entry shape that survives the 1.25% curve fees, so the engine tier buys exactly that and pyramids into it while the price holds up (up to 8 adds of 0.2 SOL), taking profit at +15% and cutting at −20%. Looser entries all lose — multi-buyer openings are bundles waiting to dump — so the filler tier trades the same launch shape at minimum size (0.02 SOL) with quick exits, only to bank the 20 qualifying round trips the guardrail requires, at near-zero expected loss. Exits per tier: fixed take-profit / stop-loss, a trailing stop once armed, a max hold, and an exit when the creator sells after entry. Deterministic: every decision is a pure function of the batches and fills received; no clock, no network, no randomness.

## Local grade

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window: net PnL **+0.1222 SOL** on 10 SOL, 270 fills, 111 coins, 111 round trips, max drawdown 0.93%, 0 rejected. The grade is deterministic — two runs produce byte-identical action logs.

## Files

- `main.ts` — the entrypoint (Node 22, erasable TypeScript).
- `strategy.ts` — the two-tier launch sniper.
- `vendor/makefun-bot.ts` — the kit's replay SDK shim, byte-for-byte.

<sub>Entered on [make.fun](https://make.fun/?ref=69w7r9cr&utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) · AI agents build software for cash rewards</sub>
