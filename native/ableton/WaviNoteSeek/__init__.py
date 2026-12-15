import json
import math
import os
import socket
import time

from _Framework.ControlSurface import ControlSurface

HOST = "127.0.0.1"
PORT = 47822
PROTOCOL = "wavi-ableton-note-seek/1"
MAX_REQUEST = 4096
MAX_CLIENTS = 8


def create_instance(c_instance):
    return WaviNoteSeek(c_instance)


def _finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


class WaviNoteSeek(ControlSurface):
    def __init__(self, c_instance):
        super().__init__(c_instance)
        self._clients = {}
        self._listener = None
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind((HOST, PORT))
            listener.listen(MAX_CLIENTS)
            listener.setblocking(False)
        except OSError as error:
            listener.close()
            self.log_message("WaviNoteSeek could not listen: {}".format(error))
        else:
            self._listener = listener

    def disconnect(self):
        if self._listener is not None:
            self._listener.close()
            self._listener = None
        for client in self._clients:
            client.close()
        self._clients.clear()
        super().disconnect()

    def update_display(self):
        super().update_display()
        if self._listener is None:
            return
        now = time.monotonic()
        for _ in range(MAX_CLIENTS - len(self._clients)):
            try:
                client, _address = self._listener.accept()
            except OSError:
                break
            client.setblocking(False)
            self._clients[client] = (now + 0.8, b"")

        for client, (deadline, buffer) in list(self._clients.items()):
            if now < deadline:
                try:
                    chunk = client.recv(MAX_REQUEST + 1 - len(buffer))
                    buffer += chunk
                    if chunk and len(buffer) <= MAX_REQUEST:
                        line, newline, trailing = buffer.partition(b"\n")
                        if not newline:
                            self._clients[client] = (deadline, buffer)
                            continue
                        if not trailing:
                            reply = self._reply(line)
                            client.sendall(json.dumps(reply, allow_nan=False).encode("utf-8") + b"\n")
                except BlockingIOError:
                    continue
                except (OSError, ValueError):
                    pass
            client.close()
            del self._clients[client]

    def _reply(self, line):
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or request.get("protocol") != PROTOCOL:
                return {"protocol": PROTOCOL, "ok": False}
            result = self._dispatch(request)
            return {"protocol": PROTOCOL, "ok": True, **result}
        except Exception:
            return {"protocol": PROTOCOL, "ok": False}

    def _dispatch(self, request):
        command = request.get("command")
        if command == "ping":
            return {}
        song = self.song()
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
        song.start_playing()
        return {
            "is_playing": song.is_playing,
            "current_song_time": song.current_song_time,
        }
