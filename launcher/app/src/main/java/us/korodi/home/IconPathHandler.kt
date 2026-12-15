package us.korodi.home

import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.drawable.Drawable
import android.util.Log
import android.util.LruCache
import android.webkit.WebResourceResponse
import androidx.core.graphics.drawable.toBitmap
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

/**
 * Serves app artwork to the web UI:
 *   https://appassets.androidplatform.net/icons/icon/<package>.png    -> app icon (192x192)
 *   https://appassets.androidplatform.net/icons/banner/<package>.png  -> TV banner (320x180), 404 if none
 * Called on a WebView background thread.
 */
class IconPathHandler(context: Context) : WebViewAssetLoader.PathHandler {

    companion object {
        private const val TAG = "KorodiHome.Icons"
        private const val ICON_PX = 192
        private const val BANNER_W = 320
        private const val BANNER_H = 180
        private const val CACHE_BYTES = 8 * 1024 * 1024
    }

    private val pm: PackageManager = context.applicationContext.packageManager

    private val cache = object : LruCache<String, ByteArray>(CACHE_BYTES) {
        override fun sizeOf(key: String, value: ByteArray) = value.size
    }

    fun invalidate(pkg: String) {
        cache.remove("icon/$pkg")
        cache.remove("banner/$pkg")
    }

    override fun handle(path: String): WebResourceResponse? {
        val kind = path.substringBefore('/', "")
        val pkg = path.substringAfter('/', "").removeSuffix(".png")
        if ((kind != "icon" && kind != "banner") || !LauncherBridge.isValidPackage(pkg)) return notFound()

        val key = "$kind/$pkg"
        val bytes = cache.get(key) ?: render(kind, pkg)?.also { cache.put(key, it) } ?: return notFound()
        return WebResourceResponse(
            "image/png", null, 200, "OK",
            mapOf("Cache-Control" to "no-cache"),
            ByteArrayInputStream(bytes),
        )
    }

    private fun render(kind: String, pkg: String): ByteArray? = try {
        val drawable: Drawable?
        val w: Int
        val h: Int
        if (kind == "banner") {
            drawable = pm.getLeanbackLaunchIntentForPackage(pkg)?.let { pm.getActivityBanner(it) }
                ?: pm.getApplicationBanner(pkg)
            w = BANNER_W; h = BANNER_H
        } else {
            drawable = pm.getApplicationIcon(pkg)
            w = ICON_PX; h = ICON_PX
        }
        drawable?.let { d ->
            ByteArrayOutputStream().use { out ->
                d.toBitmap(w, h, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.PNG, 100, out)
                out.toByteArray()
            }
        }
    } catch (e: PackageManager.NameNotFoundException) {
        null
    } catch (e: Exception) {
        Log.w(TAG, "Failed to render $kind for $pkg", e)
        null
    }

    private fun notFound() = WebResourceResponse(
        "text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)),
    )
}
