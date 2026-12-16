"""Serve Yandex audio over a local HTTP URL with byte-range support."""
import logging
import aiohttp
from aiohttp import ClientTimeout, web

_LOGGER = logging.getLogger(__name__)


async def relay_audio(request, direct_url, session, content_type="audio/mpeg"):
    headers = {}
    if value := request.headers.get("Range"):
        headers["Range"] = value
    async with session.request(
        request.method, direct_url, headers=headers, allow_redirects=True,
        auto_decompress=False, timeout=ClientTimeout(total=None, connect=15, sock_read=30),
    ) as upstream:
        if upstream.status not in (200, 206, 416):
            return web.Response(status=502, text="audio upstream unavailable")
        response_headers = {"Content-Type": content_type, "Accept-Ranges": "bytes",
                            "Cache-Control": "no-store"}
        for name in ("Content-Length", "Content-Range"):
            if name in upstream.headers:
                response_headers[name] = upstream.headers[name]
        response = web.StreamResponse(status=upstream.status, headers=response_headers)
        client_errors = (ConnectionResetError, BrokenPipeError, getattr(aiohttp, "ClientConnectionResetError", ConnectionResetError))
        try:
            await response.prepare(request)
            if request.method != "HEAD":
                async for chunk in upstream.content.iter_chunked(64 * 1024):
                    await response.write(chunk)
            await response.write_eof()
        except client_errors as err:
            _LOGGER.debug("Relay client disconnected: %s", err)
        return response
