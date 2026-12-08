import Foundation
import Speech
import AVFoundation

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}
let arguments = CommandLine.arguments
func option(_ name: String) -> String? {
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}
let locale = option("--locale") ?? "zh-CN"
let audioFile = option("--file")
let engine = AVAudioEngine()
var request: SFSpeechAudioBufferRecognitionRequest?
var task: SFSpeechRecognitionTask?
var recognizer: SFSpeechRecognizer?
var ended = false
var stopping = false
var tapInstalled = false
var lastText = ""

func finish(_ message: String? = nil) {
    guard !ended else { return }
    ended = true
    if engine.isRunning { engine.stop() }
    if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
    task?.cancel()
    if let message = message { emit(["type": "error", "error": message]) }
    emit(["type": "end"])
    exit(message == nil ? 0 : 1)
}
func stop() {
    guard !stopping, !ended else { return }
    stopping = true
    if engine.isRunning { engine.stop() }
    request?.endAudio()
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
        if !ended, !lastText.isEmpty { emit(["type": "result", "text": lastText, "final": true]) }
        finish()
    }
}
func start() {
    guard let speech = SFSpeechRecognizer(locale: Locale(identifier: locale)), speech.isAvailable else {
        finish("Speech recognition is unavailable for \(locale)."); return
    }
    recognizer = speech
    let speechRequest: SFSpeechRecognitionRequest
    if let file = audioFile {
        speechRequest = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: file))
    } else {
        let live = SFSpeechAudioBufferRecognitionRequest()
        request = live
        speechRequest = live
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            finish("No microphone is available."); return
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in live.append(buffer) }
        tapInstalled = true
    }
    speechRequest.shouldReportPartialResults = true
    if speech.supportsOnDeviceRecognition { speechRequest.requiresOnDeviceRecognition = true }
    task = speech.recognitionTask(with: speechRequest) { result, error in
        DispatchQueue.main.async {
            guard !ended else { return }
            if let result = result {
                lastText = result.bestTranscription.formattedString
                emit(["type": "result", "text": lastText, "final": result.isFinal])
                if result.isFinal { finish(); return }
            }
            if let error = error {
                if stopping { finish() } else { finish(error.localizedDescription) }
            }
        }
    }
    if audioFile == nil {
        do { engine.prepare(); try engine.start() }
        catch { finish(error.localizedDescription); return }
    }
    emit(["type": "start", "onDevice": speechRequest.requiresOnDeviceRecognition, "locale": locale])
}
SFSpeechRecognizer.requestAuthorization { status in
    DispatchQueue.main.async {
        guard status == .authorized else { finish("not-allowed"); return }
        if audioFile != nil { start(); return }
        AVCaptureDevice.requestAccess(for: .audio) { allowed in
            DispatchQueue.main.async {
                if allowed { start() } else { finish("not-allowed") }
            }
        }
    }
}
DispatchQueue.global().async {
    while let line = readLine() {
        DispatchQueue.main.async {
            if line == "stop" { stop() }
            if line == "abort" { finish() }
        }
    }
    DispatchQueue.main.async { finish() }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 120) { stop() }
RunLoop.main.run()
