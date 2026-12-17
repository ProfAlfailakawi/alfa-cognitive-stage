// The Mac app's ears: Apple's own speech recogniser, on the device when the Mac supports it. Audio is never stored.
// Prints one JSON line per event; quits when the app closes its stdin. Usage: alfa-speech ar-KW
import AVFoundation
import Speech

func emit(_ event: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: event) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}
func fail(_ code: String) -> Never { emit(["type": "error", "error": code]); exit(1) }

final class Listener {
    let recognizer: SFSpeechRecognizer
    let engine = AVAudioEngine()
    let lock = NSLock()
    var request: SFSpeechAudioBufferRecognitionRequest?
    var tasks: [Int: SFSpeechRecognitionTask] = [:]
    var current = 0, text = "", changed = Date(), started = Date(), failures = 0

    init(_ recognizer: SFSpeechRecognizer) { self.recognizer = recognizer }

    // Apple gives a final sentence only when the audio ends, so a short silence closes one request and opens the next.
    func next() {
        // Apple often returns nothing for an on-device request closed early, so the sentence heard so far is
        // the final one: send it now rather than wait for a result that may never come.
        finish()
        let fresh = SFSpeechAudioBufferRecognitionRequest()
        fresh.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition { fresh.requiresOnDeviceRecognition = true }
        lock.lock(); let old = request; request = fresh; lock.unlock()
        old?.endAudio()
        current += 1
        let id = current
        text = ""; changed = Date(); started = Date()
        tasks[id] = recognizer.recognitionTask(with: fresh) { result, error in
            DispatchQueue.main.async { self.receive(id, result, error) }
        }
    }
    func finish() {
        if !text.isEmpty { emit(["type": "final", "text": text]) }
        text = ""
        tasks[current]?.cancel()
        tasks[current] = nil
    }
    func receive(_ id: Int, _ result: SFSpeechRecognitionResult?, _ error: Error?) {
        guard id == current else { return }
        if let result = result {
            let heard = result.bestTranscription.formattedString
            failures = 0
            // After a pause Apple may restart the transcript inside the same request: keep the first sentence.
            if text.count > 8 && !heard.isEmpty && heard.count < text.count / 2 { emit(["type": "final", "text": text]); text = "" }
            if !heard.isEmpty && heard != text {
                text = heard; changed = Date()
                emit(["type": "interim", "text": heard])
            }
            if result.isFinal { next() }
        } else if error != nil {
            if !text.isEmpty { next(); return }
            tasks[id] = nil
            failures += 1 // silence ends a request with an error too
            if failures > 20 { fail("network") }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { if id == self.current { self.next() } }
        }
    }
    func run() {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { fail("audio-capture") }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            self.lock.lock(); self.request?.append(buffer); self.lock.unlock()
        }
        next()
        do { engine.prepare(); try engine.start() } catch { fail("audio-capture") }
        // A microphone plugged in or removed: stop, and the page starts a fresh listener.
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { _ in exit(0) }
        Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
            let quiet = Date().timeIntervalSince(self.changed)
            if (!self.text.isEmpty && quiet > 1.1) || Date().timeIntervalSince(self.started) > 50 { self.next() }
        }
        emit(["type": "ready", "onDevice": recognizer.supportsOnDeviceRecognition])
    }
}

DispatchQueue.global().async { while readLine() != nil {}; exit(0) }
let language = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "ar-KW"
var listener: Listener?
SFSpeechRecognizer.requestAuthorization { status in
    guard status == .authorized else { fail("not-allowed") }
    AVCaptureDevice.requestAccess(for: .audio) { granted in
        guard granted else { fail("not-allowed") }
        DispatchQueue.main.async {
            guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: language)) else { fail("language-not-supported") }
            listener = Listener(recognizer)
            listener?.run()
        }
    }
}
RunLoop.main.run()
