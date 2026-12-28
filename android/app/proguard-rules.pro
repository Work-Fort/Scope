# SPDX-License-Identifier: Apache-2.0
# Line numbers in stack traces, which mapping.txt turns back into the original ones.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Go calls it by name (go/scope/cmd/scope-android/jni.c).
-keep class com.workfort.app.GoHost {
    public static byte[] fromGo(java.lang.String, byte[]);
}

# Implemented in Go (go/scope/cmd/scope-android/main.go).
-keepclasseswithmembernames class com.workfort.app.* {
    native <methods>;
}
-keep class com.workfort.app.HardwareKeyLink
