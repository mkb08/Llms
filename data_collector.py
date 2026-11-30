"""Async SQLite + DuckDB Self-Collected Market, Matrix, Trade & Forensic Ledger."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import aiosqlite
import duckdb

from config import CONFIG


class SyndicateDataCollector:
    """Stores 5m windows, tick series, Last-3-Min matrix snapshots, trades, agent votes, and autopsies."""

    def __init__(self, db_path: Path = CONFIG.database_path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn: Optional[aiosqlite.Connection] = None

    async def initialize(self) -> None:
        self._conn = await aiosqlite.connect(str(self.db_path))
        self._conn.row_factory = aiosqlite.Row
        await self._conn.executescript(
            """
            PRAGMA journal_mode=WAL;

            CREATE TABLE IF NOT EXISTS windows (
                window_id INTEGER NOT NULL,
                symbol TEXT NOT NULL,
                start_ts INTEGER NOT NULL,
                end_ts INTEGER NOT NULL,
                recon_high REAL,
                recon_low REAL,
                recon_range REAL,
                recon_sigma REAL,
                last3m_sigma REAL,
                vol_ratio REAL,
                hurst REAL,
                summary_json TEXT,
                PRIMARY KEY (window_id, symbol)
            );

            CREATE TABLE IF NOT EXISTS ticks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                window_id INTEGER NOT NULL,
                symbol TEXT NOT NULL,
                epoch REAL NOT NULL,
                quote REAL NOT NULL,
                elapsed_sec REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_ticks_win_sym ON ticks (window_id, symbol, epoch);

            CREATE TABLE IF NOT EXISTS matrix_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                window_id INTEGER NOT NULL,
                symbol TEXT NOT NULL,
                elapsed_sec REAL NOT NULL,
                duration_str TEXT NOT NULL,
                duration_sec REAL NOT NULL,
                barrier TEXT NOT NULL,
                direction TEXT NOT NULL,
                spot REAL NOT NULL,
                ask_price REAL NOT NULL,
                payout REAL NOT NULL,
                yield_pct REAL NOT NULL,
                fpt_prob REAL NOT NULL,
                posterior_prob REAL NOT NULL,
                ev_pct REAL NOT NULL,
                was_traded INTEGER NOT NULL DEFAULT 0,
                context_json TEXT
            );

            CREATE TABLE IF NOT EXISTS trades (
                contract_id INTEGER PRIMARY KEY,
                window_id INTEGER NOT NULL,
                loginid TEXT NOT NULL,
                account_type TEXT NOT NULL,
                symbol TEXT NOT NULL,
                barrier TEXT NOT NULL,
                duration_str TEXT NOT NULL,
                entry_elapsed_sec REAL NOT NULL,
                buy_price REAL NOT NULL,
                payout REAL NOT NULL,
                exit_type TEXT NOT NULL DEFAULT 'OPEN',
                sell_price REAL DEFAULT 0.0,
                pnl REAL DEFAULT 0.0,
                min_dist_to_barrier REAL,
                autopsy_summary TEXT,
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agent_votes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                window_id INTEGER NOT NULL,
                symbol TEXT NOT NULL,
                agent_id INTEGER NOT NULL,
                agent_name TEXT NOT NULL,
                verdict TEXT NOT NULL,
                survival_prob REAL NOT NULL,
                weight REAL NOT NULL,
                rationale TEXT NOT NULL,
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS post_mortems (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                window_id INTEGER NOT NULL,
                symbol TEXT NOT NULL,
                traded_contract_id INTEGER,
                best_counterfactual_cell TEXT,
                best_counterfactual_ev REAL,
                counterfactual_evaluated INTEGER NOT NULL DEFAULT 0,
                counterfactual_wins INTEGER NOT NULL DEFAULT 0,
                lesson_summary TEXT NOT NULL,
                created_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS beta_priors (
                bucket_key TEXT PRIMARY KEY,
                alpha REAL NOT NULL,
                beta REAL NOT NULL,
                samples INTEGER NOT NULL,
                updated_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agent_weights (
                agent_id INTEGER PRIMARY KEY,
                agent_name TEXT NOT NULL,
                weight REAL NOT NULL,
                cumulative_brier REAL NOT NULL DEFAULT 0.0,
                evaluations INTEGER NOT NULL DEFAULT 0,
                updated_at REAL NOT NULL
            );

            CREATE TABLE IF NOT EXISTS symbolic_vetoes (
                rule_id TEXT PRIMARY KEY,
                predicate_expr TEXT NOT NULL,
                reason TEXT NOT NULL,
                touch_rate REAL NOT NULL,
                support_count INTEGER NOT NULL,
                active INTEGER NOT NULL DEFAULT 1,
                created_at REAL NOT NULL
            );
            """
        )
        await self._conn.commit()

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    async def record_tick(self, window_id: int, symbol: str, epoch: float, quote: float, elapsed_sec: float) -> None:
        assert self._conn is not None
        await self._conn.execute(
            "INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec) VALUES (?, ?, ?, ?, ?)",
            (window_id, symbol, epoch, quote, elapsed_sec),
        )
        await self._conn.commit()

    async def upsert_window_summary(self, summary: Dict[str, Any]) -> None:
        assert self._conn is not None
        wid = int(summary["window_id"])
        await self._conn.execute(
            """
            INSERT INTO windows (
                window_id, symbol, start_ts, end_ts, recon_high, recon_low,
                recon_range, recon_sigma, last3m_sigma, vol_ratio, hurst, summary_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(window_id, symbol) DO UPDATE SET
                recon_high=excluded.recon_high,
                recon_low=excluded.recon_low,
                recon_range=excluded.recon_range,
                recon_sigma=excluded.recon_sigma,
                last3m_sigma=excluded.last3m_sigma,
                vol_ratio=excluded.vol_ratio,
                hurst=excluded.hurst,
                summary_json=excluded.summary_json
            """,
            (
                wid,
                summary["symbol"],
                wid,
                wid + 300,
                summary.get("recon_high"),
                summary.get("recon_low"),
                summary.get("recon_range"),
                summary.get("recon_sigma_per_sqrt_s"),
                summary.get("last3m_sigma_per_sqrt_s"),
                summary.get("vol_ratio"),
                summary.get("hurst_exponent"),
                json.dumps(summary),
            ),
        )
        await self._conn.commit()

    async def record_matrix_snapshot(self, cell: Dict[str, Any], context: Dict[str, Any]) -> None:
        assert self._conn is not None
        await self._conn.execute(
            """
            INSERT INTO matrix_snapshots (
                window_id, symbol, elapsed_sec, duration_str, duration_sec, barrier,
                direction, spot, ask_price, payout, yield_pct, fpt_prob,
                posterior_prob, ev_pct, was_traded, context_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                int(cell["window_id"]),
                cell["symbol"],
                float(cell["elapsed_sec"]),
                f"{cell['duration_val']}{cell['duration_unit']}",
                float(cell["duration_sec_equiv"]),
                cell["barrier"],
                cell["direction"],
                float(cell["spot"]),
                float(cell["ask_price"]),
                float(cell["payout"]),
                float(cell["yield_pct"]),
                float(cell["fpt_survival_prob"]),
                float(cell["posterior_survival_prob"]),
                float(cell["expected_value_per_dollar"]),
                int(cell.get("was_traded", 0)),
                json.dumps(context),
            ),
        )
        await self._conn.commit()

    async def get_ticks_for_window(self, window_id: int, symbol: str) -> List[Dict[str, Any]]:
        assert self._conn is not None
        async with self._conn.execute(
            "SELECT epoch, quote, elapsed_sec FROM ticks WHERE window_id = ? AND symbol = ? ORDER BY epoch ASC",
            (window_id, symbol),
        ) as cur:
            rows = await cur.fetchall()
            return [dict(r) for r in rows]

    async def get_matrix_snapshots_for_window(self, window_id: int, symbol: str) -> List[Dict[str, Any]]:
        assert self._conn is not None
        async with self._conn.execute(
            "SELECT * FROM matrix_snapshots WHERE window_id = ? AND symbol = ? ORDER BY elapsed_sec ASC",
            (window_id, symbol),
        ) as cur:
            rows = await cur.fetchall()
            return [dict(r) for r in rows]

    async def record_post_mortem(self, pm: Dict[str, Any]) -> None:
        assert self._conn is not None
        await self._conn.execute(
            """
            INSERT INTO post_mortems (
                window_id, symbol, traded_contract_id, best_counterfactual_cell,
                best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
                lesson_summary, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                int(pm["window_id"]),
                pm["symbol"],
                pm.get("traded_contract_id"),
                pm.get("best_counterfactual_cell"),
                pm.get("best_counterfactual_ev"),
                int(pm.get("counterfactual_evaluated", 0)),
                int(pm.get("counterfactual_wins", 0)),
                pm["lesson_summary"],
                time.time(),
            ),
        )
        await self._conn.commit()

    def query_sandbox_last3m_windows(self, symbol: str, limit: int = 500) -> List[Dict[str, Any]]:
        """DuckDB analytical query over self-collected 5-minute windows for Agent 14 sandbox back-verification."""
        con = duckdb.connect(database=":memory:")
        try:
            con.execute(f"ATTACH '{self.db_path}' AS sqlite_db (TYPE SQLITE, READ_ONLY);")
            rows = con.execute(
                """
                SELECT window_id, symbol, recon_high, recon_low, recon_range, vol_ratio, hurst
                FROM sqlite_db.windows
                WHERE symbol = ?
                ORDER BY window_id DESC
                LIMIT ?
                """,
                [symbol, limit],
            ).fetchall()
            cols = ["window_id", "symbol", "recon_high", "recon_low", "recon_range", "vol_ratio", "hurst"]
            return [dict(zip(cols, r)) for r in rows]
        except Exception:
            return []
        finally:
            con.close()


COLLECTOR = SyndicateDataCollector()
