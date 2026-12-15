package us.korodi.home

import android.content.Context
import android.util.Base64
import android.util.Log
import android.util.LruCache
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Serves homelab artwork from the page's own origin so it is never mixed content:
 *   https://appassets.androidplatform.net/homelab/art/<base64url("/v1/art?...")>
 * The shell fetches the signed URL from the homelab API itself (plain http over the tailnet is fine
 * here) and caches it in memory and on disk. Signed URLs are stable for a day, so the cache key is the
 * signed path. Called on WebView background threads.
 */
class HomelabArtHandler(
    context: Context,
    private val apiUrl: () -> String?,
) : WebViewAssetLoader.PathHandler {

    companion object {
        private const val TAG = "KorodiHome.Art"
        private const val MEM_BYTES = 24 * 1024 * 1024
        private const val DISK_BYTES = 200L * 1024 * 1024
        private const val MAX_IMAGE_BYTES = 6 * 1024 * 1024
        private const val TIMEOUT_MS = 8000
    }

    private data class Entry(val bytes: ByteArray, val type: String)

    private val mem = object : LruCache<String, Entry>(MEM_BYTES) {
        override fun sizeOf(key: String, value: Entry) = value.bytes.size
    }
    private val diskDir = File(context.cacheDir, "homelab-art").apply { mkdirs() }
    @Volatile private var writesSinceTrim = 0

    override fun handle(path: String): WebResourceResponse? {
        if (!path.startsWith("art/")) return notFound()
        val rel = decode(path.removePrefix("art/")) ?: return notFound()
        if (!rel.startsWith("/v1/art?") || rel.length > 1024) return notFound()
        val base = apiUrl() ?: return notFound()

        val key = sha256(rel)
        val entry = mem.get(key) ?: readDisk(key)?.also { mem.put(key, it) } ?: fetch(base + rel)?.also {
            mem.put(key, it)
            writeDisk(key, it)
        } ?: return notFound()

        return WebResourceResponse(
            entry.type, null, 200, "OK",
            mapOf("Cache-Control" to "public, max-age=86400"),
            ByteArrayInputStream(entry.bytes),
        )
    }

    private fun fetch(url: String): Entry? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                instanceFollowRedirects = false
                setRequestProperty("Accept", "image/*")
            }
            if (conn.responseCode != 200) {
                Log.w(TAG, "Art fetch HTTP ${conn.responseCode}")
                return null
            }
            val type = conn.contentType?.substringBefore(';')?.trim() ?: "image/jpeg"
            if (!type.startsWith("image/")) return null
            val out = ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    if (out.size() > MAX_IMAGE_BYTES) return null
                }
            }
            Entry(out.toByteArray(), type)
        } catch (e: Exception) {
            Log.w(TAG, "Art fetch failed: ${e.javaClass.simpleName}")
            null
        } finally {
            conn?.disconnect()
        }
    }

    private fun readDisk(key: String): Entry? = runCatching {
        val f = File(diskDir, key)
        val t = File(diskDir, "$key.type")
        if (!f.isFile || !t.isFile) return null
        f.setLastModified(System.currentTimeMillis())
        Entry(f.readBytes(), t.readText())
    }.getOrNull()

    private fun writeDisk(key: String, e: Entry) {
        runCatching {
            val tmp = File(diskDir, "$key.tmp")
            tmp.writeBytes(e.bytes)
            File(diskDir, "$key.type").writeText(e.type)
            tmp.renameTo(File(diskDir, key))
        }
        if (++writesSinceTrim >= 25) {
            writesSinceTrim = 0
            trimDisk()
        }
    }

    @Synchronized
    private fun trimDisk() {
        val files = diskDir.listFiles { f -> !f.name.endsWith(".type") && !f.name.endsWith(".tmp") } ?: return
        var total = files.sumOf { it.length() }
        if (total <= DISK_BYTES) return
        for (f in files.sortedBy { it.lastModified() }) {
            total -= f.length()
            f.delete()
            File(diskDir, "${f.name}.type").delete()
            if (total <= DISK_BYTES * 3 / 4) break
        }
    }

    private fun decode(b64: String): String? = runCatching {
        String(Base64.decode(b64, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8)
    }.getOrNull()

    private fun sha256(s: String): String =
        MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun notFound() = WebResourceResponse(
        "text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)),
    )
}
