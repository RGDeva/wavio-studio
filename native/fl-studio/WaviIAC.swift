import CoreMIDI
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func check(_ status: OSStatus) {
    guard status == noErr else { fail("CoreMIDI error: \(status)") }
}

func name(_ endpoint: MIDIEndpointRef) -> String? {
    var property: Unmanaged<CFString>?
    guard MIDIObjectGetStringProperty(endpoint, kMIDIPropertyDisplayName, &property) == noErr else { return nil }
    return property?.takeRetainedValue() as String?
}

let args = CommandLine.arguments
guard (args.count == 3 || args.count == 4),
      args[1].hasPrefix("IAC Driver "), let command = UInt8(args[2])
else { fail("Expected an IAC destination and a CC number") }
let waitsForReply = args.count == 4
guard waitsForReply
    ? (command == 1 || command == 4) && args[3].hasPrefix("IAC Driver ") && args[1] != args[3]
    : (2...4).contains(command)
else { fail("Expected CC 2–4, or CC 1 or 4 with a separate IAC reply source") }
let matches = (0..<MIDIGetNumberOfDestinations()).map { MIDIGetDestination($0) }.filter { name($0) == args[1] }
guard matches.count == 1 else { fail("IAC destination not found uniquely: \(args[1])") }

var client = MIDIClientRef()
var output = MIDIPortRef()
var input = MIDIPortRef()
let replied = DispatchSemaphore(value: 0)
var frame: [UInt8] = []
let header: [UInt8] = [0xf0, 0x7d, 87, command == 4 ? 83 : 82] // WS for seek, WR for query
check(MIDIClientCreate("Wavi IAC" as CFString, nil, nil, &client))
check(MIDIOutputPortCreate(client, "Wavi commands" as CFString, &output))
if waitsForReply {
    let sources = (0..<MIDIGetNumberOfSources()).map { MIDIGetSource($0) }.filter { name($0) == args[3] }
    guard sources.count == 1 else { fail("IAC reply source not found uniquely: \(args[3])") }
    check(MIDIInputPortCreateWithBlock(client, "Wavi replies" as CFString, &input) { list, _ in
        let first = UnsafeRawPointer(list).advanced(by: MemoryLayout<MIDIPacketList>.offset(of: \.packet)!)
        var packet = first.assumingMemoryBound(to: MIDIPacket.self)
        for _ in 0..<list.pointee.numPackets {
            let length = Int(packet.pointee.length)
            let bytes = UnsafeRawPointer(packet).advanced(by: MemoryLayout<MIDIPacket>.offset(of: \.data)!)
            for byte in UnsafeRawBufferPointer(start: bytes, count: length) {
                if byte == 0xf0 { frame = [byte] }
                else if !frame.isEmpty && byte == 0xf7 {
                    if frame.starts(with: header) {
                        let state = String(decoding: frame.dropFirst(header.count), as: UTF8.self)
                        frame = []
                        print(state)
                        replied.signal()
                        return
                    }
                    frame = []
                } else if !frame.isEmpty && byte < 128 && frame.count < 64 { frame.append(byte) }
                else if byte < 0xf8 { frame = [] }
            }
            packet = UnsafePointer(MIDIPacketNext(packet))
        }
    })
    check(MIDIPortConnectSource(input, sources[0], nil))
}
var packets = MIDIPacketList()
let first = MIDIPacketListInit(&packets)
_ = MIDIPacketListAdd(&packets, MemoryLayout<MIDIPacketList>.size, first, 0, 3, [0xbf, 102, command])
check(MIDISend(output, matches[0], &packets))
if waitsForReply && replied.wait(timeout: .now() + .seconds(2)) != .success {
    fail("No SysEx reply from FL Studio")
}
