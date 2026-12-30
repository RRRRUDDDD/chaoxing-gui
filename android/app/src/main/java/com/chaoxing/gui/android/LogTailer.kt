package com.chaoxing.gui.android

import android.content.Context
import java.io.File
import java.io.RandomAccessFile
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

object LogTailer {
    const val LOG_FILE_NAME = "android_server.log"
    private const val BACKUP_LOG_FILE_NAME = "android_server.log.1"
    private const val MAX_LOG_FILE_BYTES = 1024 * 1024L
    private val lock = Any()

    fun logFile(context: Context): File = File(context.filesDir, LOG_FILE_NAME)

    fun append(context: Context, tag: String, message: String) {
        synchronized(lock) {
            val file = logFile(context)
            try {
                file.parentFile?.mkdirs()
                if (file.exists() && file.length() > MAX_LOG_FILE_BYTES) {
                    val backup = File(file.parentFile, BACKUP_LOG_FILE_NAME)
                    if (backup.exists()) {
                        backup.delete()
                    }
                    file.renameTo(backup)
                }
                val ts = SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(Date())
                file.appendText("[$ts][$tag] $message\n", StandardCharsets.UTF_8)
            } catch (_: Exception) {
                // Best-effort diagnostics logging
            }
        }
    }

    fun readTail(context: Context, maxBytes: Int = 4096): String {
        synchronized(lock) {
            val file = logFile(context)
            if (!file.exists() || file.length() == 0L) {
                return "(暂无后端日志)"
            }
            return try {
                val bytes = readTailBytes(file, maxBytes)
                String(bytes, StandardCharsets.UTF_8)
            } catch (e: Exception) {
                "读取日志失败: ${e.message}"
            }
        }
    }

    private fun readTailBytes(file: File, maxBytes: Int): ByteArray {
        RandomAccessFile(file, "r").use { raf ->
            val len = raf.length()
            val toRead = minOf(len, maxBytes.toLong()).toInt()
            val start = len - toRead
            raf.seek(start)
            val buffer = ByteArray(toRead)
            raf.readFully(buffer)
            return buffer
        }
    }
}
