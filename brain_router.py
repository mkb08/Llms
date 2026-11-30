"""Multi-key async CognitiveBrainRouter supporting Google Gemini (google-genai), Groq, and Nvidia NIM."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Type, TypeVar

import httpx
from google import genai
from google.genai import types
from pydantic import BaseModel

from config import BrainConfig, CONFIG

logger = logging.getLogger("brain_router")

T = TypeVar("T", bound=BaseModel)


@dataclass
class KeySlotState:
    key: str
    masked_id: str
    cooldown_until: float = 0.0
    total_calls: int = 0
    total_errors: int = 0
    last_error: Optional[str] = None

    def is_available(self, now: float) -> bool:
        return now >= self.cooldown_until


class CognitiveBrainRouter:
    """Async multi-provider LLM router with key rotation, rate-limit cooldown, and JSON schema enforcement."""

    def __init__(self, cfg: BrainConfig = CONFIG.brain) -> None:
        self.cfg = cfg
        self._slots: List[KeySlotState] = [
            KeySlotState(key=k, masked_id=f"gemini-slot-{i + 1}")
            for i, k in enumerate(cfg.gemini_keys)
        ]
        self._cursor = 0
        self._lock = asyncio.Lock()
        self._http = httpx.AsyncClient(timeout=cfg.request_timeout_sec)

    async def close(self) -> None:
        await self._http.aclose()

    def diagnostics(self) -> Dict[str, Any]:
        now = time.monotonic()
        return {
            "gemini_slot_count": len(self._slots),
            "gemini_available_slots": sum(1 for s in self._slots if s.is_available(now)),
            "groq_configured": bool(self.cfg.groq_api_key),
            "nvidia_nim_configured": bool(self.cfg.nvidia_nim_api_key),
            "models": {
                "fast": self.cfg.model_fast,
                "tactical": self.cfg.model_tactical,
                "deep": self.cfg.model_deep,
            },
            "slots": [
                {
                    "slot_id": s.masked_id,
                    "available": s.is_available(now),
                    "cooldown_remaining_sec": max(0.0, round(s.cooldown_until - now, 1)),
                    "total_calls": s.total_calls,
                    "total_errors": s.total_errors,
                }
                for s in self._slots
            ],
        }

    async def _next_gemini_slot(self) -> Optional[KeySlotState]:
        async with self._lock:
            if not self._slots:
                return None
            now = time.monotonic()
            for offset in range(len(self._slots)):
                idx = (self._cursor + offset) % len(self._slots)
                candidate = self._slots[idx]
                if candidate.is_available(now):
                    self._cursor = (idx + 1) % len(self._slots)
                    return candidate
            return None

    def _resolve_gemini_model(self, tier: str) -> str:
        if tier == "fast":
            return self.cfg.model_fast
        if tier == "deep":
            return self.cfg.model_deep
        return self.cfg.model_tactical

    async def reason_structured(
        self,
        system_instruction: str,
        prompt: str,
        schema_model: Type[T],
        tier: str = "tactical",
    ) -> T:
        """Execute structured JSON reasoning across Gemini key pool with automatic fallback to Groq/Nvidia."""
        last_exc: Optional[Exception] = None
        model_name = self._resolve_gemini_model(tier)
        schema_dict = schema_model.model_json_schema()

        for attempt in range(max(1, len(self._slots), self.cfg.max_retries_per_call)):
            slot = await self._next_gemini_slot()
            if slot is None:
                break
            slot.total_calls += 1
            try:
                client = genai.Client(api_key=slot.key)
                response = await asyncio.to_thread(
                    client.models.generate_content,
                    model=model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        system_instruction=system_instruction,
                        response_mime_type="application/json",
                        response_schema=schema_dict,
                    ),
                )
                raw_text = (response.text or "").strip()
                if not raw_text:
                    raise ValueError("Empty response from Gemini model.")
                return schema_model.model_validate_json(raw_text)
            except Exception as exc:
                slot.total_errors += 1
                slot.last_error = str(exc)
                last_exc = exc
                err_str = str(exc).upper()
                if "429" in err_str or "RESOURCE_EXHAUSTED" in err_str or "QUOTA" in err_str:
                    slot.cooldown_until = time.monotonic() + self.cfg.key_cooldown_sec
                await asyncio.sleep(min(2.0 ** attempt * 0.4, 4.0))

        # Extensible fallback slots: Groq -> Nvidia NIM
        if self.cfg.groq_api_key:
            try:
                return await self._call_openai_compatible(
                    url="https://api.groq.com/openai/v1/chat/completions",
                    api_key=self.cfg.groq_api_key,
                    model=self.cfg.groq_model,
                    system_instruction=system_instruction,
                    prompt=prompt,
                    schema_model=schema_model,
                )
            except Exception as exc:
                last_exc = exc

        if self.cfg.nvidia_nim_api_key:
            try:
                return await self._call_openai_compatible(
                    url="https://integrate.api.nvidia.com/v1/chat/completions",
                    api_key=self.cfg.nvidia_nim_api_key,
                    model=self.cfg.nvidia_model,
                    system_instruction=system_instruction,
                    prompt=prompt,
                    schema_model=schema_model,
                )
            except Exception as exc:
                last_exc = exc

        raise RuntimeError(f"All CognitiveBrainRouter providers exhausted: {last_exc}")

    async def _call_openai_compatible(
        self,
        url: str,
        api_key: str,
        model: str,
        system_instruction: str,
        prompt: str,
        schema_model: Type[T],
    ) -> T:
        schema_hint = json.dumps(schema_model.model_json_schema())
        payload = {
            "model": model,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": f"{system_instruction}\nOutput strict JSON matching schema: {schema_hint}",
                },
                {"role": "user", "content": prompt},
            ],
        }
        resp = await self._http.post(
            url,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json=payload,
        )
        resp.raise_for_status()
        data = resp.json()
        content = data["choices"][0]["message"]["content"]
        return schema_model.model_validate_json(content)


BRAIN_ROUTER = CognitiveBrainRouter()
