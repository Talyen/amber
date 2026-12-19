"""Zero-dependency Python client for the free Amber SEC EDGAR fundamentals API."""

from __future__ import annotations

import json
from typing import Any, Dict, Optional
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

DEFAULT_BASE_URL = "https://amberstocks.com"
__version__ = "0.2.0"
DEFAULT_USER_AGENT = f"amber-finance-python/{__version__} (+https://amberstocks.com/docs)"


class AmberApiError(RuntimeError):
    """Raised when the Amber REST API returns a non-2xx response."""

    def __init__(self, status: int, message: str, payload: Optional[Dict[str, Any]] = None):
        super().__init__(f"Amber API error {status}: {message}")
        self.status = status
        self.payload = payload


class AmberClient:
    """Thin client for Amber's read-only v1 REST API (no API key required)."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 15.0,
        user_agent: str = DEFAULT_USER_AGENT,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.user_agent = user_agent

    def _get(
        self,
        path: str,
        params: Optional[Dict[str, Any]] = None,
        accept: str = "application/json",
    ) -> Any:
        query = urlencode({k: v for k, v in (params or {}).items() if v is not None})
        url = f"{self.base_url}{path}" + (f"?{query}" if query else "")
        req = Request(url, headers={"Accept": accept, "User-Agent": self.user_agent})
        try:
            with urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8")
                if accept == "application/json":
                    return json.loads(raw)
                return raw
        except Exception as exc:  # pragma: no cover - urllib.error.HTTPError handled below
            status = getattr(exc, "code", None)
            if status is not None:
                body = exc.read().decode("utf-8", errors="replace") if hasattr(exc, "read") else ""
                try:
                    parsed = json.loads(body)
                    msg = parsed.get("message", body)
                except Exception:
                    parsed = None
                    msg = body or str(exc)
                raise AmberApiError(int(status), msg, parsed) from exc
            raise

    def get_company(
        self,
        ticker: str,
        *,
        format: str = "json",
        field: Optional[str] = None,
    ) -> Any:
        """Fetch SEC fundamentals, valuation, filing diffs, and insider buys for a ticker."""
        clean = quote(ticker.strip().upper(), safe="")
        params: Dict[str, Any] = {}
        if format != "json":
            params["format"] = format
        if field is not None:
            params["field"] = field
        accept = (
            "text/plain"
            if field is not None
            else "text/markdown"
            if format == "markdown"
            else "text/csv"
            if format == "csv"
            else "application/json"
        )
        return self._get(f"/api/v1/t/{clean}", params=params, accept=accept)

    def screen_companies(
        self,
        *,
        lens: Optional[str] = None,
        sector: Optional[str] = None,
        min_true_fcf_margin: Optional[float] = None,
        max_sbc_pct: Optional[float] = None,
        max_implied_cagr: Optional[float] = None,
        max_dilution: Optional[float] = None,
        min_market_cap_b: Optional[float] = None,
        limit: Optional[int] = None,
        format: str = "json",
    ) -> Any:
        """Screen 700+ US-listed companies on SEC-verified fundamentals."""
        params: Dict[str, Any] = {
            "lens": lens,
            "sector": sector,
            "minTrueFcfMargin": min_true_fcf_margin,
            "maxSbcPct": max_sbc_pct,
            "maxImpliedCagr": max_implied_cagr,
            "maxDilution": max_dilution,
            "minMarketCapB": min_market_cap_b,
            "limit": limit,
        }
        if format != "json":
            params["format"] = format
        accept = "text/csv" if format == "csv" else "application/json"
        return self._get("/api/v1/screener", params=params, accept=accept)

    def get_lenses(
        self,
        lens: Optional[str] = None,
        *,
        limit: Optional[int] = None,
        format: str = "json",
    ) -> Any:
        """List curated discovery lenses or fetch one lens in its own ranking."""
        params: Dict[str, Any] = {}
        if lens is not None and limit is not None:
            params["limit"] = limit
        if format != "json":
            params["format"] = format
        accept = "text/markdown" if format == "markdown" else "application/json"
        if lens is None:
            return self._get("/api/v1/lenses", params=params, accept=accept)
        clean = quote(lens.strip(), safe="")
        return self._get(f"/api/v1/lenses/{clean}", params=params, accept=accept)

    def get_sectors(
        self,
        sector: Optional[str] = None,
        *,
        ticker: Optional[str] = None,
        format: str = "json",
    ) -> Any:
        """List sector medians or fetch one sector's benchmarks (optionally comparing a ticker)."""
        params: Dict[str, Any] = {}
        if sector is not None and ticker is not None:
            params["ticker"] = ticker.strip().upper()
        if format != "json":
            params["format"] = format
        accept = "text/markdown" if format == "markdown" else "application/json"
        if sector is None:
            return self._get("/api/v1/sectors", params=params, accept=accept)
        clean = quote(sector.strip(), safe="")
        return self._get(f"/api/v1/sectors/{clean}", params=params, accept=accept)

    def get_signals(
        self,
        *,
        ticker: Optional[str] = None,
        signal_type: str = "all",
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Fetch recent SEC 10-K/10-Q prose diffs and Form 4 open-market insider buys."""
        return self._get(
            "/api/v1/signals",
            params={
                "ticker": ticker.strip().upper() if ticker else None,
                "type": signal_type,
                "limit": limit,
            },
        )


_default_client = AmberClient()


def get_company(ticker: str, *, format: str = "json", field: Optional[str] = None) -> Any:
    return _default_client.get_company(ticker, format=format, field=field)


def screen_companies(**kwargs: Any) -> Any:
    return _default_client.screen_companies(**kwargs)


def get_lenses(lens: Optional[str] = None, *, limit: Optional[int] = None, format: str = "json") -> Any:
    return _default_client.get_lenses(lens, limit=limit, format=format)


def get_sectors(sector: Optional[str] = None, *, ticker: Optional[str] = None, format: str = "json") -> Any:
    return _default_client.get_sectors(sector, ticker=ticker, format=format)


def get_signals(**kwargs: Any) -> Dict[str, Any]:
    return _default_client.get_signals(**kwargs)


__all__ = [
    "__version__",
    "AmberApiError",
    "AmberClient",
    "get_company",
    "get_lenses",
    "get_sectors",
    "screen_companies",
    "get_signals",
]
