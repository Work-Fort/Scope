# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Line numbers in stack traces, which mapping.txt turns back into the original ones.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Called from Rust over JNI (src-tauri/src/android_bridge.rs): keep the names.
-keepclassmembers class com.workfort.app.MainActivity {
    public void openExternalUrl(java.lang.String);
    public void downloadStarted(java.lang.String);
    public void downloadNamed(java.lang.String, java.lang.String);
    public void downloadProgress(java.lang.String, java.lang.String, java.lang.String, java.lang.String);
    public void downloadFinished(java.lang.String, java.lang.String, java.lang.String);
    public void downloadFailed(java.lang.String, java.lang.String, java.lang.String, java.lang.String);
    public void downloadCancelled(java.lang.String);
    public void showToast(java.lang.String);
}

# Cancel / Retry of downloads, implemented in Rust (media_download.rs).
-keepclasseswithmembernames class com.workfort.app.MediaDownloadNative {
    native <methods>;
}

# Notification frames for the bell, implemented in Rust (android_bell.rs).
-keepclasseswithmembernames class com.workfort.app.BellNative {
    native <methods>;
}

# Hardware keys, implemented in Rust (hardware_key/android.rs), which calls the link.
-keepclasseswithmembernames class com.workfort.app.HardwareKeyNative {
    native <methods>;
}
-keep interface com.workfort.app.HardwareKeyLink { *; }
-keepclassmembers class * implements com.workfort.app.HardwareKeyLink {
    public byte[] transceive(byte[]);
    public byte[] write(byte[]);
    public byte[] read(byte[]);
}
