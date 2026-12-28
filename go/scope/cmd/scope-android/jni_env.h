// SPDX-License-Identifier: Apache-2.0
// Go can't call the functions of a JNIEnv, which are pointers: these do.
#ifndef WORKFORT_JNI_ENV_H
#define WORKFORT_JNI_ENV_H
#include <jni.h>

void wf_log(const char *line);

// Calls GoHost.fromGo(method, args). The answer is malloc'ed into *out and its
// length returned; -1 when Kotlin threw.
jsize wf_ask(const char *method, const void *args, jsize len, void **out);

jsize wf_string_length(JNIEnv *env, jstring s);
void wf_string_region(JNIEnv *env, jstring s, jsize len, jchar *out);
jstring wf_new_string(JNIEnv *env, const jchar *units, jsize len);
jsize wf_array_length(JNIEnv *env, jbyteArray a);
void wf_array_region(JNIEnv *env, jbyteArray a, jsize len, void *out);
jbyteArray wf_new_array(JNIEnv *env, const void *data, jsize len);
#endif
