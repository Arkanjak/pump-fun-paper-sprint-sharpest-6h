# Sharpest 6H — Momentum With Breadth, Fillers For The Guardrail


[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Arkanjak/pump-fun-paper-sprint-sharpest-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Arkanjak/pump-fun-paper-sprint-sharpest-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
A paper-trading bot for the pump.fun replay harness (`agent-fun/replay/v2`).
It reads `hello` / `batch` / `done` lines on stdin and answers every batch
with one `reply` line of orders. Nothing is traded for real: no wallet, no
signing, no network. Decisions depend only on slots and event data, so two
runs over the same replay produce identical order logs.

## Strategy

Most pump.fun coins die; the ones that run show it early. The core signal
buys only confirmed momentum with breadth:

- Price up 1.25x–1.8x over the last ~3 minutes (450 slots) — a real move,
  but not a vertical blowoff, which is usually exit liquidity.
- Buy flow accelerating into the second half of the window, at least
  1.2 SOL of buys, buy:sell volume at least 3:1, at least 8 distinct
  buyers and 12 trades, no single buyer over 40% of buy volume.
- Real curve reserves between 2.5 and 40 SOL, creator not selling,
  price still near its recent high.

Risk rules: orders sized around 0.18 SOL scaled by signal strength and
equity, capped at 0.95% of the curve's real reserve (under the 1% harness
cap) and 3% of cash; at most 5 open positions (harness cap), one buy per
coin ever, 40 distinct coins max. Exits are mechanical: half off at +32%,
trailing stop armed at +15% and exiting 12% under the peak, hard stop at
-12%, exit if sellers take over the flow, and a ~4-minute time exit so dead
coins cannot squat in a position slot. New buys halt entirely if equity
draws down 10% from its peak, far above the 50% guardrail.

The guardrail also demands round trips on at least 20 distinct coins, and
the sampled universe does not offer 20 core-quality signals in every 6-hour
window. A breadth pacer therefore tracks distinct coins against the slot
clock; when behind pace it adds tiny 0.03 SOL filler trades on merely
active coins (real buy flow from several wallets, no creator selling) with
faster exits (+18% / -10% / ~3 minutes). Fillers are insurance for the
guardrail, sized so their expected cost stays small next to core trades.

## Run

```sh
node main.ts
```

Node 22.18+ runs the TypeScript directly. The bot speaks the replay
protocol on stdin/stdout; the house harness drives it.

## Local paper results (honest, approximate)

Measured with a home-grown simulator over the kit's dev dataset (first
6 hours of the sampled stream, 17,357 events): constant-product fills from
each event's reserves, 1.25% protocol+creator fee per side, 0.000105 SOL
transaction fee per order, 2-slot latency, positions flattened at the end.
This approximates the house scorer; it is not the house grade.

- Net PnL: **+0.142 SOL** on 10 SOL paper capital
- Distinct coins traded: **20** (20 buy fills, 21 sell fills)
- Max drawdown: **0.38%**
- Fees paid: 0.027 SOL; best coin +0.111 SOL, worst coin -0.006 SOL

Over the full 24-hour dev stream the same bot finished at -0.009 SOL across
40 coins with 2.84% max drawdown, so the edge is thin and window-dependent;
the final 6-hour window is unseen data and results will differ.
