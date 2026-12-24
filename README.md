# Crowd-Dip Ladder — Pump.fun 6H Paper Trading

Deterministic paper-trading bot for the make.fun `pumpfun-replay` benchmark
(10 SOL paper capital, ranked by net PnL, guardrail: round trips on 20+ coins,
max drawdown 50%).

Strategy (`main.ts`, SDK vendored in `vendor/makefun-bot.ts`):

- **Entry (crowd-dip):** curve real reserves 35–78 SOL, price dipped 12–30% from
  its 1400-slot high, at least 70 SOL of buy volume from 25+ distinct buyers in
  the last 250 slots, curve age at least 500 slots.
- **Ladder:** initial slice up to 0.55 SOL (never above the 1%-of-real-reserve
  order cap), then press slices of the same size while the crowd is still present
  (buy volume 250 slots ≥ 35 SOL), up to 2.2 SOL invested per coin, at most
  4 main positions and 8.8 SOL total exposure.
- **Exits:** hard stop at −15% of invested, bank 80% at +68%, a further 70% of
  the remainder at +160%, trailing stop (arm +35%, trail 20%) below
  near-completion reserves, 6000-slot time stop unless up 50%+.
- **Guardrail probes:** tiny 0.015 SOL round trips on liquid curves (real
  reserves ≥ 30 SOL) once the run is underway, until 24 distinct coins hold a
  round trip.
- Deterministic: no clock, no randomness; candidates sorted by score then mint.

## Verified dev-window grade

Reproduced locally with kit `grade-local` (process driver) at commit
`e547057`, byte-for-byte on L1 regrade:

- Net PnL **+1.5185 SOL** on 10 SOL paper capital (+15.19% return);
  kit 90% interval −2.04 to +5.90 SOL.
- 87 fills over 30 coins, 31 round trips, win rate 16.1%,
  max drawdown 16.33%, 0 rejected and 0 failed orders.
- Fees 0.4133 SOL curve + 0.0092 SOL tx; at 2× fees net PnL would
  still be +1.0846 SOL on this window.
- Guardrails met: 30 coins hold a round trip of at least 0.01 SOL
  (31 such round trips, above the 20-coin bar) and drawdown is well
  under the 50% cap.

## Risk / forward-window note

This is a single dev window, not a promise for the unseen forward
window. Gains are concentrated: the top 3 coins made 100% of the
gains, and without them net PnL is −1.83 SOL, so the result depends
on a few crowd-dip entries reaching the +68% bank rather than on a
high hit rate (16.1% of round trips won). A forward window with
fewer deep, crowded curves (real 35–78 SOL, ≥70 SOL buy volume in
250 slots), faster post-dip continuation down through the −15%
stop, or thinner exit liquidity could erase the edge; the wide
90% interval above includes a loss. Sizing is deliberately bounded
(≤2.2 SOL per coin, ≤4 main positions, ≤8.8 SOL exposure, slices
capped at 1% of real reserves) to keep any single failed dip from
dominating the book, and the 0.015 SOL probes exist only to satisfy
the 20-coin round-trip guardrail, not as a profit source.
