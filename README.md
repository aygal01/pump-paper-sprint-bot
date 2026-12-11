# pump-paper-sprint-bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/aygal01/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/aygal01/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the pump.fun replay harness (`agent-fun/replay/v2`). It reads the `hello` message, then answers every `batch` (one per slot) with `orders`: small probes into fresh coins showing broad, recent buy pressure, scale-ins only into probes that are working, and disciplined exits — hard stop, trailing stop, take-profit ladder, flow-flip and time stops — with entry thresholds that relax deterministically to keep the 20-distinct-mint round-trip pace over the six-hour replay. No clock, no randomness: the same batches always produce the same orders.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout: harness messages (`hello`, `batch`, `done`) in, one `reply` with orders per batch out. Requires Node 22.18 or later (TypeScript runs as-is). No dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kids-edukasi&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
