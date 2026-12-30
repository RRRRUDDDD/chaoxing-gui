package com.chaoxing.gui.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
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
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.net.HttpURLConnection
import java.net.URL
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
    private lateinit var errorLogView: TextView
    private lateinit var webBridge: AndroidWebBridge

    private val mainHandler = Handler(Looper.getMainLooper())
    private val probeExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "chaoxing-health-probe").apply { isDaemon = true }
    }
    private val destroyed = AtomicBoolean(false)
    private val probeGeneration = AtomicInteger(0)
    @Volatile
    private var activeProbeFuture: Future<*>? = null
    @Volatile
    private var loadedPort: Int = 0
    @Volatile
    private var currentPageUrl: String? = null
    private var lastBackPressAt: Long = 0L
    private var pendingFilePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val callback = pendingFilePathCallback
            pendingFilePathCallback = null
            if (callback == null) return@registerForActivityResult

            val uris = extractChooserResultUris(result.resultCode, result.data)
            try {
                callback.onReceiveValue(uris)
            } catch (_: Exception) {
                // Ignore if WebView was already torn down
            }
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
            // Permission result is queried dynamically via cxAndroid.getShellInfo()
        }

    companion object {
        private const val STARTUP_TIMEOUT_MS = 60_000L
        private const val POLL_INTERVAL_MS = 250L
        private const val PREFS_NAME = "chaoxing_android_prefs"
        private const val KEY_NOTIFICATION_REQUESTED = "notification_permission_requested"
        private const val DARK_BG_COLOR = "#0F172A"
        private const val LIGHT_BG_COLOR = "#F8FAFC"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        buildLayout()
        applyEdgeToEdgeInsets()
        applySystemBarTheme(isDark = true)
        configureWebView()
        registerBackHandler()
        requestNotificationPermissionOnceOnFirstLaunch()
        bootAndConnect(forceRestart = false)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val snapshot = ServerService.snapshot()
        if (
            snapshot.status == ServerService.Status.RUNNING &&
            snapshot.port > 0 &&
            loadedPort == snapshot.port &&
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

        val logScroll = ScrollView(this).apply {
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
        logScroll.addView(errorLogView)

        errorContainer.addView(errorTitle)
        errorContainer.addView(buttonRow)
        errorContainer.addView(logScroll)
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
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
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

    internal fun requestNotificationPermissionFromBridge() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        mainHandler.post {
            if (destroyed.get() || isFinishing || isDestroyed) return@post
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                try {
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                } catch (_: Exception) {
                    // Ignore if activity state does not allow launching permission dialog
                }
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
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
            textZoom = 100
        }

        webBridge = AndroidWebBridge(
            activity = this,
            originValidator = { AndroidWebBridge.isOriginAllowed(currentPageUrl, loadedPort) },
        )
        webView.addJavascriptInterface(webBridge, "cxAndroid")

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
                    false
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
                if (AndroidWebBridge.isOriginAllowed(url, loadedPort)) {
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
                    val desc = error?.description?.toString() ?: "WebView 加载失败"
                    showError("页面加载失败：$desc")
                }
            }
        }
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
        return Intent.createChooser(intent, title)
    }

    private fun extractChooserResultUris(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != RESULT_OK || data == null) return null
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
        return WebChromeClient.FileChooserParams.parseResult(resultCode, data)
    }

    private fun cancelPendingFileChooser() {
        val pending = pendingFilePathCallback
        pendingFilePathCallback = null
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

    private fun openExternalUrl(uri: Uri) {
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
                    if (webView.visibility == View.VISIBLE && webView.canGoBack()) {
                        webView.goBack()
                        return
                    }
                    val now = System.currentTimeMillis()
                    if (now - lastBackPressAt < 2000L) {
                        moveTaskToBack(true)
                    } else {
                        lastBackPressAt = now
                        Toast.makeText(
                            this@MainActivity,
                            "再按一次返回桌面（后台服务继续运行）",
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            },
        )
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
        showLoading("正在启动本地学习通后端引擎…")

        if (snapshot.status != ServerService.Status.RUNNING && snapshot.status != ServerService.Status.STARTING) {
            ContextCompat.startForegroundService(
                this,
                Intent(this, ServerService::class.java).setAction(ServerService.ACTION_START),
            )
        } else if (forceRestart && snapshot.status == ServerService.Status.FAILED) {
            ContextCompat.startForegroundService(
                this,
                Intent(this, ServerService::class.java).setAction(ServerService.ACTION_START),
            )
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
        currentPageUrl = state.bootstrapUrl
        webView.clearCache(true)
        loadingText.text = "后端已就绪（127.0.0.1:${state.port}），正在加载界面…"
        webView.loadUrl(state.bootstrapUrl)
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
        webView.removeJavascriptInterface("cxAndroid")
        webView.stopLoading()
        webView.destroy()
        super.onDestroy()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
