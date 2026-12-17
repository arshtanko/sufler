// sufler-audiotap — streams the Mac's system audio output (what you hear: Zoom, Meet, Telegram…)
// to stdout as 16 kHz mono signed 16-bit little-endian PCM.
//
// Uses a Core Audio process tap (macOS 14.2+). Needs only the "System Audio Recording"
// permission, which macOS asks for on first use on behalf of the app that started this helper.
// Build: swiftc -O -o sufler-audiotap AudioTap.swift
//
// stderr protocol (one line each): "ready <rate> <channels>" once audio flows, "error <what> <status>" on failure.

import AudioToolbox
import CoreAudio
import Foundation

let outRate = 16_000.0

func fail(_ what: String, _ status: OSStatus) -> Never {
  FileHandle.standardError.write("error \(what) \(status)\n".data(using: .utf8)!)
  exit(2)
}

func check(_ status: OSStatus, _ what: String) {
  if status != noErr { fail(what, status) }
}

func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

// 1. A private tap on everything the system plays.
let tapDescription = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
tapDescription.uuid = UUID()
tapDescription.isPrivate = true
tapDescription.muteBehavior = .unmuted
var tapID = AudioObjectID(kAudioObjectUnknown)
check(AudioHardwareCreateProcessTap(tapDescription, &tapID), "create-tap")

// 2. An aggregate device around the default output device that carries the tap.
var addr = address(kAudioHardwarePropertyDefaultSystemOutputDevice)
var outputID = AudioObjectID(kAudioObjectUnknown)
var size = UInt32(MemoryLayout<AudioObjectID>.size)
check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &outputID), "default-output")

addr = address(kAudioDevicePropertyDeviceUID)
var outputUID: Unmanaged<CFString>?
size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
check(AudioObjectGetPropertyData(outputID, &addr, 0, nil, &size, &outputUID), "output-uid")
let outputUIDString = outputUID!.takeRetainedValue() as String

let aggregateDescription: [String: Any] = [
  kAudioAggregateDeviceNameKey: "Sufler System Audio",
  kAudioAggregateDeviceUIDKey: UUID().uuidString,
  kAudioAggregateDeviceMainSubDeviceKey: outputUIDString,
  kAudioAggregateDeviceIsPrivateKey: true,
  kAudioAggregateDeviceIsStackedKey: false,
  kAudioAggregateDeviceTapAutoStartKey: true,
  kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUIDString]],
  kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: tapDescription.uuid.uuidString]],
]
var aggregateID = AudioObjectID(kAudioObjectUnknown)
check(AudioHardwareCreateAggregateDevice(aggregateDescription as CFDictionary, &aggregateID), "create-aggregate")

// 3. The tap's stream format (usually 48 kHz float32 stereo).
addr = address(kAudioTapPropertyFormat)
var format = AudioStreamBasicDescription()
size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
check(AudioObjectGetPropertyData(tapID, &addr, 0, nil, &size, &format), "tap-format")
guard format.mFormatID == kAudioFormatLinearPCM, format.mFormatFlags & kAudioFormatFlagIsFloat != 0, format.mBitsPerChannel == 32 else {
  fail("unsupported-format", OSStatus(format.mFormatID))
}
let ratio = format.mSampleRate / outRate

// 4. Mix to mono, downsample with a box filter (plenty for speech recognition), write int16 PCM.
let writer = DispatchQueue(label: "sufler.audiotap.writer")
var acc = 0.0
var sum: Float = 0
var count = 0
var pending = [Int16]()
pending.reserveCapacity(4096)
var announced = false

func consume(_ sample: Float) {
  sum += sample
  count += 1
  acc += 1
  if acc >= ratio {
    acc -= ratio
    let v = max(-1, min(1, sum / Float(count)))
    sum = 0
    count = 0
    pending.append(Int16(v < 0 ? v * 32768 : v * 32767))
  }
}

var procID: AudioDeviceIOProcID?
let ioQueue = DispatchQueue(label: "sufler.audiotap.io", qos: .userInteractive)
check(AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, ioQueue) { _, inputData, _, _, _ in
  let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
  guard buffers.count > 0 else { return }
  if buffers.count == 1 {
    // Interleaved: frames of N channels.
    let b = buffers[0]
    let channels = Int(max(1, b.mNumberChannels))
    guard let data = b.mData?.assumingMemoryBound(to: Float.self) else { return }
    let frames = Int(b.mDataByteSize) / (MemoryLayout<Float>.size * channels)
    for f in 0..<frames {
      var s: Float = 0
      for c in 0..<channels { s += data[f * channels + c] }
      consume(s / Float(channels))
    }
  } else {
    // Non-interleaved: one buffer per channel.
    let frames = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
    for f in 0..<frames {
      var s: Float = 0
      var n = 0
      for b in buffers {
        if let data = b.mData?.assumingMemoryBound(to: Float.self), f < Int(b.mDataByteSize) / MemoryLayout<Float>.size {
          s += data[f]
          n += 1
        }
      }
      consume(n > 0 ? s / Float(n) : 0)
    }
  }
  if pending.count >= 1600 { // ~100 ms
    let chunk = pending
    pending.removeAll(keepingCapacity: true)
    writer.async {
      chunk.withUnsafeBufferPointer { FileHandle.standardOutput.write(Data(buffer: $0)) }
    }
  }
  if !announced {
    announced = true
    FileHandle.standardError.write("ready \(Int(format.mSampleRate)) \(format.mChannelsPerFrame)\n".data(using: .utf8)!)
  }
}, "create-ioproc")
check(AudioDeviceStart(aggregateID, procID), "start")

// 5. Clean up on SIGTERM / SIGINT. If the parent dies, writing to stdout raises SIGPIPE and ends us too.
func shutdown() -> Never {
  AudioDeviceStop(aggregateID, procID)
  if let p = procID { AudioDeviceDestroyIOProcID(aggregateID, p) }
  AudioHardwareDestroyAggregateDevice(aggregateID)
  AudioHardwareDestroyProcessTap(tapID)
  exit(0)
}
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler { shutdown() }
term.resume()
let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
intr.setEventHandler { shutdown() }
intr.resume()

dispatchMain()
