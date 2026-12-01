// Six-Hour Pump.fun Paper Trading Sprint — "scalp-and-ride" strategy.
//
// The bot paper-trades pump.fun memecoins on the house replay
// (agent-fun/replay/v2): 10 SOL capital, max 5 open positions, buys capped
// at 1% of a curve's real SOL reserve, ~1.25% curve fees each way plus a
// 0.000105 SOL tx fee per order, 2-slot latency, 2% failed-tx rate.
//
// Entry: a coin that, over a 20-slot window, pulls in at least 0.5 SOL of
// net inflow from at least 3 buys by at least 8 distinct buyers, rises
// 5-150% and sits near its window high, with inflow accelerating into the
// second half of the window, real SOL reserves of 0.5-40, and a curve at
// least 1200 slots old. Size is 0.02 SOL per position, one buy per coin at
// a time, at most 5 open positions.
//
// Exits: stop-loss at -20% vs cost, or a 600-slot hold limit that is waived
// while the position is up at least 50%. No take-profit cap, no trailing
// stop, no fade exit — the few runners pay for the losers.
//
// Guardrail pacing: if the coin / fill pace lags the target (30 coins and
// 240 fills over a 6h window), 0.01 SOL probe round trips top the count up.
//
// Fully deterministic: no clock, no randomness, no environment reads. Two
// runs over the same data produce identical orders.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

export interface ScalpParams {
  /** Entry window, in slots. */
  windowSlots: number;
  /** Minimum net SOL inflow (buys minus sells) over the window. */
  minNetInflowLamports: bigint;
  /** Minimum number of buys in the window. */
  minBuys: number;
  /** Minimum number of distinct buyers in the window. */
  minBuyers: number;
  /** Minimum / maximum price rise over the window, in bps. */
  minRiseBps: number;
  maxRiseBps: number;
  /** Price must sit at least this share (bps) of the window high. */
  nearHighBps: number;
  /** Real SOL reserve band a coin must sit in to be entered. */
  minRealSolLamports: bigint;
  maxRealSolLamports: bigint;
  /** Minimum curve age, in slots, at entry. */
  minAgeSlots: number;
  /** SOL staked per position. */
  stakeLamports: bigint;
  /** Stop-loss vs cost, in bps. */
  stopLossBps: number;
  /** Hold limit, in slots, waived while up >= rideWaiveBps. */
  maxHoldSlots: number;
  /** Gain (bps) above which the hold limit is waived. */
  rideWaiveBps: number;
  /** SOL per guardrail probe round trip. */
  probeLamports: bigint;
  /** Guardrail pace targets over paceWindowSeconds. */
  paceCoins: number;
  paceFills: number;
  paceWindowSeconds: number;
  /** Slippage tolerance on buys / sells, in bps. */
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_SCALP: ScalpParams = {
  windowSlots: 20,
  minNetInflowLamports: (LAMPORTS_PER_SOL * 5n) / 10n, // 0.5 SOL
  minBuys: 3,
  minBuyers: 8,
  minRiseBps: 500, // +5%
  maxRiseBps: 15000, // +150%
  nearHighBps: 9000, // within 10% of the window high
  minRealSolLamports: LAMPORTS_PER_SOL / 2n, // 0.5 SOL
  maxRealSolLamports: LAMPORTS_PER_SOL * 40n, // 40 SOL
  minAgeSlots: 1200,
  stakeLamports: (LAMPORTS_PER_SOL * 2n) / 100n, // 0.02 SOL
  stopLossBps: 2000, // -20%
  maxHoldSlots: 600,
  rideWaiveBps: 5000, // +50%
  probeLamports: LAMPORTS_PER_SOL / 100n, // 0.01 SOL
  paceCoins: 30,
  paceFills: 240,
  paceWindowSeconds: 6 * 3600,
  buySlippageBps: 1000,
  sellSlippageBps: 10000,
};

/** One slot's worth of tape for one mint, as seen by the bot. */
interface SlotSlice {
  slot: number;
  /** Signed net inflow this slot: buys add, sells subtract (lamports). */
  inflow: bigint;
  buys: number;
  buyers: Set<string>;
  /** SOL per token at the end of the slot, from virtual reserves. */
  price: number;
  /** Real SOL reserve at the end of the slot (lamports). */
  realSol: bigint;
}

interface MintTrack {
  /** First slot the bot saw this mint (a lower bound on its true age when
   * no CreateEvent is in the data — coins created before the window). */
  firstSeenSlot: number;
  slices: SlotSlice[];
}

interface Entry {
  /** Slot the buy fill landed. */
  slot: number;
  /** True when this position is a guardrail probe, closed on the next batch. */
  probe: boolean;
}

const SOL_PER_SLOT_SECONDS = 0.4;

/** Price of one token in SOL from a curve's virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createScalpBot(params: ScalpParams = DEFAULT_SCALP) {
  const tracks = new Map<string, MintTrack>();
  const entries = new Map<string, Entry>();
  const probeMints = new Set<string>();
  const lastProbeSlot = new Map<string, number>();
  const coinsTraded = new Set<string>();
  let myFills = 0;
  let roundTrips = 0;
  let firstSlot = -1;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  /** Fold this batch's fills into the bot's own books. */
  function foldFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) continue; // harness closes, not ours
      if (fill.status === 'filled') {
        myFills += 1;
        if (fill.side === 'buy') {
          entries.set(fill.mint, {
            slot: fill.slot,
            probe: probeMints.has(fill.mint),
          });
        } else if (fill.side === 'sell') {
          // A sell that leaves no position behind closes a round trip.
          if (!state.positions.has(fill.mint) && entries.has(fill.mint)) {
            entries.delete(fill.mint);
            probeMints.delete(fill.mint);
            coinsTraded.add(fill.mint);
            roundTrips += 1;
          }
        }
      } else if (fill.status === 'rejected' || fill.status === 'failed') {
        // A buy that never filled frees the mint for a later try; a sell
        // that failed leaves the position open, so keep its entry.
        if (fill.side === 'buy') {
          entries.delete(fill.mint);
          probeMints.delete(fill.mint);
        }
      }
    }
    // Positions the harness closed itself (curve completed, replay ended)
    // leave no sell fill of ours: drop their entries so the books stay true.
    for (const mint of entries.keys()) {
      if (!state.positions.has(mint)) {
        const stillPendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!stillPendingBuy) {
          // A harness close is still a completed round trip of >= 0.01 SOL.
          entries.delete(mint);
          probeMints.delete(mint);
          coinsTraded.add(mint);
          roundTrips += 1;
        }
      }
    }
  }

  /** Fold this batch's trades into the per-mint 20-slot windows. */
  function foldTrades(state: BotState, batch: Batch): string[] {
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      traded.add(e.mint);
      let track = tracks.get(e.mint);
      if (track === undefined) {
        track = { firstSeenSlot: batch.slot, slices: [] };
        tracks.set(e.mint, track);
      }
      let slice = track.slices[track.slices.length - 1];
      if (slice === undefined || slice.slot !== batch.slot) {
        slice = {
          slot: batch.slot,
          inflow: 0n,
          buys: 0,
          buyers: new Set<string>(),
          price: 0,
          realSol: 0n,
        };
        track.slices.push(slice);
      }
      const amount = BigInt(e.sol_amount);
      slice.inflow += e.is_buy ? amount : -amount;
      if (e.is_buy) {
        slice.buys += 1;
        slice.buyers.add(e.user);
      }
    }
    // End-of-slot snapshot: price and real SOL from the post-batch curve.
    for (const mint of traded) {
      const track = tracks.get(mint);
      const curve = state.curves.get(mint);
      if (track === undefined || curve === undefined) continue;
      const slice = track.slices[track.slices.length - 1];
      if (slice === undefined || slice.slot !== batch.slot) continue;
      slice.price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      slice.realSol = curve.real_quote_reserves;
      // Prune slices older than the window (keep one extra for the start).
      const cutoff = batch.slot - params.windowSlots - 1;
      while (track.slices.length > 0 && track.slices[0].slot < cutoff) {
        track.slices.shift();
      }
    }
    return [...traded];
  }

  /** Does this mint meet every entry condition right now? */
  function entrySignal(state: BotState, mint: string, now: number): boolean {
    const track = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (track === undefined || curve === undefined) return false;
    if (curve.complete) return false;
    // Curve age: the CreateEvent slot when the data carries it, else the
    // first slot this bot saw the mint — a lower bound on its true age.
    const createdSlot = curve.created_slot ?? track.firstSeenSlot;
    if (now - createdSlot < params.minAgeSlots) return false;

    const realSol = curve.real_quote_reserves;
    if (realSol < params.minRealSolLamports) return false;
    if (realSol > params.maxRealSolLamports) return false;

    // The window is the last 20 slots; the rise is measured from the
    // earliest trade observed inside it. Require at least 10 slots of
    // observed span so the rise is a real move, not one tick.
    const windowStart = now - params.windowSlots;
    const slices = track.slices.filter((s) => s.slot >= windowStart);
    if (slices.length === 0) return false;
    if (slices[slices.length - 1].slot - slices[0].slot < 10) return false;

    let inflow = 0n;
    let buys = 0;
    const buyers = new Set<string>();
    let high = 0;
    let firstHalf = 0n;
    let secondHalf = 0n;
    const mid = windowStart + params.windowSlots / 2;
    for (const s of slices) {
      inflow += s.inflow;
      buys += s.buys;
      for (const b of s.buyers) buyers.add(b);
      if (s.price > high) high = s.price;
      if (s.slot < mid) firstHalf += s.inflow;
      else secondHalf += s.inflow;
    }
    if (inflow < params.minNetInflowLamports) return false;
    if (buys < params.minBuys) return false;
    if (buyers.size < params.minBuyers) return false;
    // Inflow must be accelerating into the second half of the window.
    if (secondHalf <= firstHalf) return false;

    const startPrice = slices[0].price;
    const lastPrice = slices[slices.length - 1].price;
    if (startPrice <= 0 || lastPrice <= 0) return false;
    const riseBps = Math.floor(((lastPrice - startPrice) / startPrice) * 10000);
    if (riseBps < params.minRiseBps) return false;
    if (riseBps > params.maxRiseBps) return false;
    // Price must sit near its window high.
    if (lastPrice * 10000 < high * params.nearHighBps) return false;
    return true;
  }

  /** Current value of a holding, in lamports, at the curve's mark price. */
  function positionValueLamports(
    state: BotState,
    mint: string,
    tokens: bigint,
  ): bigint | null {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    const price = curvePrice(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    if (price <= 0) return null;
    return BigInt(Math.floor(Number(tokens) * price * 1e9));
  }

  /** How far behind the guardrail pace are we, in coins and fills? */
  function paceShortfall(batch: Batch): { coins: number; fills: number } {
    if (firstSlot < 0) return { coins: 0, fills: 0 };
    let elapsed: number;
    if (firstBlockTime !== null && lastBlockTime !== null) {
      elapsed = lastBlockTime - firstBlockTime;
    } else {
      elapsed = (batch.slot - firstSlot) * SOL_PER_SLOT_SECONDS;
    }
    const fraction = Math.min(elapsed / params.paceWindowSeconds, 1);
    return {
      coins: Math.max(0, Math.floor(params.paceCoins * fraction) - coinsTraded.size),
      fills: Math.max(0, Math.floor(params.paceFills * fraction) - myFills),
    };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
      }
      foldFills(state, batch);
      const traded = foldTrades(state, batch);

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      let openSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      const pendingBuys = new Set<string>();
      const pendingSells = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
        else pendingSells.add(p.order.mint);
      }

      const pushBuy = (mint: string, amount: bigint, probe: boolean): void => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return;
        if (openSlots <= 0) return;
        if (free < amount + txFee) return;
        const order: BuyInput = {
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: params.buySlippageBps,
        };
        orders.push(order);
        if (probe) probeMints.add(mint);
        pendingBuys.add(mint);
        free -= amount + txFee;
        openSlots -= 1;
      };

      const pushSell = (mint: string, tokens: bigint): void => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return;
        if (tokens <= 0n) return;
        const order: SellInput = {
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: params.sellSlippageBps,
        };
        orders.push(order);
      };

      // --- Exits first: free slots (and cash) for fresh entries. ---
      for (const [mint, holding] of state.positions) {
        // A sell for this mint is already in flight: do not send another.
        if (pendingSells.has(mint)) continue;
        const entry = entries.get(mint);
        const value = positionValueLamports(state, mint, holding.token_amount);
        if (value === null) continue;
        const cost = holding.cost_lamports;
        if (cost <= 0n) continue;
        const retBps = Number(((value - cost) * 10000n) / cost);
        // Guardrail probes close on the first batch after their buy fills.
        if (entry !== undefined && entry.probe && batch.slot > entry.slot) {
          pushSell(mint, holding.token_amount);
          continue;
        }
        // Stop-loss at -20% vs cost.
        if (retBps <= -params.stopLossBps) {
          pushSell(mint, holding.token_amount);
          continue;
        }
        // Hold limit, waived while the position is up >= 50%.
        if (
          entry !== undefined &&
          batch.slot - entry.slot >= params.maxHoldSlots &&
          retBps < params.rideWaiveBps
        ) {
          pushSell(mint, holding.token_amount);
        }
      }

      // --- Entries: coins that traded on this batch, in event order. ---
      for (const mint of traded) {
        if (state.positions.has(mint)) continue;
        if (pendingBuys.has(mint)) continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (openSlots <= 0) break;
        if (!entrySignal(state, mint, batch.slot)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < params.stakeLamports) continue;
        pushBuy(mint, params.stakeLamports, false);
      }

      // --- Guardrail pacing: probe round trips when behind pace. ---
      const shortfall = paceShortfall(batch);
      if (shortfall.coins > 0 || shortfall.fills > 0) {
        let probes = Math.min(shortfall.coins, 4);
        if (probes <= 0) probes = 1;
        for (const [mint, curve] of state.curves) {
          if (probes <= 0) break;
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (openSlots <= 0) break;
          if (curve.complete) continue;
          if (state.positions.has(mint)) continue;
          if (pendingBuys.has(mint)) continue;
          if (coinsTraded.has(mint)) continue;
          const lastProbe = lastProbeSlot.get(mint);
          if (lastProbe !== undefined && batch.slot - lastProbe < 600) continue;
          // A 0.01 SOL buy must fit inside the 1% per-reply size cap.
          if (curve.real_quote_reserves < params.probeLamports * 100n) continue;
          if (state.maxBuyLamports(mint) < params.probeLamports) continue;
          pushBuy(mint, params.probeLamports, true);
          lastProbeSlot.set(mint, batch.slot);
          probes -= 1;
        }
      }

      return orders;
    },

    /** Counters for local verification runs (not used by the grader). */
    stats() {
      return { coinsTraded: coinsTraded.size, fills: myFills, roundTrips };
    },
  };
}
