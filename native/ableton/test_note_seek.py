import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

framework = types.ModuleType("_Framework.ControlSurface")
framework.ControlSurface = type("ControlSurface", (), {})
sys.modules[framework.__name__] = framework

import WaviNoteSeek as script


class Song:
    file_path = "/projects/Glass Harbor.als"
    tempo = 120
    song_length = 56
    current_song_time = start_time = 0
    is_playing = record_mode = session_record = False
    back_to_arranger = True

    def start_playing(self):
        if self.back_to_arranger:
            raise AssertionError("Session clips override the Arrangement")
        self.is_playing = True


class NoteSeekTest(unittest.TestCase):
    token = b"a" * 64
    challenge = "b" * 64

    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(directory) / "ableton-token"
        path.write_bytes(self.token)
        os.chmod(path, 0o600)
        self.enterContext(patch.object(script, "TOKEN_PATH", path))
        self.song = Song()
        self.surface = script.WaviNoteSeek.__new__(script.WaviNoteSeek)
        self.surface.song = lambda: self.song
        self.payload = json.dumps({
            "protocol": script.PROTOCOL, "command": "seek_play", "set_path": self.song.file_path,
            "tempo": 120, "beats": 24,
        })

    def reply(self, token, challenge=None):
        challenge = challenge or self.challenge
        mac = script._sign(token, "request", challenge, self.payload)
        return self.surface._reply(json.dumps({"payload": self.payload, "mac": mac}), self.challenge)

    def test_rejects_missing_token_proof_wrong_secret_and_replayed_challenge(self):
        self.assertEqual(self.surface._reply(self.payload, self.challenge), {"ok": False})
        self.assertEqual(self.reply(b"c" * 64), {"ok": False})
        self.assertEqual(self.reply(self.token, "d" * 64), {"ok": False})
        self.assertFalse(self.song.is_playing)
        self.assertEqual(self.song.current_song_time, 0)

    def test_authenticated_seek_reports_playback(self):
        self.assertTrue(self.song.back_to_arranger)
        reply = self.reply(self.token)
        self.assertEqual(reply["mac"], script._sign(self.token, "response", self.challenge, reply["payload"]))
        self.assertEqual(json.loads(reply["payload"]), {
            "protocol": script.PROTOCOL, "ok": True, "is_playing": True, "current_song_time": 24,
        })
        self.assertFalse(self.song.back_to_arranger)

    def test_matches_only_the_active_set(self):
        for path, expected in [(self.song.file_path, True), ("/projects/Other.als", False), ("Glass Harbor.als", False)]:
            with self.subTest(path=path):
                self.payload = json.dumps({"protocol": script.PROTOCOL, "command": "matches_set", "set_path": path})
                reply = self.reply(self.token)
                self.assertIs(json.loads(reply["payload"])["matches"], expected)


if __name__ == "__main__":
    unittest.main()
