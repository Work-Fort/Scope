// SPDX-License-Identifier: Apache-2.0
package com.workfort.app;

import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Loads the library into the machine's own Java and calls it as Kotlin does: threads, strings and
 * exceptions over JNI. Arguments: the library, a database, a ZIP file with shell/index.html.
 * Run it with `mise run test-android-go`.
 */
public class GoHost {
    static native byte[] start(byte[] config);
    static native byte[] ask(String method, byte[] args);

    static final List<String> asked = Collections.synchronizedList(new ArrayList<>());

    public static byte[] fromGo(String method, byte[] args) {
        asked.add(method + " " + new String(args, StandardCharsets.UTF_8));
        if (args.length > 0 && new String(args, StandardCharsets.UTF_8).contains("throw")) throw new IllegalStateException("thrown");
        return "{\"ok\":{\"door\":\"\uD83D\uDEAA\"}}".getBytes(StandardCharsets.UTF_8);
    }

    static String text(byte[] b) { return new String(b, StandardCharsets.UTF_8); }

    static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
        System.out.println("ok   " + what);
    }

    static String field(String json, String name) { return json.replaceAll("(?s).*\"" + name + "\":\"([^\"]*)\".*", "$1"); }

    /** Java's own client sets no Host or Sec-Fetch headers, so this speaks HTTP itself. */
    static String http(String origin, String request, String headers, String body) throws Exception {
        String host = origin.substring("http://".length());
        try (java.net.Socket s = new java.net.Socket("127.0.0.1", new URL(origin).getPort())) {
            s.setSoTimeout(20_000);
            byte[] b = body.getBytes(StandardCharsets.UTF_8);
            s.getOutputStream().write((request + " HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\nContent-Length: " + b.length
                + "\r\n" + headers + "\r\n").getBytes(StandardCharsets.UTF_8));
            s.getOutputStream().write(b);
            return text(s.getInputStream().readAllBytes());
        }
    }

    public static void main(String[] args) throws Exception {
        System.load(args[0]);
        check(text(start("{}".getBytes())).contains("\"error\""), "an empty configuration is refused");
        byte[] config = ("{\"database\":\"" + args[1] + "\",\"package\":\"" + args[2] + "\",\"shell\":\"shell\"}").getBytes(StandardCharsets.UTF_8);
        check(text(start(config)).equals("{\"ok\":null}"), "it starts");

        String boot = text(ask("bootstrap", "{}".getBytes()));
        String origin = field(boot, "origin"), token = field(boot, "token");
        String page = http(origin, "GET /", "X-Workfort-Boot: " + field(boot, "boot") + "\r\nSec-Fetch-Site: none\r\nSec-Fetch-Dest: document\r\n", "");
        check(page.startsWith("HTTP/1.1 200") && page.contains("the shell"), "the page opens once");
        String cookie = page.replaceAll("(?s).*Set-Cookie: ([^;]*);.*", "$1");
        String own = "Cookie: " + cookie + "\r\nOrigin: " + origin + "\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Dest: empty\r\nX-Workfort-Loopback: " + token + "\r\n";

        // Go calls Java on its own threads, many at a time.
        List<Thread> threads = new ArrayList<>();
        List<String> wrong = Collections.synchronizedList(new ArrayList<>());
        for (int i = 0; i < 16; i++) {
            Thread t = new Thread(() -> {
                for (int n = 0; n < 25; n++) {
                    try {
                        String a = http(origin, "POST /_host/invoke", own, "{\"command\":\"android_state\",\"args\":{\"x\":\"Tür \uD83D\uDEAA\"}}");
                        if (!a.startsWith("HTTP/1.1 200") || !a.contains("{\"door\":\"\uD83D\uDEAA\"}")) wrong.add(a);
                        if (!BellNative.applyFrame("", "sharkfin", "{\"id\":\"1\",\"channel_uuid\":\"u\",\"title\":\"Tür \uD83D\uDEAA\"}")) wrong.add("frame");
                    } catch (Exception e) {
                        wrong.add(e.toString());
                    }
                }
            });
            t.start();
            threads.add(t);
        }
        for (Thread t : threads) t.join();
        check(wrong.isEmpty(), "400 calls of Java from Go's threads " + wrong.stream().findFirst().orElse(""));
        check(asked.contains("android_state {\"x\":\"Tür \uD83D\uDEAA\"}"), "arguments arrive whole");
        String bell = http(origin, "GET /api/notifications", own, "");
        check(bell.contains("Tür \uD83D\uDEAA") && bell.contains("\"unread\":1"), "a frame reaches the bell, once");
        check(BellNative.markRead("", "sharkfin", 1L) && http(origin, "GET /api/notifications", own, "").contains("\"unread\":0"), "and is read");

        String thrown = http(origin, "POST /_host/invoke", own, "{\"command\":\"android_state\",\"args\":{\"x\":\"throw\"}}");
        check(thrown.startsWith("HTTP/1.1 422") && !thrown.contains("thrown"), "an exception in Java is an error in Go");
        check(text(ask("notification_auth", "{}".getBytes())).equals("{\"ok\":null}"), "signed out");
        check(text(ask("download_link", "{\"path\":\"/x\"}".getBytes())).contains("\"error\""), "no link");
        check(text(ask("bootstrap", null)).contains("\"error\""), "null arguments");

        check(HardwareKeyNative.status("", "req_1").equals("none"), "a hardware-key request is unknown");
        check(HardwareKeyNative.prepare("", "req_1", 0).contains("no hardware-key requests yet"), "and refused");
        check(HardwareKeyNative.execute("", 1L, new byte[] {1}, null, false).contains("\"stale\""), "nothing runs");
        HardwareKeyNative.close("", 1L);
        System.exit(0);
    }
}

class BellNative {
    static native boolean applyFrame(String db, String service, String frame);
    static native boolean markRead(String db, String service, long sourceId);
}

class HardwareKeyNative {
    static native String status(String folder, String id);
    static native String prepare(String folder, String id, int key);
    static native String execute(String folder, long handle, byte[] pin, Object link, boolean usb);
    static native void close(String folder, long handle);
}
