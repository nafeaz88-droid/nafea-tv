import SwiftUI
import WebKit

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
        let bootstrap = "window.NAFEA_NATIVE = { platform: 'ios', version: '\(version)' };"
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
            reply(id, value: ["version": version, "platform": "ios", "mpv": false, "engine": "html5"])
        case "diagGet":
            reply(id, value: log.joined(separator: "\n"))
        case "diagClear":
            log.removeAll()
            reply(id, value: ["ok": true])
        default:
            reply(id, error: "unknown method \(method)")
        }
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
