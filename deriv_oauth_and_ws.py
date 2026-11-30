"""Official Deriv OAuth 2.0 Client & Async WebSocket v3 Bridge for NOTOUCH Trading."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional
from urllib.parse import parse_qs, urlencode, urlparse

import websockets
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel
from websockets.asyncio.client import ClientConnection

from config import CONFIG, DerivConfig

logger = logging.getLogger("deriv_bridge")

StreamHandler = Callable[[Dict[str, Any]], Awaitable[None]]


@dataclass
class DerivAccount:
    loginid: str
    token: str
    currency: str
    is_virtual: bool
    account_type: str
    balance: float = 0.0
    landing_company: str = ""

    def to_public_dict(self, active_loginid: Optional[str] = None) -> Dict[str, Any]:
        return {
            "loginid": self.loginid,
            "currency": self.currency,
            "is_virtual": self.is_virtual,
            "account_type": self.account_type,
            "balance": self.balance,
            "landing_company": self.landing_company,
            "is_active": self.loginid == active_loginid,
        }


def build_oauth_authorize_url(
    app_id: Optional[str] = None,
    redirect_uri: Optional[str] = None,
    language: str = "EN",
    brand: str = "deriv",
) -> str:
    """Build official Deriv OAuth 2.0 authorization URL."""
    params: Dict[str, str] = {
        "app_id": (app_id or CONFIG.deriv.app_id).strip(),
        "l": language,
        "brand": brand,
    }
    if redirect_uri:
        params["redirect_uri"] = redirect_uri.strip()
    return f"{CONFIG.deriv.oauth_url}?{urlencode(params)}"


def parse_deriv_oauth_params(raw_input: str) -> List[DerivAccount]:
    """Parse Deriv OAuth multi-account redirect query (?acct1=...&token1=...&cur1=...) or raw token."""
    cleaned = raw_input.strip()
    if not cleaned:
        raise ValueError("OAuth redirect URL or token string cannot be empty.")

    query_str = ""
    if "?" in cleaned:
        parsed = urlparse(cleaned)
        query_str = parsed.query
    elif "acct1=" in cleaned or "token1=" in cleaned:
        query_str = cleaned.lstrip("?")
    else:
        # Raw Deriv API / OAuth token fallback (e.g., "a1-xxxx...")
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", cleaned):
            raise ValueError("Unrecognized OAuth redirect URL or token format.")
        return [
            DerivAccount(
                loginid="PENDING_DISCOVERY",
                token=cleaned,
                currency="USD",
                is_virtual=False,
                account_type="pending",
            )
        ]

    params = parse_qs(query_str, keep_blank_values=False)
    accounts: List[DerivAccount] = []
    idx = 1
    while f"token{idx}" in params or f"acct{idx}" in params:
        acct_vals = params.get(f"acct{idx}", [])
        token_vals = params.get(f"token{idx}", [])
        cur_vals = params.get(f"cur{idx}", ["USD"])
        if acct_vals and token_vals:
            loginid = acct_vals[0].strip()
            token = token_vals[0].strip()
            currency = cur_vals[0].strip().upper() if cur_vals else "USD"
            is_virtual = loginid.upper().startswith("VRT")
            accounts.append(
                DerivAccount(
                    loginid=loginid,
                    token=token,
                    currency=currency,
                    is_virtual=is_virtual,
                    account_type="demo" if is_virtual else "real",
                )
            )
        idx += 1

    if not accounts:
        raise ValueError("No valid acctN/tokenN pairs found in Deriv OAuth redirect payload.")
    return accounts


@dataclass
class NotouchContractSpec:
    symbol: str
    display_name: str
    contract_type: str
    barrier_category: str
    barriers: int
    high_barrier: Optional[str]
    low_barrier: Optional[str]
    barrier: Optional[str]
    min_contract_duration: str
    max_contract_duration: str
    expiry_type: str


class DerivWebSocketBridge:
    """Async persistent Deriv API v3 WebSocket bridge with real-time platform mirroring."""

    def __init__(self, deriv_cfg: DerivConfig = CONFIG.deriv) -> None:
        self.cfg = deriv_cfg
        self._app_id = deriv_cfg.app_id
        self._ws: Optional[ClientConnection] = None
        self._reader_task: Optional[asyncio.Task[None]] = None
        self._ping_task: Optional[asyncio.Task[None]] = None
        self._req_counter = 0
        self._pending: Dict[int, asyncio.Future[Dict[str, Any]]] = {}
        self._sub_ids: Dict[str, str] = {}
        self._callbacks: Dict[str, List[StreamHandler]] = {
            "tick": [],
            "balance": [],
            "transaction": [],
            "proposal": [],
            "proposal_open_contract": [],
            "connection": [],
        }
        self._accounts: Dict[str, DerivAccount] = {}
        self._active_loginid: Optional[str] = None
        self._open_contracts: Dict[int, Dict[str, Any]] = {}
        self._transactions: List[Dict[str, Any]] = []
        self._last_ping_ms: float = 0.0
        self._connected = False
        self._closing = False
        self._proposal_sem = asyncio.Semaphore(8)

    def on_event(self, event_type: str, handler: StreamHandler) -> None:
        self._callbacks.setdefault(event_type, []).append(handler)

    async def _emit(self, event_type: str, payload: Dict[str, Any]) -> None:
        for cb in self._callbacks.get(event_type, []):
            try:
                await cb(payload)
            except Exception as exc:
                logger.exception("Stream callback error (%s): %s", event_type, exc)

    @property
    def latency_ms(self) -> float:
        return self._last_ping_ms

    @property
    def active_account(self) -> Optional[DerivAccount]:
        if self._active_loginid and self._active_loginid in self._accounts:
            return self._accounts[self._active_loginid]
        return None

    @property
    def accounts_public(self) -> List[Dict[str, Any]]:
        return [acc.to_public_dict(self._active_loginid) for acc in self._accounts.values()]

    async def connect(self, app_id: Optional[str] = None) -> None:
        if app_id:
            self._app_id = app_id.strip()
        if self._connected and self._ws is not None:
            return
        self._closing = False
        endpoint = f"{self.cfg.ws_base_url}?app_id={self._app_id}"
        self._ws = await websockets.connect(endpoint, ping_interval=None, max_size=2**22)
        self._connected = True
        self._reader_task = asyncio.create_task(self._read_loop())
        self._ping_task = asyncio.create_task(self._ping_loop())
        await self._emit("connection", {"connected": True, "app_id": self._app_id})

    async def close(self) -> None:
        self._closing = True
        self._connected = False
        for task in (self._ping_task, self._reader_task):
            if task and not task.done():
                task.cancel()
        if self._ws:
            await self._ws.close()
            self._ws = None

    async def _ping_loop(self) -> None:
        while not self._closing:
            try:
                t0 = time.perf_counter()
                await self.request({"ping": 1}, timeout=10.0)
                self._last_ping_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            except Exception as exc:
                logger.warning("Deriv ping failed: %s", exc)
            await asyncio.sleep(15.0)

    async def _read_loop(self) -> None:
        assert self._ws is not None
        try:
            async for raw in self._ws:
                msg = json.loads(raw)
                req_id = msg.get("req_id")
                sub = msg.get("subscription")
                msg_type = msg.get("msg_type")

                if sub and msg_type:
                    self._sub_ids[f"{msg_type}:{sub.get('id')}"] = sub["id"]

                if req_id is not None and req_id in self._pending:
                    fut = self._pending.pop(req_id)
                    if not fut.done():
                        fut.set_result(msg)

                await self._dispatch_stream_message(msg_type, msg)
        except asyncio.CancelledError:
            return
        except Exception as exc:
            logger.error("Deriv WebSocket read loop interrupted: %s", exc)
            self._connected = False
            await self._emit("connection", {"connected": False, "error": str(exc)})
            if not self._closing:
                await self._reconnect()

    async def _reconnect(self) -> None:
        delay = self.cfg.reconnect_base_delay_sec
        while not self._closing:
            try:
                await asyncio.sleep(delay)
                await self.connect(self._app_id)
                if self.active_account:
                    await self.authorize_token(self.active_account.token)
                return
            except Exception as exc:
                logger.warning("Reconnect attempt failed: %s", exc)
                delay = min(delay * 2.0, self.cfg.reconnect_max_delay_sec)

    async def _dispatch_stream_message(self, msg_type: Optional[str], msg: Dict[str, Any]) -> None:
        if msg_type == "balance" and "balance" in msg:
            bal = msg["balance"]
            loginid = bal.get("loginid")
            if loginid and loginid in self._accounts:
                self._accounts[loginid].balance = float(bal.get("balance", 0.0))
                self._accounts[loginid].currency = bal.get("currency", self._accounts[loginid].currency)
            await self._emit("balance", bal)
        elif msg_type == "transaction" and "transaction" in msg:
            tx = msg["transaction"]
            self._transactions.insert(0, tx)
            self._transactions = self._transactions[:100]
            await self._emit("transaction", tx)
        elif msg_type == "proposal_open_contract" and "proposal_open_contract" in msg:
            poc = msg["proposal_open_contract"]
            cid = poc.get("contract_id")
            if cid is not None:
                if poc.get("is_sold"):
                    self._open_contracts.pop(int(cid), None)
                else:
                    self._open_contracts[int(cid)] = poc
            await self._emit("proposal_open_contract", poc)
        elif msg_type == "tick" and "tick" in msg:
            await self._emit("tick", msg["tick"])
        elif msg_type == "proposal" and "proposal" in msg:
            await self._emit("proposal", msg["proposal"])

    async def request(self, payload: Dict[str, Any], timeout: float = 15.0) -> Dict[str, Any]:
        if not self._connected or self._ws is None:
            await self.connect(self._app_id)
        assert self._ws is not None
        self._req_counter += 1
        req_id = self._req_counter
        body = {**payload, "req_id": req_id}
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Dict[str, Any]] = loop.create_future()
        self._pending[req_id] = fut
        await self._ws.send(json.dumps(body))
        try:
            res = await asyncio.wait_for(fut, timeout=timeout)
        except Exception:
            self._pending.pop(req_id, None)
            raise
        if "error" in res:
            err = res["error"]
            raise RuntimeError(f"Deriv API Error [{err.get('code')}]: {err.get('message')}")
        return res

    async def register_oauth_accounts(self, accounts: List[DerivAccount]) -> Dict[str, Any]:
        """Store discovered OAuth accounts and authorize the primary account."""
        for acc in accounts:
            if acc.loginid != "PENDING_DISCOVERY":
                self._accounts[acc.loginid] = acc
        primary = accounts[0]
        return await self.authorize_token(primary.token)

    async def authorize_token(self, token: str) -> Dict[str, Any]:
        """Authorize WebSocket session and hydrate account_list, balance, portfolio, and streams."""
        await self.connect(self._app_id)
        # Clear previous account-scoped subscriptions before re-authorizing
        for stream_name in ("balance", "transaction", "proposal_open_contract"):
            try:
                await self.request({"forget_all": stream_name}, timeout=5.0)
            except Exception:
                pass

        res = await self.request({"authorize": token})
        auth = res["authorize"]
        loginid = auth["loginid"]
        currency = auth.get("currency", "USD")
        is_virtual = bool(auth.get("is_virtual", 0))
        balance = float(auth.get("balance", 0.0))

        self._accounts[loginid] = DerivAccount(
            loginid=loginid,
            token=token,
            currency=currency,
            is_virtual=is_virtual,
            account_type="demo" if is_virtual else "real",
            balance=balance,
            landing_company=auth.get("landing_company_name", ""),
        )
        self._active_loginid = loginid

        # Discover all linked accounts on this Deriv user profile
        for item in auth.get("account_list", []):
            lid = item.get("loginid")
            if lid and lid not in self._accounts:
                virt = bool(item.get("is_virtual", 0))
                self._accounts[lid] = DerivAccount(
                    loginid=lid,
                    token="",
                    currency=item.get("currency", "USD"),
                    is_virtual=virt,
                    account_type="demo" if virt else "real",
                    landing_company=item.get("landing_company_name", ""),
                )

        # Hydrate open portfolio & subscribe to real-time balance, transactions, and open contracts
        self._open_contracts.clear()
        await asyncio.gather(
            self.request({"balance": 1, "account": "all", "subscribe": 1}),
            self.request({"transaction": 1, "subscribe": 1}),
            self.request({"proposal_open_contract": 1, "subscribe": 1}),
        )
        portfolio_res = await self.request({"portfolio": 1})
        for c in portfolio_res.get("portfolio", {}).get("contracts", []):
            cid = int(c["contract_id"])
            self._open_contracts[cid] = c
            await self.request({"proposal_open_contract": 1, "contract_id": cid, "subscribe": 1})

        return {
            "active_loginid": loginid,
            "is_virtual": is_virtual,
            "currency": currency,
            "balance": balance,
            "accounts": self.accounts_public,
            "open_contracts": list(self._open_contracts.values()),
        }

    async def switch_account(self, target_loginid: str) -> Dict[str, Any]:
        """Switch seamlessly between Real (CR/MF) and Demo (VRTC) accounts without resetting brain state."""
        acc = self._accounts.get(target_loginid)
        if not acc:
            raise ValueError(f"Unknown account: {target_loginid}")
        if not acc.token:
            raise ValueError(
                f"Account {target_loginid} has no OAuth token stored. Complete OAuth login to authorize it."
            )
        return await self.authorize_token(acc.token)

    async def scan_notouch_universe(self, max_symbols: int = 24) -> Dict[str, List[NotouchContractSpec]]:
        """Discover all active Deriv symbols supporting NOTOUCH contracts and their valid barriers."""
        sym_res = await self.request({"active_symbols": "brief", "product_type": "basic"})
        active = [s for s in sym_res.get("active_symbols", []) if s.get("exchange_is_open", 1)]
        currency = self.active_account.currency if self.active_account else "USD"
        results: Dict[str, List[NotouchContractSpec]] = {}

        async def _inspect(sym: Dict[str, Any]) -> None:
            symbol_code = sym["symbol"]
            async with self._proposal_sem:
                try:
                    cf = await self.request(
                        {"contracts_for": symbol_code, "currency": currency, "product_type": "basic"},
                        timeout=8.0,
                    )
                except Exception:
                    return
            specs: List[NotouchContractSpec] = []
            for item in cf.get("contracts_for", {}).get("available", []):
                if item.get("contract_type") == "NOTOUCH":
                    specs.append(
                        NotouchContractSpec(
                            symbol=symbol_code,
                            display_name=sym.get("display_name", symbol_code),
                            contract_type="NOTOUCH",
                            barrier_category=item.get("barrier_category", ""),
                            barriers=int(item.get("barriers", 1)),
                            high_barrier=item.get("high_barrier"),
                            low_barrier=item.get("low_barrier"),
                            barrier=item.get("barrier"),
                            min_contract_duration=str(item.get("min_contract_duration", "2m")),
                            max_contract_duration=str(item.get("max_contract_duration", "365d")),
                            expiry_type=item.get("expiry_type", "intraday"),
                        )
                    )
            if specs:
                results[symbol_code] = specs

        await asyncio.gather(*[_inspect(s) for s in active[:max_symbols]])
        return results

    async def price_proposal(
        self,
        symbol: str,
        barrier: str,
        duration: int,
        duration_unit: str,
        stake: float,
        currency: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Request a live NOTOUCH proposal from Deriv."""
        cur = currency or (self.active_account.currency if self.active_account else "USD")
        async with self._proposal_sem:
            res = await self.request(
                {
                    "proposal": 1,
                    "amount": round(stake, 2),
                    "basis": "stake",
                    "contract_type": "NOTOUCH",
                    "currency": cur,
                    "duration": int(duration),
                    "duration_unit": duration_unit,
                    "symbol": symbol,
                    "barrier": barrier,
                },
                timeout=10.0,
            )
        p = res["proposal"]
        ask = float(p["ask_price"])
        payout = float(p["payout"])
        return {
            "proposal_id": p["id"],
            "symbol": symbol,
            "barrier": barrier,
            "duration": duration,
            "duration_unit": duration_unit,
            "ask_price": ask,
            "payout": payout,
            "net_profit": round(payout - ask, 4),
            "yield_pct": round(((payout - ask) / ask) * 100.0, 2) if ask > 0 else 0.0,
            "break_even_win_prob": round(ask / payout, 6) if payout > 0 else 1.0,
            "spot": float(p.get("spot", 0.0)),
            "longcode": p.get("longcode", ""),
        }

    async def buy_notouch(self, proposal_id: str, max_price: float) -> Dict[str, Any]:
        """Execute a live NOTOUCH trade via Deriv buy API and subscribe to open contract ticks."""
        res = await self.request({"buy": proposal_id, "price": round(max_price, 2)})
        bought = res["buy"]
        contract_id = int(bought["contract_id"])
        await self.request({"proposal_open_contract": 1, "contract_id": contract_id, "subscribe": 1})
        return bought

    async def sell_contract_early(self, contract_id: int, min_price: float = 0.0) -> Dict[str, Any]:
        """Agent 16 'Best Way Out' early resale execution on Deriv."""
        res = await self.request({"sell": int(contract_id), "price": round(min_price, 2)})
        return res["sell"]


BRIDGE = DerivWebSocketBridge()
deriv_router = APIRouter()


class FallbackOAuthPayload(BaseModel):
    redirect_url_or_token: str
    app_id: Optional[str] = None


class SwitchAccountPayload(BaseModel):
    loginid: str


@deriv_router.get("/api/auth/deriv/url")
async def get_deriv_oauth_url(app_id: Optional[str] = Query(default=None)) -> JSONResponse:
    redirect_uri = f"{CONFIG.deriv.app_url}/auth/callback"
    return JSONResponse(
        {
            "url": build_oauth_authorize_url(app_id=app_id, redirect_uri=redirect_uri),
            "redirect_uri": redirect_uri,
            "app_id": app_id or CONFIG.deriv.app_id,
        }
    )


@deriv_router.get("/auth/callback")
@deriv_router.get("/auth/callback/")
async def deriv_oauth_callback(request: Request) -> HTMLResponse:
    raw_query = str(request.url.query)
    if not raw_query:
        raise HTTPException(status_code=400, detail="Missing Deriv OAuth query parameters.")
    accounts = parse_deriv_oauth_params(f"?{raw_query}")
    state = await BRIDGE.register_oauth_accounts(accounts)
    payload_json = json.dumps({"type": "DERIV_OAUTH_SUCCESS", "state": state})
    return HTMLResponse(
        f"""<!doctype html>
<html>
  <body>
    <script>
      if (window.opener) {{
        window.opener.postMessage({payload_json}, '*');
        window.close();
      }} else {{
        window.location.href = '/';
      }}
    </script>
    <p>Deriv authorization complete. You may close this window.</p>
  </body>
</html>"""
    )


@deriv_router.post("/api/auth/deriv/fallback")
async def deriv_oauth_fallback(body: FallbackOAuthPayload) -> JSONResponse:
    if body.app_id:
        await BRIDGE.connect(body.app_id)
    accounts = parse_deriv_oauth_params(body.redirect_url_or_token)
    state = await BRIDGE.register_oauth_accounts(accounts)
    return JSONResponse(state)


@deriv_router.post("/api/deriv/switch-account")
async def switch_deriv_account(body: SwitchAccountPayload) -> JSONResponse:
    state = await BRIDGE.switch_account(body.loginid)
    return JSONResponse(state)
