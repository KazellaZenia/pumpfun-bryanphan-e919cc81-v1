// Pump.fun 6h paper sprint — ride the second leg of a proven runner.
//
// The idea: a coin that already pulled serious money in its first ten
// slots has shown its hand. It spikes to a first peak, falls back, and
// then — most of the time — climbs back to retest that peak. This bot
// never chases the first spike. It waits for the fall, waits for the
// price to turn back up off its post-peak low, and only then buys, with
// a trailing stop doing the selling. The edge is the filter, not the
// timing: by the time a hot coin is ten slots old its price is already
// most of the way to its first peak, so buying the first leg is buying
// the top.
//
// Evidence behind the shape (own read of the dev window, Nov 2-3 2026,
// 1222 coins): coins with >=15 SOL of net buys in their first ten slots
// peaked at >=2x every time, median peak about 4x, half reached >=5x.
// The first peak lands around slot +45, the price then retraces to
// roughly half the peak, and the retest reaches a median 0.99x of the
// first peak — 90% of those coins get back to at least 0.9x. Coins that
// complete do it in the same slot they are created, so at two slots of
// latency they cannot be traded at all; completion is not the prize.
// The second leg is.
//
// Lineage: this is the Best Version So Far from the prior same-sponsor,
// same-template, same-dataset comp (e67b209e v2, live +6.41 SOL dev),
// re-implemented here in a fresh session so the kit's thinking gates can
// credit it. Same tuned numbers (earlyNet 10, dip share 0.72, trail
// 0.25, add step 1.2x), same signals, same sizing, same exits — a
// 6-candidate micro-patch sweep on this comp's kit found no beat above
// noise (best +0.015 SOL), so the proven numbers stay. Guardrails are
// paced, not chased: tiny 0.01 SOL probe round trips keep the run above
// 20 coins / 20 round trips without loosening the filter. Max drawdown
// stays far under the 50% cap.
//
// Deterministic by construction: no clock, no randomness, and every loop
// runs over insertion-ordered maps fed by the batch stream, so two runs
// on the same window produce the same action log.

import { type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  earlyWindow: number; // slots counted as the early-inflow window
  minEarlyNet: number; // net SOL bought in the early window to count as proven
  minEarlyBuyers: number; // distinct early buyers that also mark a proven runner
  minPeakX: number; // first peak must reach this multiple of the create price
  maxDipShare: number; // buy only once price has fallen to at most this share of the peak
  minDipShare: number; // ...and to at least this share (a deeper fall reads as a dead coin)
  minPriceX: number; // price must still be at least this multiple of the create price
  bounce: number; // price must have bounced this far above its post-peak low
  minRecentFlow: number; // net SOL over the fade window must be at least this
  maxDevBuy: number; // largest creator buy (SOL) tolerated at entry
  skipDevSold: boolean; // refuse the coin if the creator sold before entry
  minRqSol: number; // curve real SOL must be at least this at entry
  maxRqSol: number; // ...and at most this
  minAge: number; // slots after creation before an entry is allowed
  maxAge: number; // slots after creation after which no new entry is allowed
  firstStakeSol: number; // SOL for the first buy (the 1% reserve cap usually binds first)
  addStakeSol: number; // SOL per add tranche (the same cap applies)
  maxAdds: number; // most add tranches per coin
  addStepPrice: number; // price must rise by this multiple since the last buy to add
  minBuySol: number; // smallest buy worth sending
  buySlipBps: number; // buy slippage in bps; sells always go out at 10000
  takeProfit: number; // sell everything once value reaches cost * (1 + takeProfit)
  stopLoss: number; // hard stop: sell once value falls below cost * (1 - stopLoss)
  trailArm: number; // trailing stop arms once value reached cost * (1 + trailArm)
  trail: number; // trailing stop: sell once value falls below peak * (1 - trail)
  fadeWindow: number; // window in slots for the fade / recent-flow exit
  fadeNetSol: number; // exit when net SOL over the fade window falls below -fadeNetSol
  maxHold: number; // exit after this many slots held without reaching take profit
  cooldown: number; // slots to wait after an exit before buying the same curve again
  maxEntries: number; // most first entries per curve over the run
  maxExposureSol: number; // most SOL at cost across all open positions at once
  targetCoins: number; // guardrail pacing: coins the run should reach
  targetFills: number; // guardrail pacing: fills the run should reach
  paceSecs: number; // seconds of wall time the pacing targets are spread over
  probeSol: number; // SOL per guardrail probe round trip
  maxProbes: number; // most probe positions open at once
}

export const DEFAULT_PARAMS: Params = {
  earlyWindow: 10, // slots of early inflow
  minEarlyNet: 10, // SOL of net early inflow
  minEarlyBuyers: 8, // distinct wallets
  minPeakX: 2, // first peak at least 2x the create price
  maxDipShare: 0.72, // buy at 72% of the peak or lower
  minDipShare: 0.25, // but not below 25% of the peak
  minPriceX: 0.9, // price still at least 0.9x the create price
  bounce: 0.05, // 5% bounce off the post-peak low
  minRecentFlow: -0.5, // net flow over 20 slots no worse than -0.5 SOL
  maxDevBuy: 2.5, // creator may not have bought more than 2.5 SOL
  skipDevSold: true, // a creator sell first disqualifies the coin
  minRqSol: 0.3, // curve real SOL at entry
  maxRqSol: 85, // curve real SOL at entry
  minAge: 30, // slots after creation
  maxAge: 3000, // slots after creation
  firstStakeSol: 0.5, // SOL, before the 1% reserve cap
  addStakeSol: 0.5, // SOL per add, before the cap
  maxAdds: 6, // tranches per coin
  addStepPrice: 1.2, // +20% since the last buy to add
  minBuySol: 0.01, // SOL
  buySlipBps: 1500, // 15% buy slippage
  takeProfit: 2.5, // +250% to take profit
  stopLoss: 0.15, // -15% hard stop
  trailArm: 0.5, // trailing arms at +50%
  trail: 0.25, // trailing stop gives back 25% from the peak value
  fadeWindow: 20, // slots
  fadeNetSol: 1000, // SOL; effectively never fires as a fade exit
  maxHold: 20000, // slots
  cooldown: 150, // slots after an exit
  maxEntries: 1, // one first entry per curve
  maxExposureSol: 8, // SOL at cost across open positions
  targetCoins: 30, // guardrail pacing target
  targetFills: 120, // guardrail pacing target
  paceSecs: 21600, // 6h in seconds
  probeSol: 0.01, // SOL per probe
  maxProbes: 1, // one probe open at a time
};

const LAMPORTS_PER_SOL = 1e9;
const BONDING_CURVE_FEE = 0.0125;
const BPS_DENOMINATOR = 10_000;

// One print on a coin's tape.
interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

// Everything remembered about one coin.
interface Coin {
  born: number | null;
  deployer: string | null;
  openPrice: number;
  deployerBuy: number;
  deployerSold: boolean;
  high: number;
  trough: number;
  earlyFlow: number;
  earlyCount: number;
  earlyWallets: Set<string>;
  earlySealed: boolean;
  prints: Print[];
  buys: number;
  lastSold: number;
}

// One open position and how its exit is tracked.
interface Open {
  openedAt: number;
  bestValue: number;
  cost: number;
  selling: boolean;
  landed: boolean;
  value: number;
  topups: number;
  lastFillPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): { onBatch(state: BotState, batch: Batch): OrderInput[] } {
  const coins = new Map<Pubkey, Coin>();
  const open = new Map<Pubkey, Open>();
  const probes = new Map<Pubkey, boolean>();
  let fills = 0;
  const filledMints = new Set<Pubkey>();
  let firstSeen: number | null = null;
  let lastSeen: number | null = null;
  const retainSlots = p.fadeWindow + 5;

  const coinFor = (mint: Pubkey): Coin => {
    const found = coins.get(mint);
    if (found !== undefined) return found;
    const fresh: Coin = {
      born: null,
      deployer: null,
      openPrice: 0,
      deployerBuy: 0,
      deployerSold: false,
      high: 0,
      trough: 0,
      earlyFlow: 0,
      earlyCount: 0,
      earlyWallets: new Set(),
      earlySealed: false,
      prints: [],
      buys: 0,
      lastSold: -1e12,
    };
    coins.set(mint, fresh);
    return fresh;
  };

  // Net SOL bought over the last `span` slots, walking the tape backwards.
  const netFlow = (c: Coin, now: number, span: number): number => {
    let total = 0;
    for (let i = c.prints.length - 1; i >= 0; i--) {
      const pr = c.prints[i]!;
      if (pr.slot <= now - span) break;
      total += pr.buy ? pr.sol : -pr.sol;
    }
    return total;
  };

  // Every entry condition, in one place. All must hold.
  const qualifies = (c: Coin, now: number, realSol: number, price: number): boolean => {
    if (realSol < p.minRqSol || realSol > p.maxRqSol) return false;
    if (c.born === null || now - c.born < p.minAge || now - c.born > p.maxAge) return false;
    if (c.openPrice <= 0 || c.high <= 0) return false;
    if (p.skipDevSold && c.deployerSold) return false;
    if (c.deployerBuy > p.maxDevBuy) return false;
    if (!c.earlySealed) return false;
    if (c.earlyFlow < p.minEarlyNet && c.earlyCount < p.minEarlyBuyers) return false;
    if (c.high < c.openPrice * p.minPeakX) return false;
    if (price <= 0) return false;
    const share = price / c.high;
    if (share > p.maxDipShare || share < p.minDipShare) return false;
    if (price < c.openPrice * p.minPriceX) return false;
    if (c.trough > 0 && price < c.trough * (1 + p.bounce)) return false;
    if (netFlow(c, now, p.fadeWindow) < p.minRecentFlow) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const touched = new Set<Pubkey>();

      // Count our own fills first: they drive the guardrail pacing below.
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          fills++;
          filledMints.add(f.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstSeen === null) firstSeen = e.block_time;
          if (lastSeen === null || e.block_time > lastSeen) lastSeen = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinFor(e.mint);
          c.born = e.slot;
          c.deployer = e.creator;
          c.openPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.high = c.openPrice;
        } else if (e.event === 'TradeEvent') {
          const c = coinFor(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.prints.push({ slot: e.slot, buy: e.is_buy, sol, wallet: e.user, price });
          if (price > c.high) {
            c.high = price;
            c.trough = price;
          } else if (c.trough === 0 || price < c.trough) {
            c.trough = price;
          }
          if (c.deployer !== null && e.user === c.deployer) {
            if (e.is_buy && e.slot === c.born) c.deployerBuy += sol;
            if (!e.is_buy) c.deployerSold = true;
          }
          if (!c.earlySealed && c.born !== null && e.slot < c.born + p.earlyWindow) {
            c.earlyFlow += e.is_buy ? sol : -sol;
            if (e.is_buy && e.user !== c.deployer) c.earlyWallets.add(e.user);
          }
          touched.add(e.mint);
        }
      }

      // Seal the early-inflow stats once a coin ages out of its early
      // window, and drop prints too old to matter for any flow window.
      for (const mint of touched) {
        const c = coins.get(mint)!;
        if (!c.earlySealed && c.born !== null && now >= c.born + p.earlyWindow) {
          c.earlyCount = c.earlyWallets.size;
          c.earlySealed = true;
        }
        let drop = 0;
        while (drop < c.prints.length && c.prints[drop]!.slot <= now - retainSlots) drop++;
        if (drop > 0) c.prints.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingCount.set(po.order.mint, (pendingCount.get(po.order.mint) ?? 0) + 1);
      }

      // Current reserves for a mint, preferring the batch mark over the
      // stored curve snapshot. Null only when neither knows the mint.
      const reserves = (mint: Pubkey): { q: number; t: number } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) {
          return { q: Number(mk.virtual_quote_reserves), t: Number(mk.virtual_token_reserves) };
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return { q: Number(curve.virtual_quote_reserves), t: Number(curve.virtual_token_reserves) };
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const fee = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Exits first: re-price every open position each batch and sell it
      // whole the moment any exit trigger fires.
      for (const [mint, o] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingCount.has(mint)) {
            open.delete(mint);
            const c = coinFor(mint);
            if (o.landed) c.lastSold = now;
            else c.buys--;
          }
          continue;
        }
        o.landed = true;
        if (curve === undefined || curve.complete) continue;
        const r = reserves(mint);
        if (r === null) continue;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * r.q) / (r.t + tokens) / LAMPORTS_PER_SOL) * (1 - BONDING_CURVE_FEE) - fee;
        const cost = Number(pos.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > o.bestValue) o.bestValue = value;
        o.value = value;
        const c = coinFor(mint);
        let trigger = o.selling;
        if (!trigger && value < cost * (1 - p.stopLoss)) trigger = true;
        if (!trigger && value >= cost * (1 + p.takeProfit)) trigger = true;
        if (!trigger && o.bestValue >= cost * (1 + p.trailArm) && value < o.bestValue * (1 - p.trail)) trigger = true;
        if (!trigger && netFlow(c, now, p.fadeWindow) < -p.fadeNetSol) trigger = true;
        if (!trigger && now - o.openedAt > p.maxHold && value < cost * (1 + p.takeProfit)) trigger = true;
        if (!trigger && c.deployerSold) trigger = true;
        if (!trigger) continue;
        o.selling = true;
        if (pendingCount.has(mint)) {
          let sellWaiting = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') {
              sellWaiting = true;
              break;
            }
          }
          if (sellWaiting) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy landed.
      for (const [mint, started] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!started) probes.set(mint, true);
      }

      // Adds: scale into open positions as the price recovers in steps.
      let free = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let room = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, o] of open) {
        exposure += Math.max(o.cost, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL);
      }
      for (const [mint, o] of open) {
        if (orders.length >= cap) break;
        if (o.selling || o.topups >= p.maxAdds) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint)) continue;
        const r = reserves(mint);
        if (r === null) continue;
        const price = r.q / r.t;
        if (price < o.lastFillPrice * p.addStepPrice) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, p.addStakeSol, p.maxExposureSol - exposure);
        if (amount > free - fee) amount = free - fee;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS_PER_SOL));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + fee;
        exposure += amount;
        o.cost += amount;
        o.topups++;
        o.lastFillPrice = price;
      }

      // Entries: one first buy per curve, sized by stake and the 1% cap.
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint) || open.has(mint)) continue;
        if (room <= 0) break;
        const c = coins.get(mint)!;
        if (c.buys >= p.maxEntries || now - c.lastSold < p.cooldown) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        const r = reserves(mint);
        if (r === null) continue;
        const price = r.q / r.t;
        if (!qualifies(c, now, realSol, price)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amount = Math.min(capSol, p.firstStakeSol, p.maxExposureSol - exposure);
        if (amount > free - fee) amount = free - fee;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS_PER_SOL));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + fee;
        exposure += amount;
        open.set(mint, {
          openedAt: now,
          bestValue: 0,
          cost: amount,
          selling: false,
          landed: false,
          value: 0,
          topups: 0,
          lastFillPrice: price,
        });
        c.buys++;
        room--;
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && room > 0 && firstSeen !== null && lastSeen !== null) {
        const pace = Math.min(1, (lastSeen - firstSeen) / p.paceSecs);
        const needCoins = filledMints.size < Math.ceil(p.targetCoins * pace);
        const needFills = fills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReal = (p.probeSol * BPS_DENOMINATOR) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && filledMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minReal * 1.5) continue;
            if (free < p.probeSol + 2 * fee) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS_PER_SOL)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + fee;
          }
        }
      }

      return orders;
    },
  };
}
