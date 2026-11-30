"""Autonomous 20-Agent War Room Council, Last-3-Minutes Consensus Loop & Agent 16 Best-Way-Out Rescue."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional

from pydantic import BaseModel

from agents_notouch import AgentVote, CouncilContext, SpecializedAgentSuite
from brain_router import BRAIN_ROUTER, CognitiveBrainRouter
from config import CONFIG
from data_collector import COLLECTOR, SyndicateDataCollector
from deriv_oauth_and_ws import BRIDGE, DerivWebSocketBridge
from self_learning_engine import LEARNING_ENGINE, SelfLearningEngine
from window_clock_and_matrix import (
    ConfigMatrixTensor,
    MatrixCellEvaluation,
    ReconAndMicrostructureTracker,
    WindowChronometrist,
)

logger = logging.getLogger("war_room_council")

BroadcastFn = Callable[[str, Dict[str, Any]], Awaitable[None]]


class ArbiterSynthesisSchema(BaseModel):
    verdict: str
    archetype: str
    confidence: float
    rationale: str
    barrier_risk_vector: str


@dataclass
class WarRoomSettings:
    symbol: str = "R_100"
    stake: float = CONFIG.doctrine.default_stake_usd
    mode: str = "SHADOW"  # "STANDBY" | "SHADOW" | "AUTONOMOUS"
    max_trades_per_window: int = 1
    take_profit_ratio: float = 0.14  # Sell early if profit >= 14% of buy_price
    rescue_distance_ratio: float = 0.20  # Escape if spot comes within 20% of initial barrier distance
    use_llm_synthesis: bool = True


@dataclass
class DebateEntry:
    timestamp: float
    window_id: int
    elapsed_sec: float
    agent_id: int
    speaker: str
    verdict: str
    message: str


class WarRoomCouncil:
    """Real-time orchestrator coordinating the 5m Chronometrist, 20 Agents, and Agent 16 Guardian."""

    def __init__(
        self,
        bridge: DerivWebSocketBridge = BRIDGE,
        collector: SyndicateDataCollector = COLLECTOR,
        learning: SelfLearningEngine = LEARNING_ENGINE,
        brain: CognitiveBrainRouter = BRAIN_ROUTER,
    ) -> None:
        self.bridge = bridge
        self.collector = collector
        self.learning = learning
        self.brain = brain
        self.chrono = WindowChronometrist()
        self.recon = ReconAndMicrostructureTracker(self.chrono)
        self.agents = SpecializedAgentSuite(self.learning)
        self.settings = WarRoomSettings()

        self._running = False
        self._loop_task: Optional[asyncio.Task[None]] = None
        self._broadcasters: List[BroadcastFn] = []
        self._debate_log: List[DebateEntry] = []
        self._latest_matrix: List[MatrixCellEvaluation] = []
        self._latest_votes: List[AgentVote] = []
        self._trades_in_window: Dict[int, int] = {}
        self._closed_windows_processed: set[int] = set()
        self._initial_contract_distances: Dict[int, float] = {}
        self._selling_in_flight: set[int] = set()

        self.bridge.on_event("tick", self._on_tick)
        self.bridge.on_event("proposal_open_contract", self._on_open_contract_tick)

    def add_broadcaster(self, fn: BroadcastFn) -> None:
        self._broadcasters.append(fn)

    async def _broadcast(self, event_type: str, payload: Dict[str, Any]) -> None:
        for fn in list(self._broadcasters):
            try:
                await fn(event_type, payload)
            except Exception as exc:
                logger.warning("WarRoom broadcast failed: %s", exc)

    async def _log_debate(
        self,
        window_id: int,
        elapsed_sec: float,
        agent_id: int,
        speaker: str,
        verdict: str,
        message: str,
    ) -> None:
        entry = DebateEntry(
            timestamp=time.time(),
            window_id=window_id,
            elapsed_sec=elapsed_sec,
            agent_id=agent_id,
            speaker=speaker,
            verdict=verdict,
            message=message,
        )
        self._debate_log.insert(0, entry)
        self._debate_log = self._debate_log[:120]
        await self._broadcast(
            "debate_message",
            {
                "timestamp": entry.timestamp,
                "window_id": entry.window_id,
                "elapsed_sec": entry.elapsed_sec,
                "agent_id": entry.agent_id,
                "speaker": entry.speaker,
                "verdict": entry.verdict,
                "message": entry.message,
            },
        )

    async def _on_tick(self, tick: Dict[str, Any]) -> None:
        sym = str(tick.get("symbol", ""))
        quote = float(tick.get("quote", 0.0))
        epoch = float(tick.get("epoch", time.time()))
        if not sym or quote <= 0:
            return

        summary = self.recon.ingest_tick(sym, quote, epoch)
        st = self.chrono.state(epoch)
        await self.collector.record_tick(st.window_id, sym, epoch, quote, st.elapsed_sec)
        await self.collector.upsert_window_summary(summary.__dict__)

        prev_wid = st.window_id - CONFIG.doctrine.window_duration_sec
        if prev_wid not in self._closed_windows_processed and st.elapsed_sec < 15.0:
            prev_ticks = self.recon.get_ticks(prev_wid, sym)
            if prev_ticks:
                self._closed_windows_processed.add(prev_wid)
                vote_map = {v.agent_id: v.survival_prob for v in self._latest_votes}
                autopsy = await self.learning.process_window_close(prev_wid, sym, agent_votes=vote_map)
                await self._log_debate(
                    prev_wid,
                    300.0,
                    17,
                    "Agent 17 · Forensic Post-Mortem Surgeon",
                    "INFO",
                    autopsy["lesson"],
                )
                await self._broadcast("learning_update", autopsy)

    async def _on_open_contract_tick(self, poc: Dict[str, Any]) -> None:
        """Agent 16 Live Contract Guardian: 'Best Way Out' tick-by-tick early sell rescue."""
        if int(poc.get("is_sold", 0)) == 1 or poc.get("status") != "open":
            return
        cid = int(poc.get("contract_id", 0))
        if cid <= 0 or cid in self._selling_in_flight or int(poc.get("is_valid_to_sell", 0)) != 1:
            return

        buy_price = float(poc.get("buy_price", 0.0))
        bid_price = float(poc.get("bid_price", 0.0))
        payout = float(poc.get("payout", 0.0))
        profit = float(poc.get("profit", 0.0))
        spot = float(poc.get("current_spot", 0.0))
        barrier_val = float(poc.get("barrier", 0.0)) if poc.get("barrier") else 0.0

        if barrier_val > 0 and spot > 0:
            cur_dist = abs(barrier_val - spot)
            init_dist = self._initial_contract_distances.setdefault(cid, cur_dist)
        else:
            cur_dist = 1.0
            init_dist = 1.0

        profit_ratio = (profit / buy_price) if buy_price > 0 else 0.0
        payout_capture = (bid_price / payout) if payout > 0 else 0.0
        proximity_ratio = (cur_dist / init_dist) if init_dist > 0 else 1.0

        reason: Optional[str] = None
        if profit_ratio >= self.settings.take_profit_ratio or payout_capture >= 0.93:
            reason = (
                f"BEST WAY OUT TAKE-PROFIT: Contract #{cid} profit ratio {profit_ratio:.2%} "
                f"(bid={bid_price:.2f} / payout={payout:.2f}). Locking early Theta gain."
            )
        elif proximity_ratio <= self.settings.rescue_distance_ratio and profit > -0.75 * buy_price:
            reason = (
                f"BEST WAY OUT BARRIER RESCUE: Contract #{cid} spot proximity {proximity_ratio:.2%} "
                f"of initial shield. Executing emergency sell."
            )

        if reason:
            self._selling_in_flight.add(cid)
            try:
                sold = await self.bridge.sell_contract_early(cid, 0.0)
                st = self.chrono.state()
                await self._log_debate(
                    st.window_id,
                    st.elapsed_sec,
                    16,
                    "Agent 16 · Live Contract Guardian",
                    "RESCUE_SELL",
                    f"{reason} Sold @ {sold.get('sold_for')}.",
                )
            except Exception as exc:
                logger.warning("Agent 16 early sell failed for #%s: %s", cid, exc)
            finally:
                self._selling_in_flight.discard(cid)

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._loop_task = asyncio.create_task(self._council_loop())

    async def stop(self) -> None:
        self._running = False
        if self._loop_task and not self._loop_task.done():
            self._loop_task.cancel()
            try:
                await self._loop_task
            except asyncio.CancelledError:
                pass

    async def _council_loop(self) -> None:
        while self._running:
            try:
                await self._cycle_once()
            except asyncio.CancelledError:
                return
            except Exception as exc:
                logger.exception("WarRoom cycle error: %s", exc)
            await asyncio.sleep(3.0)

    async def _cycle_once(self) -> None:
        if self.settings.mode == "STANDBY":
            return

        st = self.chrono.state()
        sym = self.settings.symbol
        recon_sum = self.recon.summarize(sym, st.window_id)

        if not st.execution_gate_open:
            await self._broadcast(
                "war_room_tick",
                {"chrono": st.__dict__, "recon": recon_sum.__dict__, "mode": self.settings.mode},
            )
            return

        if not self.bridge.active_account:
            return

        # Price Last-3-Minutes Config Matrix Tensor across candidate durations & barriers
        durations = ConfigMatrixTensor.build_candidate_durations(st.remaining_sec)[:2]
        barriers = ["+2.2", "-2.2", "+3.0", "-3.0"]
        quotes = await asyncio.gather(
            *[
                self.bridge.price_proposal(sym, b, d, u, self.settings.stake)
                for (d, u) in durations
                for b in barriers
            ],
            return_exceptions=True,
        )

        cells: List[MatrixCellEvaluation] = []
        for q in quotes:
            if not isinstance(q, dict):
                continue
            direction = "UPPER" if str(q["barrier"]).startswith("+") else "LOWER"
            bucket = self.learning.beta_store.build_bucket_key(sym, st.elapsed_sec, direction, recon_sum.vol_ratio)
            post = self.learning.beta_store.get_posterior(bucket)
            cell = ConfigMatrixTensor.evaluate_cell(st, recon_sum, q, posterior_prob=post.mean)
            cells.append(cell)
            await self.collector.record_matrix_snapshot(
                cell.__dict__,
                {
                    "elapsed_sec": st.elapsed_sec,
                    "vol_ratio": recon_sum.vol_ratio,
                    "hurst": recon_sum.hurst_exponent,
                    "fpt_prob": cell.fpt_survival_prob,
                    "yield_norm": cell.yield_pct / 100.0,
                },
            )

        if not cells:
            return

        cells.sort(key=lambda c: c.score, reverse=True)
        self._latest_matrix = cells
        top_cell = cells[0]

        ctx = CouncilContext(
            chrono=st,
            recon=recon_sum,
            cell=top_cell,
            ws_ping_ms=self.bridge.latency_ms,
            oauth_valid=bool(self.bridge.active_account),
            account_balance=self.bridge.active_account.balance,
            stake=self.settings.stake,
            recent_lessons=self.learning.recent_lessons,
        )
        votes = self.agents.evaluate_all(ctx)
        self._latest_votes = votes
        arbiter = votes[-1]

        await self._log_debate(
            st.window_id,
            st.elapsed_sec,
            20,
            f"Agent 20 · Arbiter ({top_cell.symbol} {top_cell.barrier} {top_cell.duration_val}{top_cell.duration_unit})",
            arbiter.verdict,
            arbiter.argument,
        )

        already_traded = self._trades_in_window.get(st.window_id, 0)
        if (
            self.settings.mode == "AUTONOMOUS"
            and arbiter.verdict == "APPROVE"
            and already_traded < self.settings.max_trades_per_window
        ):
            # Optional LLM consensus synthesis before live order commit
            if self.settings.use_llm_synthesis and self.brain.cfg.gemini_keys:
                try:
                    synthesis = await self.brain.reason_structured(
                        system_instruction=(
                            "You are Agent 20 Supreme Consensus Arbiter for Deriv NOTOUCH Last-3-Minutes trading. "
                            "Emit APPROVE or VETO after auditing the quantitative arguments."
                        ),
                        prompt=f"Top Cell: {top_cell}\nArbiter Summary: {arbiter.argument}",
                        schema_model=ArbiterSynthesisSchema,
                        tier="fast",
                    )
                    if synthesis.verdict.upper() == "VETO":
                        await self._log_debate(
                            st.window_id,
                            st.elapsed_sec,
                            20,
                            "Agent 20 · LLM Arbiter",
                            "VETO",
                            synthesis.rationale,
                        )
                        return
                except Exception as exc:
                    logger.warning("LLM synthesis skipped: %s", exc)

            matching_quote = next(
                (
                    q
                    for q in quotes
                    if isinstance(q, dict)
                    and q["barrier"] == top_cell.barrier
                    and q["duration"] == top_cell.duration_val
                    and q["duration_unit"] == top_cell.duration_unit
                ),
                None,
            )
            if matching_quote:
                bought = await self.bridge.buy_notouch(
                    str(matching_quote["proposal_id"]), float(matching_quote["ask_price"])
                )
                self._trades_in_window[st.window_id] = already_traded + 1
                await self._log_debate(
                    st.window_id,
                    st.elapsed_sec,
                    20,
                    "Agent 20 · Live Execution",
                    "EXECUTED",
                    f"Bought NOTOUCH #{bought.get('contract_id')} on {top_cell.symbol} ({top_cell.barrier}) @ {bought.get('buy_price')}.",
                )


WAR_ROOM = WarRoomCouncil()
