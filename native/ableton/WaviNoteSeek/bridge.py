import hmac
import json
import os
import re
import secrets
import socket
import stat
import time

HOST = "127.0.0.1"
MAX_REQUEST = 4096
MAX_CLIENTS = 8
HEX_32 = re.compile(rb"[a-f0-9]{64}")


def _read_token(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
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


class Bridge:
    def __init__(self, port, protocol, token_path, dispatch):
        self.protocol = protocol
        self.token_path = token_path
        self.dispatch = dispatch
        self._clients = {}
        self._listener = None
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind((HOST, port))
            listener.listen(MAX_CLIENTS)
            listener.setblocking(False)
        except OSError:
            listener.close()
            raise
        else:
            self._listener = listener

    def disconnect(self):
        if self._listener is not None:
            self._listener.close()
            self._listener = None
        for client in self._clients:
            client.close()
        self._clients.clear()

    def update_display(self):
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
        return reply(line, challenge, self.protocol, self.token_path, self.dispatch)


def reply(line, challenge, protocol, token_path, dispatch):
    try:
        frame = json.loads(line)
        token = _read_token(token_path)
        payload, mac = frame["payload"], frame["mac"]
        if not hmac.compare_digest(_sign(token, "request", challenge, payload), mac):
            return {"ok": False}
        request = json.loads(payload)
        if request.get("protocol") != protocol:
            return {"ok": False}
        result = dispatch(request)
        if request.get("command") == "control":
            result["nonce"] = request.get("nonce")
        response = json.dumps({"protocol": protocol, "ok": True, **result}, allow_nan=False)
        return {"payload": response, "mac": _sign(token, "response", challenge, response)}
    except Exception:
        return {"ok": False}
