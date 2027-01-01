import SwiftUI
import UIKit
import WebKit
import MobileVLCKit

@main
struct NafeaTVApp: App {
    var body: some Scene {
        WindowGroup {
            WebScreen()
                .ignoresSafeArea()
                .preferredColorScheme(.dark)
                .statusBarHidden(true)
        }
    }
}

struct WebScreen: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView { NativeBridge.shared.makeWebView() }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// Hosts the web UI and answers the same calls the Electron preload answers,
/// so the app code stays identical across platforms.
final class NativeBridge: NSObject, WKScriptMessageHandler {
    static let shared = NativeBridge()
    weak var webView: WKWebView?
    private var log: [String] = []
    private let cfgKey = "nafea-config"

    func makeWebView() -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(self, name: "nafea")
        let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0"
        let bootstrap = "window.NAFEA_NATIVE = { platform: 'ios', version: '\(version)', engine: 'vlc' };"
        cfg.userContentController.addUserScript(
            WKUserScript(source: bootstrap, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.isOpaque = false
        wv.backgroundColor = .black
        wv.scrollView.bounces = false
        wv.allowsBackForwardNavigationGestures = false
        webView = wv

        if let url = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "web") {
            wv.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            wv.loadHTMLString("<body style='background:#0b0f16;color:#eee;font-family:-apple-system'>"
                              + "<h2 style='padding:24px'>NAFEA TV</h2>"
                              + "<p style='padding:0 24px'>The web bundle is missing from this build.</p></body>",
                              baseURL: nil)
        }
        return wv
    }

    func userContentController(_ userContentController: WKUserContentController,
                              didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []
        note("call \(method)")

        switch method {
        case "get":
            guard let raw = args.first as? String, let url = URL(string: raw) else {
                reply(id, error: "bad url"); return
            }
            httpGet(url, id: id)
        case "configLoad":
            reply(id, value: UserDefaults.standard.dictionary(forKey: cfgKey) ?? [:])
        case "configSave":
            UserDefaults.standard.set(args.first as? [String: Any] ?? [:], forKey: cfgKey)
            reply(id, value: ["ok": true])
        case "configClear":
            UserDefaults.standard.removeObject(forKey: cfgKey)
            reply(id, value: ["ok": true])
        case "info":
            let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0"
            reply(id, value: ["version": version, "platform": "ios", "mpv": false, "engine": "vlc"])
        case "play":
            guard let raw = args.first as? String, let url = URL(string: raw) else {
                reply(id, error: "bad url"); return
            }
            let title = (args.count > 1 ? args[1] as? String : nil) ?? ""
            presentPlayer(url: url, title: title)
            reply(id, value: ["ok": true, "engine": "vlc"])
        case "stop":
            dismissPlayer()
            reply(id, value: ["ok": true])
        case "diagGet":
            reply(id, value: log.joined(separator: "\n"))
        case "diagClear":
            log.removeAll()
            reply(id, value: ["ok": true])
        default:
            reply(id, error: "unknown method \(method)")
        }
    }

    // MARK: - Playback through MobileVLCKit (HEVC, TS, MKV - what Safari cannot do)

    private var playerController: VLCPlayerController?

    private func presentPlayer(url: URL, title: String) {
        DispatchQueue.main.async {
            self.dismissPlayer()
            guard let host = self.topViewController() else {
                // Nothing to present from. Say so instead of leaving the phone
                // on a black screen while the web layer believes VLC is up.
                self.runInWeb("window.__nafeaVlcFallback && window.__nafeaVlcFallback('no view controller')")
                return
            }
            let controller = VLCPlayerController(url: url, title: title)
            controller.modalPresentationStyle = .fullScreen
            controller.onNothingPlayed = { [weak self, weak controller] reason in
                guard let self = self else { return }
                controller?.dismiss(animated: true) {
                    self.runInWeb("window.__nafeaVlcFallback && window.__nafeaVlcFallback('\(reason)')")
                }
            }
            self.playerController = controller
            host.present(controller, animated: true, completion: nil)
        }
    }

    /// The controller to present from: follow the chain the web view sits in
    /// rather than assuming the root controller can present.
    private func topViewController() -> UIViewController? {
        var top = webView?.window?.rootViewController ?? Self.keyWindowRoot()
        while let presented = top?.presentedViewController { top = presented }
        return top
    }

    private func runInWeb(_ js: String) {
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func dismissPlayer() {
        DispatchQueue.main.async {
            self.playerController?.dismiss(animated: true, completion: nil)
            self.playerController = nil
        }
    }

    private static func keyWindowRoot() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        for scene in scenes {
            if let window = scene.windows.first(where: { $0.isKeyWindow }) ?? scene.windows.first {
                return window.rootViewController
            }
        }
        return nil
    }

    private func httpGet(_ url: URL, id: String) {
        var req = URLRequest(url: url)
        req.timeoutInterval = 20
        req.setValue("NAFEA TV iOS", forHTTPHeaderField: "User-Agent")
        req.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: req) { data, response, error in
            if let error = error {
                self.reply(id, error: error.localizedDescription)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                self.reply(id, error: "no response")
                return
            }
            guard (200...299).contains(http.statusCode) else {
                self.reply(id, error: "HTTP \(http.statusCode)")
                return
            }
            let text = String(data: data ?? Data(), encoding: .utf8) ?? ""
            self.reply(id, value: text)
        }.resume()
    }

    private func reply(_ id: String, value: Any) { send(["ok": true, "value": value], id: id) }
    private func reply(_ id: String, error: String) { send(["ok": false, "error": error], id: id) }

    private func send(_ payload: [String: Any], id: String) {
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8),
              let idData = try? JSONSerialization.data(withJSONObject: [id]),
              let idJson = String(data: idData, encoding: .utf8) else { return }
        let literal = String(idJson.dropFirst().dropLast())
        let js = "window.__nafeaReply(\(literal), \(json));"
        DispatchQueue.main.async { self.webView?.evaluateJavaScript(js, completionHandler: nil) }
    }

    private func note(_ line: String) {
        log.append(line)
        if log.count > 2000 { log.removeFirst() }
    }
}


/// Full-screen VLCKit player. The engine ships inside the app, so H.265, raw TS
/// and MKV play here even though Safari's own player refuses them.
final class VLCPlayerController: UIViewController {
    private let player = VLCMediaPlayer(options: [])
    private let mediaURL: URL
    private let titleText: String
    /// Called when the player is up but never starts: the web layer then plays
    /// the same URL itself, which is better than a black screen with no sound.
    var onNothingPlayed: ((String) -> Void)?
    private var watchdog: Timer?
    private let openedAt = Date()

    init(url: URL, title: String) {
        self.mediaURL = url
        self.titleText = title
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        player.drawable = view
        let media = VLCMedia(url: mediaURL)
        player.media = media
        player.play()
        startWatchdog()

        let close = UIButton(type: .system)
        close.setTitle("✕", for: .normal)
        close.titleLabel?.font = .systemFont(ofSize: 26, weight: .semibold)
        close.tintColor = .white
        close.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        close.layer.cornerRadius = 22
        close.translatesAutoresizingMaskIntoConstraints = false
        close.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        view.addSubview(close)

        let label = UILabel()
        label.text = titleText
        label.textColor = .white
        label.font = .systemFont(ofSize: 14, weight: .medium)
        label.translatesAutoresizingMaskIntoConstraints = false
        label.backgroundColor = UIColor.black.withAlphaComponent(0.35)
        label.textAlignment = .center
        label.numberOfLines = 1
        view.addSubview(label)

        NSLayoutConstraint.activate([
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            close.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 14),
            close.widthAnchor.constraint(equalToConstant: 44),
            close.heightAnchor.constraint(equalToConstant: 44),
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
        ])
    }

    override func viewWillDisappear(_ animated: Bool) {
        watchdog?.invalidate()
        watchdog = nil
        player.stop()
        super.viewWillDisappear(animated)
    }

    /// VLCKit can hold a black screen when it cannot open the stream: no
    /// picture and no sound. Give it a few seconds, then hand the URL back.
    private func startWatchdog() {
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] timer in
            guard let self = self else { timer.invalidate(); return }
            if self.player.isPlaying || self.player.state == .playing {
                timer.invalidate()
                self.watchdog = nil
                return
            }
            if Date().timeIntervalSince(self.openedAt) >= 8 {
                timer.invalidate()
                self.watchdog = nil
                self.onNothingPlayed?("no playback after 8s")
            }
        }
    }

    @objc private func closeTapped() {
        watchdog?.invalidate()
        watchdog = nil
        player.stop()
        dismiss(animated: true, completion: nil)
    }

    override var prefersHomeIndicatorAutoHidden: Bool { true }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { .all }
}
