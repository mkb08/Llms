"""5-Minute Window Chronometrist, Min 0-2 Recon Tracker & Last-3-Minutes Config Matrix Tensor."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Dict, List, Optional, Sequence, Tuple

from config import CONFIG


class WindowPhase(str, Enum):
    RECON = "RECON_MIN_0_2"
    SNIPER_EARLY = "SNIPER_EARLY_120_180"
    SNIPER_MID = "SNIPER_MID_180_240"
    SNIPER_ULTRA = "SNIPER_ULTRA_240_295"
    SETTLEMENT_LOCK = "SETTLEMENT_LOCK_295_300"


@dataclass(frozen=True)
class ChronometerState:
    window_id: int
    now_ts: float
    elapsed_sec: float
    remaining_sec: float
    phase: WindowPhase
    execution_gate_open: bool
    sub_window_label: str


class WindowChronometrist:
    """Agent 1 engine: tracks exact UTC 5-minute windows and controls the Min 2-5 Execution Gate."""

    def __init__(self, window_sec: int = CONFIG.doctrine.window_duration_sec) -> None:
        self.window_sec = window_sec

    def state(self, timestamp: Optional[float] = None) -> ChronometerState:
        now = timestamp if timestamp is not None else time.time()
        window_id = int(now // self.window_sec) * self.window_sec
        elapsed = now - window_id
        remaining = max(0.0, self.window_sec - elapsed)

        if elapsed < CONFIG.doctrine.recon_end_sec:
            phase = WindowPhase.RECON
            gate_open = False
            label = "Minutes 0-2 Reconnaissance & Trap Mapping (Execution Locked)"
        elif elapsed < CONFIG.doctrine.early_last_3m_end_sec:
            phase = WindowPhase.SNIPER_EARLY
            gate_open = True
            label = "Early Last-3m [120s-180s] Post-Sweep Sniper Window"
        elif elapsed < CONFIG.doctrine.mid_last_3m_end_sec:
            phase = WindowPhase.SNIPER_MID
            gate_open = True
            label = "Mid Last-3m [180s-240s] Drift-Away Confirmation Window"
        elif elapsed < CONFIG.doctrine.ultra_theta_cutoff_sec:
            phase = WindowPhase.SNIPER_ULTRA
            gate_open = True
            label = "Ultra-Theta Crush [240s-295s] Exponential FPT Decay"
        else:
            phase = WindowPhase.SETTLEMENT_LOCK
            gate_open = False
            label = "Settlement Buffer [295s-300s] New Entries Locked"

        return ChronometerState(
            window_id=window_id,
            now_ts=now,
            elapsed_sec=round(elapsed, 2),
            remaining_sec=round(remaining, 2),
            phase=phase,
            execution_gate_open=gate_open,
            sub_window_label=label,
        )


@dataclass
class TickSample:
    epoch: float
    quote: float
    elapsed_sec: float


@dataclass
class ReconSummary:
    window_id: int
    symbol: str
    tick_count: int = 0
    open_price: float = 0.0
    current_price: float = 0.0
    recon_high: float = float("-inf")
    recon_low: float = float("inf")
    recon_range: float = 0.0
    last3m_high: float = float("-inf")
    last3m_low: float = float("inf")
    recon_sigma_per_sqrt_s: float = 0.0
    last3m_sigma_per_sqrt_s: float = 0.0
    vol_ratio: float = 1.0
    tick_velocity: float = 0.0
    tick_acceleration: float = 0.0
    drift_per_sec: float = 0.0
    hurst_exponent: float = 0.5
    swept_high_exhaustion: bool = False
    swept_low_exhaustion: bool = False


class ReconAndMicrostructureTracker:
    """Tracks Min 0-2 extremes, fakeouts, realized volatility, velocity, and Hurst exponent per symbol."""

    def __init__(self, chronometrist: Optional[WindowChronometrist] = None) -> None:
        self.chrono = chronometrist or WindowChronometrist()
        self._ticks: Dict[Tuple[int, str], List[TickSample]] = {}

    def ingest_tick(self, symbol: str, quote: float, epoch: Optional[float] = None) -> ReconSummary:
        st = self.chrono.state(epoch)
        key = (st.window_id, symbol)
        buf = self._ticks.setdefault(key, [])
        buf.append(TickSample(epoch=st.now_ts, quote=float(quote), elapsed_sec=st.elapsed_sec))
        # Prune older windows beyond last 4 cycles in memory
        stale_keys = [k for k in self._ticks if k[0] < st.window_id - 1200]
        for sk in stale_keys:
            self._ticks.pop(sk, None)
        return self.summarize(symbol, st.window_id)

    def get_ticks(self, window_id: int, symbol: str) -> List[TickSample]:
        return list(self._ticks.get((window_id, symbol), []))

    @staticmethod
    def _calc_sigma_per_sqrt_sec(samples: Sequence[TickSample]) -> float:
        if len(samples) < 3:
            return 0.0
        var_sum = 0.0
        n = 0
        for i in range(1, len(samples)):
            dt = max(0.1, samples[i].epoch - samples[i - 1].epoch)
            dq = samples[i].quote - samples[i - 1].quote
            var_sum += (dq * dq) / dt
            n += 1
        return math.sqrt(var_sum / max(1, n))

    @staticmethod
    def _calc_hurst(prices: Sequence[float]) -> float:
        if len(prices) < 16:
            return 0.5
        diffs = [prices[i] - prices[i - 1] for i in range(1, len(prices))]
        mean_d = sum(diffs) / len(diffs)
        dev = [d - mean_d for d in diffs]
        cum = []
        running = 0.0
        for x in dev:
            running += x
            cum.append(running)
        r = max(cum) - min(cum)
        std = math.sqrt(sum(x * x for x in dev) / max(1, len(dev)))
        if std <= 1e-12 or r <= 1e-12:
            return 0.5
        h = math.log(r / std) / math.log(len(diffs))
        return max(0.05, min(0.95, h))

    def summarize(self, symbol: str, window_id: Optional[int] = None) -> ReconSummary:
        wid = window_id if window_id is not None else self.chrono.state().window_id
        buf = self._ticks.get((wid, symbol), [])
        if not buf:
            return ReconSummary(window_id=wid, symbol=symbol)

        recon = [t for t in buf if t.elapsed_sec < CONFIG.doctrine.recon_end_sec]
        last3m = [t for t in buf if t.elapsed_sec >= CONFIG.doctrine.recon_end_sec]

        r_high = max((t.quote for t in recon), default=buf[0].quote)
        r_low = min((t.quote for t in recon), default=buf[0].quote)
        l_high = max((t.quote for t in last3m), default=r_high)
        l_low = min((t.quote for t in last3m), default=r_low)

        sigma_recon = self._calc_sigma_per_sqrt_sec(recon if len(recon) >= 3 else buf)
        sigma_last3m = self._calc_sigma_per_sqrt_sec(last3m) if len(last3m) >= 3 else sigma_recon
        vol_ratio = (sigma_last3m / sigma_recon) if sigma_recon > 1e-12 else 1.0

        recent = buf[-10:]
        vel_prev = 0.0
        vel_curr = 0.0
        if len(recent) >= 4:
            mid = len(recent) // 2
            dt1 = max(0.25, recent[mid].epoch - recent[0].epoch)
            dt2 = max(0.25, recent[-1].epoch - recent[mid].epoch)
            vel_prev = (recent[mid].quote - recent[0].quote) / dt1
            vel_curr = (recent[-1].quote - recent[mid].quote) / dt2
            accel = (vel_curr - vel_prev) / max(0.25, (dt1 + dt2) * 0.5)
        elif len(recent) >= 2:
            dt = max(0.25, recent[-1].epoch - recent[0].epoch)
            vel_curr = (recent[-1].quote - recent[0].quote) / dt
            accel = 0.0
        else:
            accel = 0.0

        total_dt = max(1.0, buf[-1].epoch - buf[0].epoch)
        drift = (buf[-1].quote - buf[0].quote) / total_dt
        hurst = self._calc_hurst([t.quote for t in buf[-64:]])

        spot = buf[-1].quote
        r_range = max(0.0, r_high - r_low)
        swept_high = r_range > 0 and l_high > r_high and spot < r_high - 0.15 * r_range and vel_curr < 0
        swept_low = r_range > 0 and l_low < r_low and spot > r_low + 0.15 * r_range and vel_curr > 0

        return ReconSummary(
            window_id=wid,
            symbol=symbol,
            tick_count=len(buf),
            open_price=buf[0].quote,
            current_price=spot,
            recon_high=r_high,
            recon_low=r_low,
            recon_range=round(r_range, 6),
            last3m_high=l_high,
            last3m_low=l_low,
            recon_sigma_per_sqrt_s=sigma_recon,
            last3m_sigma_per_sqrt_s=sigma_last3m,
            vol_ratio=round(vol_ratio, 4),
            tick_velocity=vel_curr,
            tick_acceleration=accel,
            drift_per_sec=drift,
            hurst_exponent=round(hurst, 4),
            swept_high_exhaustion=swept_high,
            swept_low_exhaustion=swept_low,
        )


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def first_passage_survival_prob(
    barrier_distance: float,
    drift_away_per_sec: float,
    sigma_per_sqrt_sec: float,
    horizon_sec: float,
) -> float:
    """
    Exact Brownian First-Passage Time survival probability P(max_{0<=t<=T} X_t < d).
    Positive drift_away_per_sec means price is drifting AWAY from the barrier, increasing survival.
    """
    d = abs(barrier_distance)
    t = max(1.0, horizon_sec)
    sigma = max(1e-8, sigma_per_sqrt_sec)
    # Drift TOWARD the barrier is negative of drift_away
    mu_toward = -drift_away_per_sec
    denom = sigma * math.sqrt(t)

    term1 = _norm_cdf((d - mu_toward * t) / denom)
    exponent = (2.0 * mu_toward * d) / (sigma * sigma)
    if exponent > 60.0:
        term2 = 0.0
    elif exponent < -60.0:
        term2 = 0.0
    else:
        term2 = math.exp(exponent) * _norm_cdf((-d - mu_toward * t) / denom)

    surv = max(0.0, min(0.9999, term1 - term2))
    return round(surv, 6)


@dataclass
class MatrixCellEvaluation:
    window_id: int
    elapsed_sec: float
    phase: WindowPhase
    symbol: str
    duration_val: int
    duration_unit: str
    duration_sec_equiv: float
    barrier: str
    direction: str  # "UPPER" or "LOWER"
    barrier_distance: float
    spot: float
    ask_price: float
    payout: float
    yield_pct: float
    break_even_win_prob: float
    fpt_survival_prob: float
    posterior_survival_prob: float
    blended_survival_prob: float
    expected_value_per_dollar: float
    kelly_fraction: float
    archetype_tag: str
    score: float


class ConfigMatrixTensor:
    """Exhaustive multi-dimensional Last-3-Minutes evaluation matrix across symbols, durations, and barriers."""

    @staticmethod
    def duration_to_seconds(duration: int, unit: str) -> float:
        if unit == "s":
            return float(duration)
        if unit == "m":
            return float(duration * 60)
        if unit == "t":
            return float(duration * 1.5)
        return float(duration * 60)

    @staticmethod
    def build_candidate_durations(remaining_sec: float) -> List[Tuple[int, str]]:
        candidates: List[Tuple[int, str]] = []
        aligned_sec = int(max(15, min(180, math.floor(remaining_sec))))
        if aligned_sec >= 15:
            candidates.append((aligned_sec, "s"))
        for d, u in ((1, "m"), (2, "m"), (3, "m"), (60, "s"), (90, "s")):
            if ConfigMatrixTensor.duration_to_seconds(d, u) <= max(65.0, remaining_sec + 15.0):
                candidates.append((d, u))
        # Deduplicate while preserving order
        seen = set()
        unique: List[Tuple[int, str]] = []
        for item in candidates:
            if item not in seen:
                seen.add(item)
                unique.append(item)
        return unique

    @staticmethod
    def evaluate_cell(
        chrono: ChronometerState,
        recon: ReconSummary,
        quote: Dict[str, object],
        posterior_prob: Optional[float] = None,
    ) -> MatrixCellEvaluation:
        symbol = str(quote["symbol"])
        barrier = str(quote["barrier"])
        direction = "UPPER" if barrier.startswith("+") else "LOWER"
        spot = float(quote.get("spot") or recon.current_price or 0.0)
        ask = float(quote["ask_price"])
        payout = float(quote["payout"])
        dur_val = int(quote["duration"])
        dur_unit = str(quote["duration_unit"])
        dur_sec = ConfigMatrixTensor.duration_to_seconds(dur_val, dur_unit)

        if barrier.startswith(("+", "-")):
            distance = abs(float(barrier))
        else:
            distance = abs(float(barrier) - spot)

        # Drift away from barrier: if UPPER barrier (+), downward drift (drift < 0) moves away
        drift_away = -recon.drift_per_sec if direction == "UPPER" else recon.drift_per_sec
        sigma = max(recon.last3m_sigma_per_sqrt_s, recon.recon_sigma_per_sqrt_s * 0.75, 1e-6)
        fpt_prob = first_passage_survival_prob(distance, drift_away, sigma, dur_sec)

        post_prob = posterior_prob if posterior_prob is not None else fpt_prob
        blended = round(0.55 * fpt_prob + 0.45 * post_prob, 6)

        yield_pct = ((payout - ask) / ask) * 100.0 if ask > 0 else 0.0
        break_even = (ask / payout) if payout > 0 else 1.0
        b_odds = (payout - ask) / ask if ask > 0 else 0.0
        ev_per_dollar = blended * (1.0 + b_odds) - 1.0

        raw_kelly = ((blended * (1.0 + b_odds) - 1.0) / b_odds) if b_odds > 0 else 0.0
        kelly = max(0.0, min(CONFIG.doctrine.max_kelly_fraction, raw_kelly * 0.25))

        if direction == "UPPER" and recon.swept_high_exhaustion:
            archetype = "POST_SWEEP_EXHAUSTION"
        elif direction == "LOWER" and recon.swept_low_exhaustion:
            archetype = "POST_SWEEP_EXHAUSTION"
        elif recon.vol_ratio < 0.85 and chrono.elapsed_sec >= CONFIG.doctrine.ultra_theta_start_sec:
            archetype = "THETA_CRUSH"
        elif drift_away > 0:
            archetype = "UNILATERAL_DRIFT_AWAY"
        else:
            archetype = "STRUCTURAL_RANGE_SHIELD"

        score = ev_per_dollar * 100.0 + (blended - break_even) * 50.0 + (1.0 - recon.vol_ratio) * 5.0

        return MatrixCellEvaluation(
            window_id=chrono.window_id,
            elapsed_sec=chrono.elapsed_sec,
            phase=chrono.phase,
            symbol=symbol,
            duration_val=dur_val,
            duration_unit=dur_unit,
            duration_sec_equiv=dur_sec,
            barrier=barrier,
            direction=direction,
            barrier_distance=round(distance, 6),
            spot=spot,
            ask_price=ask,
            payout=payout,
            yield_pct=round(yield_pct, 2),
            break_even_win_prob=round(break_even, 4),
            fpt_survival_prob=fpt_prob,
            posterior_survival_prob=round(post_prob, 4),
            blended_survival_prob=blended,
            expected_value_per_dollar=round(ev_per_dollar, 4),
            kelly_fraction=round(kelly, 5),
            archetype_tag=archetype,
            score=round(score, 4),
        )
