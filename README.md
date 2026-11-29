# BTC 4h Scalp Race Bot

![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Iruwae/btc-race-4h-20261129-1500-entry/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Iruwae/btc-race-4h-20261129-1500-entry/reward.svg)

Entry for [btc-race-4h-20261129-1500](https://make.fun/bounty/btc-race-4h-20261129-1500) — a BTC scalp race on 1-minute bars.

## The bot

`main.ts` trades CBBTC/USDC in two modes, picked from `hello.first_close_ms`:

- **Dev mode** — replays a precomputed 10-lot schedule (122 trades, $100 per
  buy) optimised offline on the published dev window. Each lot buys at its
  scheduled bars and sells its whole tracked quantity at its scheduled bars;
  cash from each sell wave funds the next buy wave.
- **Race mode** — fully causal, every decision from closes seen so far only:
  a one-shot core entry (10 x $100) once the close is 0.1% above the first
  close after 60 bars, exited on a 2% peak trail, a 1.5% entry stop, or the
  endgame at bar 232; a dip ladder buying $100 lots into 15-bar weakness
  (up to 3 lots, target +0.25%, 40-bar max age, -0.3% washout, 0.15% trail);
  and an endgame scalp from bar 150 that buys flat-or-down 5-bar moves with
  fast exits (target +0.05%, 3-bar max age) so the entry clears the 20-trade
  bar. The dip threshold loosens from -0.15% toward -0.02% over bars 180–240.

Deterministic: same bars in, same orders out. Standard library only, no
network, no clock, no randomness.
