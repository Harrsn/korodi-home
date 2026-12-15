package us.korodi.home

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Exposed to the web UI as `window.Launcher`. Methods run on a WebView binder thread.
 * Every method refuses to act unless the current top-level page is a trusted origin.
 */
class LauncherBridge(
    private val activity: Activity,
    private val isTrusted: () -> Boolean,
    private val devUrl: () -> String?,
    private val homelab: () -> Pair<String?, String?>,
) {
    companion object {
        private const val TAG = "KorodiHome.Bridge"
        private const val UI_PREFS = "korodi_home_ui"
        private const val KEY_CONFIG = "config"
        private const val MAX_CONFIG_CHARS = 256 * 1024
        private val PACKAGE_RE = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$")
        private val PLEX_URI_RE =
            Regex("^plex://server://[A-Fa-f0-9-]{8,64}/com\\.plexapp\\.plugins\\.library/library/metadata/\\d{1,12}$")
        private const val PLEX_PACKAGE = "com.plexapp.android"
        private const val EXTRA_START_PLAYBACK = "android.intent.extra.START_PLAYBACK"

        private val SETTINGS_PANELS = mapOf(
            "settings" to Settings.ACTION_SETTINGS,
            "display" to Settings.ACTION_DISPLAY_SETTINGS,
            "sound" to Settings.ACTION_SOUND_SETTINGS,
            "network" to Settings.ACTION_WIFI_SETTINGS,
            "apps" to Settings.ACTION_APPLICATION_SETTINGS,
            "developer" to Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS,
            "about" to Settings.ACTION_DEVICE_INFO_SETTINGS,
            "accessibility" to Settings.ACTION_ACCESSIBILITY_SETTINGS,
        )

        fun isValidPackage(pkg: String?): Boolean = pkg != null && pkg.length <= 255 && PACKAGE_RE.matches(pkg)
    }

    private val pm: PackageManager = activity.packageManager
    private val updater = UpdateInstaller(activity, homelab)
    private val main = Handler(Looper.getMainLooper())
    private val uiPrefs = activity.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE)

    // ---- TV control (adb) ----------------------------------------------------------------

    /** {state, error, cec, timerEndsAt, message}. state: idle | off | authorizing | ready | error */
    @JavascriptInterface
    fun getTvState(): String = if (isTrusted()) TvControl.stateJson().toString() else "{}"

    @JavascriptInterface
    fun tvConnect() { if (isTrusted()) TvControl.connect() }

    @JavascriptInterface
    fun tvRefresh() { if (isTrusted()) TvControl.refresh() }

    @JavascriptInterface
    fun tvKey(name: String?): Boolean = isTrusted() && TvControl.key(name)

    @JavascriptInterface
    fun tvText(text: String?): Boolean = isTrusted() && TvControl.text(text)

    @JavascriptInterface
    fun tvAction(name: String?): Boolean = isTrusted() && TvControl.action(name)

    @JavascriptInterface
    fun tvSleepTimer(minutes: Int): Boolean = isTrusted() && TvControl.sleepTimer(minutes)

    // ---- Phone remote -------------------------------------------------------------------------

    /** {running, urls:[{url,kind}], qrUrl, pin, pinExpiresAt, clients}. qrUrl embeds the token. */
    @JavascriptInterface
    fun getRemoteInfo(): String {
        if (!isTrusted()) return "{}"
        val server = us.korodi.home.remote.RemoteServer.current
            ?: return JSONObject().put("running", false).toString()
        return server.info().toString()
    }

    /** Signs out every paired phone. */
    @JavascriptInterface
    fun remoteResetPairing(): Boolean {
        if (!isTrusted()) return false
        val server = us.korodi.home.remote.RemoteServer.current ?: return false
        server.resetPairing()
        return true
    }

    // ---- Apps ----------------------------------------------------------------------------

    /** JSON array: [{package, label, leanback, hasBanner, system, category}], sorted by label. */
    @JavascriptInterface
    fun getApps(): String {
        if (!isTrusted()) return "[]"
        val apps = LinkedHashMap<String, JSONObject>()

        fun collect(category: String, leanback: Boolean) {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(category)
            for (ri in queryActivities(intent)) {
                val ai = ri.activityInfo ?: continue
                val pkg = ai.packageName
                if (pkg == activity.packageName) continue
                val existing = apps[pkg]
                if (existing != null) {
                    if (leanback) existing.put("leanback", true)
                    continue
                }
                val appInfo = ai.applicationInfo
                apps[pkg] = JSONObject()
                    .put("package", pkg)
                    .put("label", ri.loadLabel(pm).toString())
                    .put("leanback", leanback)
                    .put("hasBanner", ai.banner != 0 || appInfo.banner != 0)
                    .put("system", (appInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0)
                    .put("category", categoryOf(appInfo))
            }
        }

        collect(Intent.CATEGORY_LEANBACK_LAUNCHER, leanback = true)
        collect(Intent.CATEGORY_LAUNCHER, leanback = false)

        val sorted = apps.values.sortedBy { it.optString("label").lowercase() }
        return JSONArray(sorted).toString()
    }

    /** Launches an app by package. Prefers its Leanback entry point. */
    @JavascriptInterface
    fun launch(pkg: String?): Boolean {
        if (!isTrusted() || !isValidPackage(pkg)) return false
        val intent = pm.getLeanbackLaunchIntentForPackage(pkg!!)
            ?: pm.getLaunchIntentForPackage(pkg)
            ?: return false
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        startOnMain(intent)
        return true
    }

    /**
     * Opens a Plex item in the Plex app: play=true resumes playback, false opens its details page.
     * Falls back to just launching Plex if the app rejects the deep link. Returns false only if Plex isn't installed.
     */
    @JavascriptInterface
    fun openPlexItem(uri: String?, play: Boolean): Boolean {
        if (!isTrusted()) return false
        val launch = pm.getLeanbackLaunchIntentForPackage(PLEX_PACKAGE)
            ?: pm.getLaunchIntentForPackage(PLEX_PACKAGE)
            ?: return false
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        if (uri == null || !PLEX_URI_RE.matches(uri)) {
            startOnMain(launch)
            return true
        }
        val deep = Intent(Intent.ACTION_VIEW, Uri.parse(uri))
            .setPackage(PLEX_PACKAGE)
            .putExtra(EXTRA_START_PLAYBACK, play)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        main.post {
            try {
                activity.startActivity(deep)
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "Plex rejected deep link, launching app instead", e)
                runCatching { activity.startActivity(launch) }
            } catch (e: SecurityException) {
                Log.w(TAG, "Not allowed to deep link into Plex", e)
                runCatching { activity.startActivity(launch) }
            }
        }
        return true
    }

    /** Downloads, verifies and installs the latest launcher from the homelab API (system confirm required). */
    @JavascriptInterface
    fun installUpdate(): Boolean {
        if (!isTrusted()) return false
        return updater.start()
    }

    /** Keeps the display awake (ambient mode). The page clears it when ambient ends or times out. */
    @JavascriptInterface
    fun setKeepScreenOn(on: Boolean) {
        if (!isTrusted()) return
        main.post {
            if (on) activity.window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else activity.window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    /** Opens the system App info screen (force stop, clear data, uninstall). */
    @JavascriptInterface
    fun openAppInfo(pkg: String?): Boolean {
        if (!isTrusted() || !isValidPackage(pkg)) return false
        startOnMain(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", pkg, null))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        return true
    }

    @JavascriptInterface
    fun openSettings(): Boolean = openSettingsPanel("settings")

    /** Opens a whitelisted Settings screen; falls back to the Settings root if the device lacks it. */
    @JavascriptInterface
    fun openSettingsPanel(name: String?): Boolean {
        if (!isTrusted()) return false
        val action = SETTINGS_PANELS[name] ?: return false
        var intent = Intent(action)
        if (intent.resolveActivity(pm) == null) intent = Intent(Settings.ACTION_SETTINGS)
        startOnMain(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }

    // ---- Device / network ------------------------------------------------------------------

    /** JSON object describing the device and launcher build. */
    @JavascriptInterface
    fun getDeviceInfo(): String {
        if (!isTrusted()) return "{}"
        return JSONObject()
            .put("manufacturer", Build.MANUFACTURER)
            .put("model", Build.MODEL)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("ip", localIpv4() ?: JSONObject.NULL)
            .put("launcherVersion", BuildConfig.VERSION_NAME)
            .put("devUrl", devUrl() ?: JSONObject.NULL)
            .toString()
    }

    /**
     * JSON: {transport: wifi|ethernet|other|none, ip, vpn, privateDnsActive, privateDnsHost, privateDnsMode}.
     * Private DNS comes from the underlying (non-VPN) network's LinkProperties.
     */
    @JavascriptInterface
    fun getNetworkInfo(): String {
        if (!isTrusted()) return "{}"
        val out = JSONObject()
            .put("transport", "none")
            .put("ip", localIpv4() ?: JSONObject.NULL)
            .put("vpn", false)
            .put("privateDnsActive", false)
            .put("privateDnsHost", JSONObject.NULL)
            .put("privateDnsMode", JSONObject.NULL)
        try {
            val cm = activity.getSystemService(ConnectivityManager::class.java)
            @Suppress("DEPRECATION")
            for (network in cm.allNetworks) {
                val caps = cm.getNetworkCapabilities(network) ?: continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                    out.put("vpn", true)
                    continue
                }
                if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) continue
                out.put(
                    "transport",
                    when {
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                        else -> "other"
                    },
                )
                cm.getLinkProperties(network)?.let { lp ->
                    out.put("privateDnsActive", lp.isPrivateDnsActive)
                    out.put("privateDnsHost", lp.privateDnsServerName ?: JSONObject.NULL)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Network info failed", e)
        }
        runCatching {
            Settings.Global.getString(activity.contentResolver, "private_dns_mode")
        }.getOrNull()?.let { out.put("privateDnsMode", it) }
        return out.toString()
    }

    /** JSON {url, token} for the homelab API, or {} when not configured. Set over adb (apiUrl/apiToken extras). */
    @JavascriptInterface
    fun getHomelab(): String {
        if (!isTrusted()) return "{}"
        val (url, token) = homelab()
        if (url.isNullOrEmpty() || token.isNullOrEmpty()) return "{}"
        return JSONObject().put("url", url).put("token", token).toString()
    }

    // ---- Persisted UI config ---------------------------------------------------------------

    /** The UI's own settings blob (favorites, hidden apps, recents, accent...). Always a JSON object. */
    @JavascriptInterface
    fun getConfig(): String {
        if (!isTrusted()) return "{}"
        return uiPrefs.getString(KEY_CONFIG, null) ?: "{}"
    }

    @JavascriptInterface
    fun setConfig(json: String?): Boolean {
        if (!isTrusted() || json == null || json.length > MAX_CONFIG_CHARS) return false
        return try {
            JSONObject(json) // reject anything that isn't a JSON object
            uiPrefs.edit().putString(KEY_CONFIG, json).apply()
            true
        } catch (e: JSONException) {
            Log.w(TAG, "Rejected invalid config", e)
            false
        }
    }

    // ---- Internals -------------------------------------------------------------------------

    private fun categoryOf(ai: ApplicationInfo): String {
        @Suppress("DEPRECATION")
        if ((ai.flags and ApplicationInfo.FLAG_IS_GAME) != 0) return "game"
        return when (ai.category) {
            ApplicationInfo.CATEGORY_GAME -> "game"
            ApplicationInfo.CATEGORY_VIDEO,
            ApplicationInfo.CATEGORY_AUDIO,
            ApplicationInfo.CATEGORY_IMAGE -> "media"
            else -> "other"
        }
    }

    private fun startOnMain(intent: Intent) {
        main.post {
            try {
                activity.startActivity(intent)
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "No activity for $intent", e)
            } catch (e: SecurityException) {
                Log.w(TAG, "Not allowed to start $intent", e)
            }
        }
    }

    private fun queryActivities(intent: Intent): List<ResolveInfo> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, 0)
        }

    /** First site-local IPv4 on an up, non-loopback interface; falls back to any IPv4 (e.g. tailnet). */
    private fun localIpv4(): String? = runCatching {
        val addrs = NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }
            .filterIsInstance<Inet4Address>()
            .filter { !it.isLoopbackAddress }
        (addrs.firstOrNull { it.isSiteLocalAddress } ?: addrs.firstOrNull())?.hostAddress
    }.getOrNull()
}
