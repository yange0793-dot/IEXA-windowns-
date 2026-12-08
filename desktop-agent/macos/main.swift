import AppKit
import ApplicationServices
import Vision
import CryptoKit

typealias Object = [String: Any]
struct BridgeError: Error { let message: String }
func fail(_ message: String) throws -> Never { throw BridgeError(message: message) }
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func string(_ element: AXUIElement, _ name: String) -> String { attribute(element, name) as? String ?? "" }
func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement] { attribute(element, name) as? [AXUIElement] ?? [] }
func bounds(_ element: AXUIElement) -> CGRect {
    var point = CGPoint.zero, size = CGSize.zero
    if let value = attribute(element, kAXPositionAttribute), CFGetTypeID(value) == AXValueGetTypeID() {
        AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgPoint, &point)
    }
    if let value = attribute(element, kAXSizeAttribute), CFGetTypeID(value) == AXValueGetTypeID() {
        AXValueGetValue(unsafeBitCast(value, to: AXValue.self), .cgSize, &size)
    }
    return CGRect(origin: point, size: size)
}
func rectJSON(_ rect: CGRect) -> Object { ["left": rect.minX, "top": rect.minY, "width": rect.width, "height": rect.height] }
func number(_ args: Object, _ key: String, _ fallback: Int = 0) -> Int { (args[key] as? NSNumber)?.intValue ?? Int(args[key] as? String ?? "") ?? fallback }
func pause(_ milliseconds: Int) { Thread.sleep(forTimeInterval: Double(max(0, milliseconds)) / 1000) }
func requireAX() throws {
    guard AXIsProcessTrusted() else {
        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
        try fail("Enable IEXA in System Settings > Privacy & Security > Accessibility, then retry the observation.")
    }
}
func focusedApplicationPid() -> pid_t? {
    guard let raw = attribute(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute),
          CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    var pid: pid_t = 0
    guard AXUIElementGetPid(unsafeBitCast(raw, to: AXUIElement.self), &pid) == .success else { return nil }
    return pid
}

struct Window {
    let id: Int
    let pid: pid_t
    let title: String
    let process: String
    let rect: CGRect
    let visible: Bool
    var json: Object { ["handle": id, "pid": pid, "title": title, "process": process, "bounds": rectJSON(rect), "isVisible": visible] }
}
func windows(_ args: Object = [:]) -> [Window] {
    let list = CGWindowListCopyWindowInfo(args["includeHidden"] as? Bool == true ? .optionAll : [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Object] ?? []
    return list.compactMap { row -> Window? in
        guard (row[kCGWindowLayer as String] as? Int ?? 0) == 0,
              let id = row[kCGWindowNumber as String] as? Int,
              let pid = row[kCGWindowOwnerPID as String] as? Int,
              let raw = row[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: raw as CFDictionary), rect.width > 1, rect.height > 1 else { return nil }
        let name = row[kCGWindowOwnerName as String] as? String ?? ""
        let title = row[kCGWindowName as String] as? String ?? ""
        if number(args, "handle") > 0 && id != number(args, "handle") { return nil }
        if number(args, "pid") > 0 && pid != number(args, "pid") { return nil }
        if let match = args["process"] as? String, !match.isEmpty, !name.localizedCaseInsensitiveContains(match) { return nil }
        if let match = args["window"] as? String, !match.isEmpty, !title.localizedCaseInsensitiveContains(match) { return nil }
        return Window(id: id, pid: pid_t(pid), title: title, process: name, rect: rect, visible: row[kCGWindowIsOnscreen as String] as? Bool ?? false)
    }.prefix(max(1, min(1000, number(args, "limit", 100)))).map { $0 }
}
func axWindow(_ window: Window) throws -> AXUIElement {
    try requireAX()
    let application = AXUIElementCreateApplication(window.pid)
    let candidates = elements(application, kAXWindowsAttribute)
    if let match = candidates.first(where: { item in
        let rect = bounds(item)
        return abs(rect.minX - window.rect.minX) < 8 && abs(rect.minY - window.rect.minY) < 8
            && abs(rect.width - window.rect.width) < 8 && abs(rect.height - window.rect.height) < 8
    }) { return match }
    let matches = candidates.filter { !window.title.isEmpty && string($0, kAXTitleAttribute) == window.title }
    if matches.count == 1 { return matches[0] }
    try fail("The exact window is not exposed through macOS Accessibility. Observe another listed window.")
}

let roles = ["AXButton": "button", "AXTextField": "edit", "AXTextArea": "edit", "AXComboBox": "combobox",
             "AXStaticText": "text", "AXCheckBox": "checkbox", "AXRadioButton": "radiobutton",
             "AXMenuItem": "menuitem", "AXMenuBarItem": "menuitem", "AXLink": "link",
             "AXPopUpButton": "combobox", "AXSlider": "slider", "AXRow": "listitem", "AXWindow": "window"]
var bound: Window?
var observedRect = CGRect.zero
var token = ""
var nodes: [String: AXUIElement] = [:]
var lastElements: [Object] = []
var lastImage: Data?
var lastFrame: Object?

func collect(_ root: AXUIElement, _ limit: Int) -> [Object] {
    var queue = [root], cursor = 0, result: [Object] = []
    while cursor < queue.count && cursor < 4000 && result.count < limit {
        let element = queue[cursor]; cursor += 1
        queue.append(contentsOf: elements(element, kAXChildrenAttribute))
        let role = string(element, kAXRoleAttribute), value = string(element, kAXValueAttribute)
        let title = string(element, kAXTitleAttribute), description = string(element, kAXDescriptionAttribute)
        let text = (!title.isEmpty ? title : !value.isEmpty ? value : description)
        var actionNames: CFArray?
        AXUIElementCopyActionNames(element, &actionNames)
        let actions = actionNames as? [String] ?? []
        var settable = DarwinBoolean(false)
        AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
        if text.isEmpty && actions.isEmpty && !settable.boolValue { continue }
        let id = "ax-\(result.count + 1)", rect = bounds(element)
        nodes[id] = element
        let mapped = roles[role] ?? role
        var capabilities: [String] = []
        if actions.contains(kAXPressAction) { capabilities.append("invoke") }
        if settable.boolValue { capabilities.append("setValue") }
        let identifier = string(element, kAXIdentifierAttribute)
        var item: Object = ["id": id, "role": mapped, "text": String(text.prefix(4000)),
                            "source": "macos-accessibility", "enabled": attribute(element, kAXEnabledAttribute) as? Bool ?? true,
                            "focused": attribute(element, kAXFocusedAttribute) as? Bool ?? false,
                            "bounds": rectJSON(rect), "capabilities": capabilities,
                            "selector": ["automationId": identifier.isEmpty ? id : identifier, "name": text, "controlType": mapped]]
        if role == "AXCheckBox" || role == "AXRadioButton" { item["checked"] = (attribute(element, kAXValueAttribute) as? Int ?? 0) != 0 }
        result.append(item)
    }
    return result
}
func capture(_ window: Window, _ includeOcr: Bool) -> (Data?, Object?, [Object]) {
    guard CGPreflightScreenCaptureAccess(),
          let image = CGWindowListCreateImage(.null, .optionIncludingWindow, CGWindowID(window.id), [.boundsIgnoreFraming, .bestResolution]) else { return (nil, nil, []) }
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let data = bitmap.representation(using: .png, properties: [:]) else { return (nil, nil, []) }
    let foreground = focusedApplicationPid() == window.pid
    let frame: Object = ["width": image.width, "height": image.height, "capturedAt": Date().timeIntervalSince1970 * 1000,
                         "trust": foreground ? "foreground" : "background", "hash": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()]
    var ocr: [Object] = []
    if includeOcr {
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.recognitionLevel = .accurate
        if (try? VNImageRequestHandler(cgImage: image).perform([request])) != nil {
            for (index, observation) in (request.results ?? []).prefix(100).enumerated() {
                guard let candidate = observation.topCandidates(1).first else { continue }
                let box = observation.boundingBox
                let rect = CGRect(x: window.rect.minX + box.minX * window.rect.width,
                                  y: window.rect.minY + (1 - box.maxY) * window.rect.height,
                                  width: box.width * window.rect.width, height: box.height * window.rect.height)
                ocr.append(["id": "ocr-\(index)", "role": "text", "text": candidate.string, "source": "ocr",
                            "confidence": candidate.confidence, "bounds": rectJSON(rect)])
            }
        }
    }
    return (data, frame, ocr)
}
func choose(_ args: Object) throws -> Window {
    var target = args
    if number(args, "handle") == 0, number(args, "pid") == 0, args["process"] == nil, args["window"] == nil {
        if let window = bound { target["handle"] = window.id }
        else if let pid = focusedApplicationPid() { target["pid"] = pid }
    }
    let found = windows(target)
    guard found.count == 1 else { try fail("Window target matched \(found.count) windows. Use an exact handle from list_windows.") }
    return found[0]
}
func state() throws -> Object {
    guard let window = bound, let current = windows(["handle": window.id, "includeHidden": true]).first else { try fail("Bound window closed. List windows and observe again.") }
    let foreground = focusedApplicationPid() == current.pid
    return ["handle": current.id, "pid": current.pid, "observationToken": token,
            "foreground": foreground, "geometryChanged": current.rect != observedRect, "actualForeground": windows().first?.json ?? [:]]
}
func observe(_ args: Object) throws -> Object {
    let window = try choose(args), root = try axWindow(window)
    nodes.removeAll()
    token = UUID().uuidString
    bound = window
    observedRect = window.rect
    lastElements = collect(root, max(1, min(200, number(args, "limit", 100))))
    let menuApp = AXUIElementCreateApplication(window.pid)
    if let raw = attribute(menuApp, kAXMenuBarAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID(), lastElements.count < number(args, "limit", 100) {
        let menu = unsafeBitCast(raw, to: AXUIElement.self)
        // Menu ids share the same namespace as window ids.
        let saved = nodes
        let extra = collect(menu, max(0, number(args, "limit", 100) - lastElements.count))
        var renamed: [Object] = []
        for var item in extra {
            let old = item["id"] as! String, new = "menu-" + old
            if let element = nodes[old] { nodes[new] = element }
            item["id"] = new
            renamed.append(item)
        }
        for (id, element) in saved { nodes[id] = element }
        lastElements.append(contentsOf: renamed)
    }
    let (image, frame, ocr) = capture(window, args["includeOcr"] as? Bool == true)
    lastImage = image; lastFrame = frame; lastElements.append(contentsOf: ocr)
    var result: Object = ["foreground": window.json, "session": ["handle": window.id, "observationToken": token] as Object,
                          "elements": lastElements, "permissions": ["accessibility": AXIsProcessTrusted(), "screenCapture": CGPreflightScreenCaptureAccess()]]
    if let frame = frame { result["frame"] = frame }
    if image == nil { result["captureDiagnostic"] = "Screen Recording permission is required for screenshots; Accessibility controls remain available." }
    return result
}
func sendKey(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        event?.flags = flags
        event?.post(tap: .cghidEventTap)
    }
}
let keyCodes: [String: CGKeyCode] = ["ENTER": 36, "RETURN": 36, "TAB": 48, "SPACE": 49, "BACKSPACE": 51,
    "DELETE": 117, "ESC": 53, "ESCAPE": 53, "LEFT": 123, "RIGHT": 124, "DOWN": 125, "UP": 126,
    "HOME": 115, "END": 119, "PAGEUP": 116, "PAGEDOWN": 121,
    "A": 0, "S": 1, "D": 2, "F": 3, "H": 4, "G": 5, "Z": 6, "X": 7, "C": 8, "V": 9,
    "B": 11, "Q": 12, "W": 13, "E": 14, "R": 15, "Y": 16, "T": 17, "O": 31, "U": 32,
    "I": 34, "P": 35, "L": 37, "J": 38, "K": 40, "N": 45, "M": 46,
    "0": 29, "1": 18, "2": 19, "3": 20, "4": 21, "5": 23, "6": 22, "7": 26, "8": 28, "9": 25,
    "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96, "F6": 97, "F7": 98, "F8": 100,
    "F9": 101, "F10": 109, "F11": 103, "F12": 111]
func physicalInput(_ args: Object) throws {
    guard args["background"] as? Bool != true else { try fail("Background mode permits AXPress/AXValue only.") }
    let current = try state()
    guard current["foreground"] as? Bool == true, current["geometryChanged"] as? Bool != true,
          args["observationToken"] as? String == token else { try fail("Fresh foreground observation required; input was not sent.") }
    let action = args["action"] as? String ?? ""
    if action == "type" {
        let units = Array((args["text"] as? String ?? "").utf16)
        for start in stride(from: 0, to: units.count, by: 32) {
            let piece = Array(units[start..<min(start + 32, units.count)])
            for down in [true, false] {
                let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
                piece.withUnsafeBufferPointer { event?.keyboardSetUnicodeString(stringLength: piece.count, unicodeString: $0.baseAddress) }
                event?.post(tap: .cghidEventTap)
            }
        }
    } else if action == "key" || action == "hotkey" {
        let keys = action == "key" ? [args["key"] as? String ?? ""] : args["keys"] as? [String] ?? []
        var flags: CGEventFlags = []
        var code: CGKeyCode?
        for key in keys.map({ $0.uppercased() }) {
            switch key {
            case "CMD", "COMMAND", "META", "SUPER", "WIN": flags.insert(.maskCommand)
            case "CTRL", "CONTROL": flags.insert(.maskControl)
            case "ALT", "OPTION": flags.insert(.maskAlternate)
            case "SHIFT": flags.insert(.maskShift)
            default: guard let found = keyCodes[key] else { try fail("Unsupported macOS key: \(key)") }; code = found
            }
        }
        guard let actual = code else { try fail("A key chord needs a non-modifier key.") }
        for _ in 0..<max(1, min(50, number(args, "count", 1))) { sendKey(actual, flags) }
    } else if action == "scroll" {
        let delta = number(args, "amount", number(args, "deltaY", 3))
        let direction = (args["direction"] as? String ?? "down").lowercased()
        let horizontal = direction == "left" || direction == "right"
        let amount = Int32(max(-100, min(100, delta))) * (direction == "up" || direction == "left" ? 1 : -1)
        CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
                wheel1: horizontal ? 0 : amount, wheel2: horizontal ? amount : 0, wheel3: 0)?.post(tap: .cghidEventTap)
    } else {
        guard let window = bound else { try fail("Observe a window first.") }
        let x = (args["x"] as? NSNumber)?.doubleValue ?? window.rect.minX + ((args["relativeX"] as? NSNumber)?.doubleValue ?? 0)
        let y = (args["y"] as? NSNumber)?.doubleValue ?? window.rect.minY + ((args["relativeY"] as? NSNumber)?.doubleValue ?? 0)
        let point = CGPoint(x: x, y: y)
        if action == "move" {
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
        } else if action == "click" {
            let right = (args["button"] as? String ?? "") == "right"
            for count in 1...max(1, min(3, number(args, "count", 1))) {
                for type: CGEventType in right ? [.rightMouseDown, .rightMouseUp] : [.leftMouseDown, .leftMouseUp] {
                    let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: right ? .right : .left)
                    event?.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                    event?.post(tap: .cghidEventTap)
                }
            }
        } else if action == "drag" {
            let end = CGPoint(x: (args["toX"] as? NSNumber)?.doubleValue ?? window.rect.minX + ((args["toRelativeX"] as? NSNumber)?.doubleValue ?? 0),
                              y: (args["toY"] as? NSNumber)?.doubleValue ?? window.rect.minY + ((args["toRelativeY"] as? NSNumber)?.doubleValue ?? 0))
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            for index in 1...20 {
                let ratio = Double(index) / 20
                let next = CGPoint(x: point.x + (end.x - point.x) * ratio, y: point.y + (end.y - point.y) * ratio)
                CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: next, mouseButton: .left)?.post(tap: .cghidEventTap)
                pause(10)
            }
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left)?.post(tap: .cghidEventTap)
        } else { try fail("Unsupported physical input: \(action)") }
    }
}
func execute(_ args: Object) throws -> Object {
    let action = args["action"] as? String ?? "observe"
    switch action {
    case "permissions":
        if args["request"] as? Bool == true {
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        }
        return ["accessibility": AXIsProcessTrusted(), "screenCapture": CGPreflightScreenCaptureAccess(), "platform": "darwin"]
    case "list_windows": return ["windows": windows(args).map { $0.json }]
    case "observe": return try observe(args)
    case "session_state": return try state()
    case "frame":
        guard args["observationToken"] as? String == token, lastImage != nil else { try fail("Observe the target with Screen Recording permission before requesting its frame.") }
        return ["handle": bound?.id ?? 0, "frame": lastFrame ?? [:]]
    case "bind_window", "activate":
        let window = try choose(args)
        if action == "activate" {
            guard args["background"] as? Bool != true else { try fail("Background mode cannot activate windows.") }
            try requireAX()
            guard NSRunningApplication(processIdentifier: window.pid)?.activate(options: .activateIgnoringOtherApps) == true else { try fail("Application activation failed.") }
            let root = try axWindow(window)
            _ = AXUIElementPerformAction(root, kAXRaiseAction as CFString)
            pause(150)
        }
        bound = window
        return ["window": window.json]
    case "launch":
        let requested = args["app"] as? String ?? args["path"] as? String ?? ""
        guard !requested.isEmpty else { try fail("launch requires a macOS app name or absolute path.") }
        let aliases = ["notepad": "TextEdit", "calculator": "Calculator", "explorer": "Finder", "settings": "System Settings", "chrome": "Google Chrome"]
        let app = aliases[requested.lowercased()] ?? requested
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        task.arguments = (args["background"] as? Bool == true ? ["-g"] : []) + (app.hasPrefix("/") ? [app] : ["-a", app])
        task.standardOutput = FileHandle.standardError
        task.standardError = FileHandle.standardError
        try task.run(); task.waitUntilExit()
        guard task.terminationStatus == 0 else { try fail("Could not open macOS application \(app).") }
        let appName = URL(fileURLWithPath: app).deletingPathExtension().lastPathComponent
        let deadline = Date().addingTimeInterval(Double(max(1000, min(60000, number(args, "waitForWindowMs", 15000)))) / 1000)
        repeat {
            let list = windows(["limit": 1000])
            let processes = Set(NSWorkspace.shared.runningApplications.filter {
                $0.localizedName?.localizedCaseInsensitiveCompare(appName) == .orderedSame
                    || $0.bundleURL?.lastPathComponent.localizedCaseInsensitiveCompare(appName + ".app") == .orderedSame
            }.map { $0.processIdentifier })
            if let window = list.first(where: { processes.contains($0.pid) || $0.process.localizedCaseInsensitiveCompare(appName) == .orderedSame }) {
                bound = window
                return ["window": window.json]
            }
            pause(100)
        } while Date() < deadline
        try fail("Application opened but no matching window appeared within the requested timeout.")
    case "click_element", "type_element":
        try requireAX()
        guard args["observationToken"] as? String == token,
              let id = args["elementId"] as? String, let element = nodes[id] else { try fail("Element/token is stale. Observe again.") }
        let current = try state()
        guard current["geometryChanged"] as? Bool != true else { try fail("Window moved; observe before input.") }
        if args["background"] as? Bool != true && current["foreground"] as? Bool != true { try fail("Target lost foreground before input.") }
        let status: AXError
        if action == "click_element" {
            status = AXUIElementPerformAction(element, kAXPressAction as CFString)
        } else {
            guard let text = args["text"] as? String else { try fail("type_element requires text.") }
            var settable = DarwinBoolean(false)
            AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
            guard settable.boolValue else { try fail("This element does not expose AXValue. No physical input was sent.") }
            status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFString)
        }
        guard status == .success else { try fail("Accessibility operation failed (\(status.rawValue)); observe before retrying.") }
        pause(80)
        return ["inputCompleted": true, "foregroundVerified": focusedApplicationPid() == bound?.pid, "method": action == "click_element" ? "AXPress" : "AXValue"]
    case "minimize":
        try requireAX()
        let root = try axWindow(choose(args))
        guard AXUIElementSetAttributeValue(root, kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success else { try fail("Window cannot be minimized.") }
        return ["inputCompleted": true]
    case "read_focused":
        try requireAX()
        guard let raw = attribute(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute), CFGetTypeID(raw) == AXUIElementGetTypeID() else { try fail("No focused accessibility element.") }
        return ["elements": collect(unsafeBitCast(raw, to: AXUIElement.self), 1)]
    case "find_element":
        let text = (args["text"] as? String ?? args["name"] as? String ?? "").lowercased()
        return ["found": lastElements.contains { ($0["text"] as? String ?? "").lowercased().contains(text) },
                "elements": lastElements.filter { ($0["text"] as? String ?? "").lowercased().contains(text) }]
    case "wait", "wait_change":
        let timeout = max(100, min(60000, number(args, "timeoutMs", 5000)))
        let deadline = Date().addingTimeInterval(Double(timeout) / 1000)
        let initial = lastElements.map { $0["text"] as? String ?? "" }.joined(separator: "\n")
        repeat {
            pause(150)
            let data = try observe(args)
            let text = lastElements.map { $0["text"] as? String ?? "" }.joined(separator: "\n")
            if action == "wait_change" ? text != initial : text.contains(args["text"] as? String ?? "") { return data }
        } while Date() < deadline
        try fail("Desktop wait timed out without the requested change.")
    case "move", "click", "drag", "type", "key", "hotkey", "scroll":
        try requireAX()
        try physicalInput(args)
        pause(80)
        return ["inputCompleted": true, "foregroundVerified": focusedApplicationPid() == bound?.pid, "method": "CoreGraphics"]
    default: try fail("Unsupported macOS desktop action: \(action)")
    }
}

_ = NSApplication.shared
while let line = readLine() {
    autoreleasepool {
        var request: Object = [:]
        let started = Date()
        var response: Object
        do {
            request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object ?? [:]
            let result = try execute(request)
            response = ["ok": true, "action": request["action"] as? String ?? "observe", "data": result]
            if ["observe", "frame", "wait", "wait_change"].contains(request["action"] as? String ?? ""), let data = lastImage { response["imageBase64"] = data.base64EncodedString() }
        } catch {
            response = ["ok": false, "action": request["action"] as? String ?? "", "error": (error as? BridgeError)?.message ?? error.localizedDescription]
        }
        response["id"] = request["id"] ?? ""
        response["elapsedMs"] = Int(Date().timeIntervalSince(started) * 1000)
        if let data = try? JSONSerialization.data(withJSONObject: response, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) {
            print(text)
            fflush(stdout)
        }
    }
}
