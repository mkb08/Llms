"""Tri-Tier Unified Self-Learning Engine: Counterfactual Shadow Replay + Beta-Binomial Priors + LinUCB + Hedge + Symbolic Vetoes."""

from __future__ import annotations

import json
import math
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from data_collector import COLLECTOR, SyndicateDataCollector


@dataclass
class BetaPosterior:
    bucket_key: str
    alpha: float
    beta: float
    samples: int

    @property
    def mean(self) -> float:
        return self.alpha / max(1e-9, self.alpha + self.beta)

    @property
    def lower_credible_bound(self) -> float:
        """95% conservative Wilson/Normal-approx lower credible bound for safe Kelly sizing."""
        n = self.alpha + self.beta
        m = self.mean
        se = math.sqrt((m * (1.0 - m)) / max(1.0, n + 1.0))
        return max(0.01, round(m - 1.645 * se, 6))


class BetaSurvivalStore:
    """Hierarchical Beta-Binomial survival priors with exponential forgetting."""

    def __init__(self, decay: float = 0.995) -> None:
        self.decay = decay
        self._priors: Dict[str, BetaPosterior] = {}

    @staticmethod
    def build_bucket_key(symbol: str, elapsed_sec: float, direction: str, vol_ratio: float) -> str:
        sub_win = "EARLY" if elapsed_sec < 180 else ("MID" if elapsed_sec < 240 else "ULTRA")
        regime = "COMPRESSED" if vol_ratio < 0.85 else ("NORMAL" if vol_ratio <= 1.25 else "EXPANDING")
        return f"{symbol}:{sub_win}:{direction}:{regime}"

    def get_posterior(self, bucket_key: str) -> BetaPosterior:
        if bucket_key in self._priors:
            return self._priors[bucket_key]
        # Hierarchical shrinkage fallback to global prior Beta(9.0, 1.5) -> ~85.7% base NOTOUCH prior
        return BetaPosterior(bucket_key=bucket_key, alpha=9.0, beta=1.5, samples=0)

    def update(self, bucket_key: str, survived: bool, weight: float = 1.0) -> BetaPosterior:
        cur = self.get_posterior(bucket_key)
        alpha = cur.alpha * self.decay + (weight if survived else 0.0)
        beta = cur.beta * self.decay + (0.0 if survived else weight)
        updated = BetaPosterior(bucket_key=bucket_key, alpha=alpha, beta=beta, samples=cur.samples + 1)
        self._priors[bucket_key] = updated
        return updated


class LinUCBMatrixBandit:
    """Disjoint LinUCB contextual bandit scoring Last-3-Minutes config matrix cells."""

    def __init__(self, dim: int = 8, alpha_explore: float = 0.35, reg_lambda: float = 1.0) -> None:
        self.dim = dim
        self.alpha_explore = alpha_explore
        self.reg_lambda = reg_lambda
        self._A: Dict[str, np.ndarray] = {}
        self._b: Dict[str, np.ndarray] = {}

    @staticmethod
    def featurize(context: Dict[str, float]) -> np.ndarray:
        return np.array(
            [
                1.0,
                max(0.0, min(1.0, (context.get("elapsed_sec", 180.0) - 120.0) / 180.0)),
                max(0.0, min(3.0, context.get("vol_ratio", 1.0))),
                max(0.0, min(1.0, context.get("hurst", 0.5))),
                max(-2.0, min(2.0, context.get("velocity_norm", 0.0))),
                max(0.0, min(3.0, context.get("dist_ratio", 1.0))),
                max(0.0, min(1.0, context.get("fpt_prob", 0.85))),
                max(0.0, min(1.0, context.get("yield_norm", 0.2))),
            ],
            dtype=np.float64,
        )

    def _ensure_arm(self, arm_id: str) -> None:
        if arm_id not in self._A:
            self._A[arm_id] = np.eye(self.dim, dtype=np.float64) * self.reg_lambda
            self._b[arm_id] = np.zeros(self.dim, dtype=np.float64)

    def score_arm(self, arm_id: str, context: Dict[str, float]) -> float:
        self._ensure_arm(arm_id)
        x = self.featurize(context)
        A_inv = np.linalg.inv(self._A[arm_id])
        theta = A_inv @ self._b[arm_id]
        mean_est = float(theta @ x)
        ucb = float(self.alpha_explore * math.sqrt(max(0.0, float(x @ A_inv @ x))))
        return round(mean_est + ucb, 6)

    def update(self, arm_id: str, context: Dict[str, float], reward: float) -> None:
        self._ensure_arm(arm_id)
        x = self.featurize(context)
        self._A[arm_id] += np.outer(x, x)
        self._b[arm_id] += reward * x


class HedgeAgentWeights:
    """Multiplicative Weights (Hedge) meta-learner tracking credibility of all 20 agents."""

    def __init__(self, num_agents: int = 20, eta: float = 0.18, min_weight: float = 0.015) -> None:
        self.num_agents = num_agents
        self.eta = eta
        self.min_weight = min_weight
        self.weights: Dict[int, float] = {i: 1.0 / num_agents for i in range(1, num_agents + 1)}

    def update_from_outcome(self, agent_probs: Dict[int, float], survived: bool) -> Dict[int, float]:
        target = 1.0 if survived else 0.0
        raw: Dict[int, float] = {}
        for aid in range(1, self.num_agents + 1):
            p = max(0.01, min(0.99, agent_probs.get(aid, 0.5)))
            brier_loss = (p - target) ** 2
            raw[aid] = max(self.min_weight * 0.1, self.weights[aid] * math.exp(-self.eta * brier_loss))

        total = sum(raw.values())
        if total <= 0:
            return self.weights
        normalized = {aid: max(self.min_weight, val / total) for aid, val in raw.items()}
        norm_sum = sum(normalized.values())
        self.weights = {aid: round(val / norm_sum, 6) for aid, val in normalized.items()}
        return self.weights


@dataclass
class SymbolicVetoRule:
    rule_id: str
    description: str
    min_vol_ratio: Optional[float] = None
    max_elapsed_sec: Optional[float] = None
    min_hurst: Optional[float] = None
    touch_rate: float = 0.0
    support_count: int = 0


class SymbolicVetoRegistry:
    """Stores deterministic zero-latency veto predicates extracted from forensic post-mortems."""

    def __init__(self) -> None:
        self.rules: List[SymbolicVetoRule] = [
            SymbolicVetoRule(
                rule_id="VETO_EXPANSION_SHOCK_EARLY",
                description="Block Early Last-3m entry when volatility expands > 1.85x Recon baseline",
                min_vol_ratio=1.85,
                max_elapsed_sec=180.0,
                touch_rate=0.42,
                support_count=12,
            )
        ]

    def evaluate_vetoes(self, elapsed_sec: float, vol_ratio: float, hurst: float) -> List[str]:
        triggered: List[str] = []
        for rule in self.rules:
            conds: List[bool] = []
            if rule.min_vol_ratio is not None:
                conds.append(vol_ratio >= rule.min_vol_ratio)
            if rule.max_elapsed_sec is not None:
                conds.append(elapsed_sec <= rule.max_elapsed_sec)
            if rule.min_hurst is not None:
                conds.append(hurst >= rule.min_hurst)
            if conds and all(conds):
                triggered.append(f"{rule.rule_id}: {rule.description}")
        return triggered


class SelfLearningEngine:
    """Unified Hybrid Self-Learning Coordinator executing Counterfactual Replay & Post-Mortems."""

    def __init__(self, collector: SyndicateDataCollector = COLLECTOR) -> None:
        self.collector = collector
        self.beta_store = BetaSurvivalStore()
        self.linucb = LinUCBMatrixBandit()
        self.hedge = HedgeAgentWeights()
        self.vetoes = SymbolicVetoRegistry()
        self.recent_lessons: List[str] = []

    async def process_window_close(
        self,
        window_id: int,
        symbol: str,
        traded_contract_id: Optional[int] = None,
        agent_votes: Optional[Dict[int, float]] = None,
    ) -> Dict[str, Any]:
        """Run full Counterfactual Shadow Replay across all Last-3-Min matrix snapshots at t=300s."""
        ticks = await self.collector.get_ticks_for_window(window_id, symbol)
        snapshots = await self.collector.get_matrix_snapshots_for_window(window_id, symbol)

        evaluated = 0
        wins = 0
        best_cell_label: Optional[str] = None
        best_ev = float("-inf")
        best_survived: Optional[bool] = None

        for snap in snapshots:
            entry_elapsed = float(snap["elapsed_sec"])
            dur_sec = float(snap["duration_sec"])
            barrier_str = str(snap["barrier"])
            spot = float(snap["spot"])
            barrier_level = (
                spot + float(barrier_str) if barrier_str.startswith(("+", "-")) else float(barrier_str)
            )
            direction = str(snap["direction"])
            end_elapsed = min(300.0, entry_elapsed + dur_sec)

            future_ticks = [t for t in ticks if entry_elapsed <= float(t["elapsed_sec"]) <= end_elapsed]
            if not future_ticks:
                continue

            evaluated += 1
            if direction == "UPPER":
                touched = any(float(t["quote"]) >= barrier_level for t in future_ticks)
                min_dist = min(barrier_level - float(t["quote"]) for t in future_ticks)
            else:
                touched = any(float(t["quote"]) <= barrier_level for t in future_ticks)
                min_dist = min(float(t["quote"]) - barrier_level for t in future_ticks)

            survived = not touched
            if survived:
                wins += 1

            ask = float(snap["ask_price"])
            payout = float(snap["payout"])
            realized_return = ((payout - ask) / ask) if (survived and ask > 0) else -1.0

            ctx = json.loads(snap["context_json"]) if snap.get("context_json") else {}
            vol_ratio = float(ctx.get("vol_ratio", 1.0))

            bucket = self.beta_store.build_bucket_key(symbol, entry_elapsed, direction, vol_ratio)
            self.beta_store.update(bucket, survived=survived, weight=0.5 if not snap["was_traded"] else 1.0)

            arm_id = f"{symbol}:{snap['duration_str']}:{direction}"
            self.linucb.update(arm_id, ctx, realized_return)

            if realized_return > best_ev:
                best_ev = realized_return
                best_cell_label = (
                    f"t={int(entry_elapsed)}s {snap['duration_str']} {barrier_str} (MAE_dist={min_dist:.3f})"
                )
                best_survived = survived

        if agent_votes and best_survived is not None:
            self.hedge.update_from_outcome(agent_votes, survived=best_survived)

        lesson = (
            f"Window {window_id} [{symbol}] Autopsy: Evaluated {evaluated} Last-3m matrix cells "
            f"({wins} survived, {evaluated - wins} touched). "
            f"Top counterfactual cell: {best_cell_label or 'None'} (Realized Return={best_ev if evaluated else 0:.2%})."
        )
        self.recent_lessons.insert(0, lesson)
        self.recent_lessons = self.recent_lessons[:25]

        await self.collector.record_post_mortem(
            {
                "window_id": window_id,
                "symbol": symbol,
                "traded_contract_id": traded_contract_id,
                "best_counterfactual_cell": best_cell_label,
                "best_counterfactual_ev": best_ev if evaluated > 0 else 0.0,
                "counterfactual_evaluated": evaluated,
                "counterfactual_wins": wins,
                "lesson_summary": lesson,
            }
        )
        return {
            "window_id": window_id,
            "symbol": symbol,
            "counterfactual_evaluated": evaluated,
            "counterfactual_wins": wins,
            "best_cell": best_cell_label,
            "lesson": lesson,
        }


LEARNING_ENGINE = SelfLearningEngine()
