# Keep Chaquopy Python bridge classes intact
-keep class com.chaquo.python.** { *; }

# Keep WebView JS bridge class, annotations, and @JavascriptInterface methods intact under R8
-keepattributes *Annotation*,JavascriptInterface
-keep class com.chaoxing.gui.android.AndroidWebBridge { *; }
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
