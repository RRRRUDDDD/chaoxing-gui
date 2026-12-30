package com.chaoxing.gui.android

import android.annotation.SuppressLint
import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class ServerService : Service() {

    enum class Status {
        STOPPED,
        STARTING,
        RUNNING,
        FAILED,
    }

    data class Snapshot(
        val status: Status = Status.STOPPED,
        val host: String = DEFAULT_HOST,
        val port: Int = 0,
        val launchToken: String = "",
        val bootstrapUrl: String = "",
        val healthUrl: String = "",
        val errorMessage: String? = null,
    )

    companion object {
        const val NOTIFICATION_CHANNEL_ID = "chaoxing_server_channel"
        const val NOTIFICATION_ID = 1001
        const val ACTION_START = "com.chaoxing.gui.android.action.START_SERVER"
        const val ACTION_RESTART = "com.chaoxing.gui.android.action.RESTART_SERVER"
        const val ACTION_STOP = "com.chaoxing.gui.android.action.STOP_SERVER"

        private const val DEFAULT_HOST = "127.0.0.1"
        private const val PREFERRED_PORT = 18523
        private const val MAX_PORT = 18550
        private const val MONITOR_INITIAL_DELAY_SEC = 2L
        private const val MONITOR_INTERVAL_SEC = 12L
        private const val STATUS_HTTP_TIMEOUT_MS = 2_000
        private const val WAKE_LOCK_TIMEOUT_MS = 15 * 60 * 1000L
        private const val WAKE_LOCK_TAG = "chaoxing:StudyTaskWakeLock"
        private const val WIFI_LOCK_TAG = "chaoxing:StudyTaskWifiLock"
        private const val MAX_CONSECUTIVE_POLL_FAILURES = 3

        private val stateLock = Any()
        private val stateRef = AtomicReference(Snapshot())
        private val lifecycleGeneration = AtomicInteger(0)
        private val worker = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "chaoxing-python-server").apply { isDaemon = true }
        }

        fun snapshot(): Snapshot = stateRef.get()

        private fun generateLaunchToken(): String {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }
    }

    private val wakeLockGuard = Any()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private val consecutivePollFailures = AtomicInteger(0)

    private val monitorGuard = Any()
    private var monitorExecutor: ScheduledExecutorService? = null
    private var monitorFuture: ScheduledFuture<*>? = null

    @Volatile
    private var lastNotificationText: String = ""
    @Volatile
    private var hasActiveTasks: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START
        if (action == ACTION_STOP) {
            stopBackendAndSelf(startId)
            return START_NOT_STICKY
        }

        val current = stateRef.get()
        val initialText = when {
            action == ACTION_RESTART -> getString(R.string.service_starting)
            current.status == Status.RUNNING -> lastNotificationText.ifEmpty {
                "${getString(R.string.service_running)} · ${current.host}:${current.port}"
            }
            else -> getString(R.string.service_starting)
        }
        lastNotificationText = initialText
        if (!tryStartAsForeground(buildNotification(initialText))) {
            stopSelfResult(startId)
            return START_NOT_STICKY
        }

        if (action == ACTION_RESTART) {
            stopStatusMonitor()
            releaseWakeLock()
            hasActiveTasks = false
            val token = generateLaunchToken()
            val generationToStart = synchronized(stateLock) {
                val gen = lifecycleGeneration.incrementAndGet()
                stateRef.set(Snapshot(status = Status.STARTING, launchToken = token))
                gen
            }
            worker.execute {
                try {
                    if (Python.isStarted()) {
                        Python.getInstance().getModule("chaoxing_android_boot").callAttr("stop")
                    }
                } catch (t: Throwable) {
                    LogTailer.append(this, "ServerService", "Restart pre-stop warning: ${t.message}")
                }
                startPythonBackend(token, generationToStart)
            }
            return START_NOT_STICKY
        }

        var tokenToStart: String? = null
        var generationToStart = 0
        var alreadyRunning = false
        synchronized(stateLock) {
            val latest = stateRef.get()
            when (latest.status) {
                Status.RUNNING -> {
                    alreadyRunning = true
                }
                Status.STARTING -> {
                    return if (hasActiveTasks) START_STICKY else START_NOT_STICKY
                }
                Status.STOPPED, Status.FAILED -> {
                    val token = generateLaunchToken()
                    generationToStart = lifecycleGeneration.incrementAndGet()
                    stateRef.set(Snapshot(status = Status.STARTING, launchToken = token))
                    tokenToStart = token
                }
            }
        }

        if (alreadyRunning) {
            startStatusMonitor()
            return if (hasActiveTasks) START_STICKY else START_NOT_STICKY
        }

        val token = tokenToStart ?: return START_NOT_STICKY
        worker.execute {
            startPythonBackend(token, generationToStart)
        }
        return START_NOT_STICKY
    }

    private fun tryStartAsForeground(notification: Notification): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (e: SecurityException) {
            LogTailer.append(this, "ServerService", "startForeground SecurityException: ${e.message}")
            false
        } catch (e: Exception) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is ForegroundServiceStartNotAllowedException) {
                LogTailer.append(this, "ServerService", "ForegroundServiceStartNotAllowedException: ${e.message}")
                false
            } else {
                LogTailer.append(this, "ServerService", "startForeground failed: ${e.message}")
                false
            }
        }
    }

    private fun startPythonBackend(launchToken: String, expectedGeneration: Int) {
        if (lifecycleGeneration.get() != expectedGeneration) {
            return
        }
        LogTailer.append(this, "ServerService", "Starting Chaquopy Python backend...")
        try {
            if (!Python.isStarted()) {
                Python.start(AndroidPlatform(applicationContext))
            }
            val dataDir = filesDir.canonicalPath
            val logPath = LogTailer.logFile(this).canonicalPath
            val downloadDir = AndroidWebBridge.getCanonicalDefaultDownloadDir(applicationContext)
            val py = Python.getInstance()
            val bootModule = py.getModule("chaoxing_android_boot")
            val rawResult = bootModule.callAttr(
                "start",
                dataDir,
                "",
                launchToken,
                PREFERRED_PORT,
                MAX_PORT,
                logPath,
                BuildConfig.VERSION_NAME,
                downloadDir,
            ).toString()

            val json = JSONObject(rawResult)
            if (!json.optBoolean("ok", false)) {
                val err = json.optString("error", "Unknown Python startup error")
                throw IllegalStateException(err)
            }

            val host = json.optString("host", DEFAULT_HOST)
            val port = json.getInt("port")
            val actualToken = json.optString("launch_token", launchToken)
            val bootstrapUrl = json.optString(
                "bootstrap_url",
                "http://$host:$port/__android_auth?token=$actualToken",
            )
            val healthUrl = json.optString("health_url", "http://$host:$port/api/health")

            val accepted = synchronized(stateLock) {
                if (lifecycleGeneration.get() != expectedGeneration) {
                    false
                } else {
                    stateRef.set(
                        Snapshot(
                            status = Status.RUNNING,
                            host = host,
                            port = port,
                            launchToken = actualToken,
                            bootstrapUrl = bootstrapUrl,
                            healthUrl = healthUrl,
                            errorMessage = null,
                        ),
                    )
                    true
                }
            }
            if (!accepted) {
                try {
                    bootModule.callAttr("stop")
                } catch (_: Throwable) {
                    // Best-effort cleanup if stop raced with startup
                }
                return
            }

            LogTailer.append(this, "ServerService", "Backend ready at http://$host:$port")
            updateNotificationIfChanged("${getString(R.string.service_running)} · $host:$port")
            startStatusMonitor()
        } catch (t: Throwable) {
            val detail = "${t::class.java.simpleName}: ${t.message ?: "启动异常"}"
            LogTailer.append(this, "ServerService", "Backend start failed: $detail\n${t.stackTraceToString()}")
            stopStatusMonitor()
            releaseWakeLock()
            synchronized(stateLock) {
                if (lifecycleGeneration.get() == expectedGeneration) {
                    stateRef.set(
                        Snapshot(
                            status = Status.FAILED,
                            errorMessage = detail,
                        ),
                    )
                }
            }
            updateNotificationIfChanged(getString(R.string.service_failed))
        }
    }

    private fun startStatusMonitor() {
        synchronized(monitorGuard) {
            if (monitorFuture != null && monitorFuture?.isCancelled == false && monitorFuture?.isDone == false) {
                return
            }
            val executor = monitorExecutor?.takeUnless { it.isShutdown }
                ?: Executors.newSingleThreadScheduledExecutor { r ->
                    Thread(r, "chaoxing-status-monitor").apply { isDaemon = true }
                }.also { monitorExecutor = it }

            monitorFuture = executor.scheduleWithFixedDelay(
                { pollBackendTaskStatus() },
                MONITOR_INITIAL_DELAY_SEC,
                MONITOR_INTERVAL_SEC,
                TimeUnit.SECONDS,
            )
        }
    }

    private fun stopStatusMonitor() {
        synchronized(monitorGuard) {
            monitorFuture?.cancel(true)
            monitorFuture = null
            monitorExecutor?.shutdownNow()
            monitorExecutor = null
        }
    }

    private fun pollBackendTaskStatus() {
        val state = stateRef.get()
        if (state.status != Status.RUNNING || state.port <= 0 || state.launchToken.isEmpty()) {
            releaseWakeLock()
            return
        }

        val statusUrl = "http://${state.host}:${state.port}/api/android/status"
        try {
            val conn = (URL(statusUrl).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = STATUS_HTTP_TIMEOUT_MS
                readTimeout = STATUS_HTTP_TIMEOUT_MS
                setRequestProperty("X-Auth-Token", state.launchToken)
            }
            try {
                if (conn.responseCode != 200) {
                    recordStatusPollFailure()
                    return
                }
                val body = BufferedReader(InputStreamReader(conn.inputStream, StandardCharsets.UTF_8)).use {
                    it.readText()
                }
                val json = JSONObject(body)
                consecutivePollFailures.set(0)
                val activeTasks = json.optInt("activeTasks", 0)
                val summary = json.optString("summary", "").trim()

                // Re-check status before mutating WakeLock/notification in case stop occurred mid-request
                if (stateRef.get().status != Status.RUNNING) {
                    releaseWakeLock()
                    return
                }

                if (activeTasks > 0) {
                    hasActiveTasks = true
                    acquireOrRenewWakeLock()
                    val taskLabel = if (summary.isNotEmpty() && summary != "空闲中") {
                        summary
                    } else {
                        "正在运行 $activeTasks 个学习任务"
                    }
                    updateNotificationIfChanged("$taskLabel · ${state.host}:${state.port}")
                } else {
                    hasActiveTasks = false
                    releaseWakeLock()
                    updateNotificationIfChanged("${getString(R.string.service_running)} · ${state.host}:${state.port}")
                }
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            recordStatusPollFailure()
        }
    }

    private fun recordStatusPollFailure() {
        val count = consecutivePollFailures.incrementAndGet()
        if (count >= MAX_CONSECUTIVE_POLL_FAILURES) {
            hasActiveTasks = false
            releaseWakeLock()
            updateNotificationIfChanged("本地后端连接异常，请点击查看并重试")
        }
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireOrRenewWakeLock() {
        synchronized(wakeLockGuard) {
            try {
                val pm = getSystemService(PowerManager::class.java)
                if (pm != null) {
                    val lock = wakeLock ?: pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
                        setReferenceCounted(false)
                        wakeLock = this
                    }
                    // Non-refcounted with 15-minute renewal safety timeout prevents indefinite leak on unexpected failure.
                    lock.acquire(WAKE_LOCK_TIMEOUT_MS)
                }
            } catch (e: Exception) {
                LogTailer.append(this, "ServerService", "WakeLock acquire failed: ${e.message}")
            }
            try {
                val wm = applicationContext.getSystemService(WifiManager::class.java)
                if (wm != null) {
                    @Suppress("DEPRECATION")
                    val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                    } else {
                        WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    }
                    val lock = wifiLock ?: wm.createWifiLock(mode, WIFI_LOCK_TAG).apply {
                        setReferenceCounted(false)
                        wifiLock = this
                    }
                    if (!lock.isHeld) {
                        lock.acquire()
                    }
                }
            } catch (e: Exception) {
                LogTailer.append(this, "ServerService", "WifiLock acquire failed: ${e.message}")
            }
        }
    }

    private fun releaseWakeLock() {
        synchronized(wakeLockGuard) {
            val lock = wakeLock
            if (lock != null) {
                try {
                    if (lock.isHeld) {
                        lock.release()
                    }
                } catch (_: Exception) {
                    // Ignore double-release races
                } finally {
                    wakeLock = null
                }
            }
            val wLock = wifiLock
            if (wLock != null) {
                try {
                    if (wLock.isHeld) {
                        wLock.release()
                    }
                } catch (_: Exception) {
                    // Ignore double-release races
                } finally {
                    wifiLock = null
                }
            }
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        LogTailer.append(this, "ServerService", "Foreground service timeout reached (fgsType=$fgsType); releasing locks cleanly")
        stopBackendAndSelf(startId)
    }

    private fun stopBackendAndSelf(startId: Int) {
        stopStatusMonitor()
        releaseWakeLock()
        hasActiveTasks = false
        val stopGeneration = synchronized(stateLock) {
            val gen = lifecycleGeneration.incrementAndGet()
            stateRef.set(Snapshot(status = Status.STOPPED))
            gen
        }
        worker.execute {
            try {
                if (Python.isStarted()) {
                    Python.getInstance().getModule("chaoxing_android_boot").callAttr("stop")
                }
            } catch (t: Throwable) {
                LogTailer.append(this, "ServerService", "Backend stop error: ${t.message}")
            } finally {
                if (lifecycleGeneration.get() == stopGeneration) {
                    stopStatusMonitor()
                    releaseWakeLock()
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelfResult(startId)
                }
            }
        }
    }

    override fun onDestroy() {
        stopStatusMonitor()
        releaseWakeLock()
        val shouldStopPython = synchronized(stateLock) {
            val current = stateRef.get()
            lifecycleGeneration.incrementAndGet()
            stateRef.set(Snapshot(status = Status.STOPPED))
            current.status == Status.RUNNING || current.status == Status.STARTING
        }
        if (shouldStopPython) {
            worker.execute {
                try {
                    if (Python.isStarted()) {
                        Python.getInstance().getModule("chaoxing_android_boot").callAttr("stop")
                    }
                } catch (t: Throwable) {
                    LogTailer.append(this, "ServerService", "onDestroy stop error: ${t.message}")
                } finally {
                    releaseWakeLock()
                }
            }
        }
        super.onDestroy()
    }

    private fun updateNotificationIfChanged(contentText: String) {
        if (contentText == lastNotificationText) return
        lastNotificationText = contentText
        val manager = getSystemService(NotificationManager::class.java)
        manager?.notify(NOTIFICATION_ID, buildNotification(contentText))
    }

    private fun buildNotification(contentText: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val stopIntent = Intent(this, ServerService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPending)
            .addAction(0, "停止服务", stopPending)
            .build()
    }
}
