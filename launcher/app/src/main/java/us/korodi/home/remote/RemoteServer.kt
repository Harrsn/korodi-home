package us.korodi.home.remote

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Log
import fi.iki.elonen.NanoHTTPD
import fi.iki.elonen.NanoWSD
import org.json.JSONArray
import org.json.JSONObject
import us.korodi.home.BuildConfig
import us.korodi.home.HomelabArtHandler
import us.korodi.home.IconPathHandler
import us.korodi.home.LauncherBridge
import us.korodi.home.TvControl
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.URL
import java.net.NetworkInterface
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Phone remote: serves the remote web app and a WebSocket that drives [TvControl].
 *
 * Plain HTTP on the LAN / tailnet (a home-screen web app can't trust a self-signed cert). Nothing
 * but the static page is reachable without the pairing token; the token is checked in constant
 * time and never sent to the server in a URL except for icon images.
 */
class RemoteServer(context: Context) : NanoWSD(null, PORT) {
    companion object {
        private const val TAG = "KorodiHome.Remote"
        const val PORT = 8790
        private const val READ_TIMEOUT_MS = 60_000 // phones ping every 20 s
        private const val PAIR_LIMIT_PER_MIN = 10
        private const val UI_PREFS = "korodi_home_ui"
        private const val KEY_CONFIG = "config"

        @Volatile var current: RemoteServer? = null
            private set

        /** Notified (any thread) when phones connect/disconnect. */
        val clientListeners = CopyOnWriteArraySet<(Int) -> Unit>()

        private val STATIC = mapOf(
            "/" to ("remote/index.html" to "text/html; charset=utf-8"),
            "/index.html" to ("remote/index.html" to "text/html; charset=utf-8"),
            "/remote.css" to ("remote/remote.css" to "text/css; charset=utf-8"),
            "/remote.js" to ("remote/remote.js" to "application/javascript; charset=utf-8"),
            "/manifest.webmanifest" to ("remote/manifest.webmanifest" to "application/manifest+json"),
            "/icon-192.png" to ("remote/icon-192.png" to "image/png"),
            "/icon-512.png" to ("remote/icon-512.png" to "image/png"),
            "/apple-touch-icon.png" to ("remote/apple-touch-icon.png" to "image/png"),
        )

        private const val CSP = "default-src 'self'; script-src 'self'; style-src 'self'; " +
            "img-src 'self' data:; connect-src 'self' ws: wss:; manifest-src 'self'; " +
            "frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

        private val ACTIONS = setOf("tv_off", "input_shield")

        // Launcher prefs holding the homelab API address/token (set over adb, see MainActivity).
        private const val HOMELAB_PREFS = "korodi_home"
        private const val KEY_API_URL = "api_url"
        private const val KEY_API_TOKEN = "api_token"
        private const val NP_POLL_S = 5L

        private const val MAX_URL = 2048
        private val SMARTTUBE = listOf("com.liskovsoft.smarttubetv.beta", "com.teamsmart.videomanager.tv")
        private val YT_ID = Regex("^[A-Za-z0-9_-]{6,20}$")
    }

    private val app = context.applicationContext
    val pairing = RemotePairing(app)
    private val icons = IconPathHandler(app)
    private val sockets = CopyOnWriteArraySet<Phone>()
    private val pairHits = ConcurrentHashMap<String, MutableList<Long>>()
    private val homelabPrefs = app.getSharedPreferences(HOMELAB_PREFS, Context.MODE_PRIVATE)
    private val art = HomelabArtHandler(app) { homelabPrefs.getString(KEY_API_URL, null) }
    private val poller = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "korodi-np").apply { isDaemon = true } }
    private var pollTask: ScheduledFuture<*>? = null
    @Volatile private var nowPlaying: JSONObject? = null

    private val tvListener: (JSONObject) -> Unit = { tv ->
        broadcast(JSONObject().put("t", "state").put("tv", tv))
    }

    fun startServer(): Boolean = try {
        start(READ_TIMEOUT_MS, true)
        TvControl.addListener(tvListener)
        pollTask = poller.scheduleWithFixedDelay({ runCatching { pollNowPlaying() } }, 1, NP_POLL_S, TimeUnit.SECONDS)
        current = this
        Log.i(TAG, "phone remote listening on :$PORT")
        true
    } catch (e: IOException) {
        Log.e(TAG, "couldn't bind :$PORT", e)
        false
    }

    fun stopServer() {
        TvControl.removeListener(tvListener)
        pollTask?.cancel(false)
        poller.shutdownNow()
        sockets.forEach { runCatching { it.close(WebSocketFrame.CloseCode.GoingAway, "bye", false) } }
        sockets.clear()
        stop()
        if (current === this) current = null
    }

    fun clientCount(): Int = sockets.size

    /** New token: every paired phone is signed out immediately. */
    fun resetPairing() {
        pairing.resetToken()
        sockets.forEach { runCatching { it.close(WebSocketFrame.CloseCode.PolicyViolation, "unpaired", false) } }
        sockets.clear()
        fireClients()
    }

    /** Info the TV shows for pairing: addresses, QR link (with token), current PIN. */
    fun info(): JSONObject {
        val (pin, pinExpires) = pairing.currentPin()
        val addrs = addresses()
        val primary = addrs.firstOrNull { it.second == "lan" } ?: addrs.firstOrNull()
        val urls = JSONArray()
        addrs.forEach { (ip, kind) -> urls.put(JSONObject().put("url", "http://$ip:$PORT").put("kind", kind)) }
        return JSONObject()
            .put("running", true)
            .put("port", PORT)
            .put("urls", urls)
            .put("qrUrl", primary?.let { "http://${it.first}:$PORT/#k=${pairing.token()}" } ?: JSONObject.NULL)
            .put("pin", pin)
            .put("pinExpiresAt", pinExpires)
            .put("clients", sockets.size)
    }

    // ---- HTTP --------------------------------------------------------------------------------

    override fun serve(session: IHTTPSession): Response {
        if (!isWebsocketRequested(session)) return super.serve(session)
        val ip = session.remoteIpAddress ?: "?"
        val origin = session.headers["origin"]
        val host = session.headers["host"]
        Log.i(TAG, "websocket request from $ip origin=$origin host=$host ua=${session.headers["user-agent"]?.take(80)}")
        // Defense in depth only (the token is the real check): refuse upgrades that clearly come
        // from some other web site. Missing / "null" origins (home-screen web apps, native
        // clients) are allowed through to the token check.
        if (!originAllowed(origin, host)) {
            Log.w(TAG, "websocket from $ip refused: origin $origin doesn't match host $host")
            return text(Response.Status.FORBIDDEN, "bad origin")
        }
        val res = super.serve(session)
        if (res.status != Response.Status.SWITCH_PROTOCOL) {
            Log.w(TAG, "websocket handshake from $ip failed: ${res.status}")
        }
        return res
    }

    private fun originAllowed(origin: String?, host: String?): Boolean {
        if (origin.isNullOrBlank() || origin == "null" || host.isNullOrBlank()) return true
        val originHost = origin.substringAfter("://", "").substringBefore('/').lowercase()
        if (originHost.isEmpty()) return true
        val h = host.lowercase()
        // Same host, with or without the port (some clients drop the default port).
        return originHost == h || originHost.substringBefore(':') == h.substringBefore(':')
    }

    override fun serveHttp(session: IHTTPSession): Response {
        val uri = session.uri ?: "/"
        return try {
            when {
                session.method == Method.GET && STATIC.containsKey(uri) -> static(uri)
                session.method == Method.POST && uri == "/api/pair" -> pair(session)
                session.method == Method.POST && uri == "/api/open" -> open(session)
                session.method == Method.GET && uri.startsWith("/api/art/") -> artProxy(session, uri.removePrefix("/api/art/"))
                session.method == Method.GET && uri.startsWith("/api/icon/") -> icon(session, uri.removePrefix("/api/icon/"))
                else -> text(Response.Status.NOT_FOUND, "not found")
            }
        } catch (e: Exception) {
            Log.w(TAG, "http error on $uri", e)
            text(Response.Status.INTERNAL_ERROR, "error")
        }
    }

    private fun static(uri: String): Response {
        val (asset, mime) = STATIC.getValue(uri)
        val bytes = app.assets.open(asset).use { it.readBytes() }
        return secure(newFixedLengthResponse(Response.Status.OK, mime, ByteArrayInputStream(bytes), bytes.size.toLong()))
            .also { it.addHeader("Cache-Control", "no-cache") }
    }

    private fun pair(session: IHTTPSession): Response {
        val ip = session.remoteIpAddress ?: "?"
        if (!allowPairAttempt(ip)) return json(Response.Status.lookup(429) ?: Response.Status.FORBIDDEN, JSONObject().put("error", "Too many tries. Wait a minute."))
        val body = HashMap<String, String>()
        session.parseBody(body)
        val raw = body["postData"] ?: return json(Response.Status.BAD_REQUEST, JSONObject().put("error", "Missing body"))
        if (raw.length > 512) return json(Response.Status.BAD_REQUEST, JSONObject().put("error", "Too large"))
        val pin = runCatching { JSONObject(raw).optString("pin") }.getOrNull()
        val token = pairing.redeemPin(pin)
            ?: return json(Response.Status.FORBIDDEN, JSONObject().put("error", "Wrong or expired code. Open the quick panel on the TV for a new one."))
        Log.i(TAG, "phone paired with PIN from $ip")
        return json(Response.Status.OK, JSONObject().put("token", token))
    }

    private fun allowPairAttempt(ip: String): Boolean {
        val now = System.currentTimeMillis()
        val hits = pairHits.getOrPut(ip) { mutableListOf() }
        synchronized(hits) {
            hits.removeAll { now - it > 60_000 }
            if (hits.size >= PAIR_LIMIT_PER_MIN) return false
            hits.add(now)
        }
        return true
    }

    private fun icon(session: IHTTPSession, path: String): Response {
        if (!pairing.checkToken(session.parms["k"])) return text(Response.Status.UNAUTHORIZED, "unauthorized")
        val pkg = path.removeSuffix(".png")
        if (!LauncherBridge.isValidPackage(pkg)) return text(Response.Status.NOT_FOUND, "not found")
        val res = icons.handle("icon/$pkg.png") ?: return text(Response.Status.NOT_FOUND, "not found")
        if (res.statusCode != 200) return text(Response.Status.NOT_FOUND, "not found")
        val bytes = res.data.use { it.readBytes() }
        return newFixedLengthResponse(Response.Status.OK, "image/png", ByteArrayInputStream(bytes), bytes.size.toLong())
            .also { it.addHeader("Cache-Control", "private, max-age=86400") }
    }

    private fun secure(r: Response): Response = r.apply {
        addHeader("Content-Security-Policy", CSP)
        addHeader("X-Content-Type-Options", "nosniff")
        addHeader("Referrer-Policy", "no-referrer")
        addHeader("X-Frame-Options", "DENY")
    }

    private fun text(status: Response.IStatus, msg: String) =
        newFixedLengthResponse(status, NanoHTTPD.MIME_PLAINTEXT, msg)

    private fun json(status: Response.IStatus, obj: JSONObject) =
        newFixedLengthResponse(status, "application/json", obj.toString()).also { it.addHeader("Cache-Control", "no-store") }

    // ---- WebSocket ---------------------------------------------------------------------------

    override fun openWebSocket(handshake: IHTTPSession): WebSocket = Phone(handshake)

    private fun broadcast(msg: JSONObject) {
        val s = msg.toString()
        sockets.forEach { p -> if (p.authed) runCatching { p.send(s) } }
    }

    private fun fireClients() {
        val n = sockets.size
        clientListeners.forEach { runCatching { it(n) } }
    }

    private inner class Phone(handshake: IHTTPSession) : WebSocket(handshake) {
        @Volatile var authed = false
        private val ip = handshake.remoteIpAddress ?: "?"

        override fun onOpen() {
            Log.i(TAG, "websocket open from $ip")
        }

        override fun onClose(code: WebSocketFrame.CloseCode?, reason: String?, initiatedByRemote: Boolean) {
            if (sockets.remove(this)) fireClients()
        }

        override fun onPong(pong: WebSocketFrame?) {}

        override fun onException(e: IOException?) {
            Log.i(TAG, "websocket from $ip ended: ${e?.message}")
            if (sockets.remove(this)) fireClients()
        }

        override fun onMessage(frame: WebSocketFrame) {
            val text = frame.textPayload ?: return
            if (text.length > 4096) return
            val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
            val t = msg.optString("t")
            if (!authed) {
                if (t == "auth" && pairing.checkToken(msg.optString("k"))) {
                    authed = true
                    Log.i(TAG, "remote authed from $ip")
                    sockets.add(this)
                    fireClients()
                    sendJson(hello())
                    sendJson(JSONObject().put("t", "np").put("np", nowPlaying ?: JSONObject.NULL))
                } else {
                    Log.w(TAG, "rejected remote from $ip")
                    sendJson(JSONObject().put("t", "unpaired"))
                    runCatching { close(WebSocketFrame.CloseCode.PolicyViolation, "unpaired", false) }
                }
                return
            }
            when (t) {
                "ping" -> sendJson(JSONObject().put("t", "pong"))
                "key" -> {
                    val k = msg.optString("k")
                    when (msg.optString("a", "tap")) {
                        "down" -> if (!TvControl.keyDown(k)) sendJson(JSONObject().put("t", "nohold"))
                        "up" -> TvControl.keyUp(k, fallbackTap = msg.optBoolean("tapIfNoHold", false))
                        else -> TvControl.key(k)
                    }
                }
                "text" -> TvControl.text(msg.optString("v"))
                "action" -> msg.optString("v").takeIf { it in ACTIONS }?.let { TvControl.action(it) }
                "timer" -> TvControl.sleepTimer(msg.optInt("m", 0).coerceIn(0, 240))
                "launch" -> {
                    val pkg = msg.optString("pkg")
                    if (!TvControl.launch(pkg)) launchDirect(pkg)
                }
                "apps" -> sendJson(JSONObject().put("t", "apps").put("apps", apps()))
                "open" -> {
                    val r = openUrl(msg.optString("url").trim())
                    sendJson(JSONObject().put("t", "opened").put("r", r))
                }
            }
        }

        private fun hello() = JSONObject()
            .put("t", "hello")
            .put("device", Build.MODEL ?: "SHIELD")
            .put("version", BuildConfig.VERSION_NAME)
            .put("tv", TvControl.stateJson())

        fun sendJson(obj: JSONObject) {
            runCatching { send(obj.toString()) }
        }
    }


    // ---- Now playing (Plex session on this Shield, via the homelab API) ----------------------

    private fun pollNowPlaying() {
        if (sockets.isEmpty()) return // nobody watching the phone; don't poll
        val base = homelabPrefs.getString(KEY_API_URL, null) ?: return
        val token = homelabPrefs.getString(KEY_API_TOKEN, null) ?: return
        val conn = (URL("$base/v1/summary").openConnection() as HttpURLConnection).apply {
            connectTimeout = 4000
            readTimeout = 6000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept", "application/json")
        }
        val body = try {
            if (conn.responseCode != 200) return
            conn.inputStream.use { it.readBytes() }.toString(Charsets.UTF_8)
        } finally {
            conn.disconnect()
        }
        val sessions = JSONObject(body).optJSONArray("nowPlaying")
        val mine = sessions?.let { pickThisDevice(it) }
        val np = mine?.let { s ->
            val artRel = s.optString("poster").takeIf { it.isNotEmpty() } ?: s.optString("backdrop").takeIf { it.isNotEmpty() }
            JSONObject()
                .put("title", s.optString("title"))
                .put("subtitle", s.optString("subtitle").takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
                .put("type", s.optString("type"))
                .put("state", s.optString("state", "playing"))
                .put("progress", s.optDouble("progress", 0.0).takeIf { !it.isNaN() } ?: 0.0)
                .put("durationMs", s.optLong("durationMs", 0L))
                .put("art", artRel?.let { "/api/art/" + b64url(it) } ?: JSONObject.NULL)
                .put("at", System.currentTimeMillis())
        }
        val prev = nowPlaying
        nowPlaying = np
        val changed = (prev == null) != (np == null) || (np != null && prev != null &&
            (np.optString("title") != prev.optString("title") || np.optString("subtitle") != prev.optString("subtitle") ||
                np.optString("state") != prev.optString("state") ||
                Math.abs(np.optDouble("progress") - prev.optDouble("progress")) > 0.0001))
        if (changed) broadcast(JSONObject().put("t", "np").put("np", np ?: JSONObject.NULL))
    }

    /** The session whose Plex player is this device (Plex names the Shield after its model). */
    private fun pickThisDevice(sessions: JSONArray): JSONObject? {
        val model = (Build.MODEL ?: "").lowercase()
        var shieldMatch: JSONObject? = null
        for (i in 0 until sessions.length()) {
            val s = sessions.optJSONObject(i) ?: continue
            val player = s.optString("player").lowercase()
            if (player.isEmpty()) continue
            if (model.isNotEmpty() && player == model) return s
            if (shieldMatch == null && player.contains("shield")) shieldMatch = s
        }
        return shieldMatch
    }

    private fun b64url(s: String) =
        Base64.encodeToString(s.toByteArray(), Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    private fun artProxy(session: IHTTPSession, encoded: String): Response {
        if (!pairing.checkToken(session.parms["k"])) return text(Response.Status.UNAUTHORIZED, "unauthorized")
        if (encoded.length > 1500) return text(Response.Status.NOT_FOUND, "not found")
        val res = art.handle("art/$encoded") ?: return text(Response.Status.NOT_FOUND, "not found")
        if (res.statusCode != 200) return text(Response.Status.NOT_FOUND, "not found")
        val bytes = res.data.use { it.readBytes() }
        return newFixedLengthResponse(Response.Status.OK, res.mimeType ?: "image/jpeg", ByteArrayInputStream(bytes), bytes.size.toLong())
            .also { it.addHeader("Cache-Control", "private, max-age=86400") }
    }

    // ---- Send to TV ------------------------------------------------------------------------------

    /**
     * POST /api/open  (Authorization: Bearer <token>)  body: {"url": "..."} or the bare URL.
     * YouTube links go to SmartTube; anything else to whatever app handles the link.
     */
    private fun open(session: IHTTPSession): Response {
        val auth = session.headers["authorization"]?.removePrefix("Bearer ")?.trim()
        if (!pairing.checkToken(auth)) return json(Response.Status.UNAUTHORIZED, JSONObject().put("error", "Not paired"))
        val body = HashMap<String, String>()
        session.parseBody(body)
        val raw = (body["postData"] ?: session.parms["url"] ?: "").trim()
        if (raw.length > MAX_URL + 64) return json(Response.Status.BAD_REQUEST, JSONObject().put("error", "Too long"))
        val candidate = if (raw.startsWith("{")) runCatching { JSONObject(raw).optString("url") }.getOrDefault("") else raw
        // Share sheets sometimes hand over "Title https://..." — take the first URL in the text.
        val urlText = Regex("https?://\\S+").find(candidate)?.value?.trimEnd('.', ',', ')', '"', '\'')
            ?: return json(Response.Status.BAD_REQUEST, JSONObject().put("error", "No link found"))
        val result = openUrl(urlText)
        Log.i(TAG, "send to TV: ${result.optString("opened", "failed")} (${Uri.parse(urlText).host})")
        return json(if (result.optBoolean("ok")) Response.Status.OK else Response.Status.BAD_REQUEST, result)
    }

    fun openUrl(rawUrl: String): JSONObject {
        val uri = runCatching { Uri.parse(rawUrl) }.getOrNull()
        if (uri == null || rawUrl.length > MAX_URL || (uri.scheme != "http" && uri.scheme != "https") || uri.host.isNullOrEmpty()) {
            return JSONObject().put("ok", false).put("error", "Only http(s) links can be opened")
        }
        val pm = app.packageManager
        val yt = youtubeUrl(uri)
        val smartTube = SMARTTUBE.firstOrNull { pkg -> runCatching { pm.getPackageInfo(pkg, 0) }.isSuccess }
        val (target, pkg, label) = when {
            yt != null && smartTube != null -> Triple(yt, smartTube, "SmartTube")
            else -> Triple(uri.toString(), null, null)
        }
        val view = Intent(Intent.ACTION_VIEW, Uri.parse(target)).apply { pkg?.let { setPackage(it) } }
        val handler = if (Build.VERSION.SDK_INT >= 33) {
            pm.resolveActivity(view, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION") pm.resolveActivity(view, 0)
        }
        if (handler?.activityInfo == null) {
            return JSONObject().put("ok", false).put("error", "No app on the TV can open this link")
        }
        val name = label ?: handler.loadLabel(pm)?.toString() ?: "an app"
        if (!TvControl.openUrl(target, pkg)) {
            runCatching { app.startActivity(view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                .onFailure { return JSONObject().put("ok", false).put("error", "Couldn't open it (${it.javaClass.simpleName})") }
        }
        return JSONObject().put("ok", true).put("opened", name)
    }

    /** Canonical watch URL for any YouTube link form, or null if it isn't one. */
    private fun youtubeUrl(uri: Uri): String? {
        val host = uri.host?.lowercase()?.removePrefix("www.")?.removePrefix("m.") ?: return null
        val id = when (host) {
            "youtu.be" -> uri.pathSegments.firstOrNull()
            "youtube.com", "music.youtube.com", "youtube-nocookie.com" -> when {
                uri.path == "/watch" -> uri.getQueryParameter("v")
                uri.pathSegments.size >= 2 && uri.pathSegments[0] in setOf("shorts", "live", "embed", "v") -> uri.pathSegments[1]
                else -> return if (host.endsWith("youtube.com")) uri.toString() else null // channels, playlists: pass through
            }
            else -> return null
        } ?: return null
        if (!YT_ID.matches(id)) return null
        val t = uri.getQueryParameter("t")?.filter { it.isDigit() }?.takeIf { it.isNotEmpty() }
        return "https://www.youtube.com/watch?v=$id" + (t?.let { "&t=$it" } ?: "")
    }

    // ---- Apps --------------------------------------------------------------------------------

    /** Launchable apps, favorites first (from the launcher's saved layout), minus hidden ones. */
    private fun apps(): JSONArray {
        val pm = app.packageManager
        val cfg = runCatching {
            JSONObject(app.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE).getString(KEY_CONFIG, "{}") ?: "{}")
        }.getOrDefault(JSONObject())
        val favs = cfg.optJSONArray("favorites")?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList()
        val hidden = cfg.optJSONArray("hidden")?.let { a -> (0 until a.length()).map { a.optString(it) }.toSet() } ?: emptySet()

        val found = LinkedHashMap<String, String>()
        for (cat in listOf(Intent.CATEGORY_LEANBACK_LAUNCHER, Intent.CATEGORY_LAUNCHER)) {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(cat)
            val list = if (Build.VERSION.SDK_INT >= 33) {
                pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION") pm.queryIntentActivities(intent, 0)
            }
            for (ri in list) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (pkg == app.packageName || pkg in hidden || found.containsKey(pkg)) continue
                found[pkg] = ri.loadLabel(pm)?.toString() ?: pkg
            }
        }
        val favSet = favs.toSet()
        val ordered = favs.filter { found.containsKey(it) } +
            found.keys.filter { it !in favSet }.sortedBy { found[it]!!.lowercase() }
        val out = JSONArray()
        for (pkg in ordered) out.put(JSONObject().put("package", pkg).put("label", found[pkg]).put("fav", pkg in favSet))
        return out
    }

    /** Without adb the app can still start activities while it has a foreground service. */
    private fun launchDirect(pkg: String) {
        if (!LauncherBridge.isValidPackage(pkg)) return
        val pm = app.packageManager
        val intent = pm.getLeanbackLaunchIntentForPackage(pkg) ?: pm.getLaunchIntentForPackage(pkg) ?: return
        runCatching { app.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            .onFailure { Log.w(TAG, "direct launch of $pkg failed", it) }
    }

    // ---- Network -----------------------------------------------------------------------------

    /** (ip, kind) with LAN addresses first, then tailnet (100.64.0.0/10). */
    private fun addresses(): List<Pair<String, String>> = runCatching {
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { nif -> nif.inetAddresses.toList().filterIsInstance<Inet4Address>().map { it to nif.name } }
            .map { (addr, _) ->
                val b = addr.address
                val tailnet = (b[0].toInt() and 0xff) == 100 && (b[1].toInt() and 0xc0) == 64
                addr.hostAddress!! to (if (tailnet) "tailnet" else "lan")
            }
            .distinct()
            .sortedBy { if (it.second == "lan") 0 else 1 }
    }.getOrDefault(emptyList())
}
