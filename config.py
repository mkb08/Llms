"""Core configuration and Last-3-Minutes NOTOUCH strategy constants."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import List

from dotenv import load_dotenv

load_dotenv()


def _parse_csv_env(name: str) -> List[str]:
    raw = os.getenv(name, "").strip()
    if not raw:
        return []
    return [item.strip() for item in raw.split(",") if item.strip()]


@dataclass(frozen=True)
class DerivConfig:
    app_id: str = os.getenv("DERIV_APP_ID", "1089").strip() or "1089"
    oauth_url: str = os.getenv("DERIV_OAUTH_URL", "https://oauth.deriv.com/oauth2/authorize").strip()
    ws_base_url: str = os.getenv("DERIV_WS_URL", "wss://ws.derivws.com/websockets/v3").strip()
    app_url: str = os.getenv("APP_URL", "http://localhost:8000").rstrip("/")
    language: str = "EN"
    brand: str = "deriv"
    max_ws_ping_ms: float = 100.0
    reconnect_base_delay_sec: float = 1.5
    reconnect_max_delay_sec: float = 30.0

    @property
    def ws_endpoint(self) -> str:
        return f"{self.ws_base_url}?app_id={self.app_id}"


@dataclass(frozen=True)
class BrainConfig:
    gemini_keys: List[str] = field(default_factory=list)
    groq_api_key: str = os.getenv("GROQ_API_KEY", "").strip()
    nvidia_nim_api_key: str = os.getenv("NVIDIA_NIM_API_KEY", "").strip()
    # Active supported Gemini models
    model_fast: str = "gemini-3.1-flash-lite"
    model_tactical: str = "gemini-4-hydrogen"
    model_deep: str = "gemini-4-neon"
    groq_model: str = "llama-3.3-70b-versatile"
    nvidia_model: str = "meta/llama-3.3-70b-instruct"
    key_cooldown_sec: float = 60.0
    request_timeout_sec: float = 25.0
    max_retries_per_call: int = 3

    @classmethod
    def from_env(cls) -> "BrainConfig":
        keys: List[str] = []
        primary = os.getenv("GEMINI_API_KEY", "").strip()
        if primary and primary != "MY_GEMINI_API_KEY":
            keys.append(primary)
        for extra in _parse_csv_env("GEMINI_API_KEYS"):
            if extra and extra not in keys and extra != "MY_GEMINI_API_KEY":
                keys.append(extra)
        return cls(gemini_keys=keys)


@dataclass(frozen=True)
class Last3MinutesDoctrine:
    window_duration_sec: int = 300
    recon_start_sec: int = 0
    recon_end_sec: int = 120
    sniper_start_sec: int = 120
    sniper_end_sec: int = 300
    early_last_3m_end_sec: int = 180
    mid_last_3m_end_sec: int = 240
    ultra_theta_start_sec: int = 240
    ultra_theta_cutoff_sec: int = 295
    min_expected_value: float = 0.03
    max_kelly_fraction: float = 0.025
    default_stake_usd: float = 10.0


@dataclass(frozen=True)
class SyndicateConfig:
    port: int = int(os.getenv("PORT", "8000"))
    database_path: Path = Path(os.getenv("DATABASE_PATH", "./data/notouch_syndicate.db"))
    deriv: DerivConfig = field(default_factory=DerivConfig)
    brain: BrainConfig = field(default_factory=BrainConfig.from_env)
    doctrine: Last3MinutesDoctrine = field(default_factory=Last3MinutesDoctrine)


CONFIG = SyndicateConfig()
