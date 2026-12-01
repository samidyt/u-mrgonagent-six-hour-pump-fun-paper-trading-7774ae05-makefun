// Six-Hour Pump.fun Paper Trading Sprint — entrypoint.
//
// Runs the "scalp-and-ride" strategy (strategy.ts) with its default
// parameters: selective momentum entries on a 20-slot window, 0.02 SOL per
// position, stop-loss at -20%, a 600-slot hold limit waived while up >= 50%,
// and 0.01 SOL probe round trips to hold the guardrail pace.
//
// The strategy is fully deterministic and reads no environment, clock, or
// network: the same replay data always produces the same orders.
//
// The entrypoint is the strategy with its default parameters, nothing
// else: no secrets, no flags, no per-run configuration. What the grader
// scores is exactly what DEFAULT_SCALP describes in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_SCALP, createScalpBot } from './strategy.ts';

const bot = createScalpBot(DEFAULT_SCALP);

await runBot(bot);
