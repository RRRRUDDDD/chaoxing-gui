# Keep Chaquopy Python bridge classes intact
-keep class com.chaquo.python.** { *; }

# Keep WebView JS bridge methods intact
-keepclassmembers class com.chaoxing.gui.android.AndroidWebBridge {
    @android.webkit.JavascriptInterface <methods>;
}
