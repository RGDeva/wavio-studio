"""Fixture hosts, not evidence of native DAW behaviour."""
from pathlib import Path
import sys
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import Mock, patch

from test_note_seek import Song, script

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "reaper"))
from WaviControl import ReaperHost


def live():
    song = Song()
    volume = Obj(value=.75, is_enabled=True, automation_state=0)
    pan = Obj(value=0, is_enabled=True, automation_state=0)
    song.tracks = [Obj(name="A", mute=False, solo=False, arm=False, can_be_armed=True,
                       mixer_device=Obj(volume=volume, panning=pan))]
    song.continue_playing = lambda: setattr(song, "is_playing", True)
    song.stop_playing = lambda: setattr(song, "is_playing", False)
    song.cue_points = []

    def toggle():
        song.cue_points = [] if song.cue_points else [Obj(name="1", time=0)]

    song.set_or_delete_cue = toggle
    return script.LiveHost(song)


def reaper():
    api = Mock()
    api.RPR_EnumProjects.return_value = ("project", -1, "/tmp/test.rpp", 4096)
    api.RPR_GetPlayStateEx.return_value = 0
    api.RPR_GetCursorPositionEx.return_value = 0
    api.RPR_CountTracks.return_value = 1
    api.RPR_GetTrack.return_value = "track"
    api.RPR_GetTrackName.return_value = (True, "track", "A", 1024)
    api.RPR_GetGlobalAutomationOverride.return_value = -1
    mixer = dict(D_VOL=.75, B_MUTE=0, D_PAN=0, I_SOLO=0, I_RECARM=0, I_AUTOMODE=0)

    def write(track, field, value):
        mixer[field] = value
        return True

    def add(*args):
        api.RPR_EnumProjectMarkers3.side_effect = lambda proj, i, *_: (
            (1, proj, i, False, 0, 0, "Wavi", 3, 0) if not i else (0,))
        return 3

    def remove(*args):
        api.RPR_EnumProjectMarkers3.side_effect = None
        return True

    api.RPR_GetMediaTrackInfo_Value.side_effect = lambda track, field: mixer[field]
    api.RPR_SetMediaTrackInfo_Value.side_effect = write
    api.RPR_EnumProjectMarkers3.return_value = (0,)
    api.RPR_AddProjectMarker2.side_effect = add
    api.RPR_DeleteProjectMarker.side_effect = remove
    return ReaperHost(api)


class ControlsTest(unittest.TestCase):
    def setUp(self):
        self.controls = script.Controls()

    def preview(self, host, **action):
        return self.controls.handle(host, dict(phase="preview", set_path=host.path, action=action))

    def execute(self, host, plan):
        return self.controls.handle(host, dict(phase="execute", set_path=host.path, id=plan["id"]))

    def test_mixer_marker_and_compensating_undo(self):
        for host in (live(), reaper()):
            for field, before, after in (("volume", .75, .5), ("pan", 0, -.5), ("mute", False, True),
                                         ("solo", False, True), ("arm", False, True), ("marker", False, True)):
                with self.subTest(host=type(host), field=field):
                    plan = (self.preview(host, op="addMarker") if field == "marker" else
                            self.preview(host, op="set", track=0, field=field, value=after))
                    self.assertEqual(plan["change"]["before"], before)
                    self.assertEqual(self.execute(host, plan), dict(status="confirmed", actual=after,
                                                                    canUndo=True, editId=plan["id"]))
                    self.assertEqual(self.execute(host, plan)["status"], "rejected")
                    undo = self.preview(host, op="undo", editId=plan["id"])
                    self.assertEqual(self.execute(host, undo), dict(status="confirmed", actual=before, canUndo=False))

    def test_switching_back_does_not_revive_a_rejected_approval(self):
        for host in (live(), reaper()):
            plan = self.preview(host, op="set", track=0, field="mute", value=True)
            original = host.path
            host.path = "/other/" + Path(original).name
            attempt = dict(phase="execute", set_path=original, id=plan["id"])
            self.assertEqual(self.controls.handle(host, attempt)["status"], "rejected")
            host.path = original
            self.assertEqual(self.controls.handle(host, attempt)["status"], "rejected")
            self.assertFalse(host.read(0, "mute"))

    def test_manual_edit_before_undo_preview_is_preserved(self):
        for host in (live(), reaper()):
            plan = self.preview(host, op="set", track=0, field="volume", value=.5)
            edit = self.execute(host, plan)
            host.write(0, "volume", .4)
            self.assertEqual(self.preview(host, op="undo", editId=edit["editId"])["status"], "rejected")
            self.assertEqual(host.read(0, "volume"), .4)

    def test_db_requires_unique_positive_unautomated_reaper_trim(self):
        action = dict(op="adjustVolumeDb", trackName="A", deltaDb=-1)
        self.assertEqual(self.preview(live(), **action)["status"], "rejected")
        host = reaper()
        for invalid in (dict(trackName="Missing"), dict(deltaDb=1), dict(deltaDb=-2)):
            self.assertEqual(self.preview(host, **{**action, **invalid})["status"], "rejected")
        plan = self.preview(host, **action)
        host.api.RPR_CountTracks.return_value = 2
        self.assertEqual(self.execute(host, plan)["status"], "rejected")
        self.assertEqual(self.preview(host, **action)["status"], "rejected")
        host.api.RPR_CountTracks.return_value = 1
        host.api.RPR_GetGlobalAutomationOverride.return_value = 3
        self.assertEqual(self.preview(host, **action)["status"], "rejected")
        host.api.RPR_SetMediaTrackInfo_Value.assert_not_called()
        host.api.RPR_GetGlobalAutomationOverride.return_value = -1
        host.write(0, "volume", 0)
        self.assertEqual(self.preview(host, **action)["status"], "rejected")

    def test_db_compares_observed_decibels_not_absolute_linear_error(self):
        host = reaper()
        host.write(0, "volume", 1e-7)
        plan = self.preview(host, op="adjustVolumeDb", trackName="A", deltaDb=-1)
        host.api.RPR_SetMediaTrackInfo_Value.side_effect = lambda *_: True
        receipt = self.execute(host, plan)
        self.assertEqual(receipt["status"], "unconfirmed")
        self.assertAlmostEqual(receipt["actual"], -140)
        self.assertFalse(receipt["canUndo"])

    def test_play_stop_and_stopped_seek(self):
        host = live()
        for operation, expected in (("seek", 4), ("play", True), ("stop", False)):
            plan = self.preview(host, op=operation, position=4)
            result = self.execute(host, plan)
            self.assertEqual(result, dict(status="confirmed", actual=expected, canUndo=False))
            if operation == "play":
                self.assertEqual(self.preview(host, op="seek", position=5)["status"], "rejected")

    def test_changed_project_recording_expiry_and_manual_edit(self):
        for kind in ("project", "record", "expired", "edited"):
            host = live()
            plan = self.preview(host, op="set", track=0, field="mute", value=True)
            if kind == "project":
                host.path = "/tmp/different.als"
            if kind == "record":
                host.project.record_mode = True
            if kind == "edited":
                host.project.tracks[0].name = "new"
            with patch("time.monotonic", return_value=1e20 if kind == "expired" else 0):
                self.assertEqual(self.execute(host, plan)["status"], "rejected")
            self.assertFalse(host.read(0, "mute"))

    def test_no_blind_undo_or_sent_as_success(self):
        host = reaper()
        host.api.RPR_SetMediaTrackInfo_Value.side_effect = lambda *_: True
        plan = self.preview(host, op="set", track=0, field="mute", value=True)
        self.assertEqual(self.execute(host, plan)["status"], "unconfirmed")
        self.assertEqual(self.preview(host, op="undo")["status"], "rejected")
        self.assertEqual(self.preview(host, op="set", track=0, field="mute", value=1)["status"], "rejected")


if __name__ == "__main__":
    unittest.main()
