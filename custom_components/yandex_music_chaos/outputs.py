"""Opt-in direct receivers. Station clocks never advance an external queue."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import html
from ipaddress import ip_address
import logging
import random
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

from .radio import position
from .yandex import YandexMusicError

_LOGGER = logging.getLogger(__name__)


class OutputRequestError(YandexMusicError):
    """An unavailable or conflicting output, rather than a Yandex outage."""

    status_code = 409


@dataclass
class Output:
    station: str
    source: str
    entity_id: str
    tracks: list[dict] = field(default_factory=list)
    index: int = -1
    radio: bool = False
    url: str = ""
    observed: bool = False
    started_at: float = 0
    active: bool = False
    closing: bool = False
    error: str | None = None
    transport_state: object | None = None
    poll_failures: int = 0
    last_playing_pos: float = 0.0
    last_playing_at: float = 0.0
    original_tracks: list[dict] = field(default_factory=list)
    order: list[int] = field(default_factory=list)
    shuffle: bool = False
    queue_rev: int = 0

    @property
    def current(self):
        return self.tracks[self.index] if 0 <= self.index < len(self.tracks) else None


class DirectOutputs:
    def __init__(self, service):
        self.service = service
        self.hass = service.hass
        self.routes: dict[str, Output] = {}
        self._locks = {}
        self._closed = False
        self._polling_heos = False
        self.preference_store = None

    async def save_preferences(self):
        if self.preference_store:
            await self.preference_store.async_save({
                station: {"source": route.source, "entity_id": route.entity_id, "shuffle": bool(route.shuffle)}
                for station, route in self.routes.items()
            })

    def restore_preferences(self, saved):
        if not isinstance(saved, dict):
            return
        for station, item in saved.items():
            if (isinstance(station, str) and station.startswith("media_player.") and isinstance(item, dict)
                    and isinstance(item.get("source"), str) and isinstance(item.get("entity_id"), str)
                    and item["entity_id"].startswith("media_player.") and item["entity_id"] != station):
                self.routes[station] = Output(
                    station, item["source"], item["entity_id"], shuffle=bool(item.get("shuffle", False))
                )

    @staticmethod
    def _build_order(count: int, current_orig_idx: int | None, shuffle: bool) -> tuple[list[int], int]:
        if count <= 0:
            return [], -1
        valid = current_orig_idx is not None and 0 <= current_orig_idx < count
        if not shuffle:
            return list(range(count)), (current_orig_idx if valid else -1)
        if valid:
            rest = [i for i in range(count) if i != current_orig_idx]
            random.shuffle(rest)
            return [current_orig_idx, *rest], 0
        order = list(range(count))
        random.shuffle(order)
        return order, -1

    def receiver_entity(self, entity_id):
        component = self.hass.data.get("entity_components", {}).get("media_player")
        return next((e for e in getattr(component, "entities", []) if e.entity_id == entity_id), None)

    def is_heos(self, entity_id):
        entity = self.receiver_entity(entity_id)
        return getattr(getattr(entity, "platform", None), "platform_name", "") == "heos"

    def heos_leader(self, entity_id):
        state = self.hass.states.get(entity_id)
        members = state.attributes.get("group_members") if state else None
        leader = members[0] if members else entity_id
        return leader if self.is_heos(leader) else entity_id

    def _heos_group_members(self, entity_id):
        if not self.is_heos(entity_id):
            return {entity_id}
        state = self.hass.states.get(entity_id)
        members = state.attributes.get("group_members") if state else None
        result = {entity_id, self.heos_leader(entity_id)}
        if members:
            result.update(m for m in members if isinstance(m, str))
        return result

    def _supports(self, entity_id, feature_flag):
        state = self.hass.states.get(entity_id)
        if not state:
            return False
        features = state.attributes.get("supported_features")
        try:
            return bool(int(features or 0) & int(feature_flag))
        except (TypeError, ValueError):
            return False

    @staticmethod
    def _has_cause(err, cls):
        cur = err
        seen = set()
        while cur is not None and id(cur) not in seen:
            seen.add(id(cur))
            if isinstance(cur, cls):
                return True
            cur = getattr(cur, "__cause__", None) or getattr(cur, "__context__", None)
        return False

    async def heos_state(self, route):
        """HEOS reports queue slot IDs, not URLs; verify the leader's real URI."""
        state = self.hass.states.get(route.entity_id)
        if not state or state.state in ("unknown", "unavailable"):
            return state
        results = await asyncio.gather(
            self.heos_request(route.entity_id, "GetPositionInfo"),
            self.heos_request(route.entity_id, "GetTransportInfo"),
            return_exceptions=True,
        )
        for res in results:
            if isinstance(res, Exception):
                raise res
        values, transport = results

        def seconds(text):
            try:
                h, m, s = map(float, (text or "").split(":"))
                return h * 3600 + m * 60 + s
            except ValueError:
                return None

        attrs = {**state.attributes, "media_content_id": values.get("TrackURI") or "",
                 "media_position": seconds(values.get("RelTime")),
                 "media_duration": seconds(values.get("TrackDuration")),
                 "media_position_updated_at": datetime.now(timezone.utc)}
        actual_state = {"PLAYING": "playing", "PAUSED_PLAYBACK": "paused",
                        "STOPPED": "idle", "NO_MEDIA_PRESENT": "idle",
                        "TRANSITIONING": "buffering"}.get(transport.get("CurrentTransportState"), state.state)
        attrs["heos_transport_state"] = transport.get("CurrentTransportState")
        return SimpleNamespace(state=actual_state, attributes=attrs)

    async def heos_request(self, entity_id, action, arguments="", timeout=1.5):
        """Send one AVTransport action to the receiver's current group leader."""
        import aiohttp
        from aiohttp import ClientTimeout
        from homeassistant.helpers.aiohttp_client import async_get_clientsession

        leader = self.receiver_entity(self.heos_leader(entity_id))
        player = getattr(leader, "_player", None)
        try:
            address = ip_address(str(getattr(player, "ip_address", "")))
        except ValueError as err:
            raise OutputRequestError("Не удалось определить адрес HEOS-лидера") from err
        host = f"[{address}]" if address.version == 6 else str(address)
        service = "urn:schemas-upnp-org:service:AVTransport:1"
        body = (f'<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
                f'<s:Body><u:{action} xmlns:u="{service}">'
                f'<InstanceID>0</InstanceID>{arguments}</u:{action}></s:Body></s:Envelope>')
        session = async_get_clientsession(self.hass)
        url = f"http://{host}:60006/upnp/control/renderer_dvc/AVTransport"
        headers = {
            "Content-Type": "text/xml; charset=utf-8",
            "SOAPAction": f'"{service}#{action}"',
            "Connection": "close",
        }
        transient_errors = (
            getattr(aiohttp, "ClientConnectionError", OSError),
            getattr(aiohttp, "ServerDisconnectedError", OSError),
            asyncio.TimeoutError,
        )
        client_error = getattr(aiohttp, "ClientError", Exception)
        for attempt in range(2):
            try:
                async with session.post(
                    url,
                    data=body,
                    headers=headers,
                    timeout=ClientTimeout(total=timeout),
                ) as response:
                    payload = await response.read()
                    try:
                        document = ElementTree.fromstring(payload)
                    except ElementTree.ParseError as err:
                        response.raise_for_status()
                        raise OutputRequestError(f"HEOS вернул некорректный ответ для {action}") from err
                    values = {node.tag.rsplit("}", 1)[-1]: node.text for node in document.iter()}
                    if "Fault" in values:
                        code = values.get("errorCode") or "?"
                        reason = values.get("errorDescription") or "ошибка AVTransport"
                        raise OutputRequestError(f"HEOS: {reason} (код {code}, {action})")
                    if action in ("Play", "Pause") and f"{action}Response" not in values:
                        raise OutputRequestError(f"HEOS не подтвердил команду {action}")
                    response.raise_for_status()
                    return values
            except transient_errors as err:
                if attempt == 0:
                    await asyncio.sleep(0.15)
                    continue
                raise OutputRequestError(f"Нет связи с HEOS ({action}): {err}") from err
            except client_error as err:
                raise OutputRequestError(f"Нет связи с HEOS ({action}): {err}") from err

    async def _heos_transport(self, entity_id, action):
        """Pause or resume HEOS via HA service if supported, with UPnP SOAP fallback."""
        try:
            from homeassistant.components.media_player import MediaPlayerEntityFeature
            pause_flag = MediaPlayerEntityFeature.PAUSE
            play_flag = MediaPlayerEntityFeature.PLAY
        except ImportError:
            pause_flag, play_flag = 1, 16384
        try:
            from homeassistant.exceptions import ServiceNotSupported
        except ImportError:
            ServiceNotSupported = ()

        leader = self.heos_leader(entity_id)
        feature = pause_flag if action == "pause" else play_flag
        service_action = "media_pause" if action == "pause" else "media_play"
        leader_state = self.hass.states.get(leader)
        has_features = leader_state is not None and leader_state.attributes.get("supported_features") is not None
        if not has_features or self._supports(leader, feature):
            try:
                await self.call(service_action, leader)
                return
            except OutputRequestError as err:
                if not (ServiceNotSupported and self._has_cause(err, ServiceNotSupported)):
                    raise
        if action == "pause":
            await self.heos_request(leader, "Pause", timeout=4)
        else:
            await self.heos_request(leader, "Play", "<Speed>1</Speed>", timeout=4)

    async def poll_heos(self, _now=None):
        if self._closed or self._polling_heos:
            return
        self._polling_heos = True
        try:
            for route in list(self.routes.values()):
                if route.closing or not self.is_heos(route.entity_id):
                    continue
                if not route.active:
                    route.transport_state = None
                    route.poll_failures = 0
                    continue
                url = route.url
                try:
                    state = await self.heos_state(route)
                except Exception:
                    async with self.lock(route.station):
                        if self.routes.get(route.station) is route and route.url == url:
                            route.poll_failures += 1
                            if route.poll_failures >= 3:
                                route.transport_state = None
                    continue
                try:
                    async with self.lock(route.station):
                        if (self._closed or self.routes.get(route.station) is not route
                                or route.url != url or not route.active):
                            continue
                        route.poll_failures = 0
                        if (state and state.state in ("playing", "buffering") and route.observed
                                and not state.attributes.get("media_content_id")):
                            # HEOS briefly empties its URI before reporting idle at EOF.
                            # Keep the last verified position to recognize that EOF.
                            continue
                        old, route.transport_state = route.transport_state, state
                        await self._handle_event_locked(route, old, state, verified_transport=True)
                except Exception:
                    _LOGGER.exception("HEOS poll handling failed for %s", route.station)
        finally:
            self._polling_heos = False

    def lock(self, station):
        return self._locks.setdefault(station, asyncio.Lock())

    def station_entity(self, entity_id):
        component = self.hass.data.get("entity_components", {}).get("media_player")
        entity = next((e for e in getattr(component, "entities", []) if e.entity_id == entity_id), None)
        if entity is None or not isinstance(getattr(entity, "sync_sources", None), dict):
            raise OutputRequestError("Эта Станция не предоставляет внешние источники YandexStation")
        return entity

    def choices(self, station):
        entity = self.station_entity(station)
        component = self.hass.data.get("entity_components", {}).get("media_player")
        entities = {e.entity_id: e for e in getattr(component, "entities", [])}
        choices = {name: {"source": name, "entity_id": item["entity_id"]}
                   for name, item in entity.sync_sources.items() if item.get("entity_id")}
        # Native source lists are captured by YandexStation once at startup.
        # Receivers may arrive later; expose them for direct playback.
        for ident, receiver in entities.items():
            platform = getattr(getattr(receiver, "platform", None), "platform_name", "")
            if platform in ("cast", "dlna_dmr", "heos") and ident not in {c["entity_id"] for c in choices.values()}:
                choices[ident] = {"source": ident, "entity_id": ident}
        return [choice for choice in choices.values()
                if getattr(getattr(entities.get(choice["entity_id"]), "platform", None), "platform_name", "") != "androidtv_remote"]

    async def call(self, action, target, **data):
        if action in ("play_media", "media_play", "media_pause", "media_play_pause", "media_stop",
                      "media_seek", "clear_playlist") and self.is_heos(target):
            # HEOS group transport belongs to its leader. Sending play_url to
            # a member can start a separate local stream, while our monitor
            # observes the leader's unrelated/stopped transport instead.
            target = self.heos_leader(target)
        try:
            from homeassistant.exceptions import HomeAssistantError
        except ImportError:
            HomeAssistantError = ()
        try:
            from homeassistant.exceptions import ServiceNotSupported
        except ImportError:
            ServiceNotSupported = ()
        try:
            await self.hass.services.async_call("media_player", action, {"entity_id": [target], **data}, blocking=True)
        except Exception as err:
            cause = err
            while cause is not None:
                error_id = getattr(cause, "error_id", None)
                if error_id is not None and self.is_heos(target):
                    # HEOS Link returns code 4 when its active source (e.g.
                    # Spotify Connect) has no normal queue to clear.
                    if action == "clear_playlist" and error_id == 4:
                        return
                    text = getattr(cause, "error_text", "Команда отклонена")
                    raise OutputRequestError(f"HEOS: {text} (код {error_id}, {action})") from err
                cause = cause.__cause__
            if ServiceNotSupported and isinstance(err, ServiceNotSupported):
                raise OutputRequestError(f"Плеер не поддерживает действие {action}") from err
            if self.is_heos(target) and HomeAssistantError and isinstance(err, HomeAssistantError):
                raise OutputRequestError(f"HEOS transport action failed: {action}") from err
            raise

    def matches(self, route, state):
        if self.is_heos(route.entity_id) and state is self.hass.states.get(route.entity_id):
            state = route.transport_state
        if not state or not route.url:
            return False
        actual = str(state.attributes.get("media_content_id") or "")
        if not actual:
            return False
        if actual == route.url or html.unescape(actual) == route.url:
            return True
        if "/api/yandex_music_chaos/v1/stream/" in route.url and "/api/yandex_music_chaos/v1/stream/" in actual:
            u1, u2 = urlsplit(route.url), urlsplit(html.unescape(actual))
            if u1.path == u2.path:
                q1, q2 = parse_qs(u1.query), parse_qs(u2.query)
                if q1.get("key") == q2.get("key") and q1.get("n") == q2.get("n"):
                    return True
        elif "/api/yandex_music_chaos/v1/stream/" not in route.url:
            u1, u2 = urlsplit(route.url), urlsplit(html.unescape(actual))
            if u1.path not in ("", "/") and u1.path == u2.path:
                return True
        return False

    async def select(self, station, source, direct):
        async with self.lock(station):
            entity = self.station_entity(station)
            sources = getattr(entity, "source_list", None) or []
            receivers = {choice["source"]: choice["entity_id"] for choice in self.choices(station)}
            # HEOS native mirroring uses the Station clock and suppresses track
            # metadata. Always use our receiver-owned queue from this panel.
            if source in receivers and self.is_heos(receivers[source]):
                direct = True
            if source not in sources and not (direct and source in receivers):
                raise OutputRequestError("Источник отсутствует в списке выбранной Станции")
            current = self.routes.get(station)
            if direct and source in receivers:
                receiver = receivers[source]
                state = self.hass.states.get(receiver)
                if not state or state.state in ("unknown", "unavailable"):
                    raise OutputRequestError("Внешний плеер недоступен")
                target_group = self._heos_group_members(receiver)
                leader = self.heos_leader(receiver)
                if receiver == station or any(
                    (target_group & self._heos_group_members(r.entity_id)) and s != station
                    for s, r in self.routes.items()
                ):
                    raise OutputRequestError("Этот внешний плеер уже выбран у другой Станции")
                if current and current.entity_id == receiver and not entity.sync_enabled:
                    self.verify(current)
                    return
                station_state = self.hass.states.get(station)
                leader_state = self.hass.states.get(leader) if leader != receiver else state
                if leader_state and leader_state.state in ("playing", "buffering") and not (current and self.matches(current, leader_state)):
                    raise OutputRequestError("На внешнем плеере уже играет другой контент. Сначала остановите его")
                # Selecting an output is an explicit request to leave the
                # Station. Validate the receiver first, then pause through the
                # public service before disabling native mirroring. The output
                # owns its next track and clock; no Station timer drives it.
                if station_state and station_state.state in ("playing", "buffering"):
                    await self.call("media_pause", station)
                await self.release(station, stop=True)
                await self.service.radio.control_locked(station, "detach")
                # Public source service disables YandexStation's native mirroring.
                # Do not monkey-patch the dependency or change its global config.
                from custom_components.yandex_station.core.yandex_station import SOURCE_STATION
                await self.call("select_source", station, source=SOURCE_STATION)
                if entity.sync_enabled:
                    await self.save_preferences()
                    raise OutputRequestError("YandexStation не отключила синхронизацию; прямой запуск отменён")
                self.routes[station] = Output(station, source, receiver)
            else:
                if direct and source in entity.sync_sources:
                    raise OutputRequestError("Выберите медиаполучатель Cast/DLNA/HEOS, а не пульт Android TV")
                await self.release(station, stop=True)
                await self.call("select_source", station, source=source)
            await self.save_preferences()

    async def release(self, station, stop=False):
        route = self.routes.get(station)
        if not route:
            return
        route.active = False
        route.closing = True
        await self.service.radio.control_locked(station, "detach")
        self.routes.pop(station, None)
        if stop and self.matches(route, self.hass.states.get(route.entity_id)):
            await self.call("media_stop", route.entity_id)

    def verify(self, route):
        if self._closed or route.closing or self.routes.get(route.station) is not route:
            raise YandexMusicError("Прямой source больше не выбран")
        entity = self.station_entity(route.station)
        if entity.sync_enabled:
            route.active = False
            route.error = "Включена штатная синхронизация YandexStation. Выберите внешний выход заново в этой панели"
            raise OutputRequestError(route.error)

    async def play(self, route, tracks, index, radio=False, original_tracks=None, order=None, bump_rev=False):
        self.verify(route)
        # Resolve before replacing the existing queue; failed network requests
        # leave the current stream alone. MP3 is the broadly supported fallback.
        track = tracks[index]
        url = await self.service.direct_url(str(track["id"]), prefer_mp3=True)
        if self.is_heos(route.entity_id):
            url = self.service.local_stream_url(str(track["id"]))
        self.verify(route)
        previous = (route.tracks, route.index, route.radio, route.url, route.observed, route.active,
                    route.transport_state, route.poll_failures, route.last_playing_pos, route.last_playing_at,
                    route.original_tracks, route.order, route.queue_rev)
        route.tracks, route.index, route.radio, route.url = tracks, index, radio, url
        if radio:
            route.original_tracks = []
            route.order = []
        elif original_tracks is not None:
            route.original_tracks = list(original_tracks)
            route.order = list(order) if order is not None else list(range(len(original_tracks)))
        elif not route.original_tracks:
            route.original_tracks = list(tracks)
            route.order = list(range(len(tracks)))
        if bump_rev:
            route.queue_rev += 1
        route.observed, route.active, route.error = False, True, None
        route.transport_state = None
        route.poll_failures = 0
        route.last_playing_pos = 0.0
        route.last_playing_at = 0.0
        route.started_at = time.monotonic()
        try:
            if self.is_heos(route.entity_id):
                # HEOS play_url keeps its old queue and can jump into stale
                # streams at EOF. This integration owns the selected playlist;
                # replace the receiver queue before sending each resolved URL.
                await self.call("clear_playlist", self.heos_leader(route.entity_id))
            await self.call("play_media", route.entity_id, media_content_id=url, media_content_type="music",
                            extra={"title": track.get("title", ""), "thumb": track.get("cover", ""),
                                   "metadata": {"metadataType": 3, "title": track.get("title", ""),
                                                "artist": track.get("artists", "")}})
        except Exception:
            (route.tracks, route.index, route.radio, route.url, route.observed, route.active,
             route.transport_state, route.poll_failures, route.last_playing_pos, route.last_playing_at,
             route.original_tracks, route.order, route.queue_rev) = previous
            route.error = "Не удалось отправить трек внешнему плееру"
            raise

    async def playlist(self, station, tracks, index, shuffle=None, random_start=False):
        async with self.lock(station):
            await self.service.radio.control_locked(station, "detach")
            route = self.routes.get(station)
            if not route:
                raise YandexMusicError("Прямой внешний source не выбран")
            use_shuffle = route.shuffle if shuffle is None else bool(shuffle)
            original = list(tracks)
            start_idx = random.randrange(len(original)) if (use_shuffle and random_start and len(original) > 1) else index
            order, play_index = self._build_order(len(original), start_idx, use_shuffle)
            play_tracks = [original[i] for i in order]
            await self.play(route, play_tracks, play_index, original_tracks=original, order=order, bump_rev=True)
            route.shuffle = use_shuffle

    async def play_radio(self, station, track):
        route = self.routes.get(station)
        if route is None:
            return False
        await self.play(route, [track], 0, radio=True)
        return True

    async def start_radio(self, station, seed):
        async with self.lock(station):
            route = self.routes.get(station)
            if not route:
                raise OutputRequestError("Прямой внешний source больше не выбран")
            active = route.active
            route.active = False
            try:
                await self.service.radio.start_locked(station, seed)
            except Exception:
                route.active = active
                raise

    async def command(self, station, action, body):
        if action == "stop":
            await self.stop(station)
            return
        async with self.lock(station):
            route = self.routes.get(station)
            if not route:
                raise YandexMusicError("Прямой внешний source не выбран")
            if action == "shuffle":
                if route.radio:
                    raise OutputRequestError("Перемешивание недоступно для Моей волны")
                if "enabled" in body and body["enabled"] is not None:
                    if not isinstance(body["enabled"], bool):
                        raise OutputRequestError("Параметр enabled должен быть true или false")
                    enabled = body["enabled"]
                else:
                    enabled = not route.shuffle
                route.shuffle = enabled
                if route.tracks:
                    if not route.original_tracks or len(route.order) != len(route.tracks):
                        route.original_tracks = list(route.tracks)
                        route.order = list(range(len(route.tracks)))
                    orig_idx = route.order[route.index] if 0 <= route.index < len(route.order) else None
                    order, new_idx = self._build_order(len(route.original_tracks), orig_idx, enabled)
                    route.order = order
                    route.tracks = [route.original_tracks[i] for i in order]
                    route.index = new_idx
                route.queue_rev += 1
                await self.save_preferences()
                return
            if action == "select":
                if route.radio:
                    raise OutputRequestError("Для Моей волны выбор трека выполняется через управление волной")
                try:
                    target = int(body.get("index", -1))
                except (TypeError, ValueError) as err:
                    raise OutputRequestError("Трек отсутствует в очереди") from err
                if not 0 <= target < len(route.tracks):
                    raise OutputRequestError("Трек отсутствует в очереди")
                await self.play(route, route.tracks, target)
                return
            if route.radio and action in ("next", "previous"):
                await self.service.radio.control_locked(station, action)
                return
            if (not route.active and route.current
                    and (action == "play" or (action == "toggle" and not self.is_heos(route.entity_id)))):
                await self.play(route, route.tracks, route.index)
                return
            if action in ("next", "previous"):
                if not route.tracks:
                    return
                target = (
                    (0 if action == "next" else len(route.tracks) - 1)
                    if route.index < 0
                    else (route.index + (1 if action == "next" else -1)) % len(route.tracks)
                )
                await self.play(route, route.tracks, target)
                return
            if self.is_heos(route.entity_id) and action in ("play", "pause", "toggle"):
                state = None
                restore_route = False
                if action == "toggle":
                    try:
                        status = await self.heos_state(route)
                    except OutputRequestError:
                        raise
                    except Exception as err:
                        raise OutputRequestError("Внешний HEOS-плеер недоступен; переключение отменено") from err
                    if not status:
                        raise OutputRequestError("Внешний HEOS-плеер недоступен; переключение отменено")
                    state = status.attributes.get("heos_transport_state")
                    if state == "PLAYING":
                        action = "pause"
                    elif state == "PAUSED_PLAYBACK":
                        action = "play"
                        restore_route = not route.active and self.matches(route, status)
                    elif state == "STOPPED":
                        if not route.active and route.current:
                            if route.radio and station in self.service.radio.sessions:
                                s = self.service.radio.sessions[station]
                                await self.service.radio.control_locked(station, "select", index=s.index)
                                return
                            await self.play(route, route.tracks, route.index, radio=False)
                            return
                        action = "play"
                    else:
                        raise OutputRequestError(f"Состояние HEOS {state or 'неизвестно'}; переключение отменено")
                was_inactive = not route.active
                await self._heos_transport(route.entity_id, "pause" if action == "pause" else "play")
                if action == "play" and was_inactive and route.current and restore_route:
                    if route.radio and station not in self.service.radio.sessions:
                        route.radio = False
                    route.active = True
                    route.error = None
                return
            actions = {"play":"media_play", "pause":"media_pause", "toggle":"media_play_pause",
                       "stop":"media_stop", "seek":"media_seek", "volume_set":"volume_set", "mute":"volume_mute"}
            if action not in actions:
                raise YandexMusicError("Неизвестная команда внешнего плеера")
            data = {}
            if action == "seek":
                data["seek_position"] = max(0, float(body.get("position", 0)))
            elif action == "volume_set":
                data["volume_level"] = max(0, min(1, float(body.get("level", .5))))
            elif action == "mute":
                data["is_volume_muted"] = bool(body.get("muted", True))
            await self.call(actions[action], route.entity_id, **data)

    async def stop(self, station):
        """Stop playback and return this Station to its own speaker, silently."""
        async with self.lock(station):
            route = self.routes.get(station)
            if route is None:
                await self.service.radio.control_locked(station, "detach")
                await self.call("media_stop", station)
                from custom_components.yandex_station.core.yandex_station import SOURCE_STATION
                await self.call("select_source", station, source=SOURCE_STATION)
                return
            entity = self.station_entity(station)
            route.active = False  # A late EOF must not restart the queue.
            await self.service.radio.control_locked(station, "detach")
            await self.call("media_stop", route.entity_id)
            state = self.hass.states.get(station)
            if state and state.state in ("playing", "buffering"):
                await self.call("media_stop", station)
            from custom_components.yandex_station.core.yandex_station import SOURCE_STATION
            await self.call("select_source", station, source=SOURCE_STATION)
            if entity.sync_enabled:
                raise OutputRequestError("Не удалось вернуть источник на Станцию")
            self.routes.pop(station, None)
            await self.save_preferences()

    def project(self, station, row):
        route = self.routes.get(station)
        if not route:
            return row
        state = self.hass.states.get(route.entity_id)
        owned = self.matches(route, state)
        if owned and self.is_heos(route.entity_id):
            state = route.transport_state
        attrs = state.attributes if state else {}
        pending = route.active and not route.observed and time.monotonic() - route.started_at <= 30
        track = route.current if owned or pending or route.error else None
        error = route.error
        if route.active and not route.observed and time.monotonic() - route.started_at > 30:
            error = error or "Получатель не подтвердил поток. Проверьте поддержку воспроизведения и состояние устройства"
        return {**row, "state": "buffering" if pending and not owned else state.state if state else "unavailable", "direct_output": True,
                "transport_polling": self.is_heos(route.entity_id),
                "transport_entity": self.heos_leader(route.entity_id) if self.is_heos(route.entity_id) else route.entity_id,
                "output_entity": route.entity_id, "input_source": route.source,
                "source_list": list(dict.fromkeys([*(getattr(self.receiver_entity(station), "source_list", None) or []), route.source])),
                "title": (track or {}).get("title") or attrs.get("media_title"),
                "artist": (track or {}).get("artists") or attrs.get("media_artist"),
                "image": (track or {}).get("cover") or attrs.get("entity_picture"),
                "media_id": str(track["id"]) if track and owned else "",
                "position": 0 if pending and not owned else position(state) if state else None,
                "position_updated_at": datetime.now(timezone.utc).isoformat(),
                "duration": (track or {}).get("duration") if pending and not owned else attrs.get("media_duration") or (track or {}).get("duration"),
                "volume": attrs.get("volume_level"), "muted": attrs.get("is_volume_muted"),
                "shuffle": route.shuffle, "queue_rev": route.queue_rev, "queue_index": route.index,
                "output_error": error}

    async def handle_event(self, event):
        entity_id = event.data.get("entity_id")
        verified = bool(event.data.get("verified_transport"))
        for station, route in list(self.routes.items()):
            if entity_id != route.entity_id or not route.active:
                continue
            if self.is_heos(route.entity_id) and not verified:
                continue
            async with self.lock(station):
                current = self.routes.get(station)
                if current is not route or not route.active:
                    continue
                await self._handle_event_locked(
                    route,
                    event.data.get("old_state"),
                    event.data.get("new_state"),
                    verified_transport=verified,
                )
            return

    async def _handle_event_locked(self, route, old, new, verified_transport=False):
        station = route.station
        # Receiver events only. The Station may finish minutes earlier or
        # later; its progress/paused state has no authority here.
        if not new or new.state in ("unknown", "unavailable", "buffering"):
            return
        if self.matches(route, new) and new.state in ("playing", "paused"):
            if new.state == "playing":
                route.observed = True
                route.last_playing_pos = position(new)
                route.last_playing_at = time.monotonic()
            if route.radio:
                await self.radio_event(route, old, new)
            return
        if not route.observed:
            return  # Startup idle/old-track events are not EOF.
        if old and not self.matches(route, old):
            return  # Late event from a previous track.
        if new.state in ("idle", "off") or new.attributes.get("media_content_id"):
            duration = float((route.current or {}).get("duration") or (old.attributes.get("media_duration") if old else 0) or 0)
            tolerance = 5 if verified_transport else 3
            elapsed = max(0.0, time.monotonic() - route.last_playing_at) if route.last_playing_at > 0 else 999.0
            pos_old = position(old) if old and self.matches(route, old) else 0.0
            pos_est = route.last_playing_pos + (elapsed if elapsed <= 15 else 0.0)
            old_ok = (
                (old is not None and self.matches(route, old) and old.state in ("playing", "buffering"))
                or (old is None and route.last_playing_at > 0 and elapsed <= 10)
            )
            ended = new.state == "idle" and old_ok and duration > 0 and max(pos_old, pos_est) >= duration - tolerance
            if not ended:
                route.active = False
                route.transport_state = None
                if new.state == "idle" and old_ok and duration > 0:
                    label = "HEOS" if self.is_heos(route.entity_id) else "Внешний плеер"
                    route.error = f"{label} остановил поток до конца трека. Повторите запуск и проверьте доступность аудио"
                if route.radio:
                    await self.service.radio.control_locked(station, "detach")
                return
            if route.radio:
                await self.radio_event(route, old, new, ended=True, played_seconds=min(max(pos_old, pos_est), duration))
            else:
                if not route.tracks:
                    route.active = False
                else:
                    next_index = route.index + 1
                    try:
                        if next_index >= len(route.tracks):
                            if route.shuffle and len(route.original_tracks) > 1:
                                last_orig = route.order[route.index] if 0 <= route.index < len(route.order) else None
                                order, _ = self._build_order(len(route.original_tracks), None, True)
                                if last_orig is not None and order[0] == last_orig:
                                    order[0], order[1] = order[1], order[0]
                                play_tracks = [route.original_tracks[i] for i in order]
                                await self.play(
                                    route, play_tracks, 0,
                                    original_tracks=route.original_tracks, order=order, bump_rev=True,
                                )
                            else:
                                await self.play(route, route.tracks, 0)
                        else:
                            await self.play(route, route.tracks, next_index)
                    except Exception:
                        route.active = False
                        route.error = "Не удалось продолжить очередь внешнего плеера"

    async def radio_event(self, route, old, new, ended=False, played_seconds=None):
        if old is None and route.last_playing_at > 0 and route.current:
            elapsed = max(0.0, time.monotonic() - route.last_playing_at)
            est_pos = route.last_playing_pos + (elapsed if elapsed <= 15 else 0.0)
            old = SimpleNamespace(
                state="playing",
                attributes={
                    "media_content_id": route.url,
                    "media_position": est_pos,
                    "media_duration": route.current.get("duration"),
                },
            )

        def convert(state):
            if state is None:
                return None
            attrs = dict(state.attributes)
            attrs["media_content_id"] = str(route.current["id"]) if self.matches(route, state) else ""
            attrs.setdefault("media_duration", (route.current or {}).get("duration"))
            return SimpleNamespace(state=state.state, attributes=attrs)
        await self.service.radio.handle_event_locked(SimpleNamespace(data={
            "entity_id": route.station, "old_state": convert(old), "new_state": convert(new),
            "direct_output": True, "ended": ended, "played_seconds": played_seconds}))

    def close(self):
        self._closed = True
        self.routes.clear()
