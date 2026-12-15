package us.korodi.home

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import dadb.AdbKeyPair
import dadb.AdbShellResponse
import dadb.Dadb
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Drives the Shield through its own adbd (network debugging, 127.0.0.1:5555).
 *
 * A normal app can't inject keys into other apps; the adb shell user can. The launcher keeps one
 * authorized adb connection and runs `input` / `cmd` through it. All adb work happens on a single
 * worker thread, so commands execute strictly in order and the connection is never shared.
 *
 * Process-wide singleton: the quick panel uses it now, the phone remote server will reuse it.
 */
object TvControl {
    private const val TAG = "KorodiHome.Tv"
    private const val HOST = "127.0.0.1"
    private const val PORT = 5555
    private const val CONNECT_TIMEOUT_MS = 2_000
    // Long read timeout: the first connect blocks until "Allow debugging" is answered on the TV.
    private const val SOCKET_TIMEOUT_MS = 120_000
    private const val PREFS = "korodi_home_tv"
    private const val KEY_AUTHORIZED = "authorized"
    private const val KEY_TIMER_END = "timer_end"
    private const val MAX_TEXT = 500
    private const val MAX_TIMER_MIN = 240

    // Fast key injector (see inject/Injector.java), started through adb as the shell user.
    private const val INJECT_PORT = 8791
    private const val INJECT_CLASS = "us.korodi.home.inject.Injector"
    private const val INJECT_MATCH = "'us.korodi.home.inject.Injecto[r]'"
    private const val INJECT_LOG = "/data/local/tmp/korodi-inject.log"

    // Tag on the sleep-timer shell's argv so it can be found/killed later. The bracket in the
    // match pattern stops pkill/pgrep from matching their own command line.
    private const val TIMER_TAG = "korodi_sleep_timer"
    private const val TIMER_MATCH = "'korodi_sleep_time[r]'"

    /** Names the web UI / phone remote may send. Anything else is rejected. */
    val KEYS: Map<String, String> = mapOf(
        "up" to "KEYCODE_DPAD_UP", "down" to "KEYCODE_DPAD_DOWN",
        "left" to "KEYCODE_DPAD_LEFT", "right" to "KEYCODE_DPAD_RIGHT",
        "ok" to "KEYCODE_DPAD_CENTER", "back" to "KEYCODE_BACK", "home" to "KEYCODE_HOME",
        "menu" to "KEYCODE_MENU", "recents" to "KEYCODE_APP_SWITCH", "search" to "KEYCODE_SEARCH",
        "playpause" to "KEYCODE_MEDIA_PLAY_PAUSE", "play" to "KEYCODE_MEDIA_PLAY",
        "pause" to "KEYCODE_MEDIA_PAUSE", "stop" to "KEYCODE_MEDIA_STOP",
        "next" to "KEYCODE_MEDIA_NEXT", "prev" to "KEYCODE_MEDIA_PREVIOUS",
        "ff" to "KEYCODE_MEDIA_FAST_FORWARD", "rew" to "KEYCODE_MEDIA_REWIND",
        "del" to "KEYCODE_DEL", "enter" to "KEYCODE_ENTER",
        "sleep" to "KEYCODE_SLEEP", "wake" to "KEYCODE_WAKEUP",
    )

    private val CODES: Map<String, Int> = KEYS.mapValues { KeyEvent.keyCodeFromString(it.value) }

    enum class State(val id: String) {
        /** Never authorized on this install; waiting for the user to enable it. */
        IDLE("idle"),
        /** Nothing listening on 5555: Network debugging is off. */
        OFF("off"),
        /** Connecting; the "Allow debugging?" prompt is (probably) on screen. */
        AUTHORIZING("authorizing"),
        READY("ready"),
        ERROR("error"),
    }

    @Volatile private var state = State.IDLE
    @Volatile private var error: String? = null
    @Volatile private var cec: Boolean? = null

    /** Called (from the worker thread) with a state JSON whenever something changes. */
    private val listeners = CopyOnWriteArraySet<(JSONObject) -> Unit>()
    fun addListener(l: (JSONObject) -> Unit) { listeners.add(l) }
    fun removeListener(l: (JSONObject) -> Unit) { listeners.remove(l) }

    // Injector connection. Guarded by injLock; written from whatever thread sends a key.
    private val injLock = Any()
    private var injSocket: Socket? = null
    private var injOut: OutputStream? = null
    @Volatile private var injReady = false
    @Volatile private var injLastStart = 0L

    private lateinit var app: Context
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "korodi-adb").apply { isDaemon = true } }
    private val pendingKeys = ConcurrentLinkedQueue<String>()
    private val keyDrainQueued = AtomicBoolean(false)
    private var dadb: Dadb? = null // worker thread only

    private val prefs by lazy { app.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }

    fun init(context: Context) {
        if (::app.isInitialized) return
        app = context.applicationContext
        // Reconnect silently only if this install was approved before; never pop the prompt unasked.
        if (prefs.getBoolean(KEY_AUTHORIZED, false)) connect()
    }

    // ---- Public API (any thread) ---------------------------------------------------------

    fun stateJson(message: String? = null): JSONObject {
        val end = prefs.getLong(KEY_TIMER_END, 0L)
        return JSONObject()
            .put("state", state.id)
            .put("error", error ?: JSONObject.NULL)
            .put("cec", cec ?: JSONObject.NULL)
            .put("fastKeys", injReady)
            .put("timerEndsAt", if (end > System.currentTimeMillis()) end else JSONObject.NULL)
            .put("message", message ?: JSONObject.NULL)
    }

    /** Connect (or re-connect) now. Shows the TV's "Allow debugging" prompt on first use. */
    fun connect() = worker.execute {
        closeConnection()
        ensureConnected(interactive = true)
    }

    /** Tap a key (down + up). */
    fun key(name: String?): Boolean {
        val code = KEYS[name ?: return false] ?: return false
        if (injSend("T ${CODES[name]}")) return true
        adbKey(code)
        return true
    }

    /** Press and hold (repeats while held, long-press after 400 ms). Needs the fast injector. */
    fun keyDown(name: String?): Boolean {
        val n = CODES[name ?: return false] ?: return false
        return injSend("D $n")
    }

    /** Release a held key. Without the injector, falls back to a plain tap so the press isn't lost. */
    fun keyUp(name: String?, fallbackTap: Boolean): Boolean {
        val n = CODES[name ?: return false] ?: return false
        if (injSend("U $n")) return true
        return if (fallbackTap) key(name) else false
    }

    private fun adbKey(code: String) {
        pendingKeys.add(code)
        if (keyDrainQueued.compareAndSet(false, true)) {
            worker.execute {
                keyDrainQueued.set(false)
                // Coalesce presses that piled up behind a slow `input` call into one command.
                while (true) {
                    val batch = generateSequence { pendingKeys.poll() }.take(32).toList()
                    if (batch.isEmpty()) break
                    run("input keyevent " + batch.joinToString(" "))
                }
            }
        }
    }

    /** Types text into whatever field has focus on the TV (any text with the injector, ASCII without). */
    fun text(raw: String?): Boolean {
        val full = (raw ?: return false).take(MAX_TEXT).filter { it >= ' ' }
        if (full.isEmpty()) return false
        val b64 = Base64.encodeToString(full.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
        if (injSend("X $b64")) return true
        val clean = full.filter { it in ' '..'~' }
        if (clean.isEmpty()) return false
        // `input text` splits on spaces and turns "%s" into a space.
        val arg = clean.replace(" ", "%s")
        worker.execute { run("input text " + shQuote(arg)) }
        return true
    }

    /** Starts an app through the shell, which works even when the launcher isn't in front. */
    fun launch(pkg: String?): Boolean {
        if (!LauncherBridge.isValidPackage(pkg)) return false
        val comp = resolveLaunchComponent(pkg!!) ?: return false
        worker.execute { run("am start -n " + shQuote(comp.flattenToShortString())) }
        return true
    }

    /** Opens a link via the shell (works while another app is in front). False if adb isn't ready. */
    fun openUrl(url: String, pkg: String?): Boolean {
        if (state != State.READY) return false
        if (pkg != null && !LauncherBridge.isValidPackage(pkg)) return false
        val p = pkg?.let { " -p $it" } ?: ""
        worker.execute { run("am start -a android.intent.action.VIEW -d ${shQuote(url)}$p") }
        return true
    }

    fun action(name: String?): Boolean {
        when (name) {
            "tv_off" -> worker.execute {
                // Shield sleeps; with CEC "turn off TV" enabled the TV follows.
                if (run("input keyevent KEYCODE_SLEEP") != null) notify("TV going to sleep")
            }
            "tv_on", "input_shield" -> worker.execute { oneTouchPlay() }
            else -> return false
        }
        return true
    }

    /** minutes <= 0 cancels. Survives the launcher being killed: the timer runs in its own shell. */
    fun sleepTimer(minutes: Int): Boolean {
        if (minutes > MAX_TIMER_MIN) return false
        worker.execute {
            if (minutes <= 0) {
                run("pkill -f $TIMER_MATCH; true") ?: return@execute
                prefs.edit().putLong(KEY_TIMER_END, 0L).apply()
                notify("Sleep timer off")
                return@execute
            }
            val secs = minutes * 60
            // Pause playback, give apps a moment to save position, then sleep (TV follows via CEC).
            val script = "sleep $secs; input keyevent KEYCODE_MEDIA_PAUSE; sleep 3; input keyevent KEYCODE_SLEEP"
            // Three separate shells on purpose: a shell whose command line contains the timer tag
            // would be matched (and killed) by pkill, and would fool pgrep into a false "running".
            run("pkill -f $TIMER_MATCH; true") ?: return@execute
            run("setsid sh -c ${shQuote(script)} $TIMER_TAG </dev/null >/dev/null 2>&1 &") ?: return@execute
            val r = run("pgrep -f $TIMER_MATCH")
            if (r != null && r.output.isNotBlank()) {
                prefs.edit().putLong(KEY_TIMER_END, System.currentTimeMillis() + secs * 1000L).apply()
                notify("Sleeping in $minutes min")
            } else {
                prefs.edit().putLong(KEY_TIMER_END, 0L).apply()
                notify("Couldn't start the sleep timer")
            }
        }
        return true
    }

    /** Re-checks the timer process (it may have fired or been killed) and pushes fresh state. */
    fun refresh() = worker.execute {
        if (state == State.READY && prefs.getLong(KEY_TIMER_END, 0L) > System.currentTimeMillis()) {
            val r = run("pgrep -f $TIMER_MATCH")
            if (r != null && r.output.isBlank()) prefs.edit().putLong(KEY_TIMER_END, 0L).apply()
        }
        notify(null)
    }


    // ---- Fast injector ---------------------------------------------------------------------

    /** (Re)starts the injector through adb and connects to it. Worker thread. */
    private fun startInjector(d: Dadb) {
        injLastStart = System.currentTimeMillis()
        injClose()
        val secret = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val apk = app.applicationInfo.sourceDir
        // Kill the old one in its own shell: the start command's own command line contains the
        // class name, so a `pkill -f` inside it would match (and kill) that shell too.
        val start = "CLASSPATH=${shQuote(apk)} KORODI_INJECT_SECRET=$secret " +
            "setsid app_process /system/bin $INJECT_CLASS $INJECT_PORT </dev/null >$INJECT_LOG 2>&1 &"
        try {
            d.shell("pkill -f $INJECT_MATCH; true")
            d.shell(start)
        } catch (e: Exception) {
            Log.w(TAG, "injector start failed", e)
            return
        }
        // app_process takes a moment to boot (longer the first time); poll the port.
        repeat(120) {
            Thread.sleep(100)
            if (injConnect(secret)) {
                Log.i(TAG, "fast key injector ready")
                notify(null)
                return
            }
        }
        val why = runCatching { d.shell("tail -n 20 $INJECT_LOG; pgrep -f $INJECT_MATCH || echo '(not running)'").allOutput }.getOrNull()
        Log.w(TAG, "injector didn't come up; using `input` fallback. Injector output:\n$why")
        notify(null)
    }

    private fun injConnect(secret: String): Boolean = synchronized(injLock) {
        runCatching {
            val s = Socket()
            s.connect(InetSocketAddress(HOST, INJECT_PORT), 300)
            s.tcpNoDelay = true
            s.soTimeout = 2000
            val out = s.getOutputStream()
            out.write("$secret\n".toByteArray())
            out.flush()
            val reply = BufferedReader(InputStreamReader(s.getInputStream())).readLine()
            if (reply != "OK") {
                s.close()
                return@runCatching false
            }
            s.soTimeout = 0
            injSocket = s
            injOut = out
            injReady = true
            true
        }.getOrDefault(false)
    }

    /** Sends one injector command. False (and schedules a restart) if the injector is unavailable. */
    private fun injSend(line: String): Boolean {
        if (!injReady) {
            maybeRestartInjector()
            return false
        }
        synchronized(injLock) {
            val out = injOut ?: return false
            return try {
                out.write((line + "\n").toByteArray(Charsets.UTF_8))
                out.flush()
                true
            } catch (e: Exception) {
                Log.w(TAG, "injector connection lost", e)
                injCloseLocked()
                maybeRestartInjector()
                false
            }
        }
    }

    private fun maybeRestartInjector() {
        if (state != State.READY) return
        val now = System.currentTimeMillis()
        if (now - injLastStart < 15_000) return
        injLastStart = now
        worker.execute { dadb?.let { startInjector(it) } }
    }

    private fun injClose() = synchronized(injLock) { injCloseLocked() }

    private fun injCloseLocked() {
        injReady = false
        runCatching { injSocket?.close() }
        injSocket = null
        injOut = null
    }

    // ---- Worker-thread internals ----------------------------------------------------------

    private fun oneTouchPlay() {
        // Wake first (no-op if awake), then ask the TV to switch to us over HDMI-CEC.
        run("input keyevent KEYCODE_WAKEUP") ?: return
        val r = run("cmd hdmi_control onetouchplay 2>&1")
        val out = r?.allOutput?.lowercase().orEmpty()
        val ok = r != null && r.exitCode == 0 && !out.contains("unknown") && !out.contains("error") &&
            !out.contains("not ") && !out.contains("exception")
        cec = ok
        notify(if (ok) "Switched the TV to the Shield" else "Shield is awake. HDMI-CEC input switching isn't available")
    }

    private fun ensureConnected(interactive: Boolean): Dadb? {
        dadb?.let { return it }
        // Background commands don't trigger a fresh prompt; only an explicit connect() does.
        if (!interactive && state != State.READY) {
            notify(null)
            return null
        }
        if (!portOpen()) {
            set(State.OFF, "Network debugging is off")
            return null
        }
        set(State.AUTHORIZING, null)
        return try {
            val d = Dadb.create(HOST, PORT, keyPair(), CONNECT_TIMEOUT_MS, SOCKET_TIMEOUT_MS)
            val r = d.shell("echo korodi-ok")
            check(r.output.trim() == "korodi-ok") { "Unexpected reply: ${r.allOutput.take(120)}" }
            dadb = d
            prefs.edit().putBoolean(KEY_AUTHORIZED, true).apply()
            set(State.READY, null)
            startInjector(d)
            d
        } catch (e: Exception) {
            Log.w(TAG, "adb connect failed", e)
            closeConnection()
            set(State.ERROR, friendly(e))
            null
        }
    }

    /** Runs a shell command; on a dropped connection reconnects once and retries. */
    private fun run(cmd: String): AdbShellResponse? {
        val d = ensureConnected(interactive = false) ?: return null
        return try {
            d.shell(cmd)
        } catch (e: Exception) {
            Log.w(TAG, "adb shell failed, reconnecting", e)
            closeConnection()
            val again = ensureConnected(interactive = true) ?: return null
            runCatching { again.shell(cmd) }.onFailure { Log.w(TAG, "retry failed", it) }.getOrNull()
        }
    }

    private fun keyPair(): AdbKeyPair {
        val dir = File(app.filesDir, "adb").apply { mkdirs() }
        val priv = File(dir, "adbkey")
        val pub = File(dir, "adbkey.pub")
        if (!priv.exists() || !pub.exists()) AdbKeyPair.generate(priv, pub)
        return AdbKeyPair.read(priv, pub)
    }

    private fun portOpen(): Boolean = runCatching {
        Socket().use { it.connect(InetSocketAddress(HOST, PORT), 500) }
        true
    }.getOrDefault(false)

    private fun closeConnection() {
        runCatching { dadb?.close() }
        dadb = null
    }

    private fun set(s: State, err: String?) {
        state = s
        error = err
        notify(null)
    }

    private fun notify(message: String?) {
        val json = stateJson(message)
        for (l in listeners) runCatching { l(json) }
    }

    private fun friendly(e: Exception): String {
        val m = (e.message ?: e.javaClass.simpleName)
        return when {
            e is dadb.AdbAuthException || m.contains("auth", true) -> "Not allowed on the TV. Try again and pick Allow"
            m.contains("timed out", true) || m.contains("timeout", true) -> "No answer to the Allow prompt"
            else -> m.take(140)
        }
    }

    private fun resolveLaunchComponent(pkg: String): ComponentName? {
        val pm = app.packageManager
        val intent = pm.getLeanbackLaunchIntentForPackage(pkg) ?: pm.getLaunchIntentForPackage(pkg)
        return intent?.component ?: intent?.let { i ->
            pm.queryIntentActivities(Intent(i).setPackage(pkg), 0).firstOrNull()?.activityInfo
                ?.let { ComponentName(it.packageName, it.name) }
        }
    }

    private fun shQuote(s: String) = "'" + s.replace("'", "'\\''") + "'"
}
