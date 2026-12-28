// SPDX-License-Identifier: Apache-2.0
//go:build android || workfort_jvm

#include "jni_env.h"

#ifdef __ANDROID__
#include <android/log.h>
#else
#include <stdio.h>
#endif
#include <stdlib.h>

static JavaVM *vm;
static jclass host;
static jmethodID from_go;

// Runs on the thread that loads the library, whose class loader knows the app's
// classes. Go's threads have the system's.
JNIEXPORT jint JNI_OnLoad(JavaVM *loaded, void *reserved) {
    JNIEnv *env;
    if ((*loaded)->GetEnv(loaded, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return JNI_ERR;
    jclass found = (*env)->FindClass(env, "com/workfort/app/GoHost");
    if (found == NULL) return JNI_ERR;
    from_go = (*env)->GetStaticMethodID(env, found, "fromGo", "(Ljava/lang/String;[B)[B");
    if (from_go == NULL) return JNI_ERR;
    host = (*env)->NewGlobalRef(env, found);
    vm = loaded;
    return JNI_VERSION_1_6;
}

void wf_log(const char *line) {
#ifdef __ANDROID__
    __android_log_write(ANDROID_LOG_INFO, "WorkFortGo", line);
#else
    fprintf(stderr, "%s\n", line);
#endif
}

static jsize ask(JNIEnv *env, const char *method, const void *args, jsize len, void **out) {
    jsize n = -1;
    if ((*env)->PushLocalFrame(env, 8) != 0) {
        (*env)->ExceptionClear(env);
        return -1;
    }
    jstring name = (*env)->NewStringUTF(env, method);
    jbyteArray in = wf_new_array(env, args, len);
    if (name != NULL && in != NULL) {
        jbyteArray answer = (*env)->CallStaticObjectMethod(env, host, from_go, name, in);
        if (!(*env)->ExceptionCheck(env) && answer != NULL) {
            n = (*env)->GetArrayLength(env, answer);
            *out = malloc(n > 0 ? n : 1);
            if (*out == NULL) n = -1;
            else (*env)->GetByteArrayRegion(env, answer, 0, n, *out);
        }
    }
    (*env)->ExceptionClear(env);
    (*env)->PopLocalFrame(env, NULL);
    return n;
}

jsize wf_ask(const char *method, const void *args, jsize len, void **out) {
    JNIEnv *env;
    *out = NULL;
    if (vm == NULL) return -1;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return ask(env, method, args, len, out);
    // One of Go's threads. It must be detached before it ends, so do it at once.
    if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return -1;
    jsize n = ask(env, method, args, len, out);
    (*vm)->DetachCurrentThread(vm);
    return n;
}

jsize wf_string_length(JNIEnv *env, jstring s) { return (*env)->GetStringLength(env, s); }

void wf_string_region(JNIEnv *env, jstring s, jsize len, jchar *out) {
    (*env)->GetStringRegion(env, s, 0, len, out);
}

jstring wf_new_string(JNIEnv *env, const jchar *units, jsize len) { return (*env)->NewString(env, units, len); }

jsize wf_array_length(JNIEnv *env, jbyteArray a) { return (*env)->GetArrayLength(env, a); }

void wf_array_region(JNIEnv *env, jbyteArray a, jsize len, void *out) {
    (*env)->GetByteArrayRegion(env, a, 0, len, out);
}

jbyteArray wf_new_array(JNIEnv *env, const void *data, jsize len) {
    jbyteArray a = (*env)->NewByteArray(env, len);
    if (a != NULL && len > 0) (*env)->SetByteArrayRegion(env, a, 0, len, data);
    return a;
}
