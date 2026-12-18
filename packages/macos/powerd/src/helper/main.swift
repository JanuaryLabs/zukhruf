// zukhruf-power-events: writes the power state of macOS as JSON lines, and
// each change, and waits for an acknowledgement before each sleep (ADR 0003).
// Every source delivers on the main queue, so the state has one writer.
import Foundation
import IOKit.ps

struct PowerState: Encodable, Equatable {
  var system: String
  var source: String
  var thermal: String
}

struct WillSleep: Encodable {
  let id: UInt32
  let from: String
}

enum Line: Encodable {
  case state(PowerState)
  case change(PowerState)
  case willSleep(WillSleep)

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: Key.self)
    switch self {
    case .state(let state): try container.encode(state, forKey: .state)
    case .change(let state): try container.encode(state, forKey: .change)
    case .willSleep(let sleep): try container.encode(sleep, forKey: .willSleep)
    }
  }

  enum Key: String, CodingKey { case state, change, willSleep }
}

struct Acknowledgement: Decodable {
  let acknowledge: UInt32
}

// A fact that macOS gave in a form the helper does not know ends the helper:
// the package's types cannot hold it (ADR 0002).
func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("zukhruf-power-events: \(message)\n".utf8))
  exit(70)
}

func write(_ line: Line) {
  let encoder = JSONEncoder()
  encoder.outputFormatting = .sortedKeys
  guard let data = try? encoder.encode(line) else { fail("cannot encode a line") }
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func system(_ capabilities: IOPMCapabilityBits) -> String {
  if IOPMIsASleep(capabilities) { return "sleep" }
  if IOPMIsAUserWake(capabilities) { return "fullWake" }
  if IOPMIsADarkWake(capabilities) { return "darkWake" }
  fail("capabilities 0x\(String(capabilities, radix: 16)) are no sleep, dark wake or full wake")
}

func source() -> String {
  let snapshot = IOPSCopyPowerSourcesInfo().takeRetainedValue()
  guard let type = IOPSGetProvidingPowerSourceType(snapshot)?.takeUnretainedValue() as String?
  else { fail("macOS names no providing power source") }
  switch type {
  case kIOPMACPowerKey: return "ac"
  case kIOPMBatteryPowerKey: return "battery"
  case kIOPMUPSPowerKey: return "ups"
  default: fail("unknown power source \(type)")
  }
}

func thermal() -> String {
  switch ProcessInfo.processInfo.thermalState {
  case .nominal: return "nominal"
  case .fair: return "fair"
  case .serious: return "serious"
  case .critical: return "critical"
  @unknown default: fail("unknown thermal state \(ProcessInfo.processInfo.thermalState.rawValue)")
  }
}

final class Helper {
  var state: PowerState
  var connection: IOPMConnection?

  init() {
    // NSProcessInfo.h: "To receive this notification, you must access the
    // thermalState property prior to registering."
    state = PowerState(
      system: system(IOPMConnectionGetSystemCapabilities()), source: source(), thermal: thermal())
  }

  func change(_ next: PowerState) {
    guard next != state else { return }
    state = next
    write(.change(next))
  }

  func event(_ token: IOPMConnectionMessageToken, _ capabilities: IOPMCapabilityBits) {
    let next = system(capabilities)
    if next == "sleep" {
      // The acknowledgement comes from the package, after the program's work
      // settled; powerd stops waiting after 28 s (ADR 0004).
      let from = state.system
      state.system = "sleep"
      write(.willSleep(WillSleep(id: token, from: from)))
      return
    }
    IOPMConnectionAcknowledgeEvent(connection, token)
    change(PowerState(system: next, source: state.source, thermal: state.thermal))
  }

  func acknowledge(_ token: IOPMConnectionMessageToken) {
    IOPMConnectionAcknowledgeEvent(connection, token)
  }

  func start() {
    var created: IOPMConnection?
    let result = IOPMConnectionCreate(
      "zukhruf-power-events" as CFString, kIOPMSleepWakeInterest, &created)
    guard result == kIOReturnSuccess, let created else {
      fail("IOPMConnectionCreate returned 0x\(String(UInt32(bitPattern: result), radix: 16))")
    }
    connection = created
    IOPMConnectionSetNotification(created, Unmanaged.passUnretained(self).toOpaque()) {
      param, _, token, capabilities in
      Unmanaged<Helper>.fromOpaque(param!).takeUnretainedValue().event(token, capabilities)
    }
    IOPMConnectionSetDispatchQueue(created, DispatchQueue.main)

    let sourceChanged: IOPowerSourceCallbackType = { context in
      let helper = Unmanaged<Helper>.fromOpaque(context!).takeUnretainedValue()
      helper.change(
        PowerState(system: helper.state.system, source: source(), thermal: helper.state.thermal))
    }
    guard
      let loopSource = IOPSCreateLimitedPowerNotification(
        sourceChanged, Unmanaged.passUnretained(self).toOpaque())?.takeRetainedValue()
    else { fail("IOPSCreateLimitedPowerNotification returned no source") }
    CFRunLoopAddSource(CFRunLoopGetMain(), loopSource, .defaultMode)

    NotificationCenter.default.addObserver(
      forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: .main
    ) { [unowned self] _ in
      change(PowerState(system: state.system, source: state.source, thermal: thermal()))
    }

    write(.state(state))
  }

  func stop() -> Never {
    if let connection { IOPMConnectionRelease(connection) }
    exit(0)
  }
}

let helper = Helper()
helper.start()

// One acknowledgement on each line of the input; the end of the input ends
// the helper, so the helper never outlives the program that reads it.
let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
var pending = Data()
input.setEventHandler {
  let chunk = FileHandle.standardInput.availableData
  if chunk.isEmpty { helper.stop() }
  pending.append(chunk)
  while let newline = pending.firstIndex(of: UInt8(ascii: "\n")) {
    let line = pending[pending.startIndex..<newline]
    pending.removeSubrange(pending.startIndex...newline)
    guard let acknowledgement = try? JSONDecoder().decode(Acknowledgement.self, from: line)
    else { fail("cannot read the input line \(String(decoding: line, as: UTF8.self))") }
    helper.acknowledge(acknowledgement.acknowledge)
  }
}
input.resume()

CFRunLoopRun()
