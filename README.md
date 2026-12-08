# flow-chase sniper — Pump.fun 6H Paper Bot Sprint (route C)

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/dengzy1998/pumpfun-6h-paper-bot-route-c/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/dengzy1998/pumpfun-6h-paper-bot-route-c/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness: it trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, scored by net PnL. Route C is the sniper / early-entry route: enter very early on new mints that show immediate momentum and liquidity, exit fast on fixed targets and stops, and rotate across many coins to clear the 20-mint minimum bar.

## Strategy

The dev data (24 h window, 1,222 sampled mints) says the price spike happens inside the create slot itself (median +17% by slot 0: the creator's own buy plus the first followers). A fill lands 2 slots after the decision, so every buy chases a spike that is already fading — the median coin drifts −2.3% net of fees from fill to 10 slots later. Buying "early" in the naive sense just buys the top.

The one tape feature that predicts post-fill drift is **sustained buying by other wallets in the slots after the create slot**: coins with ≥ 1 SOL bought by non-creators in slots 1–3 drift ~0% net of fees to 10 slots after the fill (vs −2.3% for all coins), win rate 32% vs 13%, p90 +21%. Coins with no follow-on flow are nearly certain losers (win rate 3–5%).

So the bot buys a coin once, only while it is 1–4 slots old, if:

- non-creator buys in slots 1..age total ≥ 1 SOL, from ≥ 2 distinct buyers, across ≥ 3 trades;
- the creator has not sold, and the creator's own buy was ≤ 1.5 SOL (a big dev buy is a dump in waiting);
- the price has not already printed past 2× its create price (never chase a coin past 2× — without this guard the same bot scores −0.03 SOL);
- the real SOL reserve is ≥ 0.3 SOL, so the 1%-of-reserve size cap allows a meaningful buy.

It spends 0.08 SOL per coin (one buy, no adds, no splits — every extra order pays a fixed 105k-lamport tx fee), at most 5 open positions. Exits: take profit at +18% over cost, stop out at −12%, trailing stop once up 12% (give back 8% from the best mark), hard exit after 12 slots, exit at once if the creator sells while held, exit if the coin goes 40 slots without a trade.

A pure function of the batches it is fed: no clock, no randomness, no network, no I/O. Two runs on the same batches produce byte-identical replies.

## Local results (kit dev window, official `grade-local`, process driver)

| | route C | kit pilot sniper | hold cash |
|---|---|---|---|
| net PnL | **+0.111 SOL** | −0.490 SOL | 0 |
| distinct mints | 74 (74 round trips ≥ 0.01 SOL) | 353 | 0 |
| fills | 148 | 847 | 0 |
| win rate | 39.2% | — | — |
| max drawdown | 0.65% | 5.3% | 0% |
| window halves (sim) | +0.058 / +0.069 | −0.142 / −0.348 | — |
| determinism | L1 regrade reproduced byte for byte | — | — |

Stress check (`grade-local --stress 20`): median −0.15 SOL across 20 resampled block copies of the dev window (p10 −0.29, p90 +0.04; 15 of 20 lost money) — the dev score leans on this window's own coins, as the kit warns. The final window is fresh data, so the dev score is the entry's best available signal, not a forecast.

Reproduce with the kit's simulator (research tool only, not part of the bot; sim reads +0.126 SOL, 77 mints, 154 fills — the grader's exact fee/landing-trade handling accounts for the small gap):

```sh
node tools/sim.ts --kit <path-to-kit>
node tools/grid.ts '{"tpBps":[1200,1800]}' --kit <path-to-kit>
```

Grade it the official way with `node cli/makefun.mjs grade-local --kit <kit> --bot .` from the kit directory.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the bot: entry filter, exits, bookkeeping.
- `vendor/agentfun-bot.ts` — the kit's SDK shim, byte-identical copy of `sdk/ts/makefun-bot.ts`.
- `tools/sim.ts`, `tools/grid.ts` — local research simulator and parameter sweep (same replay market model as the harness; not run by the grader).
- `.makefun/owner.json` — claim file naming the entry wallet.

---

<sub>Entered on [make.fun](https://make.fun/?ref=01wh7qnm&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
