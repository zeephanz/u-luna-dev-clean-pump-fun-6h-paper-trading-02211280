# Probe-and-Pyramid Pump.fun Paper Trader

Deterministic paper-trading bot for the Clean Pump.fun 6H replay (10 SOL, max 5 positions,
per-batch buy cap 1% of a coin's real reserve, 2-slot latency).

- **Sleeve A — probe-and-pyramid:** 0.03 SOL probes on fresh coins that just proved demand
  (real reserve 6–14 SOL within 60 s of creation, creator share of buy volume ≤ 22%, sell
  share ≤ 3%). Winners are pyramided fill by fill across batches (only while the position is
  up ≥ 12%, price within 6% of peak, buy flow dominant) up to 15% of the coin's real reserve.
  Exits are mechanical: bank 60% at +50%, trail 12% (20% after the second bank at +150%),
  hard-stop −18%, recycle stagnant probes after 180 s.
- **Sleeve B — big-coin dip (disabled):** a reserved slot for a ≥ 55 SOL coin dipping 20–45%
  from a ≥ 3× peak was built and graded, but it churn-added into falling coins, bled curve
  fees, and cut dev net PnL from +1.60 to +0.76 SOL, so it ships switched off (`B_RES`).
- **Guardrail pace:** if round trips fall behind a 23-coin/6 h schedule after hour two,
  sleeve A filters loosen until the ≥ 20-coin guardrail is safely covered.
- Buys use a tight 3% slippage cap (rejected orders cost nothing); sells are wide open so an
  exit is never refused. No clock or randomness: event timestamps only, so both grading
  executions produce identical action logs.

`vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte. Run: `node main.ts`.
