import math
import os

from _Framework.ControlSurface import ControlSurface

from .bridge import Bridge, _sign, reply
from .control import Controls
from .live import LiveHost

PORT = 47822
PROTOCOL = "wavi-ableton-note-seek/1"
TOKEN_PATH = os.path.expanduser("~/.wavi/ableton-token")


def create_instance(c_instance):
    return WaviNoteSeek(c_instance)


def _finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


class WaviNoteSeek(ControlSurface):
    def __init__(self, c_instance):
        super().__init__(c_instance)
        self.controls = Controls()
        self.bridge = None
        try:
            self.bridge = Bridge(PORT, PROTOCOL, TOKEN_PATH, self._dispatch)
        except OSError as error:
            self.log_message("WaviNoteSeek could not listen: {}".format(error))

    def disconnect(self):
        if self.bridge:
            self.bridge.disconnect()
        super().disconnect()

    def update_display(self):
        super().update_display()
        if self.bridge:
            self.bridge.update_display()

    def _reply(self, line, challenge):
        return reply(line, challenge, PROTOCOL, TOKEN_PATH, self._dispatch)

    def _dispatch(self, request):
        command = request.get("command")
        if command == "ping":
            return {}
        song = self.song()
        if command == "control":
            return self.controls.handle(LiveHost(song), request)
        if command == "matches_set":
            set_path = request.get("set_path")
            return {"matches": bool(isinstance(set_path, str) and os.path.isabs(set_path)
                                    and song.file_path and os.path.realpath(set_path) == os.path.realpath(song.file_path))}
        if command == "get_state":
            return {
                "tempo": song.tempo,
                "signature_numerator": song.signature_numerator,
                "signature_denominator": song.signature_denominator,
                "is_playing": song.is_playing,
                "current_song_time": song.current_song_time,
            }
        if command != "seek_play":
            raise ValueError("Unsupported command")
        beats = request.get("beats")
        tempo = request.get("tempo")
        set_path = request.get("set_path")
        if (not _finite_number(beats) or not 0 <= beats < song.song_length
                or not _finite_number(tempo) or song.tempo != tempo
                or not isinstance(set_path, str) or not os.path.isabs(set_path)
                or not song.file_path or os.path.realpath(set_path) != os.path.realpath(song.file_path)
                or song.record_mode or song.session_record):
            raise ValueError("The current set cannot be played at that position")
        if song.is_playing:
            song.stop_playing()
        song.start_time = beats
        song.current_song_time = beats
        if getattr(song, "back_to_arranger", False):
            song.back_to_arranger = False
        song.start_playing()
        return {
            "is_playing": song.is_playing,
            "current_song_time": song.current_song_time,
        }
