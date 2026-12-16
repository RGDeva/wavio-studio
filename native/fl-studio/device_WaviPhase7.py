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
    elif command == 4:
        transport.setSongPos(96, midi.SONGLENGTH_ABSTICKS)
    if command == 1:
        playing = int(bool(transport.isPlaying()))
        ticks = transport.getSongPos(midi.SONGLENGTH_ABSTICKS)
        print('Wavi state playing=%d ticks=%d' % (playing, ticks))
        if device.isAssigned():
            payload = ('%d:%d' % (playing, ticks)).encode('ascii')
            device.midiOutSysex(b'\xf0\x7dWR' + payload + b'\xf7')
    else:
        print('Wavi dispatched CC %d' % command)
