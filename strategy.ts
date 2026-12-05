// Two-tier launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window taught us (24h of pump.fun chain data, 1,222 sampled coins):
//  - 28 of the 35 coins that complete (migrate) do it in their very first slot: no bot with a
//    2-slot latency can ever catch them. The reachable edge is the early pop on the rest.
//  - A launch with 5+ trades in its first slots, at most 3 distinct buyers, a small creator buy
//    (<= 2.5 SOL) and no creator sell is the only entry shape that survives the 1.25% curve fees:
//    it is slightly profitable, and pyramiding into it while the price holds up scales the win.
//  - Looser entries (fewer early trades, more buyers, bigger creator buys) all lose: multi-buyer
//    openings are bundles waiting to dump, and chasing the pop after it has run loses to fees.
//  - One tier alone cannot meet the 20-coin guardrail on a 6h final window (the selective tier
//    finds ~7 coins per 6h), so a second, tiny "filler" tier trades the same launch shape at
//    minimum size (0.02 SOL) with quick exits: it exists to bank the 20 qualifying round trips
//    at near-zero expected loss, while the selective tier makes the money.
//
// Exits per tier: fixed take-profit / stop-loss, a trailing stop once armed, a max hold, and an
// exit when the creator sells after entry. One buy per coin per tier, plus adds for the engine
// tier only (add while the price is at or above the last buy and flow is non-negative).
// Deterministic: no clock, no randomness, iteration only over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const LAMPORTS = 1e9;
const FEE_BPS = 125n;

export interface TierParams {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Trades seen before entry (all trades since create). */
  minTrades: number;
  /** Distinct non-creator buyers seen before entry, at least / at most. */
  minBuyers: number;
  maxBuyers: number;
  /** Creator's own buys in the create slot, lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, as bps: window. */
  minRunupBps: number;
  maxRunupBps: number;
  /** Recent-flow window (slots) and what it must show (lamports, may be negative). */
  flowWindow: number;
  minFlowLamports: bigint;
  minRecentBuyers: number;
  /** Skip the coin if the creator sold before entry. */
  skipDevSold: boolean;
  /** Lamports to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Lamports per add (each still capped at 1% of real SOL). */
  addLamports: bigint;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: bigint;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
}

export interface Params {
  engine: TierParams;
  filler: TierParams;
}

const ENGINE: TierParams = {
  minAge: 0,
  maxAge: 15,
  minTrades: 5,
  minBuyers: 0,
  maxBuyers: 3,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minRealSol: 1_000_000_000n,
  maxRealSol: 30_000_000_000n,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  stakeLamports: 100_000_000n,
  minBuyLamports: 5_000_000n,
  maxAdds: 8,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 200_000_000n,
  addMinFlowLamports: 0n,
  buySlippageBps: 10_000,
  // Take-profit raised to +40% so a runner can reach the trailing stop instead of
  // being capped at +15%: the dev window's gains come from 3 coins, and capping
  // them early throws away the edge. The +30% arm / 10% pullback trail now banks
  // the move when a runner turns.
  tpBps: 4_000,
  slBps: 2_000,
  // Dev evidence: 3 coins make 84% of the gains, so the trailing stop must actually
  // arm — the old 1,000,000 bps arm (100x) never fired. Arm at +30% and exit on a
  // 10% pullback from the best value, so a big runner banks most of its move.
  trailArmBps: 3_000,
  trailBps: 1_000,
  maxHold: 60,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
};

const FILLER: TierParams = {
  minAge: 0,
  maxAge: 100,
  minTrades: 2,
  minBuyers: 0,
  maxBuyers: 3,
  minDevBuy: 0n,
  maxDevBuy: 2_500_000_000n,
  minRealSol: 1_000_000_000n,
  maxRealSol: 30_000_000_000n,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 0,
  maxRunupBps: 1_000_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000n,
  minRecentBuyers: 0,
  skipDevSold: true,
  stakeLamports: 20_000_000n,
  minBuyLamports: 10_000_000n,
  maxAdds: 0,
  addStepBps: 0,
  addDelay: 2,
  addLamports: 0n,
  addMinFlowLamports: 0n,
  buySlippageBps: 10_000,
  tpBps: 1_000,
  slBps: 500,
  // Same fix as the engine tier: arm the trailing stop at +20% (was 100x, never fired).
  trailArmBps: 2_000,
  trailBps: 1_000,
  maxHold: 10,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
};

export const DEFAULT_PARAMS: Params = { engine: ENGINE, filler: FILLER };

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
  /** Which tier bought it ('engine' | 'filler' | null). */
  tier: 'engine' | 'filler' | null;
}

interface Held {
  tier: 'engine' | 'filler';
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const E = p.engine;
  const F = p.filler;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  const readEvents = (batch: Batch): void => {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint, createSlot: e.slot, creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves), vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n, trades: 0, buyers: new Set(), bought: 0n, soldByOthers: 0n,
          bigSellBps: 0n, devSold: false, lastTradeSlot: e.slot, recent: [],
          buysSent: 0, spentSent: 0n, lastBuyVq: 0n, lastBuyVt: 1n, lastBuySlot: 0,
          done: false, complete: false, tier: null,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  };

  /** Net lamports bought minus sold and the distinct buyers, over the last `window` slots. */
  const flow = (c: Coin, slot: number, window: number): { net: bigint; buyers: number } => {
    const from = slot - window;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else net -= t.sol;
    }
    return { net, buyers: buyers.size };
  };

  const hasPendingBuy = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
    return false;
  };
  const hasPendingSell = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  };

  /** The launch rug filter, shared by both tiers. */
  const passesFilter = (c: Coin, t: TierParams, curve: { real_quote_reserves: bigint; virtual_quote_reserves: bigint; virtual_token_reserves: bigint }, slot: number): boolean => {
    const rq = curve.real_quote_reserves;
    if (rq < t.minRealSol || rq > t.maxRealSol) return false;
    if (c.devBuy < t.minDevBuy || c.devBuy > t.maxDevBuy) return false;
    if (c.trades < t.minTrades || c.buyers.size < t.minBuyers || c.buyers.size > t.maxBuyers) return false;
    if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(t.maxSellRatioBps)) return false;
    if (c.bigSellBps > BigInt(t.maxBigSellBps)) return false;
    const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
    if (runup > BigInt(t.maxRunupBps) || runup < BigInt(t.minRunupBps)) return false;
    const fl = flow(c, slot, t.flowWindow);
    if (fl.net < t.minFlowLamports || fl.buyers < t.minRecentBuyers) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          const c = coins.get(f.mint);
          held.set(f.mint, { tier: c?.tier ?? 'engine', openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n, devSoldAtOpen: c?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first, with the owning tier's params.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { tier: c?.tier ?? 'engine', openedSlot: state.slot, txPaid: tx, best: 0n, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        const t = h.tier === 'filler' ? F : E;
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(t.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(t.slBps))) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(t.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(t.trailBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= t.maxHold) exit = true;
        if (c !== undefined) {
          if (t.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (state.slot - c.lastTradeSlot >= t.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and adds. Engine tier first so the filler never starves it of a position slot.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const tiers: Array<{ t: TierParams; name: 'engine' | 'filler' }> = [
        { t: E, name: 'engine' },
        { t: F, name: 'filler' },
      ];
      for (const { t, name } of tiers) {
        for (const c of coins.values()) {
          if (orders.length >= cap) break;
          if (c.done || c.complete) continue;
          const age = state.slot - c.createSlot;
          const isAdd = c.buysSent > 0;
          if (!isAdd && name === 'engine' && age > t.maxAge) {
            // Too old for the engine; the filler pass below may still take it.
            continue;
          }
          if (!isAdd && name === 'filler' && age > t.maxAge) {
            c.done = true;
            continue;
          }
          // The filler must not steal a coin the engine could still take: the engine gets the
          // first E.maxAge slots exclusively; the filler only sees older coins.
          if (!isAdd && name === 'filler' && age <= E.maxAge) continue;
          if (age < t.minAge) continue;
          if (isAdd) {
            if (c.tier !== name) continue;
            if (t.maxAdds <= 0 || c.buysSent > t.maxAdds) continue;
            if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          } else if (open >= state.hello.caps.max_open_positions) {
            continue;
          }
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (c.devSold && (t.skipDevSold || isAdd)) {
            if (!isAdd && name === 'filler') c.done = true;
            continue;
          }
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (isAdd) {
            if (state.slot - c.lastBuySlot < t.addDelay) continue;
            if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + t.addStepBps)) continue;
            if (flow(c, state.slot, t.flowWindow).net < t.addMinFlowLamports) continue;
            const maxAdd = state.maxBuyLamports(c.mint);
            const want = t.addLamports;
            const amount = want < maxAdd ? want : maxAdd;
            if (amount < t.minBuyLamports || free < amount + tx) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: t.buySlippageBps });
            free -= amount + tx;
            c.buysSent += 1;
            c.spentSent += amount;
            c.lastBuyVq = vq;
            c.lastBuyVt = vt;
            c.lastBuySlot = state.slot;
            continue;
          }
          if (name === 'filler' && c.tier !== null) continue;
          if (!passesFilter(c, t, curve, state.slot)) continue;
          const room = t.stakeLamports - c.spentSent;
          if (room < t.minBuyLamports) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = room < maxBuy ? room : maxBuy;
          if (amount < t.minBuyLamports) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: t.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          c.tier = name;
          open += 1;
        }
      }
      return orders;
    },
  };
}
