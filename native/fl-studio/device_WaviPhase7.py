# name=Wavi Phase 7
from collections import deque
import math
import re
import time
import device
import general
import mixer
import midi
import transport

pending = deque()
armed = None


def OnProjectLoad(status):
    global armed
    armed = None
    pending.clear()


def OnMidiIn(event):
    if event.status == 0xbf and event.data1 == 102 and 1 <= event.data2 <= 4:
        event.handled = True
        if len(pending) < 16:
            pending.append(event.data2)


def OnSysEx(event):
    message = event.sysex
    if not message.startswith(b'\xf0\x7dWA'):
        return
    event.handled = True
    if message.endswith(b'\xf7') and len(message) <= 101 and len(pending) < 16:
        pending.append(message[4:-1])


def room_command(payload):
    global armed
    match = re.fullmatch(rb'(arm|go|state|inspect):([a-f0-9]{16}):(WAVI-[a-f0-9]{24}):([0-9]+(?:\.[0-9]+)?):([0-9]{1,3}):([0-9]{1,8})', payload)
    if not match or not device.isAssigned():
        return
    operation, nonce, title, bpm, ppq, tick = match.groups()
    binding = (nonce, title, bpm, ppq, tick)
    tick = int(tick)
    result = 'rejected'
    try:
        valid = (general.getProjectTitle() == title.decode('ascii') and general.getChangedFlag() == 0
                 and transport.getLoopMode() == 1 and not transport.isRecording()
                 and general.getRecPPQ() == int(ppq)
                 and math.isclose(mixer.getCurrentTempo(), float(bpm), rel_tol=0, abs_tol=0.001)
                 and 0 <= tick < transport.getSongLength(midi.SONGLENGTH_ABSTICKS))
        if operation == b'arm':
            armed = None
            if valid and not transport.isPlaying():
                armed = (binding, time.monotonic() + 0.85)
                result = 'ready'
        elif operation == b'go':
            permit, armed = armed, None
            if valid and permit and permit[0] == binding and time.monotonic() < permit[1] and not transport.isPlaying():
                transport.setSongPos(tick, midi.SONGLENGTH_ABSTICKS)
                if transport.getSongPos(midi.SONGLENGTH_ABSTICKS) == tick:
                    transport.start()
                    result = 'set:%d' % tick
        elif operation == b'inspect' and valid:
            result = '%d:%d:%.3f' % (int(bool(transport.isPlaying())), transport.getSongPos(midi.SONGLENGTH_ABSTICKS), mixer.getCurrentTempo())
        elif valid:
            result = '%d:%d' % (int(bool(transport.isPlaying())), transport.getSongPos(midi.SONGLENGTH_ABSTICKS))
    except (AttributeError, TypeError, ValueError):
        armed = None
    print('Wavi Room %s %s' % (operation.decode('ascii'), result))
    device.midiOutSysex(b'\xf0\x7dWB' + operation + b':' + nonce + b':' + result.encode('ascii') + b'\xf7')


def OnIdle():
    if not pending:
        return
    command = pending.popleft()
    if isinstance(command, bytes):
        room_command(command)
        return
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
