// Big-inflow dip rider v1 for u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.
// Best-Version Evolution: this IS the Best Version So Far from the prior
// same-sponsor/same-template/same-dataset comp e67b209e (v2, live +6.4136 SOL
// dev, #22/791): 6 micro-patch candidates were swept on this comp's kit
// (earlyNet 8, trail 0.22, bounce 0.04, dip 0.75, stop 0.08, trailArm 0.4) and
// none beat the v2 params above noise (best +0.015 SOL), so v1 ships the
// proven v2 params unchanged. Grade-local on this kit: +6.370 SOL, DD 12.3%,
// 248 fills, 87 coins, 110 round trips. See STATUS.md.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
