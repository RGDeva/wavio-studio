import hmac
import json
import math
import os
import re
import secrets
import socket
import stat
import time

from _Framework.ControlSurface import ControlSurface

HOST = "127.0.0.1"
PORT = 47822
PROTOCOL = "wavi-ableton-note-seek/1"
MAX_REQUEST = 4096
MAX_CLIENTS = 8
TOKEN_PATH = os.path.expanduser("~/.wavi/ableton-token")
HEX_32 = re.compile(rb"[a-f0-9]{64}")


def create_instance(c_instance):
    return WaviNoteSeek(c_instance)


def _finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _read_token():
    fd = os.open(TOKEN_PATH, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != 64):
            raise ValueError("Invalid token file")
        token = os.read(fd, 64)
        if HEX_32.fullmatch(token) is None:
            raise ValueError("Invalid token")
        return token
    finally:
        os.close(fd)


def _sign(token, direction, challenge, payload):
    return hmac.new(token, (direction + challenge + payload).encode("utf-8"), "sha256").hexdigest()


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
            challenge = secrets.token_hex(32)
            try:
                client.sendall(json.dumps({"challenge": challenge}).encode("utf-8") + b"\n")
            except OSError:
                client.close()
                continue
            self._clients[client] = (now + 0.8, b"", challenge)

        for client, (deadline, buffer, challenge) in list(self._clients.items()):
            if now < deadline:
                try:
                    chunk = client.recv(MAX_REQUEST + 1 - len(buffer))
                    buffer += chunk
                    if chunk and len(buffer) <= MAX_REQUEST:
                        line, newline, trailing = buffer.partition(b"\n")
                        if not newline:
                            self._clients[client] = (deadline, buffer, challenge)
                            continue
                        if not trailing:
                            reply = self._reply(line, challenge)
                            client.sendall(json.dumps(reply, allow_nan=False).encode("utf-8") + b"\n")
                except BlockingIOError:
                    continue
                except (OSError, ValueError):
                    pass
            client.close()
            del self._clients[client]

    def _reply(self, line, challenge):
        try:
            frame = json.loads(line)
            token = _read_token()
            payload, mac = frame["payload"], frame["mac"]
            if not hmac.compare_digest(_sign(token, "request", challenge, payload), mac):
                return {"ok": False}
            request = json.loads(payload)
            if request.get("protocol") != PROTOCOL:
                return {"ok": False}
            response = json.dumps({"protocol": PROTOCOL, "ok": True, **self._dispatch(request)}, allow_nan=False)
            return {"payload": response, "mac": _sign(token, "response", challenge, response)}
        except Exception:
            return {"ok": False}

    def _dispatch(self, request):
        command = request.get("command")
        if command == "ping":
            return {}
        song = self.song()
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
