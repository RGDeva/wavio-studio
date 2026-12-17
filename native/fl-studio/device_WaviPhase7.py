# name=Wavi Phase 7
from collections import deque
import device
import midi
import transport

pending = deque()


def OnMidiIn(event):
    if event.status == 0xbf and event.data1 == 102 and 1 <= event.data2 <= 4:
        event.handled = True
        if len(pending) < 16:
            pending.append(event.data2)


def OnIdle():
    if not pending:
        return
    command = pending.popleft()
    if command == 2 and not transport.isPlaying():
        transport.start()
    elif command == 3:
        transport.stop()
    elif command == 4 and not transport.isPlaying():
        transport.setSongPos(96, midi.SONGLENGTH_ABSTICKS)
    if command in (1, 4):
        playing = int(bool(transport.isPlaying()))
        ticks = transport.getSongPos(midi.SONGLENGTH_ABSTICKS)
        print('Wavi CC %d state playing=%d ticks=%d' % (command, playing, ticks))
        if device.isAssigned():
            payload = ('%d:%d' % (playing, ticks)).encode('ascii')
            header = b'\xf0\x7dWS' if command == 4 else b'\xf0\x7dWR'
            device.midiOutSysex(header + payload + b'\xf7')
    else:
        print('Wavi dispatched CC %d' % command)
