"""Run only on the host's main thread. One outstanding approval per host."""
from dataclasses import dataclass, replace
import math
import os
import secrets
import time

FIELDS = ("volume", "pan", "mute", "solo", "arm")


def require(ok):
    if not ok:
        raise ValueError("Unsafe or unsupported command")


def number(value):
    return type(value) in (float, int) and math.isfinite(value)


@dataclass(frozen=True)
class Change:
    project: object
    path: str
    field: str
    before: object
    after: object
    index: int = -1
    identity: object = None
    name: str = ""
    position: float = 0
    undo: bool = False
    decibels: bool = False

    def display(self, value):
        if not self.decibels:
            return value
        require(number(value) and value > 0)
        return 20 * math.log10(value)

    def describe(self):
        result = dict(field=self.field, before=self.display(self.before), after=self.display(self.after),
                      track=self.index, name=self.name, position=self.position, undo=self.undo)
        if self.decibels:
            result["unit"] = "dB"
        return result


class Controls:
    def __init__(self):
        self.pending = self.inverse = None

    def handle(self, host, request):
        try:
            executing = request.get("phase") == "execute"
            if executing:
                pending, self.pending = self.pending, None
            path = request["set_path"]
            require(isinstance(path, str) and os.path.isabs(path) and host.path and os.path.isabs(host.path)
                    and os.path.realpath(path) == os.path.realpath(host.path))
            if executing:
                require(pending and request["id"] == pending[0] and time.monotonic() < pending[1])
                change = self.plan(host, pending[2])
                require(change == pending[3])
                self.inverse = None
                return self.execute(host, change, pending[0])
            action = request["action"]
            op = action["op"]
            if op == "state":
                return dict(status="read", value=host.state())
            if op == "listTracks":
                start = action.get("offset", 0)
                require(type(start) is int and 0 <= start <= host.count())
                end = min(start + 4, host.count())
                return dict(status="read", value=dict(
                    tracks=[dict(track=i, name=host.track(i)[1][:48]) for i in range(start, end)],
                    next=end if end < host.count() else None))
            if op == "get":
                index, field = action["track"], action["field"]
                require(type(index) is int and 0 <= index < host.count() and field in FIELDS)
                return dict(status="read", value=host.read(index, field))
            require(request["phase"] == "preview")
            change = self.plan(host, action)
            key = secrets.token_hex(24)
            self.pending = key, time.monotonic() + 30, action, change
            preview = dict(status="preview", id=key, change=change.describe())
            if change.undo:
                preview["undoOf"] = action["editId"]
            return preview
        except Exception:
            return dict(status="rejected")

    def plan(self, host, action):
        state = host.state()
        require(not state["recording"])
        op = action["op"]
        if op == "undo":
            require(self.inverse and action.get("editId") == self.inverse[0])
            previous = self.inverse[1]
            require(previous.project == host.project and previous.path == host.path)
            if previous.field == "marker":
                require(not state["playing"] and state["position"] == previous.position
                        and host.marker(previous.position) == previous.identity)
            else:
                if previous.decibels:
                    require(host.trim_track(previous.name) == (previous.index, previous.identity))
                require(host.track(previous.index) == (previous.identity, previous.name)
                        and host.read(previous.index, previous.field) == previous.before)
            return previous
        if op == "adjustVolumeDb":
            name, delta = action["trackName"], action["deltaDb"]
            require(isinstance(name, str) and name.strip() and name.isprintable() and len(name) <= 128
                    and number(delta) and delta == -1)
            index, identity = host.trim_track(name)
            before = host.read(index, "volume")
            require(number(before) and before > 0)
            after = before * 10 ** (delta / 20)
            require(0 < after < before and math.isclose(20 * math.log10(after / before), delta, abs_tol=1e-6))
            return Change(host.project, host.path, "volume", before, after, index, identity, name, decibels=True)
        if op == "set":
            index, field, value = action["track"], action["field"], action["value"]
            require(type(index) is int and 0 <= index < host.count() and field in FIELDS)
            if field in ("volume", "pan"):
                require(number(value) and (-1 if field == "pan" else 0) <= value <= 1)
            else:
                require(type(value) is bool)
            identity, name = host.track(index)
            before = host.read(index, field)
            require(before != value and len(name) <= 128)
            return Change(host.project, host.path, field, before, value, index, identity, name)
        if op in ("play", "stop"):
            require(state["playing"] != (op == "play"))
            return Change(host.project, host.path, op, state["playing"], op == "play")
        require(not state["playing"])
        pos = state["position"]
        if op == "seek":
            target = action["position"]
            require(number(target) and 0 <= target < host.length() and pos != target)
            return Change(host.project, host.path, op, pos, target)
        require(op == "addMarker" and host.marker(pos) is None)
        return Change(host.project, host.path, "marker", False, True, position=pos)

    def execute(self, host, change, edit_id):
        field, target = change.field, change.after
        try:
            if field in FIELDS:
                host.write(change.index, field, target)
                actual = host.read(change.index, field)
            elif field == "marker":
                host.toggle_marker(change.position, change.identity)
                identity = host.marker(change.position)
                actual = identity is not None
                change = replace(change, identity=identity)
            else:
                host.transport(field, target)
                actual = host.state()["position" if field == "seek" else "playing"]
            observed = change.display(actual)
            confirmed = (number(observed) and math.isclose(observed, change.display(target), rel_tol=0, abs_tol=1e-6) if number(target)
                         else actual is target)
            if confirmed and not change.undo and (field in FIELDS or field == "marker"):
                self.inverse = edit_id, replace(change, before=actual, after=change.before, undo=True)
                return dict(status="confirmed", actual=observed, canUndo=True, editId=edit_id)
            return dict(status="confirmed" if confirmed else "unconfirmed", actual=observed,
                        canUndo=False)
        except Exception:
            return dict(status="unconfirmed")
