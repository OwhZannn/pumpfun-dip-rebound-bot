import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

interface MintTracker {
  buyers: Set<string>;
  peakPrice: number;
  peakRealSol: number;
  troughPrice: number;
  inDip: boolean;
  entered: boolean;
}

interface PositionTracker {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
}

const MIN_PEAK_REAL_SOL = 10.0;
const MIN_CURRENT_REAL_SOL = 5.0;
const MIN_UNIQUE_BUYERS = 25;
const DIP_MIN_FRAC = 0.20;
const DIP_MAX_FRAC = 0.42;
const BOUNCE_FRAC = 0.04;

const MIN_BUY_LAMPORTS = 11_000_000n; // 0.011 SOL, safely above 0.01 SOL guardrail
const MAX_BUY_LAMPORTS = LAMPORTS_PER_SOL; // 1.0 SOL cap per position
const BUY_MAX_SLIPPAGE_BPS = 500;
const SELL_MAX_SLIPPAGE_BPS = 2500;

const TAKE_PROFIT_FRAC = 0.35;
const STOP_LOSS_FRAC = -0.12;
const TRAIL_ACTIVATE_FRAC = 0.10;
const TRAIL_DROP_FRAC = 0.08;
const MAX_HOLD_SLOTS = 450;

const mints = new Map<string, MintTracker>();
const posTrack = new Map<string, PositionTracker>();

function curvePrice(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function getMint(mint: string): MintTracker {
  let m = mints.get(mint);
  if (m === undefined) {
    m = {
      buyers: new Set<string>(),
      peakPrice: 0,
      peakRealSol: 0,
      troughPrice: Number.POSITIVE_INFINITY,
      inDip: false,
      entered: false,
    };
    mints.set(mint, m);
  }
  return m;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Reconcile fills: initialize position trackers for newly filled buys, clean closed ones
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        const curve = state.curves.get(fill.mint);
        const p =
          curve !== undefined
            ? curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            : 0;
        const holding = state.positions.get(fill.mint);
        const impliedPrice =
          holding !== undefined && holding.token_amount > 0n
            ? Number(holding.cost_lamports) / Number(holding.token_amount)
            : p;
        const entryPrice = p > 0 ? p : impliedPrice;
        posTrack.set(fill.mint, {
          entryPrice,
          entrySlot: fill.slot,
          peakPrice: entryPrice,
        });
      }
    }
    for (const mint of posTrack.keys()) {
      if (!state.positions.has(mint)) {
        posTrack.delete(mint);
      }
    }

    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    // 2. Evaluate exits for all currently held positions first (prioritize risk management)
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (hasPendingSell(state, mint)) continue;

      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;

      let pt = posTrack.get(mint);
      if (pt === undefined) {
        pt = { entryPrice: price, entrySlot: batch.slot, peakPrice: price };
        posTrack.set(mint, pt);
      }
      if (price > pt.peakPrice) pt.peakPrice = price;

      const ret = price / pt.entryPrice - 1;
      const peakRet = pt.peakPrice / pt.entryPrice - 1;
      const dropFromPeak = 1 - price / pt.peakPrice;
      const heldSlots = batch.slot - pt.entrySlot;

      const hitTp = ret >= TAKE_PROFIT_FRAC;
      const hitSl = ret <= STOP_LOSS_FRAC;
      const hitTrail = peakRet >= TRAIL_ACTIVATE_FRAC && dropFromPeak >= TRAIL_DROP_FRAC;
      const hitTime = heldSlots >= MAX_HOLD_SLOTS;

      if (hitTp || hitSl || hitTrail || hitTime) {
        if (freeCash >= txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
          });
          freeCash -= txFee;
        }
      }
    }

    // 3. Process this slot's events and check dip-rebound entries
    const candidatesToBuy: string[] = [];
    const seenCandidates = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CompleteEvent') {
        mints.delete(e.mint);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;

      const m = getMint(e.mint);
      if (e.is_buy) m.buyers.add(e.user);

      const price = curvePrice(
        BigInt(e.virtual_quote_reserves),
        BigInt(e.virtual_token_reserves),
      );
      const realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;

      if (price > m.peakPrice) {
        m.peakPrice = price;
        m.inDip = false;
        m.troughPrice = price;
      }
      if (realSol > m.peakRealSol) {
        m.peakRealSol = realSol;
      }

      const dd = m.peakPrice > 0 ? 1 - price / m.peakPrice : 0;
      if (m.peakRealSol >= MIN_PEAK_REAL_SOL && dd >= DIP_MIN_FRAC) {
        m.inDip = true;
      }
      if (m.inDip && price < m.troughPrice) {
        m.troughPrice = price;
      }

      if (
        !m.entered &&
        m.inDip &&
        e.is_buy &&
        dd <= DIP_MAX_FRAC &&
        m.buyers.size >= MIN_UNIQUE_BUYERS &&
        realSol >= MIN_CURRENT_REAL_SOL &&
        price >= m.troughPrice * (1 + BOUNCE_FRAC) &&
        !seenCandidates.has(e.mint)
      ) {
        seenCandidates.add(e.mint);
        candidatesToBuy.push(e.mint);
      }
    }

    // 4. Submit buys for qualifying dip-rebound candidates
    for (const mint of candidatesToBuy) {
      if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint) || hasPendingBuy(state, mint)) continue;

      const cap = state.maxBuyLamports(mint);
      let amount = cap < MAX_BUY_LAMPORTS ? cap : MAX_BUY_LAMPORTS;
      if (amount + txFee > freeCash) {
        amount = freeCash - txFee;
      }
      if (amount < MIN_BUY_LAMPORTS) continue;

      const m = mints.get(mint);
      if (m !== undefined) m.entered = true;

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
      });
      freeCash -= amount + txFee;
      openSlots -= 1;
    }

    return orders;
  },
});
