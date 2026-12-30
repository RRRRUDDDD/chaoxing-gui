package com.chaoxing.gui.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private lateinit var loadingContainer: LinearLayout
    private lateinit var loadingText: TextView
    private lateinit var errorContainer: LinearLayout
    private lateinit var errorTitle: TextView
    private lateinit var errorLogScroll: ScrollView
    private lateinit var errorLogView: TextView
    private lateinit var webBridge: AndroidWebBridge

    private val mainHandler = Handler(Looper.getMainLooper())
    private val probeExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "chaoxing-health-probe").apply { isDaemon = true }
    }
    private val downloadExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "chaoxing-webview-download").apply { isDaemon = true }
    }
    private val destroyed = AtomicBoolean(false)
    private val probeGeneration = AtomicInteger(0)
    @Volatile
    private var activeProbeFuture: Future<*>? = null
    @Volatile
    private var loadedPort: Int = 0
    @Volatile
    private var loadedLaunchToken: String = ""
    @Volatile
    private var currentPageUrl: String? = null
    @Volatile
    private var mainFrameLoadFailed: Boolean = false
    @Volatile
    private var clearHistoryAfterAuth: Boolean = false
    private var pendingRestoreRoute: String? = null
    private var lastBackPressAt: Long = 0L
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraOutputUri: Uri? = null

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = pendingFilePathCallback
            val cameraUri = pendingCameraOutputUri
            pendingFilePathCallback = null
            pendingCameraOutputUri = null
            if (callback == null) return@registerForActivityResult

            val uris = extractChooserResultUris(result.resultCode, result.data, cameraUri)
            try {
                callback.onReceiveValue(uris)
            } catch (_: Exception) {
                // Ignore if WebView was already torn down
            }
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            dispatchShellChangedEvent()
        }

    private val legacyStoragePermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            dispatchShellChangedEvent()
        }

    companion object {
        private const val STARTUP_TIMEOUT_MS = 60_000L
        private const val POLL_INTERVAL_MS = 250L
        private const val PREFS_NAME = "chaoxing_android_prefs"
        private const val KEY_NOTIFICATION_REQUESTED = "notification_permission_requested"
        private const val KEY_SAVED_ROUTE = "saved_spa_route"
        private const val KEY_LAST_APK_UPDATE_TIME = "last_apk_update_time"
        private const val SESSION_COOKIE_NAME = "cx_android_session"
        private const val SESSION_COOKIE_MAX_AGE_SEC = 7 * 24 * 3600
        private const val DARK_BG_COLOR = "#0F172A"
        private const val LIGHT_BG_COLOR = "#F8FAFC"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingRestoreRoute = savedInstanceState?.getString(KEY_SAVED_ROUTE)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                } else {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
        }
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        buildLayout()
        applyEdgeToEdgeInsets()
        applySystemBarTheme(isDark = isSystemNightMode())
        configureWebView()
        registerBackHandler()
        requestNotificationPermissionOnceOnFirstLaunch()
        bootAndConnect(forceRestart = false)
    }

    private fun isSystemNightMode(): Boolean {
        val uiMode = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return uiMode == Configuration.UI_MODE_NIGHT_YES
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        extractRestorableRoute(currentPageUrl)?.let { route ->
            outState.putString(KEY_SAVED_ROUTE, route)
        }
    }

    override fun onResume() {
        super.onResume()
        if (::webView.isInitialized) {
            webView.onResume()
        }
        val snapshot = ServerService.snapshot()
        val serverMatchesLoaded =
            snapshot.status == ServerService.Status.RUNNING &&
            snapshot.port > 0 &&
            snapshot.launchToken.isNotEmpty() &&
            loadedPort == snapshot.port &&
            loadedLaunchToken == snapshot.launchToken &&
            !mainFrameLoadFailed &&
            AndroidWebBridge.isOriginAllowed(currentPageUrl, snapshot.port)

        if (!serverMatchesLoaded) {
            if (loadingContainer.visibility != View.VISIBLE || snapshot.status != ServerService.Status.STARTING) {
                bootAndConnect(forceRestart = false)
            }
        } else if (webView.visibility == View.VISIBLE) {
            dispatchShellChangedEvent()
        }
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.onPause()
        }
        super.onPause()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val snapshot = ServerService.snapshot()
        if (
            snapshot.status == ServerService.Status.RUNNING &&
            snapshot.port > 0 &&
            loadedPort == snapshot.port &&
            loadedLaunchToken == snapshot.launchToken &&
            !mainFrameLoadFailed &&
            webView.visibility == View.VISIBLE &&
            AndroidWebBridge.isOriginAllowed(currentPageUrl, snapshot.port)
        ) {
            return
        }
        bootAndConnect(forceRestart = false)
    }

    private fun buildLayout() {
        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor(DARK_BG_COLOR))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        webView = WebView(this).apply {
            visibility = View.INVISIBLE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        rootLayout.addView(webView)

        loadingContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(32), dp(32), dp(32), dp(32))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        val spinner = ProgressBar(this)
        loadingText = TextView(this).apply {
            text = "正在启动本地学习通后端引擎…"
            setTextColor(Color.parseColor("#E2E8F0"))
            textSize = 15f
            gravity = Gravity.CENTER
            setPadding(0, dp(16), 0, 0)
        }
        loadingContainer.addView(spinner)
        loadingContainer.addView(loadingText)
        rootLayout.addView(loadingContainer)

        errorContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(20), dp(40), dp(20), dp(20))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        errorTitle = TextView(this).apply {
            text = "本地后端启动失败"
            setTextColor(Color.parseColor("#F87171"))
            textSize = 18f
            setTypeface(typeface, Typeface.BOLD)
        }
        val buttonRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(12), 0, dp(12))
        }
        val retryBtn = Button(this).apply {
            text = "重试启动"
            setOnClickListener { bootAndConnect(forceRestart = true) }
        }
        val copyBtn = Button(this).apply {
            text = "复制日志"
            setOnClickListener {
                val cm = getSystemService(ClipboardManager::class.java)
                cm?.setPrimaryClip(ClipData.newPlainText("chaoxing_android_log", errorLogView.text))
                Toast.makeText(this@MainActivity, "已复制末尾 4KB 日志", Toast.LENGTH_SHORT).show()
            }
        }
        buttonRow.addView(retryBtn)
        buttonRow.addView(copyBtn)

        errorLogScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f,
            )
            setBackgroundColor(Color.parseColor("#1E293B"))
            setPadding(dp(12), dp(12), dp(12), dp(12))
        }
        errorLogView = TextView(this).apply {
            setTextColor(Color.parseColor("#CBD5E1"))
            textSize = 12f
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
        }
        errorLogScroll.addView(errorLogView)

        errorContainer.addView(errorTitle)
        errorContainer.addView(buttonRow)
        errorContainer.addView(errorLogScroll)
        rootLayout.addView(errorContainer)

        setContentView(rootLayout)
    }

    private fun applyEdgeToEdgeInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(rootLayout)
    }

    internal fun applySystemBarTheme(isDark: Boolean) {
        val bgColor = Color.parseColor(if (isDark) DARK_BG_COLOR else LIGHT_BG_COLOR)
        rootLayout.setBackgroundColor(bgColor)
        window.decorView.setBackgroundColor(bgColor)
        if (::loadingText.isInitialized) {
            loadingText.setTextColor(Color.parseColor(if (isDark) "#E2E8F0" else "#1E293B"))
        }
        if (::errorTitle.isInitialized) {
            errorTitle.setTextColor(Color.parseColor(if (isDark) "#F87171" else "#B91C1C"))
        }
        if (::errorLogScroll.isInitialized) {
            errorLogScroll.setBackgroundColor(Color.parseColor(if (isDark) "#1E293B" else "#E2E8F0"))
        }
        if (::errorLogView.isInitialized) {
            errorLogView.setTextColor(Color.parseColor(if (isDark) "#CBD5E1" else "#0F172A"))
        }
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = if (!isDark && Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
            // API 26 lacks light navigation bar icons; add a subtle scrim so white icons stay readable.
            Color.argb(77, 0, 0, 0)
        } else {
            Color.TRANSPARENT
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    internal fun isCurrentWebViewOriginAllowed(): Boolean {
        val url = webView.url ?: currentPageUrl
        return AndroidWebBridge.isOriginAllowed(url, loadedPort)
    }

    internal fun dispatchShellChangedEvent() {
        mainHandler.post {
            if (destroyed.get() || isFinishing || isDestroyed) return@post
            if (!isCurrentWebViewOriginAllowed()) return@post
            try {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('cx-android-shell-changed'))",
                    null,
                )
            } catch (_: Exception) {
                // Best-effort event notification
            }
        }
    }

    internal fun reauthenticateFromBridge(): String {
        val snapshot = ServerService.snapshot()
        if (
            snapshot.status == ServerService.Status.RUNNING &&
            snapshot.port > 0 &&
            snapshot.port == loadedPort &&
            snapshot.launchToken.isNotEmpty()
        ) {
            val origin = "http://${snapshot.host}:${snapshot.port}"
            val cookieValue =
                "$SESSION_COOKIE_NAME=${snapshot.launchToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=$SESSION_COOKIE_MAX_AGE_SEC"
            try {
                val cm = CookieManager.getInstance()
                cm.setCookie(origin, cookieValue)
                cm.flush()
                loadedLaunchToken = snapshot.launchToken
                return """{"ok":true,"reauthenticated":true}"""
            } catch (e: Exception) {
                LogTailer.append(this, "MainActivity", "Cookie reauth failed: ${e.message}")
            }
        }
        mainHandler.post {
            if (!destroyed.get() && !isFinishing && !isDestroyed) {
                pendingRestoreRoute = extractRestorableRoute(currentPageUrl) ?: pendingRestoreRoute
                bootAndConnect(forceRestart = false)
            }
        }
        return """{"ok":false,"reloading":true}"""
    }

    internal fun requestNotificationPermissionFromBridge() {
        mainHandler.post {
            if (destroyed.get() || isFinishing || isDestroyed) return@post
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                openAppNotificationSettings()
                return@post
            }
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                dispatchShellChangedEvent()
                return@post
            }
            val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            val alreadyAsked = prefs.getBoolean(KEY_NOTIFICATION_REQUESTED, false)
            val canShowRationale = ActivityCompat.shouldShowRequestPermissionRationale(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            )
            if (alreadyAsked && !canShowRationale) {
                openAppNotificationSettings()
                return@post
            }
            prefs.edit().putBoolean(KEY_NOTIFICATION_REQUESTED, true).apply()
            try {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } catch (_: Exception) {
                openAppNotificationSettings()
            }
        }
    }

    internal fun requestLegacyStoragePermissionFromBridge() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return
        mainHandler.post {
            if (destroyed.get() || isFinishing || isDestroyed) return@post
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.WRITE_EXTERNAL_STORAGE,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                try {
                    legacyStoragePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                } catch (_: Exception) {
                    // Best-effort legacy permission request
                }
            }
        }
    }

    private fun openAppNotificationSettings() {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        }
        try {
            startActivity(intent)
        } catch (_: Exception) {
            try {
                startActivity(
                    Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:$packageName"),
                    ),
                )
            } catch (_: Exception) {
                // Ignore if settings cannot be opened
            }
        }
    }

    private fun requestNotificationPermissionOnceOnFirstLaunch() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) return

        val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        if (prefs.getBoolean(KEY_NOTIFICATION_REQUESTED, false)) return
        prefs.edit().putBoolean(KEY_NOTIFICATION_REQUESTED, true).apply()
        try {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } catch (_: Exception) {
            // Non-blocking first-launch request
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
        }
        clearWebViewCacheIfApkUpdated()

        webBridge = AndroidWebBridge(
            activity = this,
            originValidator = { AndroidWebBridge.isOriginAllowed(currentPageUrl, loadedPort) },
        )
        webView.addJavascriptInterface(webBridge, "cxAndroid")
        webView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            handleWebViewDownload(url, contentDisposition, mimeType)
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                cancelPendingFileChooser()
                if (filePathCallback == null) {
                    return false
                }
                pendingFilePathCallback = filePathCallback

                val chooserIntent = buildFileChooserIntent(fileChooserParams)
                return try {
                    fileChooserLauncher.launch(chooserIntent)
                    true
                } catch (_: Exception) {
                    cancelPendingFileChooser()
                    Toast.makeText(this@MainActivity, "无法打开系统文件选择器", Toast.LENGTH_SHORT).show()
                    true
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                if (isAllowedLocalUri(uri)) {
                    return false
                }
                openExternalUrl(uri)
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                mainFrameLoadFailed = false
                currentPageUrl = url
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                currentPageUrl = url
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                currentPageUrl = url
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                currentPageUrl = url
                if (!mainFrameLoadFailed && AndroidWebBridge.isOriginAllowed(url, loadedPort)) {
                    if (clearHistoryAfterAuth && url != null && !url.contains("/__android_auth")) {
                        clearHistoryAfterAuth = false
                        view?.clearHistory()
                    }
                    loadingContainer.visibility = View.GONE
                    errorContainer.visibility = View.GONE
                    webView.visibility = View.VISIBLE
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?,
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    mainFrameLoadFailed = true
                    val desc = error?.description?.toString() ?: "WebView 加载失败"
                    showError("页面加载失败：$desc")
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?,
            ): Boolean {
                val crashed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    detail?.didCrash() == true
                } else {
                    false
                }
                LogTailer.append(
                    this@MainActivity,
                    "MainActivity",
                    "WebView render process gone (didCrash=$crashed); recreating WebView while preserving ServerService",
                )
                if (destroyed.get() || isFinishing || isDestroyed) {
                    return true
                }
                recreateWebViewAfterRenderCrash()
                return true
            }
        }
    }

    private fun recreateWebViewAfterRenderCrash() {
        pendingRestoreRoute = extractRestorableRoute(currentPageUrl) ?: pendingRestoreRoute
        val oldWebView = webView
        try {
            oldWebView.removeJavascriptInterface("cxAndroid")
            oldWebView.stopLoading()
            rootLayout.removeView(oldWebView)
            oldWebView.destroy()
        } catch (_: Exception) {
            // Best-effort teardown of crashed renderer
        }

        loadedPort = 0
        loadedLaunchToken = ""
        currentPageUrl = null
        mainFrameLoadFailed = false

        webView = WebView(this).apply {
            visibility = View.INVISIBLE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        rootLayout.addView(webView, 0)
        configureWebView()
        bootAndConnect(forceRestart = false)
    }

    private fun extractRestorableRoute(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val uri = try {
            Uri.parse(url)
        } catch (_: Exception) {
            return null
        }
        if (uri.scheme != "http" || uri.host != "127.0.0.1") return null
        val path = uri.encodedPath ?: return null
        if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/__android_auth")) {
            return null
        }
        val query = uri.encodedQuery?.let { "?$it" }.orEmpty()
        val fragment = uri.encodedFragment?.let { "#$it" }.orEmpty()
        return "$path$query$fragment"
    }

    private fun buildFileChooserIntent(params: WebChromeClient.FileChooserParams?): Intent {
        val allowMultiple = params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val rawAcceptTypes = params?.acceptTypes
            ?.flatMap { it.split(",") }
            ?.map { it.trim() }
            ?.filter { it.isNotEmpty() }
            .orEmpty()

        val resolvedMimeTypes = linkedSetOf<String>()
        var forceWildcard = false
        for (entry in rawAcceptTypes) {
            if (entry == "*/*") {
                forceWildcard = true
                break
            }
            if (entry.contains('/')) {
                resolvedMimeTypes.add(entry)
            } else if (entry.startsWith('.')) {
                val ext = entry.removePrefix(".").lowercase()
                val mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                when {
                    ext == "json" -> {
                        // Many Android file managers mislabel .json as text/plain or octet-stream
                        forceWildcard = true
                    }
                    ext == "md" || ext == "txt" || ext == "log" || ext == "csv" -> {
                        forceWildcard = true
                    }
                    !mapped.isNullOrBlank() -> resolvedMimeTypes.add(mapped)
                    else -> forceWildcard = true
                }
            } else {
                forceWildcard = true
            }
        }

        val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            if (allowMultiple) {
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            when {
                forceWildcard || resolvedMimeTypes.isEmpty() -> {
                    type = "*/*"
                }
                resolvedMimeTypes.size == 1 -> {
                    type = resolvedMimeTypes.first()
                }
                else -> {
                    type = "*/*"
                    putExtra(Intent.EXTRA_MIME_TYPES, resolvedMimeTypes.toTypedArray())
                }
            }
        }
        val title = params?.title?.toString()?.takeIf { it.isNotBlank() } ?: "选择文件"
        val wantsImage = resolvedMimeTypes.any { it.startsWith("image/", ignoreCase = true) }
        val captureEnabled = params?.isCaptureEnabled == true

        if (captureEnabled && (wantsImage || resolvedMimeTypes.isEmpty())) {
            val captureIntent = createCameraCaptureIntent()
            if (captureIntent != null) {
                val chooser = Intent.createChooser(intent, title)
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(captureIntent))
                return chooser
            }
        }
        return Intent.createChooser(intent, title)
    }

    private fun createCameraCaptureIntent(): Intent? {
        return try {
            val shareCacheDir = File(cacheDir, "share").apply { mkdirs() }
            val photoFile = File(shareCacheDir, "capture_${System.currentTimeMillis()}.jpg")
            val photoUri = FileProvider.getUriForFile(
                this,
                "$packageName.fileprovider",
                photoFile,
            )
            pendingCameraOutputUri = photoUri
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } catch (_: Exception) {
            pendingCameraOutputUri = null
            null
        }
    }

    private fun handleWebViewDownload(url: String?, contentDisposition: String?, mimeType: String?) {
        val rawUrl = url?.trim().orEmpty()
        if (rawUrl.isEmpty()) return

        if (rawUrl.startsWith("data:", ignoreCase = true)) {
            val suggestedName = guessDownloadFilename(rawUrl, contentDisposition, mimeType)
            downloadExecutor.execute {
                val resultJson = webBridge.saveBase64File(suggestedName, mimeType, rawUrl, "downloads")
                notifyDownloadResult(resultJson)
            }
            return
        }

        val uri = try {
            Uri.parse(rawUrl)
        } catch (_: Exception) {
            return
        }
        if (!isAllowedLocalUri(uri)) {
            openExternalUrl(uri)
            return
        }

        val token = loadedLaunchToken
        val fallbackName = guessDownloadFilename(rawUrl, contentDisposition, mimeType)
        mainHandler.post {
            if (!destroyed.get()) {
                Toast.makeText(this, "正在保存：$fallbackName", Toast.LENGTH_SHORT).show()
            }
        }
        downloadExecutor.execute {
            try {
                val conn = (URL(rawUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    if (token.isNotEmpty()) {
                        setRequestProperty("X-Auth-Token", token)
                        setRequestProperty("Cookie", "$SESSION_COOKIE_NAME=$token")
                    }
                }
                try {
                    val code = conn.responseCode
                    if (code !in 200..299) {
                        throw IllegalStateException("HTTP $code")
                    }
                    val serverDisp = conn.getHeaderField("Content-Disposition") ?: contentDisposition
                    val serverMime = conn.contentType?.substringBefore(';')?.trim()?.takeIf { it.isNotEmpty() }
                        ?: mimeType
                        ?: "application/octet-stream"
                    val resolvedName = guessDownloadFilename(rawUrl, serverDisp, serverMime)
                    val displayPath = conn.inputStream.use { input ->
                        webBridge.saveStreamToDownloads(resolvedName, serverMime, input)
                    }
                    mainHandler.post {
                        if (!destroyed.get()) {
                            Toast.makeText(this, "已保存到 $displayPath", Toast.LENGTH_LONG).show()
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (e: Exception) {
                LogTailer.append(this, "MainActivity", "WebView stream download failed: ${e.message}")
                mainHandler.post {
                    if (!destroyed.get()) {
                        Toast.makeText(this, "下载失败：${e.message ?: "请重试"}", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
    }

    private fun notifyDownloadResult(resultJson: String) {
        try {
            val obj = JSONObject(resultJson)
            val ok = obj.optBoolean("ok", false)
            val msg = if (ok) {
                "已保存到 ${obj.optString("displayPath", "下载目录")}"
            } else {
                "下载失败：${obj.optString("error", "未知错误")}"
            }
            mainHandler.post {
                if (!destroyed.get()) {
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                }
            }
        } catch (_: Exception) {
            // Ignore malformed status toast
        }
    }

    private fun guessDownloadFilename(url: String, contentDisposition: String?, mimeType: String?): String {
        if (!contentDisposition.isNullOrBlank()) {
            val starMatch = Regex("""filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)""").find(contentDisposition)
            if (starMatch != null) {
                val decoded = try {
                    URLDecoder.decode(starMatch.groupValues[1].trim(), StandardCharsets.UTF_8.name())
                } catch (_: Exception) {
                    starMatch.groupValues[1].trim()
                }
                if (decoded.isNotBlank()) return decoded
            }
            val quotedMatch = Regex("""filename\s*=\s*"([^"]+)"""").find(contentDisposition)
            if (quotedMatch != null && quotedMatch.groupValues[1].isNotBlank()) {
                return quotedMatch.groupValues[1].trim()
            }
        }
        return URLUtil.guessFileName(url, contentDisposition, mimeType)
    }

    private fun extractChooserResultUris(
        resultCode: Int,
        data: Intent?,
        cameraOutputUri: Uri? = null,
    ): Array<Uri>? {
        if (resultCode != RESULT_OK) return null
        if (data == null) {
            return cameraOutputUri?.let { arrayOf(it) }
        }
        val clipData = data.clipData
        if (clipData != null && clipData.itemCount > 0) {
            val uris = ArrayList<Uri>(clipData.itemCount)
            for (i in 0 until clipData.itemCount) {
                clipData.getItemAt(i)?.uri?.let { uris.add(it) }
            }
            if (uris.isNotEmpty()) {
                return uris.toTypedArray()
            }
        }
        data.data?.let { return arrayOf(it) }
        val parsed = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
        if (parsed != null && parsed.isNotEmpty()) return parsed
        return cameraOutputUri?.let { arrayOf(it) }
    }

    private fun cancelPendingFileChooser() {
        val pending = pendingFilePathCallback
        pendingFilePathCallback = null
        pendingCameraOutputUri = null
        try {
            pending?.onReceiveValue(null)
        } catch (_: Exception) {
            // Ignore
        }
    }

    private fun isAllowedLocalUri(uri: Uri): Boolean {
        val port = loadedPort
        if (port <= 0) return false
        return uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == port
    }

    private fun clearWebViewCacheIfApkUpdated() {
        try {
            val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                packageManager.getPackageInfo(packageName, 0)
            }
            val updateTime = pkgInfo.lastUpdateTime
            val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            if (prefs.getLong(KEY_LAST_APK_UPDATE_TIME, -1L) != updateTime) {
                webView.clearCache(true)
                prefs.edit().putLong(KEY_LAST_APK_UPDATE_TIME, updateTime).apply()
            }
        } catch (_: Exception) {
            // Best-effort cache invalidation on APK upgrade
        }
    }

    private fun openExternalUrl(uri: Uri) {
        val scheme = uri.scheme?.lowercase().orEmpty()
        val allowed = setOf("http", "https", "mailto", "tel")
        if (scheme == "intent") {
            val fallbackUrl = try {
                Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
                    .getStringExtra("browser_fallback_url")
            } catch (_: Exception) {
                null
            }
            val fallbackUri = fallbackUrl?.let {
                try {
                    Uri.parse(it)
                } catch (_: Exception) {
                    null
                }
            }
            if (fallbackUri != null && fallbackUri.scheme?.lowercase() in setOf("http", "https")) {
                openExternalUrl(fallbackUri)
                return
            }
            Toast.makeText(this, "已拦截不安全的外部跳转协议", Toast.LENGTH_SHORT).show()
            return
        }
        if (scheme !in allowed) {
            Toast.makeText(this, "不支持打开该类型链接", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
            Toast.makeText(this, "无法打开链接: $uri", Toast.LENGTH_SHORT).show()
        }
    }

    private fun registerBackHandler() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (webView.visibility == View.VISIBLE) {
                        webView.evaluateJavascript(
                            "(function(){try{return typeof window.__cxHandleBack==='function'&&Boolean(window.__cxHandleBack());}catch(e){return false;}})()",
                        ) { raw ->
                            if (destroyed.get() || isFinishing || isDestroyed) return@evaluateJavascript
                            if (raw?.trim() == "true") {
                                return@evaluateJavascript
                            }
                            if (webView.visibility == View.VISIBLE && webView.canGoBack()) {
                                webView.goBack()
                                return@evaluateJavascript
                            }
                            handleDoubleBackToExit()
                        }
                        return
                    }
                    handleDoubleBackToExit()
                }
            },
        )
    }

    private fun handleDoubleBackToExit() {
        val now = System.currentTimeMillis()
        if (now - lastBackPressAt < 2000L) {
            moveTaskToBack(true)
        } else {
            lastBackPressAt = now
            val showingError = ::errorContainer.isInitialized && errorContainer.visibility == View.VISIBLE
            val running = !showingError && ServerService.snapshot().status == ServerService.Status.RUNNING
            val hint = if (running) {
                "再按一次返回桌面（后台服务继续运行）"
            } else {
                "再按一次返回桌面"
            }
            Toast.makeText(this@MainActivity, hint, Toast.LENGTH_SHORT).show()
        }
    }

    private fun cancelActiveProbe() {
        probeGeneration.incrementAndGet()
        activeProbeFuture?.cancel(true)
        activeProbeFuture = null
    }

    private fun bootAndConnect(forceRestart: Boolean = false) {
        val snapshot = ServerService.snapshot()
        val hasLiveServer = snapshot.status == ServerService.Status.RUNNING &&
            snapshot.port > 0 &&
            snapshot.launchToken.isNotEmpty() &&
            snapshot.bootstrapUrl.isNotEmpty()

        // Reuse active ServerService snapshot immediately on Activity recreation without restarting Flask or double-spawning probes.
        if (hasLiveServer && !forceRestart) {
            cancelActiveProbe()
            if (
                loadedPort == snapshot.port &&
                loadedLaunchToken == snapshot.launchToken &&
                !mainFrameLoadFailed &&
                webView.visibility == View.VISIBLE &&
                AndroidWebBridge.isOriginAllowed(currentPageUrl, snapshot.port)
            ) {
                return
            }
            showLoading("正在连接运行中的本地引擎（127.0.0.1:${snapshot.port}）…")
            loadBackendUi(snapshot)
            return
        }

        cancelActiveProbe()
        showLoading(if (forceRestart) "正在重启本地学习通后端引擎…" else "正在启动本地学习通后端引擎…")

        val serviceAction = when {
            forceRestart -> ServerService.ACTION_RESTART
            snapshot.status != ServerService.Status.RUNNING && snapshot.status != ServerService.Status.STARTING ->
                ServerService.ACTION_START
            else -> null
        }
        if (serviceAction != null) {
            try {
                ContextCompat.startForegroundService(
                    this,
                    Intent(this, ServerService::class.java).setAction(serviceAction),
                )
            } catch (e: Exception) {
                LogTailer.append(this, "MainActivity", "Failed to start ServerService ($serviceAction): ${e.message}")
                showError("无法启动后台服务：${e.message ?: "系统限制"}")
                return
            }
        }

        val myGeneration = probeGeneration.get()
        activeProbeFuture = probeExecutor.submit {
            val deadline = System.currentTimeMillis() + STARTUP_TIMEOUT_MS
            while (!destroyed.get() && myGeneration == probeGeneration.get() && System.currentTimeMillis() < deadline) {
                val state = ServerService.snapshot()
                when (state.status) {
                    ServerService.Status.FAILED -> {
                        val msg = state.errorMessage ?: "未知错误"
                        mainHandler.post {
                            if (!destroyed.get() && myGeneration == probeGeneration.get()) {
                                showError("本地后端启动失败：$msg")
                            }
                        }
                        return@submit
                    }
                    ServerService.Status.RUNNING -> {
                        if (probeHealth(state.healthUrl, state.launchToken)) {
                            mainHandler.post {
                                if (!destroyed.get() && myGeneration == probeGeneration.get()) {
                                    loadBackendUi(state)
                                }
                            }
                            return@submit
                        }
                    }
                    else -> {
                        // Still starting
                    }
                }
                try {
                    Thread.sleep(POLL_INTERVAL_MS)
                } catch (_: InterruptedException) {
                    return@submit
                }
            }
            if (!destroyed.get() && myGeneration == probeGeneration.get()) {
                mainHandler.post {
                    if (!destroyed.get() && myGeneration == probeGeneration.get()) {
                        showError("后端启动超时（>${STARTUP_TIMEOUT_MS / 1000}s），请查看日志后重试")
                    }
                }
            }
        }
    }

    private fun probeHealth(healthUrl: String, launchToken: String): Boolean {
        if (healthUrl.isEmpty() || launchToken.isEmpty()) return false
        return try {
            val conn = (URL(healthUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 1500
                readTimeout = 1500
                setRequestProperty("X-Auth-Token", launchToken)
            }
            try {
                conn.responseCode == 200
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun loadBackendUi(state: ServerService.Snapshot) {
        if (destroyed.get()) return
        loadedPort = state.port
        loadedLaunchToken = state.launchToken
        mainFrameLoadFailed = false
        clearHistoryAfterAuth = true
        val restoreRoute = pendingRestoreRoute?.takeIf {
            it.startsWith("/") && !it.startsWith("//") && !it.startsWith("/__android_auth")
        }
        pendingRestoreRoute = null
        val targetUrl = if (!restoreRoute.isNullOrBlank()) {
            "${state.bootstrapUrl}&next=${Uri.encode(restoreRoute)}"
        } else {
            state.bootstrapUrl
        }
        currentPageUrl = targetUrl
        loadingText.text = "后端已就绪（127.0.0.1:${state.port}），正在加载界面…"
        webView.loadUrl(targetUrl)
    }

    private fun showLoading(message: String) {
        loadingText.text = message
        loadingContainer.visibility = View.VISIBLE
        errorContainer.visibility = View.GONE
        webView.visibility = View.INVISIBLE
    }

    private fun showError(title: String) {
        errorTitle.text = title
        errorLogView.text = LogTailer.readTail(this, maxBytes = 4096)
        loadingContainer.visibility = View.GONE
        webView.visibility = View.INVISIBLE
        errorContainer.visibility = View.VISIBLE
    }

    override fun onDestroy() {
        destroyed.set(true)
        cancelActiveProbe()
        cancelPendingFileChooser()
        mainHandler.removeCallbacksAndMessages(null)
        probeExecutor.shutdownNow()
        downloadExecutor.shutdownNow()
        webView.removeJavascriptInterface("cxAndroid")
        webView.stopLoading()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
