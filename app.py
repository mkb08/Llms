"""Production FastAPI + WebSocket Entrypoint for the 20-Agent NOTOUCH Syndicate."""

from __future__ import annotations

import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from brain_router import BRAIN_ROUTER
from config import CONFIG
from data_collector import COLLECTOR
from deriv_oauth_and_ws import BRIDGE, deriv_router
from self_learning_engine import LEARNING_ENGINE
from war_room_council import WAR_ROOM

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("notouch_app")

WS_CLIENTS: Set[WebSocket] = set()


async def _broadcast_ws(event_type: str, payload: Dict[str, Any]) -> None:
    if not WS_CLIENTS:
        return
    frame = json.dumps({"type": event_type, "data": payload}, default=str)
    dead: Set[WebSocket] = set()
    for ws in list(WS_CLIENTS):
        try:
            await ws.send_text(frame)
        except Exception:
            dead.add(ws)
    WS_CLIENTS.difference_update(dead)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await COLLECTOR.initialize()
    WAR_ROOM.add_broadcaster(_broadcast_ws)
    await WAR_ROOM.start()
    logger.info("NOTOUCH 20-Agent Syndicate FastAPI engine started.")
    try:
        yield
    finally:
        await WAR_ROOM.stop()
        await BRAIN_ROUTER.close()
        await BRIDGE.close()
        await COLLECTOR.close()


app = FastAPI(
    title="NOTOUCH 20-Agent Syndicate",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[CONFIG.deriv.app_url, "http://localhost:3000", "http://localhost:8000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(deriv_router)


class WarRoomConfigBody(BaseModel):
    symbol: str = "R_100"
    stake: float = 10.0
    mode: str = "SHADOW"
    take_profit_ratio: float = 0.14
    rescue_distance_ratio: float = 0.20


@app.get("/api/health")
async def health() -> JSONResponse:
    return JSONResponse(
        {
            "status": "ok",
            "phase": 4,
            "ws_connected": BRIDGE.active_account is not None,
            "latency_ms": BRIDGE.latency_ms,
        }
    )


@app.get("/api/war-room/state")
async def get_war_room_state() -> JSONResponse:
    return JSONResponse(
        {
            "settings": WAR_ROOM.settings.__dict__,
            "chrono": WAR_ROOM.chrono.state().__dict__,
            "matrix": [c.__dict__ for c in WAR_ROOM._latest_matrix],
            "votes": [v.__dict__ for v in WAR_ROOM._latest_votes],
            "debate": [d.__dict__ for d in WAR_ROOM._debate_log[:40]],
            "learning_lessons": LEARNING_ENGINE.recent_lessons,
            "agent_weights": LEARNING_ENGINE.hedge.weights,
            "brain": BRAIN_ROUTER.getDiagnostics() if hasattr(BRAIN_ROUTER, "getDiagnostics") else BRAIN_ROUTER.diagnostics(),
        }
    )


@app.post("/api/war-room/config")
async def update_war_room_config(body: WarRoomConfigBody) -> JSONResponse:
    WAR_ROOM.settings.symbol = body.symbol.strip()
    WAR_ROOM.settings.stake = max(0.35, body.stake)
    if body.mode in ("STANDBY", "SHADOW", "AUTONOMOUS"):
        WAR_ROOM.settings.mode = body.mode
    WAR_ROOM.settings.take_profit_ratio = body.take_profit_ratio
    WAR_ROOM.settings.rescue_distance_ratio = body.rescue_distance_ratio
    if BRIDGE.active_account:
        await BRIDGE.request({"ticks": WAR_ROOM.settings.symbol, "subscribe": 1})
    return JSONResponse({"settings": WAR_ROOM.settings.__dict__})


@app.websocket("/ws/war-room")
async def war_room_ws(websocket: WebSocket) -> None:
    await websocket.accept()
    WS_CLIENTS.add(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        WS_CLIENTS.discard(websocket)


@app.get("/")
async def serve_root() -> FileResponse:
    dist_index = Path("dist/index.html")
    if dist_index.exists():
        return FileResponse(dist_index)
    return FileResponse(Path("index.html"))
