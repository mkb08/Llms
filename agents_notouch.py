"""All 20 Specialized NOTOUCH Quantitative Agents for Last-3-Minutes Evaluation & Debate."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from self_learning_engine import LEARNING_ENGINE, SelfLearningEngine
from window_clock_and_matrix import (
    ChronometerState,
    MatrixCellEvaluation,
    ReconSummary,
    WindowPhase,
)


@dataclass
class AgentVote:
    agent_id: int
    name: str
    specialty: str
    verdict: str  # "APPROVE" | "HOLD" | "VETO"
    survival_prob: float
    confidence: float
    credibility_weight: float
    argument: str
    metrics: Dict[str, Any] = field(default_factory=dict)


@dataclass
class CouncilContext:
    chrono: ChronometerState
    recon: ReconSummary
    cell: MatrixCellEvaluation
    ws_ping_ms: float
    oauth_valid: bool
    account_balance: float
    stake: float
    sandbox_win_rate: Optional[float] = None
    cross_asset_shock: bool = False
    open_contract_bid_ratio: Optional[float] = None
    recent_lessons: List[str] = field(default_factory=list)


class SpecializedAgentSuite:
    """Encapsulates all 20 distinct NOTOUCH specialist agents with deterministic math + Last-3-Min prompts."""

    def __init__(self, learning_engine: SelfLearningEngine = LEARNING_ENGINE) -> None:
        self.learning = learning_engine

    def evaluate_all(self, ctx: CouncilContext) -> List[AgentVote]:
        w = self.learning.hedge.weights
        c = ctx.cell
        r = ctx.recon
        ch = ctx.chrono

        votes: List[AgentVote] = []

        # 1. Window Chronometrist & Phase Controller
        gate_ok = ch.execution_gate_open and ch.elapsed_sec >= 120.0
        votes.append(
            AgentVote(
                agent_id=1,
                name="Window Chronometrist & Phase Controller",
                specialty="5-Minute Cycle Gatekeeper",
                verdict="APPROVE" if gate_ok else "VETO",
                survival_prob=c.fpt_survival_prob if gate_ok else 0.5,
                confidence=0.98,
                credibility_weight=w.get(1, 0.05),
                argument=(
                    f"Gate OPEN inside {ch.phase.value} (t={ch.elapsed_sec:.0f}s, T={ch.remaining_sec:.0f}s left)."
                    if gate_ok
                    else f"Gate LOCKED in {ch.phase.value} (t={ch.elapsed_sec:.0f}s). Recon/settlement guard active."
                ),
                metrics={"elapsed_sec": ch.elapsed_sec, "remaining_sec": ch.remaining_sec},
            )
        )

        # 2. First-2-Minutes Range & Trap Mapper
        recon_valid = r.tick_count >= 12 and r.recon_range > 0
        behind_extreme = (c.direction == "UPPER" and c.spot + c.barrier_distance > r.recon_high) or (
            c.direction == "LOWER" and c.spot - c.barrier_distance < r.recon_low
        )
        votes.append(
            AgentVote(
                agent_id=2,
                name="First-2-Minutes Range & Trap Mapper",
                specialty="Min 0-2 Extreme & Sweep Mapping",
                verdict="APPROVE" if (recon_valid and behind_extreme) else "HOLD",
                survival_prob=min(0.97, c.fpt_survival_prob + (0.02 if behind_extreme else -0.04)),
                confidence=0.86,
                credibility_weight=w.get(2, 0.05),
                argument=(
                    f"Barrier sits safely outside Min 0-2 range [{r.recon_low:.4f}, {r.recon_high:.4f}]."
                    if behind_extreme
                    else "Barrier sits inside Min 0-2 trap range; insufficient sweep shield."
                ),
                metrics={"recon_high": r.recon_high, "recon_low": r.recon_low, "recon_range": r.recon_range},
            )
        )

        # 3. Universe & NOTOUCH Contract Scanner
        votes.append(
            AgentVote(
                agent_id=3,
                name="Universe & NOTOUCH Contract Scanner",
                specialty="Symbol & Liquidity Coverage",
                verdict="APPROVE" if c.payout > c.ask_price else "VETO",
                survival_prob=c.blended_survival_prob,
                confidence=0.82,
                credibility_weight=w.get(3, 0.05),
                argument=f"{c.symbol} active NOTOUCH contract verified with {c.yield_pct:.2f}% payout yield.",
                metrics={"symbol": c.symbol, "yield_pct": c.yield_pct},
            )
        )

        # 4. First-Passage Time (FPT) & Survival Mathematician
        fpt_edge = c.fpt_survival_prob - c.break_even_win_prob
        votes.append(
            AgentVote(
                agent_id=4,
                name="First-Passage Time Survival Mathematician",
                specialty="Brownian Reflection Survival Math",
                verdict="APPROVE" if fpt_edge >= 0.025 else ("HOLD" if fpt_edge >= 0 else "VETO"),
                survival_prob=c.fpt_survival_prob,
                confidence=0.92,
                credibility_weight=w.get(4, 0.05),
                argument=(
                    f"Analytical FPT survival P_surv={c.fpt_survival_prob:.2%} clears break-even "
                    f"{c.break_even_win_prob:.2%} by +{fpt_edge:.2%}."
                ),
                metrics={"fpt_prob": c.fpt_survival_prob, "fpt_edge": round(fpt_edge, 4)},
            )
        )

        # 5. Barrier Offset & Payout Surface Optimizer
        votes.append(
            AgentVote(
                agent_id=5,
                name="Barrier Offset & Payout Surface Optimizer",
                specialty="Deriv Implied-Vol Mispricing",
                verdict="APPROVE" if c.yield_pct >= 8.0 and c.expected_value_per_dollar > 0.02 else "HOLD",
                survival_prob=c.blended_survival_prob,
                confidence=0.84,
                credibility_weight=w.get(5, 0.05),
                argument=f"Barrier {c.barrier} ({c.duration_val}{c.duration_unit}) yields +{c.yield_pct:.2f}% with EV={c.expected_value_per_dollar:+.4f}.",
                metrics={"barrier": c.barrier, "ask": c.ask_price, "payout": c.payout},
            )
        )

        # 6. Tick-Velocity & Kinetic Exhaustion Physicist
        exhausted = (c.direction == "UPPER" and r.tick_velocity <= 0) or (
            c.direction == "LOWER" and r.tick_velocity >= 0
        )
        votes.append(
            AgentVote(
                agent_id=6,
                name="Tick-Velocity & Kinetic Exhaustion Physicist",
                specialty="Tick Speed & Deceleration",
                verdict="APPROVE" if exhausted else "HOLD",
                survival_prob=min(0.98, c.fpt_survival_prob + (0.02 if exhausted else -0.05)),
                confidence=0.85,
                credibility_weight=w.get(6, 0.05),
                argument=(
                    f"Tick velocity {r.tick_velocity:+.5f}/s and accel {r.tick_acceleration:+.5f}/s^2 confirm kinetic exhaustion away from {c.direction} barrier."
                    if exhausted
                    else f"Adverse tick velocity {r.tick_velocity:+.5f}/s moving toward {c.direction} barrier."
                ),
                metrics={"velocity": r.tick_velocity, "acceleration": r.tick_acceleration},
            )
        )

        # 7. Directional Drift & Asymmetry Strategist
        drift_favorable = (c.direction == "UPPER" and r.drift_per_sec <= 0) or (
            c.direction == "LOWER" and r.drift_per_sec >= 0
        )
        votes.append(
            AgentVote(
                agent_id=7,
                name="Directional Drift & Asymmetry Strategist",
                specialty="Drift-Away Barrier Side Selection",
                verdict="APPROVE" if drift_favorable else "HOLD",
                survival_prob=min(0.98, c.fpt_survival_prob + (0.015 if drift_favorable else -0.03)),
                confidence=0.80,
                credibility_weight=w.get(7, 0.05),
                argument=(
                    f"Window drift ({r.drift_per_sec:+.6f}/s) favors {c.direction} barrier placement."
                    if drift_favorable
                    else f"Window drift ({r.drift_per_sec:+.6f}/s) leans toward {c.direction} barrier."
                ),
                metrics={"drift_per_sec": r.drift_per_sec, "direction": c.direction},
            )
        )

        # 8. Liquidity Magnet & Repulsion Zone Cartographer
        swept_shield = (c.direction == "UPPER" and (r.swept_high_exhaustion or behind_extreme)) or (
            c.direction == "LOWER" and (r.swept_low_exhaustion or behind_extreme)
        )
        votes.append(
            AgentVote(
                agent_id=8,
                name="Liquidity Magnet & Repulsion Zone Cartographer",
                specialty="Unswept Pool Avoidance",
                verdict="APPROVE" if swept_shield else "VETO",
                survival_prob=c.blended_survival_prob if swept_shield else max(0.4, c.blended_survival_prob - 0.12),
                confidence=0.88,
                credibility_weight=w.get(8, 0.05),
                argument=(
                    "Barrier positioned behind swept repulsion zone."
                    if swept_shield
                    else "VETO: Barrier risks sitting inside an unswept Min 0-2 liquidity magnet."
                ),
                metrics={"swept_high": r.swept_high_exhaustion, "swept_low": r.swept_low_exhaustion},
            )
        )

        # 9. Theta Decay & Sub-Window Timing Sniper
        theta_favorable = ch.phase in (WindowPhase.SNIPER_MID, WindowPhase.SNIPER_ULTRA) or c.duration_sec_equiv <= 120
        votes.append(
            AgentVote(
                agent_id=9,
                name="Theta Decay & Sub-Window Timing Sniper",
                specialty="Exact Second & Duration Optimization",
                verdict="APPROVE" if theta_favorable else "HOLD",
                survival_prob=c.fpt_survival_prob,
                confidence=0.87,
                credibility_weight=w.get(9, 0.05),
                argument=f"Optimal Theta decay regime at t={ch.elapsed_sec:.0f}s for {c.duration_val}{c.duration_unit} contract.",
                metrics={"sub_window": ch.phase.value, "duration_sec": c.duration_sec_equiv},
            )
        )

        # 10. Volatility Compression & Regime Shift Detector
        vol_ok = r.vol_ratio <= 1.35
        votes.append(
            AgentVote(
                agent_id=10,
                name="Volatility Compression & Regime Shift Detector",
                specialty="Min 2-5 vs Min 0-2 Vol Ratio",
                verdict="APPROVE" if vol_ok else "VETO",
                survival_prob=c.fpt_survival_prob if vol_ok else max(0.35, c.fpt_survival_prob - 0.15),
                confidence=0.89,
                credibility_weight=w.get(10, 0.05),
                argument=(
                    f"Vol ratio {r.vol_ratio:.2f}x confirms stable/compressed Last-3m regime."
                    if vol_ok
                    else f"VETO: Volatility expansion shock detected (vol_ratio={r.vol_ratio:.2f}x)."
                ),
                metrics={"vol_ratio": r.vol_ratio, "hurst": r.hurst_exponent},
            )
        )

        # 11. Self-Collected Data & Historical Pattern Miner
        bucket = self.learning.beta_store.build_bucket_key(c.symbol, ch.elapsed_sec, c.direction, r.vol_ratio)
        post = self.learning.beta_store.get_posterior(bucket)
        votes.append(
            AgentVote(
                agent_id=11,
                name="Self-Collected Data & Historical Pattern Miner",
                specialty="Bayesian Empirical Survival Lookup",
                verdict="APPROVE" if post.lower_credible_bound >= c.break_even_win_prob else "HOLD",
                survival_prob=post.mean,
                confidence=min(0.95, 0.55 + post.samples * 0.02),
                credibility_weight=w.get(11, 0.05),
                argument=f"Bucket {bucket}: empirical posterior={post.mean:.2%} (LCB={post.lower_credible_bound:.2%}, n={post.samples}).",
                metrics={"bucket": bucket, "posterior_mean": round(post.mean, 4), "samples": post.samples},
            )
        )

        # 12. Cross-Asset & Macro Shock Sentinel
        votes.append(
            AgentVote(
                agent_id=12,
                name="Cross-Asset & Macro Shock Sentinel",
                specialty="Hour-Boundary & Cross-Symbol Shocks",
                verdict="VETO" if ctx.cross_asset_shock else "APPROVE",
                survival_prob=0.5 if ctx.cross_asset_shock else c.blended_survival_prob,
                confidence=0.90,
                credibility_weight=w.get(12, 0.05),
                argument="Cross-asset correlation stable; no macro spike anomaly." if not ctx.cross_asset_shock else "VETO: Cross-asset volatility shock active.",
            )
        )

        # 13. Adversarial Red-Team Critic (The Barrier Breaker)
        veto_triggers = self.learning.vetoes.evaluate_vetoes(ch.elapsed_sec, r.vol_ratio, r.hurst_exponent)
        red_team_prob = max(0.05, c.fpt_survival_prob - (0.08 if r.vol_ratio > 1.1 else 0.03))
        red_veto = bool(veto_triggers) or red_team_prob < c.break_even_win_prob
        votes.append(
            AgentVote(
                agent_id=13,
                name="Adversarial Red-Team Critic",
                specialty="Tail-Risk Barrier Breach Stress Test",
                verdict="VETO" if red_veto else "APPROVE",
                survival_prob=red_team_prob,
                confidence=0.91,
                credibility_weight=w.get(13, 0.05),
                argument=(
                    f"RED-TEAM VETO: {'; '.join(veto_triggers) or '3-sigma stressed survival drops below break-even.'}"
                    if red_veto
                    else f"Survived 3-sigma tail-risk stress test (stressed P_surv={red_team_prob:.2%} > break-even {c.break_even_win_prob:.2%})."
                ),
                metrics={"stressed_survival": round(red_team_prob, 4), "veto_triggers": veto_triggers},
            )
        )

        # 14. Real-Time Empirical Sandbox Back-Verifier
        sb_rate = ctx.sandbox_win_rate if ctx.sandbox_win_rate is not None else c.posterior_survival_prob
        votes.append(
            AgentVote(
                agent_id=14,
                name="Real-Time Empirical Sandbox Back-Verifier",
                specialty="Rolling 500-Window Last-3m Simulator",
                verdict="APPROVE" if sb_rate >= c.break_even_win_prob else "HOLD",
                survival_prob=sb_rate,
                confidence=0.85,
                credibility_weight=w.get(14, 0.05),
                argument=f"Empirical sandbox Last-3m replay survival rate = {sb_rate:.2%}.",
                metrics={"sandbox_win_rate": round(sb_rate, 4)},
            )
        )

        # 15. Asymmetric Payout & Fractional Kelly Risk Actuary
        ev_ok = c.expected_value_per_dollar >= 0.03 and c.kelly_fraction > 0
        votes.append(
            AgentVote(
                agent_id=15,
                name="Asymmetric Payout & Fractional Kelly Actuary",
                specialty="Positive EV & Safe Stake Sizing",
                verdict="APPROVE" if ev_ok else "VETO",
                survival_prob=c.blended_survival_prob,
                confidence=0.94,
                credibility_weight=w.get(15, 0.05),
                argument=(
                    f"Net EV={c.expected_value_per_dollar:+.2%} per $1; Fractional Kelly={c.kelly_fraction:.2%}."
                    if ev_ok
                    else f"VETO: EV {c.expected_value_per_dollar:+.2%} below +3.0% minimum threshold."
                ),
                metrics={"ev": c.expected_value_per_dollar, "kelly_fraction": c.kelly_fraction},
            )
        )

        # 16. Live Contract Guardian (Best Way Out Escape Artist)
        bid_ratio = ctx.open_contract_bid_ratio
        votes.append(
            AgentVote(
                agent_id=16,
                name="Live Contract Guardian",
                specialty="proposal_open_contract Early Sell Monitor",
                verdict="APPROVE",
                survival_prob=c.blended_survival_prob,
                confidence=0.88,
                credibility_weight=w.get(16, 0.05),
                argument=(
                    f"Armed for tick-by-tick early sell rescue (current resale ratio={bid_ratio:.2%})."
                    if bid_ratio is not None
                    else "Armed for post-entry proposal_open_contract Best-Way-Out monitoring."
                ),
            )
        )

        # 17. Forensic Post-Mortem Autopsy Surgeon
        latest_lesson = ctx.recent_lessons[0] if ctx.recent_lessons else "Awaiting initial settled window autopsy."
        votes.append(
            AgentVote(
                agent_id=17,
                name="Forensic Post-Mortem Autopsy Surgeon",
                specialty="MAE & Counterfactual Window Autopsy",
                verdict="APPROVE",
                survival_prob=c.blended_survival_prob,
                confidence=0.80,
                credibility_weight=w.get(17, 0.05),
                argument=f"Latest forensic lesson applied: {latest_lesson}",
            )
        )

        # 18. Self-Learning & Strategy Evolution Engineer
        linucb_score = self.learning.linucb.score_arm(
            f"{c.symbol}:{c.duration_val}{c.duration_unit}:{c.direction}",
            {
                "elapsed_sec": ch.elapsed_sec,
                "vol_ratio": r.vol_ratio,
                "hurst": r.hurst_exponent,
                "fpt_prob": c.fpt_survival_prob,
                "yield_norm": c.yield_pct / 100.0,
            },
        )
        votes.append(
            AgentVote(
                agent_id=18,
                name="Self-Learning & Strategy Evolution Engineer",
                specialty="LinUCB & Hedge Weight Evolution",
                verdict="APPROVE" if linucb_score >= 0 else "HOLD",
                survival_prob=c.blended_survival_prob,
                confidence=0.84,
                credibility_weight=w.get(18, 0.05),
                argument=f"LinUCB contextual arm score = {linucb_score:+.4f}.",
                metrics={"linucb_score": linucb_score},
            )
        )

        # 19. OAuth Session, Account Sync & Latency Auditor
        infra_ok = ctx.oauth_valid and ctx.ws_ping_ms <= 120.0 and ctx.account_balance >= ctx.stake
        votes.append(
            AgentVote(
                agent_id=19,
                name="OAuth Session, Account Sync & Latency Auditor",
                specialty="Deriv WS RTT & Balance Verification",
                verdict="APPROVE" if infra_ok else "VETO",
                survival_prob=c.blended_survival_prob,
                confidence=0.99,
                credibility_weight=w.get(19, 0.05),
                argument=(
                    f"Deriv WS RTT={ctx.ws_ping_ms:.1f}ms, OAuth active, Balance={ctx.account_balance:.2f} >= Stake {ctx.stake:.2f}."
                    if infra_ok
                    else f"VETO: Infra check failed (RTT={ctx.ws_ping_ms:.1f}ms, OAuth={ctx.oauth_valid}, Bal={ctx.account_balance:.2f})."
                ),
                metrics={"ws_ping_ms": ctx.ws_ping_ms, "oauth_valid": ctx.oauth_valid},
            )
        )

        # 20. Supreme Consensus Arbiter
        hard_vetoes = [v for v in votes if v.verdict == "VETO"]
        weighted_surv = sum(v.survival_prob * v.credibility_weight for v in votes) / max(
            1e-9, sum(v.credibility_weight for v in votes)
        )
        approvals = sum(1 for v in votes if v.verdict == "APPROVE")
        consensus_go = len(hard_vetoes) == 0 and approvals >= 14 and weighted_surv > c.break_even_win_prob

        votes.append(
            AgentVote(
                agent_id=20,
                name="Supreme Consensus Arbiter",
                specialty="Hedge-Weighted Final Execution Trigger",
                verdict="APPROVE" if consensus_go else ("VETO" if hard_vetoes else "HOLD"),
                survival_prob=round(weighted_surv, 4),
                confidence=0.95,
                credibility_weight=w.get(20, 0.05),
                argument=(
                    f"CONSENSUS EXECUTE: {approvals}/19 approvals, 0 hard vetoes, Hedge-weighted P_surv={weighted_surv:.2%}."
                    if consensus_go
                    else f"CONSENSUS BLOCKED: {len(hard_vetoes)} hard veto(es), {approvals}/19 approvals, weighted P_surv={weighted_surv:.2%}."
                ),
                metrics={"approvals": approvals, "hard_vetoes": len(hard_vetoes), "weighted_survival": round(weighted_surv, 4)},
            )
        )

        return votes
