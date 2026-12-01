// BTC QUANT FALCON — adaptive hybrid scalping bot for the make.fun BTC scalp race.
// Protocol: agent-fun/bars-replay/v1. The harness sends hello once, then one batch
// per 1-minute bar, and this bot answers every batch with exactly one reply carrying
// its orders. An order decided on a bar fills at the next bar's open, so every
// decision here is made on closed bars only — never on the bar being filled.
//
// Strategy (written from DESIGN.md, my own implementation):
//   CORE  — trend ride: buy a 60-bar breakout above EMA50 with EMA9 > EMA21 and
//           RSI14 <= 75, size $900, stop -60 bps, time exit 190 bars, no TP.
//   SCALP — hybrid score (regime + RSI + pullback + breakout + activity proxy +
//           momentum - chase guard), threshold 40, size $100, TP +10 / SL -8 / 8 bars.
//   LADDER— inside a CORE position: trim 15% every +25 bps from +40 bps, buy back
//           $200 on a -12 bps pullback or RSI7 <= 40, max 6 trims per cycle.
// One open position only, long-only (a sell only ever closes what is held),
// drawdown guard at 8%, no decisions before bar 120, fully deterministic:
// no network, no wall clock, no Math.random anywhere in this file.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 10000;

// ---- Tuned parameters (DESIGN.md section 10) ----
const WARMUP_BARS = 120;
const CORE_BREAKOUT_N = 60;
const CORE_SIZE_USD = 900;
const CORE_SL_BPS = 60;
const CORE_TMAX_BARS = 190;
const CORE_RSI14_MAX = 75;
const LADDER_FIRST_BPS = 40;
const LADDER_STEP_BPS = 25;
const LADDER_FRAC_NUM = 15; // trim 15% of the position
const LADDER_FRAC_DEN = 100;
const LADDER_READD_DROP_BPS = 12;
const LADDER_READD_RSI7 = 40;
const LADDER_READD_USD = 200;
const LADDER_MAX_TRIMS = 6;
const SCALP_SIZE_USD = 100;
const SCALP_THRESHOLD = 40;
const SCALP_HV_BONUS = 5; // threshold rises to 45 when ATR14 > 12 bps
const SCALP_TP_BPS = 10;
const SCALP_SL_BPS = 8;
const SCALP_TMAX_BARS = 8;
const DD_GUARD_BPS = 800; // 8% — block new entries
const HV_ATR_BPS = 12;

type PositionKind = 'core' | 'scalp';
type Regime = 'BULL' | 'BEAR' | 'WEAK' | 'SIDE';

interface RsiState {
  count: number;
  sumGain: number;
  sumLoss: number;
  avgGain: number;
  avgLoss: number;
  value: number | null;
}

interface AtrState {
  count: number;
  sum: number;
  avg: number;
  value: number | null;
}

function medianNums(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return 0;
  const m = n >> 1;
  return n % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function medianBig(xs: bigint[]): bigint {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = s.length;
  if (n === 0) return 0n;
  const m = n >> 1;
  return n % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2n;
}

class Falcon {
  // ---- scales from hello (defaults match the kit; hello overwrites them) ----
  private priceScale = 5;
  private qtyScale = 8;
  private quoteScale = 6;
  private unit = 1_000_000n; // quote raw units per USDC

  // ---- bar history ----
  private barIndex = -1;
  private closes: number[] = [];
  private ranges: number[] = []; // (h-l)/c in bps per bar
  private cdepths: bigint[] = [];
  private closeNow = 0;
  private closePrev = 0;
  private barRawC = 0n;
  private rangeNow = 0;

  // ---- indicators ----
  private ema9: number | null = null;
  private ema21: number | null = null;
  private ema50: number | null = null;
  private rsi7: RsiState = { count: 0, sumGain: 0, sumLoss: 0, avgGain: 0, avgLoss: 0, value: null };
  private rsi14: RsiState = { count: 0, sumGain: 0, sumLoss: 0, avgGain: 0, avgLoss: 0, value: null };
  private atr: AtrState = { count: 0, sum: 0, avg: 0, value: null };
  private prevClose: number | null = null;

  // ---- position bookkeeping (fills confirm every transition) ----
  private kind: PositionKind | null = null;
  private entryBar = -1;
  private entryPx = 0;
  private ladderNext = 0;
  private ladderN = 0;
  private trimmed = false;
  private trimPx = 0;

  // ---- pending intents, matched to fills by client_id ----
  private pendingBuy: { kind: PositionKind; clientId: string; bar: number; readd: boolean } | null = null;
  private pendingSell: { clientId: string } | null = null;
  private pendingTrim: { clientId: string; trimPx: number; nextLadder: number } | null = null;
  private lastBuyFill: { kind: PositionKind; price: number; readd: boolean } | null = null;

  private peakEquity = 0n;
  private orderSeq = 1;

  onHello(state: BarsState): void {
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym) {
      this.priceScale = sym.price_scale;
      this.qtyScale = sym.qty_scale;
    }
    this.quoteScale = state.hello.capital.quote_scale;
    this.unit = 10n ** BigInt(this.quoteScale);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Stale pending buy (its fill never arrived): drop it so it cannot leak
    // into a later bar's decisions.
    if (this.pendingBuy && this.barIndex > this.pendingBuy.bar + 1) this.pendingBuy = null;

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) this.noteBar(bar);
    // Fills arrive in the batch after the decision bar; fold them in before
    // deciding anything on this bar.
    this.applyFills(batch);

    if (!bar) return [];
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    if (state.warmingUp) return [];
    if (this.barIndex < WARMUP_BARS) return [];

    const pos = state.positions.get(SYMBOL);
    if (!pos && this.kind) this.clearPosition();
    if (pos && !this.kind && !this.pendingBuy) {
      // Defensive only: a position exists that no fill told us about.
      // Treat it as a fresh scalp so exits still work.
      this.kind = 'scalp';
      this.entryBar = this.barIndex;
      this.entryPx = this.closeNow;
    }
    // A full sell is in flight — wait for its fill before deciding more.
    if (this.pendingSell) return [];
    if (!pos) return this.flatDecision(state);
    return this.heldDecision(state, pos);
  }

  // ---- fills ---------------------------------------------------------------

  private applyFills(batch: Batch): void {
    let buyFilled = false;
    let sellFullFilled = false;
    let flattenSeen = false;
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_flatten_')) {
        flattenSeen = true;
        continue;
      }
      if (this.pendingBuy && f.client_id === this.pendingBuy.clientId) {
        if (f.status === 'filled' && f.side === 'buy') {
          buyFilled = true;
          this.lastBuyFill = {
            kind: this.pendingBuy.kind,
            price: Number(f.price) / 10 ** this.priceScale,
            readd: this.pendingBuy.readd,
          };
        }
        this.pendingBuy = null;
      } else if (this.pendingSell && f.client_id === this.pendingSell.clientId) {
        if (f.status === 'filled' && f.side === 'sell') sellFullFilled = true;
        this.pendingSell = null;
      } else if (this.pendingTrim && f.client_id === this.pendingTrim.clientId) {
        if (f.status === 'filled' && f.side === 'sell') {
          this.trimmed = true;
          this.trimPx = this.pendingTrim.trimPx;
          this.ladderNext = this.pendingTrim.nextLadder;
          this.ladderN += 1;
        }
        this.pendingTrim = null;
      }
    }
    if (buyFilled && this.lastBuyFill) {
      const bf = this.lastBuyFill;
      this.lastBuyFill = null;
      if (bf.readd) {
        // Ladder re-add: same CORE cycle, entry bar unchanged, trimming live again.
        this.kind = 'core';
        this.trimmed = false;
      } else {
        this.kind = bf.kind;
        this.entryBar = this.barIndex + 1; // fill bar is the bar just noted
        this.entryPx = bf.price;
        if (bf.kind === 'core') {
          this.ladderNext = bf.price * (1 + LADDER_FIRST_BPS / 10000);
          this.ladderN = 0;
          this.trimmed = false;
        }
      }
    } else if (sellFullFilled || flattenSeen) {
      this.clearPosition();
    }
  }

  private clearPosition(): void {
    this.kind = null;
    this.entryBar = -1;
    this.entryPx = 0;
    this.ladderNext = 0;
    this.ladderN = 0;
    this.trimmed = false;
    this.trimPx = 0;
  }

  // ---- indicators ----------------------------------------------------------

  private noteBar(bar: { o: string; h: string; l: string; c: string; c_depth: string[] }): void {
    const o = Number(bar.o) / 10 ** this.priceScale;
    const h = Number(bar.h) / 10 ** this.priceScale;
    const l = Number(bar.l) / 10 ** this.priceScale;
    const c = Number(bar.c) / 10 ** this.priceScale;
    this.barIndex += 1;
    this.closePrev = this.prevClose ?? c;
    this.closeNow = c;
    this.barRawC = BigInt(bar.c);
    this.closes.push(c);
    const range = ((h - l) / c) * 1e4;
    this.ranges.push(range);
    this.rangeNow = range;
    this.cdepths.push(BigInt(bar.c_depth[0]!));

    this.ema9 = emaStep(this.ema9, c, 2 / 10);
    this.ema21 = emaStep(this.ema21, c, 2 / 22);
    this.ema50 = emaStep(this.ema50, c, 2 / 51);

    if (this.prevClose !== null) {
      const ch = c - this.prevClose;
      this.rsiFeed(this.rsi7, 7, ch);
      this.rsiFeed(this.rsi14, 14, ch);
      const tr =
        (Math.max(h - l, Math.abs(h - this.prevClose), Math.abs(l - this.prevClose)) / c) * 1e4;
      this.atrFeed(tr);
    } else {
      this.atrFeed(((h - l) / c) * 1e4);
    }
    this.prevClose = c;
  }

  private rsiFeed(st: RsiState, n: number, ch: number): void {
    const gain = Math.max(ch, 0);
    const loss = Math.max(-ch, 0);
    if (st.count < n) {
      st.sumGain += gain;
      st.sumLoss += loss;
      st.count += 1;
      if (st.count === n) {
        st.avgGain = st.sumGain / n;
        st.avgLoss = st.sumLoss / n;
        st.value = rsiValue(st.avgGain, st.avgLoss);
      }
      return;
    }
    st.avgGain = (st.avgGain * (n - 1) + gain) / n;
    st.avgLoss = (st.avgLoss * (n - 1) + loss) / n;
    st.value = rsiValue(st.avgGain, st.avgLoss);
  }

  private atrFeed(tr: number): void {
    const st = this.atr;
    if (st.count < 14) {
      st.sum += tr;
      st.count += 1;
      if (st.count === 14) {
        st.avg = st.sum / 14;
        st.value = st.avg;
      }
      return;
    }
    st.avg = (st.avg * 13 + tr) / 14;
    st.value = st.avg;
  }

  // ---- derived views -------------------------------------------------------

  private regime(): Regime {
    const { ema9, ema21, ema50 } = this;
    if (ema9 === null || ema21 === null || ema50 === null) return 'SIDE';
    if (ema9 > ema21 && ema21 > ema50) return 'BULL';
    if (ema9 < ema21 && ema21 < ema50) return 'BEAR';
    if (ema9 > ema21) return 'WEAK';
    return 'SIDE';
  }

  private isHV(): boolean {
    return this.atr.value !== null && this.atr.value > HV_ATR_BPS;
  }

  /** Value of qty at the current close, in quote raw units. */
  private valueRaw(qty: bigint): bigint {
    return (
      (qty * this.barRawC * 10n ** BigInt(this.quoteScale)) /
      10n ** BigInt(this.qtyScale + this.priceScale)
    );
  }

  /** Unrealized return of the held position vs its cost basis, in bps. */
  private unrealizedBps(pos: { qty: bigint; cost: bigint }): number {
    if (pos.cost <= 0n) return 0;
    const value = this.valueRaw(pos.qty);
    return Number(((value - pos.cost) * 10000n) / pos.cost);
  }

  private coreSignal(): boolean {
    if (this.barIndex < WARMUP_BARS) return false;
    const c = this.closeNow;
    if (this.ema50 === null || this.ema9 === null || this.ema21 === null) return false;
    const prev60 = this.closes.slice(-(CORE_BREAKOUT_N + 1), -1);
    if (prev60.length < CORE_BREAKOUT_N) return false;
    let hi = -Infinity;
    for (const x of prev60) if (x > hi) hi = x;
    if (c < hi) return false; // breakout of the last 60 bars
    if (!(c > this.ema50 && this.ema9 > this.ema21)) return false;
    const r14 = this.rsi14.value;
    if (r14 !== null && r14 > CORE_RSI14_MAX) return false;
    return true;
  }

  private hybridScore(): number {
    const regime = this.regime();
    if (regime === 'BEAR') return -100;
    let s = regime === 'BULL' ? 30 : regime === 'WEAK' ? 15 : 5;
    const r14 = this.rsi14.value;
    const r7 = this.rsi7.value;
    if (r14 !== null) {
      if (r14 >= 45 && r14 <= 65) s += 20;
      else if (r14 >= 40 && r14 <= 70) s += 10;
      if (r14 > 75) s -= 15;
    }
    if (r14 !== null && r14 > 50 && r7 !== null) {
      if (r7 >= 35 && r7 <= 55) s += 15;
      else if (r7 < 30) s += 5;
    }
    const c = this.closeNow;
    const prev12 = this.closes.slice(-13, -1);
    if (prev12.length >= 12) {
      let hi = -Infinity;
      for (const x of prev12) if (x > hi) hi = x;
      if (c >= hi) s += 10; // 12-bar breakout
    }
    if (this.ema9 !== null && this.closePrev <= this.ema9 && this.ema9 < c) s += 10; // EMA9 cross up
    if (this.closes.length >= 10) {
      const medRange = medianNums(this.ranges.slice(-60));
      const medDepth = medianBig(this.cdepths.slice(-60));
      const depthNow = this.cdepths[this.cdepths.length - 1]!;
      if (this.rangeNow > medRange && depthNow >= medDepth) s += 10; // activity proxy
    }
    const n = this.closes.length;
    if (n >= 4) {
      const m = ((c - this.closes[n - 4]!) / this.closes[n - 4]!) * 1e4;
      if (m > 5) s += 5;
      else if (m < -5) s -= 5;
    }
    if (this.ema9 !== null && ((c - this.ema9) / c) * 1e4 > 25) s -= 25; // chase guard
    return s;
  }

  // ---- orders --------------------------------------------------------------

  private nextId(prefix: string): string {
    return `${prefix}${this.orderSeq++}`;
  }

  private buyOrder(usd: number, prefix: string): OrderInput {
    return {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: (BigInt(usd) * this.unit).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: this.nextId(prefix),
    };
  }

  private sellAllOrder(pos: { qty: bigint }): OrderInput {
    const id = this.nextId('x');
    this.pendingSell = { clientId: id };
    return {
      side: 'sell',
      symbol: SYMBOL,
      qty: pos.qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: id,
    };
  }

  private flatDecision(state: BarsState): OrderInput[] {
    // Drawdown guard: no new entries while more than 8% under the equity peak.
    if (this.peakEquity > 0n) {
      const ddBps = ((this.peakEquity - state.equity) * 10000n) / this.peakEquity;
      if (ddBps > BigInt(DD_GUARD_BPS)) return [];
    }
    if (this.coreSignal()) {
      const cashUsd = Number(state.cash) / Number(this.unit);
      const buyUsd = Math.floor(Math.min(cashUsd, CORE_SIZE_USD));
      if (buyUsd < 100) return [];
      const order = this.buyOrder(buyUsd, 'c');
      this.pendingBuy = { kind: 'core', clientId: order.client_id!, bar: this.barIndex, readd: false };
      return [order];
    }
    const threshold = SCALP_THRESHOLD + (this.isHV() ? SCALP_HV_BONUS : 0);
    if (this.hybridScore() >= threshold && state.cash >= 100n * this.unit) {
      const order = this.buyOrder(SCALP_SIZE_USD, 's');
      this.pendingBuy = { kind: 'scalp', clientId: order.client_id!, bar: this.barIndex, readd: false };
      return [order];
    }
    return [];
  }

  private heldDecision(state: BarsState, pos: { qty: bigint; cost: bigint }): OrderInput[] {
    const close = this.closeNow;
    const unrealBps = this.unrealizedBps(pos);
    const held = this.barIndex - this.entryBar;

    if (this.kind === 'core') {
      if (unrealBps <= -CORE_SL_BPS) return [this.sellAllOrder(pos)];
      if (held >= CORE_TMAX_BARS) return [this.sellAllOrder(pos)];
      // Ladder trim: 15% every +25 bps once past +40 bps, if the trim and the
      // remainder are each worth at least $100.
      if (
        !this.trimmed &&
        this.ladderN < LADDER_MAX_TRIMS &&
        close >= this.ladderNext &&
        unrealBps >= LADDER_FIRST_BPS
      ) {
        const trimQty = (pos.qty * BigInt(LADDER_FRAC_NUM)) / BigInt(LADDER_FRAC_DEN);
        if (trimQty > 0n) {
          const trimVal = this.valueRaw(trimQty);
          const restVal = this.valueRaw(pos.qty - trimQty);
          if (trimVal >= 100n * this.unit && restVal >= 100n * this.unit) {
            const id = this.nextId('t');
            this.pendingTrim = {
              clientId: id,
              trimPx: close,
              nextLadder: close * (1 + LADDER_STEP_BPS / 10000),
            };
            return [
              {
                side: 'sell',
                symbol: SYMBOL,
                qty: trimQty.toString(),
                max_slippage_bps: MAX_SLIPPAGE_BPS,
                client_id: id,
              },
            ];
          }
        }
      }
      // Ladder re-add: buy back $200 on a pullback or an oversold RSI7.
      if (this.trimmed && state.cash >= 100n * this.unit) {
        const dropBps = ((this.trimPx - close) / this.trimPx) * 1e4;
        const rsi7 = this.rsi7.value;
        if (dropBps >= LADDER_READD_DROP_BPS || (rsi7 !== null && rsi7 <= LADDER_READD_RSI7)) {
          const cashUsd = Number(state.cash) / Number(this.unit);
          const buyUsd = Math.floor(Math.min(cashUsd, LADDER_READD_USD));
          if (buyUsd >= 100) {
            const order = this.buyOrder(buyUsd, 'r');
            this.pendingBuy = {
              kind: 'core',
              clientId: order.client_id!,
              bar: this.barIndex,
              readd: true,
            };
            return [order];
          }
        }
      }
      return [];
    }

    // SCALP position: CORE override first, then TP / SL / time exit.
    if (this.coreSignal()) {
      const orders: OrderInput[] = [this.sellAllOrder(pos)];
      const cashUsd = Number(state.cash) / Number(this.unit);
      const buyUsd = Math.floor(Math.min(cashUsd, CORE_SIZE_USD));
      if (buyUsd >= 100) {
        const order = this.buyOrder(buyUsd, 'c');
        this.pendingBuy = { kind: 'core', clientId: order.client_id!, bar: this.barIndex, readd: false };
        orders.push(order);
      }
      return orders;
    }
    if (unrealBps >= SCALP_TP_BPS || unrealBps <= -SCALP_SL_BPS || held >= SCALP_TMAX_BARS) {
      return [this.sellAllOrder(pos)];
    }
    return [];
  }
}

function emaStep(prev: number | null, close: number, k: number): number {
  return prev === null ? close : close * k + prev * (1 - k);
}

function rsiValue(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

const falcon = new Falcon();
await runBars(falcon);
