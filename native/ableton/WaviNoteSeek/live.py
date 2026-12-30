from .control import require


class LiveHost:
    def __init__(self, song):
        self.project = song
        self.path = song.file_path

    def state(self):
        song = self.project
        return dict(playing=bool(song.is_playing), position=song.current_song_time,
                    unit="beats", recording=bool(song.record_mode or song.session_record))

    def length(self):
        return self.project.song_length

    def count(self):
        return len(self.project.tracks)

    def track(self, index):
        track = self.project.tracks[index]
        return track, track.name

    def parameter(self, index, field):
        track = self.project.tracks[index]
        if field in ("volume", "pan"):
            mixer = track.mixer_device
            param = mixer.volume if field == "volume" else mixer.panning
            require(param.is_enabled and not param.automation_state)
            return param, "value"
        require(field != "arm" or track.can_be_armed)
        return track, field

    def read(self, index, field):
        obj, key = self.parameter(index, field)
        value = getattr(obj, key)
        return value if key == "value" else bool(value)

    def write(self, index, field, value):
        obj, key = self.parameter(index, field)
        setattr(obj, key, value)

    def marker(self, position):
        for cue in self.project.cue_points:
            if abs(cue.time - position) < 1e-6:
                return cue, cue.name
        return None

    def toggle_marker(self, position, identity):
        self.project.set_or_delete_cue()

    def transport(self, field, target):
        if field == "seek":
            self.project.current_song_time = target
        elif field == "play":
            self.project.continue_playing()
        else:
            self.project.stop_playing()
