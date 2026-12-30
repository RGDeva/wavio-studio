"""Load as a Python ReaScript from this checkout (not a standalone copy)."""
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ableton" / "WaviNoteSeek"))
try:
    from bridge import Bridge
    from control import Controls, require
finally:
    sys.path.pop(0)

FIELDS = dict(volume="D_VOL", pan="D_PAN", mute="B_MUTE", solo="I_SOLO", arm="I_RECARM")


class ReaperHost:
    def __init__(self, api):
        self.api = api
        self.project, _, self.path, _ = api.RPR_EnumProjects(-1, "", 4096)
        require(len(self.path.encode()) < 4095)

    def state(self):
        flags = self.api.RPR_GetPlayStateEx(self.project)
        playing = bool(flags & 1)
        position = (self.api.RPR_GetPlayPositionEx(self.project) if playing
                    else self.api.RPR_GetCursorPositionEx(self.project))
        return dict(playing=playing, recording=bool(flags & 4), position=position, unit="seconds")

    def length(self):
        return self.api.RPR_GetProjectLength(self.project)

    def count(self):
        return self.api.RPR_CountTracks(self.project)

    def track(self, index):
        require(0 <= index < self.count())
        track = self.api.RPR_GetTrack(self.project, index)
        ok, _, name, _ = self.api.RPR_GetTrackName(track, "", 1024)
        require(ok)
        return track, name

    def read(self, index, field):
        value = self.api.RPR_GetMediaTrackInfo_Value(self.track(index)[0], FIELDS[field])
        if field in ("volume", "pan"):
            return value
        require(value in (0, 1))  # Do not flatten other solo or arm modes.
        return bool(value)

    def trim_track(self, name):
        matches = [i for i in range(self.count()) if self.track(i)[1] == name]
        require(len(matches) == 1)
        index = matches[0]
        track, _ = self.track(index)
        require(self.api.RPR_GetGlobalAutomationOverride() in (-1, 0)
                and self.api.RPR_GetMediaTrackInfo_Value(track, "I_AUTOMODE") == 0)
        return index, track

    def write(self, index, field, value):
        require(self.api.RPR_SetMediaTrackInfo_Value(self.track(index)[0], FIELDS[field], float(value)))
        self.api.RPR_UpdateArrange()

    def marker(self, position):
        found = None
        for i in range(10000):
            row = self.api.RPR_EnumProjectMarkers3(self.project, i, False, 0, 0, "", 0, 0)
            if not row[0]:
                return found
            if not row[3] and abs(row[4] - position) < 1e-6:
                require(found is None)
                found = row[7], row[6], row[8]
        raise ValueError("Too many markers")

    def toggle_marker(self, position, identity):
        if identity is None:
            require(self.api.RPR_AddProjectMarker2(self.project, False, position, 0, "Wavi", -1, 0) >= 0)
        else:
            require(self.api.RPR_DeleteProjectMarker(self.project, identity[0], False))

    def transport(self, field, target):
        if field == "seek":
            self.api.RPR_SetEditCurPos2(self.project, target, False, False)
        elif field == "play":
            self.api.RPR_OnPlayButtonEx(self.project)
        else:
            self.api.RPR_OnStopButtonEx(self.project)


if __name__ == "__main__":
    import reaper_python as rpr

    controls = Controls()

    def dispatch(request):
        require(request["command"] == "control")
        return controls.handle(ReaperHost(rpr), request)

    server = Bridge(47823, "wavi-reaper-control/1", os.path.expanduser("~/.wavi/reaper-token"), dispatch)

    def poll():
        server.update_display()
        rpr.RPR_defer("poll()")

    poll()
