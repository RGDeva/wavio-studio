import contextlib
import io
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


class RoomSeekTest(unittest.TestCase):
    def setUp(self):
        self.title = 'WAVI-0123456789abcdef01234567'
        self.tick = 96
        self.playing = False
        self.tempo = 120
        self.replies = []
        self.clock = 10
        modules = dict(
            general=SimpleNamespace(getProjectTitle=lambda: self.title,
                                    getChangedFlag=lambda: 0, getRecPPQ=lambda: 96),
            mixer=SimpleNamespace(getCurrentTempo=lambda: self.tempo),
            midi=SimpleNamespace(SONGLENGTH_ABSTICKS=2),
            transport=SimpleNamespace(getLoopMode=lambda: 1, isRecording=lambda: False,
                                      getSongLength=lambda _: 1000,
                                      getSongPos=lambda _: self.tick, setSongPos=self.set_pos,
                                      isPlaying=lambda: self.playing, start=self.start),
            device=SimpleNamespace(isAssigned=lambda: True, midiOutSysex=self.replies.append),
        )
        with patch.dict(sys.modules, modules):
            self.script = runpy.run_path(str(Path(__file__).with_name('device_WaviPhase7.py')))

    def set_pos(self, tick, mode):
        self.assertEqual(mode, 2)
        self.tick = tick

    def start(self):
        self.playing = True

    def command(self, operation, tick=480):
        prefix = operation + ':0123456789abcdef:'
        payload = prefix + 'WAVI-0123456789abcdef01234567:120:96:' + str(tick)
        event = SimpleNamespace(sysex=b'\xf0\x7dWA' + payload.encode() + b'\xf7', handled=False)
        self.script['OnSysEx'](event)
        self.assertTrue(event.handled)
        with patch('time.monotonic', lambda: self.clock), contextlib.redirect_stdout(io.StringIO()):
            self.script['OnIdle']()
        reply_prefix = b'\xf0\x7dWB' + prefix.encode()
        self.assertTrue(self.replies[-1].startswith(reply_prefix))
        return self.replies[-1][len(reply_prefix):-1].decode()

    def test_inspection_is_read_only_and_pinned(self):
        self.assertEqual(self.command('inspect', 0), '0:96:120.000')
        self.assertFalse(self.playing)
        self.title = 'Another project'
        self.assertEqual(self.command('inspect', 0), 'rejected')

    def test_seek_and_independent_readback(self):
        self.assertEqual(self.command('arm'), 'ready')
        self.assertEqual(self.tick, 96)
        self.assertEqual(self.command('go'), 'set:480')
        self.assertTrue(self.playing)
        self.tick += 20
        self.assertEqual(self.command('state'), '1:500')

    def test_mismatched_active_project_and_tempo(self):
        self.assertEqual(self.command('arm'), 'ready')
        self.title = 'Different Project'
        self.assertEqual(self.command('go'), 'rejected')
        self.title = 'WAVI-0123456789abcdef01234567'
        self.tempo = 90
        self.assertEqual(self.command('arm'), 'rejected')
        self.assertEqual(self.tick, 96)

    def test_expiry_project_reload_and_duplicate_do_not_move_playhead(self):
        self.assertEqual(self.command('arm'), 'ready')
        self.clock += 1
        self.assertEqual(self.command('go'), 'rejected')
        self.assertEqual(self.command('arm'), 'ready')
        self.script['OnProjectLoad'](0)
        self.assertEqual(self.command('go'), 'rejected')
        self.assertEqual(self.tick, 96)
        self.assertEqual(self.command('arm'), 'ready')
        self.assertEqual(self.command('go'), 'set:480')
        self.playing = False
        self.assertEqual(self.command('go'), 'rejected')

    def test_target_outside_song_is_rejected(self):
        self.assertEqual(self.command('arm', 1000), 'rejected')
        self.assertEqual(self.tick, 96)


if __name__ == '__main__':
    unittest.main()
