// SPDX-License-Identifier: Apache-2.0

//go:build android || workfort_jvm

// Command scope-android is the library libworkfort_lib.so of the Android app in
// android/: internal/native for Kotlin, over JNI. It carries the name and the JNI
// functions of the Rust library, so the Kotlin classes work with either.
//
// Build it with -buildmode=c-shared; android/app/build.gradle.kts does. The tag
// workfort_jvm builds it for the machine's own Java, for the test in testdata.
package main

/*
#cgo android LDFLAGS: -llog
#include <jni.h>
#include <stdlib.h>
#include "jni_env.h"
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"unicode/utf16"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/native"
)

var app = native.NewAndroid(askKotlin)

func main() {}

func init() {
	slog.SetDefault(slog.New(slog.NewTextHandler(logcat{}, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		if a.Key == slog.TimeKey {
			return slog.Attr{} // logcat has it
		}
		return a
	}})))
}

type logcat struct{}

func (logcat) Write(p []byte) (int, error) {
	line := C.CString(strings.ToValidUTF8(strings.TrimRight(string(p), "\n"), "?"))
	defer C.free(unsafe.Pointer(line))
	C.wf_log(line)
	return len(p), nil
}

// askKotlin calls GoHost.fromGo, on any thread. The answer is JSON, or empty.
func askKotlin(method string, args []byte) ([]byte, error) {
	name := C.CString(method)
	defer C.free(unsafe.Pointer(name))
	in := C.CBytes(args)
	defer C.free(in)
	var out unsafe.Pointer
	n := C.wf_ask(name, in, C.jsize(len(args)), &out)
	if n < 0 {
		return nil, errors.New("the app could not do that")
	}
	defer C.free(out)
	var answer struct {
		OK    json.RawMessage `json:"ok"`
		Error string          `json:"error"`
	}
	if err := json.Unmarshal(C.GoBytes(out, C.int(n)), &answer); err != nil {
		return nil, errors.New("the app gave no answer")
	}
	if answer.Error != "" {
		return nil, errors.New(answer.Error)
	}
	return answer.OK, nil
}

func text(env *C.JNIEnv, s C.jstring) string {
	if s == 0 {
		return ""
	}
	n := C.wf_string_length(env, s)
	if n == 0 {
		return ""
	}
	units := make([]uint16, n)
	C.wf_string_region(env, s, n, (*C.jchar)(unsafe.Pointer(&units[0])))
	return string(utf16.Decode(units))
}

func data(env *C.JNIEnv, a C.jbyteArray) []byte {
	if a == 0 {
		return nil
	}
	n := C.wf_array_length(env, a)
	if n == 0 {
		return nil
	}
	b := make([]byte, n)
	C.wf_array_region(env, a, n, unsafe.Pointer(&b[0]))
	return b
}

// answer is {"ok": …} or {"error": "…"}, in UTF-8.
func answer(env *C.JNIEnv, v any, err error) C.jbyteArray {
	out := map[string]any{"ok": v}
	if err != nil {
		out = map[string]any{"error": err.Error()}
	}
	b, err := json.Marshal(out)
	if err != nil {
		b = []byte(`{"error":"no answer"}`)
	}
	return C.wf_new_array(env, unsafe.Pointer(&b[0]), C.jsize(len(b)))
}

func str(env *C.JNIEnv, s string) C.jstring {
	units := utf16.Encode([]rune(s))
	if len(units) == 0 {
		units = []uint16{0}
		return C.wf_new_string(env, (*C.jchar)(unsafe.Pointer(&units[0])), 0)
	}
	return C.wf_new_string(env, (*C.jchar)(unsafe.Pointer(&units[0])), C.jsize(len(units)))
}

func jsonString(env *C.JNIEnv, v any) C.jstring {
	b, _ := json.Marshal(v)
	return str(env, string(b))
}

func boolean(b bool) C.jboolean {
	if b {
		return C.JNI_TRUE
	}
	return C.JNI_FALSE
}

//export Java_com_workfort_app_GoHost_start
func Java_com_workfort_app_GoHost_start(env *C.JNIEnv, cls C.jclass, config C.jbyteArray) C.jbyteArray {
	var c native.AndroidConfig
	err := json.Unmarshal(data(env, config), &c)
	if err == nil {
		err = app.Start(context.Background(), c)
	}
	return answer(env, nil, err)
}

//export Java_com_workfort_app_GoHost_ask
func Java_com_workfort_app_GoHost_ask(env *C.JNIEnv, cls C.jclass, method C.jstring, args C.jbyteArray) C.jbyteArray {
	v, err := app.Call(text(env, method), data(env, args))
	return answer(env, v, err)
}

// fort is the one whose stream it is; "" is the one that the app shows.
//
//export Java_com_workfort_app_BellNative_applyFrame
func Java_com_workfort_app_BellNative_applyFrame(env *C.JNIEnv, cls C.jclass, fort, service, frame C.jstring) C.jboolean {
	return boolean(app.ApplyFrame(text(env, fort), text(env, service), text(env, frame)))
}

//export Java_com_workfort_app_BellNative_markRead
func Java_com_workfort_app_BellNative_markRead(env *C.JNIEnv, cls C.jclass, fort, service C.jstring, id C.jlong) C.jboolean {
	return boolean(app.MarkRead(text(env, fort), text(env, service), int64(id)))
}

//export Java_com_workfort_app_HardwareKeyNative_status
func Java_com_workfort_app_HardwareKeyNative_status(env *C.JNIEnv, cls C.jclass, folder, id C.jstring) C.jstring {
	return str(env, app.HardwareKeyStatus(text(env, id)))
}

//export Java_com_workfort_app_HardwareKeyNative_prepare
func Java_com_workfort_app_HardwareKeyNative_prepare(env *C.JNIEnv, cls C.jclass, folder, id C.jstring, key C.jint) C.jstring {
	return jsonString(env, app.HardwareKeyReview(text(env, id)))
}

//export Java_com_workfort_app_HardwareKeyNative_execute
func Java_com_workfort_app_HardwareKeyNative_execute(env *C.JNIEnv, cls C.jclass, folder C.jstring, handle C.jlong, pin C.jbyteArray, link C.jobject, usb C.jboolean) C.jstring {
	return jsonString(env, app.HardwareKeyRun()) // Kotlin wipes the PIN
}

//export Java_com_workfort_app_HardwareKeyNative_close
func Java_com_workfort_app_HardwareKeyNative_close(env *C.JNIEnv, cls C.jclass, folder C.jstring, handle C.jlong) {
}
