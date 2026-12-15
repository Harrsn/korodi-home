package us.korodi.home

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pulls the latest launcher APK from the homelab API, verifies it, and hands it to PackageInstaller.
 * Android always shows its own "Install" confirmation; nothing installs silently.
 * Status goes to the page as window.__launcher.onUpdateStatus({state, message}).
 */
class UpdateInstaller(
    private val activity: Activity,
    private val homelab: () -> Pair<String?, String?>,
) {
    companion object {
        private const val TAG = "KorodiHome.Update"
        private const val MAX_APK_BYTES = 100L * 1024 * 1024
        private const val TIMEOUT_MS = 15000
        const val ACTION_RESULT = "us.korodi.home.UPDATE_RESULT"

        /** The live page's status sink; set by MainActivity. */
        @Volatile var statusSink: ((String, String?) -> Unit)? = null

        fun report(state: String, message: String? = null) {
            Log.i(TAG, "$state ${message ?: ""}")
            statusSink?.invoke(state, message)
        }
    }

    private val running = AtomicBoolean(false)

    fun start(): Boolean {
        val (base, token) = homelab()
        if (base.isNullOrEmpty() || token.isNullOrEmpty()) return false
        if (!running.compareAndSet(false, true)) return true
        Thread({
            try {
                run(base, token)
            } catch (e: Exception) {
                Log.w(TAG, "Update failed", e)
                report("error", e.message ?: e.javaClass.simpleName)
            } finally {
                running.set(false)
            }
        }, "korodi-update").start()
        return true
    }

    private fun run(base: String, token: String) {
        val pm = activity.packageManager
        if (!pm.canRequestPackageInstalls()) {
            report("permission", "Allow installs: adb shell appops set ${activity.packageName} REQUEST_INSTALL_PACKAGES allow")
            runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
            return
        }

        report("checking")
        val latest = JSONObject(get("$base/v1/launcher/latest", token).toString(Charsets.UTF_8))
        val expectedSha = latest.getString("sha256").lowercase()
        val versionName = latest.getString("versionName")

        report("downloading", versionName)
        val apk = File(activity.cacheDir, "update.apk")
        val actualSha = download("$base/v1/launcher/apk", token, apk)
        if (actualSha != expectedSha) {
            apk.delete()
            throw IllegalStateException("Checksum mismatch, download discarded")
        }

        report("verifying", versionName)
        val info = archiveInfo(pm, apk) ?: throw IllegalStateException("Not a valid APK")
        if (info.packageName != activity.packageName) throw IllegalStateException("APK is for ${info.packageName}")
        val current = pm.getPackageInfo(activity.packageName, 0)
        if (versionCode(info) <= versionCode(current)) {
            apk.delete()
            report("current", current.versionName)
            return
        }

        report("installing", versionName)
        val installer = pm.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(activity.packageName)
            setSize(apk.length())
        }
        val sessionId = installer.createSession(params)
        installer.openSession(sessionId).use { session ->
            session.openWrite("base.apk", 0, apk.length()).use { out ->
                apk.inputStream().use { it.copyTo(out) }
                session.fsync(out)
            }
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
            val callback = PendingIntent.getBroadcast(
                activity, sessionId,
                Intent(activity, UpdateReceiver::class.java).setAction(ACTION_RESULT),
                flags,
            )
            session.commit(callback.intentSender)
        }
        apk.delete()
    }

    private fun open(url: String, token: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            instanceFollowRedirects = false
            setRequestProperty("Authorization", "Bearer $token")
        }

    private fun get(url: String, token: String): ByteArray {
        val c = open(url, token)
        try {
            if (c.responseCode == 404) throw IllegalStateException("No release published on the API")
            if (c.responseCode != 200) throw IllegalStateException("API returned HTTP ${c.responseCode}")
            return c.inputStream.use { it.readBytes() }
        } finally {
            c.disconnect()
        }
    }

    /** Streams to [dest] and returns the hex SHA-256. */
    private fun download(url: String, token: String, dest: File): String {
        val c = open(url, token)
        try {
            if (c.responseCode != 200) throw IllegalStateException("APK download returned HTTP ${c.responseCode}")
            val digest = MessageDigest.getInstance("SHA-256")
            var total = 0L
            c.inputStream.use { input ->
                FileOutputStream(dest).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > MAX_APK_BYTES) throw IllegalStateException("APK too large")
                        digest.update(buf, 0, n)
                        out.write(buf, 0, n)
                    }
                    out.fd.sync()
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        } finally {
            c.disconnect()
        }
    }

    private fun archiveInfo(pm: PackageManager, apk: File): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageArchiveInfo(apk.path, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageArchiveInfo(apk.path, 0)
        }

    private fun versionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode
        else @Suppress("DEPRECATION") info.versionCode.toLong()
}

/** Receives PackageInstaller results: shows the system confirm screen, or reports failure. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirm != null) {
                    UpdateInstaller.report("confirm")
                    context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
            PackageInstaller.STATUS_SUCCESS -> UpdateInstaller.report("installed")
            else -> UpdateInstaller.report(
                "error",
                intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "Install failed ($status)",
            )
        }
    }
}
