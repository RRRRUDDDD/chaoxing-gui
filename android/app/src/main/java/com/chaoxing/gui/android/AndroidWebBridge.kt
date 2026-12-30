package com.chaoxing.gui.android

import android.Manifest
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

class AndroidWebBridge(
    private val activity: MainActivity,
    private val originValidator: () -> Boolean,
) {
    private val appContext: Context = activity.applicationContext

    companion object {
        private const val SUBDIR_NAME = "ChaoxingGUI"
        private const val MAX_FILENAME_LENGTH = 160
        private val INVALID_FILENAME_CHARS = charArrayOf(':', '*', '?', '"', '<', '>', '|', '/', '\\')

        fun getDefaultDownloadDir(context: Context): File {
            val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: File(context.filesDir, "downloads")
            if (!dir.exists()) {
                dir.mkdirs()
            }
            return dir
        }

        fun getCanonicalDefaultDownloadDir(context: Context): String {
            val dir = getDefaultDownloadDir(context)
            return try {
                dir.canonicalPath
            } catch (_: Exception) {
                dir.absolutePath
            }
        }

        fun isOriginAllowed(url: String?, expectedPort: Int): Boolean {
            if (expectedPort <= 0 || url.isNullOrBlank()) return false
            val uri = Uri.parse(url)
            return uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == expectedPort
        }
    }

    @JavascriptInterface
    fun getShellInfo(): String {
        if (!originValidator()) {
            return JSONObject().put("error", "unauthorized origin").toString()
        }
        val pm = appContext.getSystemService(PowerManager::class.java)
        val ignoringBattery = pm?.isIgnoringBatteryOptimizations(appContext.packageName) ?: false
        val notificationsEnabled = areNotificationsAllowed()
        return JSONObject()
            .put("platform", "android")
            .put("versionName", BuildConfig.VERSION_NAME)
            .put("versionCode", BuildConfig.VERSION_CODE)
            .put("defaultDownloadDir", getCanonicalDefaultDownloadDir(appContext))
            .put("ignoringBatteryOptimizations", ignoringBattery)
            .put("notificationsEnabled", notificationsEnabled)
            .put("sdkInt", Build.VERSION.SDK_INT)
            .toString()
    }

    @JavascriptInterface
    fun saveBase64File(
        filename: String?,
        mimeType: String?,
        base64Data: String?,
        target: String?,
    ): String {
        if (!originValidator()) {
            return errorJson("unauthorized origin")
        }
        val rawData = base64Data?.trim().orEmpty()
        if (rawData.isEmpty()) {
            return errorJson("文件内容为空")
        }

        var inferredMime = mimeType?.trim().orEmpty()
        val payload = if (rawData.startsWith("data:", ignoreCase = true)) {
            val commaIdx = rawData.indexOf(',')
            if (commaIdx <= 0) {
                return errorJson("无效的 Data URL")
            }
            val header = rawData.substring(5, commaIdx)
            if (inferredMime.isEmpty()) {
                val semiIdx = header.indexOf(';')
                val extracted = (if (semiIdx >= 0) header.substring(0, semiIdx) else header).trim()
                if (extracted.contains('/')) {
                    inferredMime = extracted
                }
            }
            rawData.substring(commaIdx + 1)
        } else {
            rawData
        }

        val normalizedTarget = if (target?.trim()?.lowercase() == "gallery") "gallery" else "downloads"
        val resolvedMime = resolveMimeType(inferredMime, filename, normalizedTarget)
        val safeName = sanitizeFilename(filename.orEmpty(), resolvedMime, normalizedTarget)

        val bytes = try {
            Base64.decode(payload.replace("\\s".toRegex(), ""), Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            return errorJson("Base64 解码失败: ${e.message ?: "格式错误"}")
        } catch (e: OutOfMemoryError) {
            return errorJson("文件过大，内存不足")
        }
        if (bytes.isEmpty()) {
            return errorJson("解码后文件为空")
        }

        return try {
            val displayPath = if (normalizedTarget == "gallery") {
                saveToGallery(safeName, resolvedMime, bytes)
            } else {
                saveToDownloads(safeName, resolvedMime, bytes)
            }
            JSONObject()
                .put("ok", true)
                .put("displayPath", displayPath)
                .toString()
        } catch (e: Exception) {
            LogTailer.append(appContext, "AndroidWebBridge", "saveBase64File failed: ${e.message}")
            errorJson(e.message ?: "保存文件失败")
        }
    }

    @JavascriptInterface
    fun syncThemeBars(isDark: Boolean) {
        if (!originValidator()) return
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed && activity.isCurrentWebViewOriginAllowed()) {
                activity.applySystemBarTheme(isDark)
            }
        }
    }

    @JavascriptInterface
    fun openDownloadsFolder(): String {
        if (!originValidator()) {
            return errorJson("unauthorized origin")
        }
        val intents = buildDownloadsFolderIntents()
        for (intent in intents) {
            try {
                activity.startActivity(intent)
                return JSONObject().put("ok", true).toString()
            } catch (_: Exception) {
                // Try next fallback intent
            }
        }
        return errorJson("未找到可打开下载目录的文件管理器")
    }

    @JavascriptInterface
    fun requestIgnoreBatteryOptimizations(): String {
        if (!originValidator()) {
            return errorJson("unauthorized origin")
        }
        val pm = appContext.getSystemService(PowerManager::class.java)
        val ignoring = pm?.isIgnoringBatteryOptimizations(appContext.packageName) ?: false
        if (ignoring) {
            return JSONObject()
                .put("ok", true)
                .put("ignoring", true)
                .toString()
        }

        val candidates = listOf(
            Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${appContext.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        for (intent in candidates) {
            try {
                activity.startActivity(intent)
                return JSONObject()
                    .put("ok", true)
                    .put("ignoring", false)
                    .toString()
            } catch (_: Exception) {
                // Try fallback settings screen
            }
        }
        return JSONObject()
            .put("ok", false)
            .put("ignoring", false)
            .put("error", "无法打开电池优化设置页面")
            .toString()
    }

    @JavascriptInterface
    fun requestNotificationPermission(): String {
        if (!originValidator()) {
            return JSONObject()
                .put("ok", false)
                .put("granted", false)
                .put("error", "unauthorized origin")
                .toString()
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            val enabled = NotificationManagerCompat.from(appContext).areNotificationsEnabled()
            return JSONObject()
                .put("ok", true)
                .put("granted", enabled)
                .toString()
        }
        val granted = ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            activity.requestNotificationPermissionFromBridge()
        }
        return JSONObject()
            .put("ok", true)
            .put("granted", granted)
            .toString()
    }

    private fun areNotificationsAllowed(): Boolean {
        val managerEnabled = NotificationManagerCompat.from(appContext).areNotificationsEnabled()
        if (!managerEnabled) return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    private fun saveToGallery(filename: String, mimeType: String, bytes: ByteArray): String {
        val imageMime = if (mimeType.startsWith("image/", ignoreCase = true)) mimeType else "image/png"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val relativePath = "${Environment.DIRECTORY_PICTURES}/$SUBDIR_NAME"
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, filename)
                put(MediaStore.MediaColumns.MIME_TYPE, imageMime)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val resolver = appContext.contentResolver
            val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("无法创建相册图片条目")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                } ?: throw IllegalStateException("无法打开相册输出流")
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
                val actualName = queryDisplayName(uri) ?: filename
                return "$relativePath/$actualName"
            } catch (e: Exception) {
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {
                    // Best-effort cleanup
                }
                throw e
            }
        }

        val targetDir = resolveLegacyPicturesDir()
        val outFile = createUniqueFile(targetDir, filename)
        FileOutputStream(outFile).use { out ->
            out.write(bytes)
            out.flush()
        }
        MediaScannerConnection.scanFile(
            appContext,
            arrayOf(outFile.absolutePath),
            arrayOf(imageMime),
            null,
        )
        return try {
            outFile.canonicalPath
        } catch (_: Exception) {
            outFile.absolutePath
        }
    }

    private fun saveToDownloads(filename: String, mimeType: String, bytes: ByteArray): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val relativePath = "${Environment.DIRECTORY_DOWNLOADS}/$SUBDIR_NAME"
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, filename)
                put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val resolver = appContext.contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("无法创建下载文件条目")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                } ?: throw IllegalStateException("无法打开下载输出流")
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
                val actualName = queryDisplayName(uri) ?: filename
                return "$relativePath/$actualName"
            } catch (e: Exception) {
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {
                    // Best-effort cleanup
                }
                throw e
            }
        }

        val targetDir = getDefaultDownloadDir(appContext)
        val outFile = createUniqueFile(targetDir, filename)
        FileOutputStream(outFile).use { out ->
            out.write(bytes)
            out.flush()
        }
        return try {
            outFile.canonicalPath
        } catch (_: Exception) {
            outFile.absolutePath
        }
    }

    @Suppress("DEPRECATION")
    private fun resolveLegacyPicturesDir(): File {
        val canWritePublic = ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.WRITE_EXTERNAL_STORAGE,
        ) == PackageManager.PERMISSION_GRANTED
        if (canWritePublic) {
            val publicPictures = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
            val publicSubdir = File(publicPictures, SUBDIR_NAME)
            if (publicSubdir.exists() || publicSubdir.mkdirs()) {
                return publicSubdir
            }
        }
        val appPictures = appContext.getExternalFilesDir(Environment.DIRECTORY_PICTURES)
            ?: File(appContext.filesDir, "pictures")
        val sub = File(appPictures, SUBDIR_NAME)
        if (!sub.exists()) {
            sub.mkdirs()
        }
        return sub
    }

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            appContext.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun createUniqueFile(dir: File, filename: String): File {
        if (!dir.exists()) {
            dir.mkdirs()
        }
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate

        val dotIdx = filename.lastIndexOf('.')
        val stem = if (dotIdx > 0) filename.substring(0, dotIdx) else filename
        val ext = if (dotIdx > 0) filename.substring(dotIdx) else ""
        for (i in 1..999) {
            candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "${stem}_${System.currentTimeMillis()}$ext")
    }

    private fun buildDownloadsFolderIntents(): List<Intent> {
        val intents = mutableListOf<Intent>()
        intents.add(
            Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        intents.add(
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(
                    Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload"),
                    DocumentsContract.Document.MIME_TYPE_DIR,
                )
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
        try {
            val dir = getDefaultDownloadDir(appContext)
            val uri = FileProvider.getUriForFile(
                appContext,
                "${appContext.packageName}.fileprovider",
                dir,
            )
            intents.add(
                Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "*/*")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                },
            )
        } catch (_: Exception) {
            // Ignore FileProvider fallback if path mapping fails
        }
        return intents
    }

    private fun resolveMimeType(mimeType: String, filename: String?, target: String): String {
        if (mimeType.contains('/')) return mimeType
        val ext = filename?.substringAfterLast('.', "")?.lowercase().orEmpty()
        if (ext.isNotEmpty()) {
            val mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
            if (!mapped.isNullOrBlank()) return mapped
            when (ext) {
                "json" -> return "application/json"
                "md" -> return "text/markdown"
                "log", "txt" -> return "text/plain"
                "png" -> return "image/png"
                "jpg", "jpeg" -> return "image/jpeg"
                "webp" -> return "image/webp"
            }
        }
        return if (target == "gallery") "image/png" else "application/octet-stream"
    }

    private fun sanitizeFilename(raw: String, mimeType: String, target: String): String {
        val base = raw.trim().substringAfterLast('/').substringAfterLast('\\')
        val cleaned = buildString(base.length) {
            for (ch in base) {
                if (ch.code < 0x20 || ch.code == 0x7F) continue
                if (ch in INVALID_FILENAME_CHARS) {
                    append('_')
                } else {
                    append(ch)
                }
            }
        }.trim().trim('.')

        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
            val ext = extensionForMime(mimeType, target)
            return "chaoxing_${System.currentTimeMillis()}$ext"
        }
        if (cleaned.length <= MAX_FILENAME_LENGTH) {
            return cleaned
        }
        val dotIdx = cleaned.lastIndexOf('.')
        return if (dotIdx in 1 until cleaned.length - 1 && cleaned.length - dotIdx <= 12) {
            val ext = cleaned.substring(dotIdx)
            cleaned.substring(0, MAX_FILENAME_LENGTH - ext.length) + ext
        } else {
            cleaned.substring(0, MAX_FILENAME_LENGTH)
        }
    }

    private fun extensionForMime(mimeType: String, target: String): String {
        val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType.lowercase())
        if (!ext.isNullOrBlank()) return ".$ext"
        return when (mimeType.lowercase()) {
            "application/json" -> ".json"
            "text/markdown" -> ".md"
            "text/plain" -> ".txt"
            "image/jpeg" -> ".jpg"
            "image/webp" -> ".webp"
            "image/png" -> ".png"
            else -> if (target == "gallery") ".png" else ".bin"
        }
    }

    private fun errorJson(message: String): String =
        JSONObject()
            .put("ok", false)
            .put("error", message)
            .toString()
}
