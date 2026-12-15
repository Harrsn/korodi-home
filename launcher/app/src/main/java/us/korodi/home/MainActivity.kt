package us.korodi.home

import us.korodi.home.remote.RemoteServer
import us.korodi.home.remote.RemoteService
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader

class MainActivity : ComponentActivity() {

    companion object {
        private const val TAG = "KorodiHome"
        private const val PREFS = "korodi_home"
        private const val KEY_DEV_URL = "dev_url"
        const val EXTRA_DEV_URL = "devUrl"
        private const val KEY_API_URL = "api_url"
        private const val KEY_API_TOKEN = "api_token"
        const val EXTRA_API_URL = "apiUrl"
        const val EXTRA_API_TOKEN = "apiToken"
        private const val MIN_TOKEN_LEN = 32

        const val ASSET_HOST = "appassets.androidplatform.net"
        private const val BUNDLED_URL = "https://$ASSET_HOST/assets/web/index.html"
        private const val BG_COLOR = 0xFF0A0C10.toInt()
        private const val APPS_CHANGED_DEBOUNCE_MS = 500L
    }

    private val prefs by lazy { getSharedPreferences(PREFS, MODE_PRIVATE) }
    private val mainHandler = Handler(Looper.getMainLooper())

    private lateinit var iconHandler: IconPathHandler
    private lateinit var assetLoader: WebViewAssetLoader
    private lateinit var bridge: LauncherBridge
    private var webView: WebView? = null

    /** True only while the top-level page is one of our trusted origins. Read from binder threads. */
    @Volatile
    private var trustedPage = false

    /** Set when the dev server failed this session, so we don't loop retrying it. */
    private var devFallbackActive = false

    private val appsChangedRunnable = Runnable { dispatchJs("onAppsChanged") }

    private val packageReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            intent.data?.schemeSpecificPart?.let { iconHandler.invalidate(it) }
            mainHandler.removeCallbacks(appsChangedRunnable)
            mainHandler.postDelayed(appsChangedRunnable, APPS_CHANGED_DEBOUNCE_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        hideSystemBars()

        handleConfigExtras(intent)

        iconHandler = IconPathHandler(this)
        assetLoader = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/icons/", iconHandler)
            .addPathHandler("/homelab/", HomelabArtHandler(this) { prefs.getString(KEY_API_URL, null) })
            .build()
        bridge = LauncherBridge(
            activity = this,
            isTrusted = { trustedPage },
            devUrl = { activeDevUrl() },
            homelab = { prefs.getString(KEY_API_URL, null) to prefs.getString(KEY_API_TOKEN, null) },
        )

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            // A launcher never finishes on Back; the web UI decides what Back means.
            override fun handleOnBackPressed() = dispatchJs("onBack")
        })

        registerPackageReceiver()
        UpdateInstaller.statusSink = { state, message ->
            val json = org.json.JSONObject().put("state", state).put("message", message ?: org.json.JSONObject.NULL)
            mainHandler.post { dispatchJsEvent("onUpdateStatus", json.toString()) }
        }

        TvControl.addListener(tvListener)
        RemoteServer.clientListeners.add(remoteListener)
        TvControl.init(this)
        RemoteService.start(this)

        if (createWebView()) loadUi()
    }

    private val tvListener: (org.json.JSONObject) -> Unit = { json ->
        mainHandler.post { dispatchJsEvent("onTvState", json.toString()) }
    }

    private val remoteListener: (Int) -> Unit = { n ->
        mainHandler.post { dispatchJsEvent("onRemoteState", org.json.JSONObject().put("clients", n).toString()) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        when {
            handleConfigExtras(intent) -> {
                devFallbackActive = false
                loadUi()
            }
            intent.hasCategory(Intent.CATEGORY_HOME) -> dispatchJs("onHome")
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        when (event.keyCode) {
            // Remote Menu / gamepad Select open the quick panel.
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_BUTTON_SELECT -> {
                if (event.action == KeyEvent.ACTION_UP && webView != null) dispatchJs("onMenu")
                return true
            }
            // Gamepad A behaves like OK (Chromium doesn't treat BUTTON_A as Enter).
            KeyEvent.KEYCODE_BUTTON_A -> {
                val mapped = KeyEvent(
                    event.downTime, event.eventTime, event.action, KeyEvent.KEYCODE_DPAD_CENTER,
                    event.repeatCount, event.metaState, event.deviceId, event.scanCode, event.flags, event.source,
                )
                return super.dispatchKeyEvent(mapped)
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onResume() {
        super.onResume()
        hideSystemBars()
        webView?.onResume()
        dispatchJs("onResume")
    }

    override fun onPause() {
        window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        dispatchJs("onPause")
        webView?.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        UpdateInstaller.statusSink = null
        TvControl.removeListener(tvListener)
        RemoteServer.clientListeners.remove(remoteListener)
        mainHandler.removeCallbacksAndMessages(null)
        runCatching { unregisterReceiver(packageReceiver) }
        destroyWebView()
        super.onDestroy()
    }

    // ---- WebView lifecycle -------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun createWebView(): Boolean {
        val wv = try {
            WebView(this)
        } catch (e: Exception) {
            // Thrown when the WebView provider is missing or disabled (common after a debloat).
            Log.e(TAG, "WebView unavailable", e)
            showWebViewMissing()
            return false
        }

        wv.setBackgroundColor(BG_COLOR)
        wv.isFocusable = true
        wv.isFocusableInTouchMode = true
        wv.isVerticalScrollBarEnabled = false
        wv.isHorizontalScrollBarEnabled = false
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            // The UI is laid out on a fixed 1920x1080 stage and scaled in CSS; the WebView must
            // never zoom, widen the viewport, or apply the system font scale on top of that.
            textZoom = 100
            useWideViewPort = false
            loadWithOverviewMode = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            // The bundled UI is https (appassets); allow it to reach a plain-http LAN API too.
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
        }
        wv.webViewClient = LauncherClient()
        wv.addJavascriptInterface(bridge, "Launcher")

        setContentView(
            wv,
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        wv.requestFocus()
        webView = wv
        return true
    }

    private fun destroyWebView() {
        webView?.let {
            (it.parent as? ViewGroup)?.removeView(it)
            it.stopLoading()
            it.removeJavascriptInterface("Launcher")
            it.destroy()
        }
        webView = null
        trustedPage = false
    }

    private fun loadUi() {
        val url = if (devFallbackActive) BUNDLED_URL else (activeDevUrl() ?: BUNDLED_URL)
        Log.i(TAG, "Loading UI: $url")
        webView?.loadUrl(url)
    }

    private fun showWebViewMissing() {
        val pad = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 48f, resources.displayMetrics).toInt()
        setContentView(TextView(this).apply {
            setBackgroundColor(BG_COLOR)
            setTextColor(0xFFF2F4F8.toInt())
            textSize = 20f
            gravity = Gravity.CENTER
            setPadding(pad, pad, pad, pad)
            text = getString(R.string.webview_missing)
        })
    }

    /** Calls window.__launcher.<event>(payload) with a JSON string argument. */
    private fun dispatchJsEvent(event: String, payload: String) {
        webView?.evaluateJavascript(
            "window.__launcher && typeof window.__launcher.$event === 'function' && " +
                "window.__launcher.$event(JSON.parse(${org.json.JSONObject.quote(payload)}));",
            null,
        )
    }

    private fun dispatchJs(event: String) {
        // Event names are fixed constants from this class, never user input.
        webView?.evaluateJavascript(
            "window.__launcher && typeof window.__launcher.$event === 'function' && window.__launcher.$event();",
            null,
        )
    }

    // ---- Origin policy -----------------------------------------------------------------

    private fun activeDevUrl(): String? = prefs.getString(KEY_DEV_URL, null)

    private fun isTrusted(uri: Uri?): Boolean {
        if (uri == null) return false
        if (uri.scheme == "https" && uri.host == ASSET_HOST) return true
        val dev = activeDevUrl()?.let(Uri::parse) ?: return false
        return !devFallbackActive && sameOrigin(uri, dev)
    }

    private fun sameOrigin(a: Uri, b: Uri): Boolean =
        a.scheme.equals(b.scheme, true) && a.host.equals(b.host, true) && effectivePort(a) == effectivePort(b)

    private fun effectivePort(u: Uri): Int = when {
        u.port != -1 -> u.port
        u.scheme.equals("https", true) -> 443
        else -> 80
    }

    /** Handles adb config extras (devUrl, apiUrl, apiToken). Returns true if any was present. */
    private fun handleConfigExtras(intent: Intent?): Boolean {
        if (intent == null) return false
        val dev = handleDevUrlExtra(intent)
        val api = handleHomelabExtras(intent)
        return dev || api
    }

    /** `--es apiUrl <url|reset> --es apiToken <token>`. */
    private fun handleHomelabExtras(intent: Intent): Boolean {
        val rawUrl = intent.getStringExtra(EXTRA_API_URL)?.trim()
        val rawToken = intent.getStringExtra(EXTRA_API_TOKEN)?.trim()
        if (rawUrl == null && rawToken == null) return false
        intent.removeExtra(EXTRA_API_URL)
        intent.removeExtra(EXTRA_API_TOKEN)

        if (rawUrl.equals("reset", true)) {
            prefs.edit().remove(KEY_API_URL).remove(KEY_API_TOKEN).apply()
            toast("Homelab API cleared")
            return true
        }
        val edit = prefs.edit()
        if (rawUrl != null) {
            val uri = Uri.parse(rawUrl)
            if ((uri.scheme != "http" && uri.scheme != "https") || uri.host.isNullOrEmpty()) {
                toast("Ignored invalid apiUrl")
                return true
            }
            edit.putString(KEY_API_URL, rawUrl.trimEnd('/'))
        }
        if (rawToken != null) {
            if (rawToken.length < MIN_TOKEN_LEN) {
                toast("Ignored apiToken (must be at least $MIN_TOKEN_LEN characters)")
                return true
            }
            edit.putString(KEY_API_TOKEN, rawToken)
        }
        edit.apply()
        toast("Homelab API: ${prefs.getString(KEY_API_URL, null) ?: "url not set"}")
        return true
    }

    /** Handles `--es devUrl <url|reset>`. Returns true if the extra was present. */
    private fun handleDevUrlExtra(intent: Intent): Boolean {
        val raw = intent.getStringExtra(EXTRA_DEV_URL)?.trim() ?: return false
        intent.removeExtra(EXTRA_DEV_URL)

        if (raw.equals("reset", true) || raw.isEmpty()) {
            prefs.edit().remove(KEY_DEV_URL).apply()
            toast(getString(R.string.dev_url_cleared))
            return true
        }

        val uri = Uri.parse(raw)
        val valid = (uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrEmpty()
        if (!valid) {
            toast(getString(R.string.dev_url_invalid))
            return true
        }
        prefs.edit().putString(KEY_DEV_URL, raw).apply()
        toast(getString(R.string.dev_url_set, raw))
        return true
    }

    // ---- Misc --------------------------------------------------------------------------

    private fun registerPackageReceiver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_PACKAGE_ADDED)
            addAction(Intent.ACTION_PACKAGE_REMOVED)
            addAction(Intent.ACTION_PACKAGE_CHANGED)
            addAction(Intent.ACTION_PACKAGE_REPLACED)
            addDataScheme("package")
        }
        ContextCompat.registerReceiver(this, packageReceiver, filter, ContextCompat.RECEIVER_EXPORTED)
    }

    private fun hideSystemBars() {
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_LONG).show()

    private inner class LauncherClient : WebViewClient() {

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            assetLoader.shouldInterceptRequest(request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isTrusted(request.url)) return false
            Log.w(TAG, "Blocked navigation to ${request.url}")
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            trustedPage = isTrusted(url?.let(Uri::parse))
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            Log.e(TAG, "Main frame error ${error.errorCode}: ${error.description} (${request.url})")
            if (activeDevUrl() != null && !devFallbackActive) {
                devFallbackActive = true
                toast(getString(R.string.dev_url_unreachable))
                view.loadUrl(BUNDLED_URL)
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.e(TAG, "Renderer gone (crash=${detail.didCrash()}), rebuilding WebView")
            destroyWebView()
            if (createWebView()) loadUi()
            return true
        }
    }
}
