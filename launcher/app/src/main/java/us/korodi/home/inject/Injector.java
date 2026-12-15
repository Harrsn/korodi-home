package us.korodi.home.inject;

import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Key injector that runs as the adb shell user, started by the launcher through its own adb link:
 *
 *   CLASSPATH=base.apk KORODI_INJECT_SECRET=... app_process /system/bin us.korodi.home.inject.Injector 8791
 *
 * The shell user may call InputManager.injectInputEvent; an app may not. Keeping one process alive
 * makes a key press a few milliseconds instead of a fresh `input` VM start (~250 ms) per press.
 *
 * Listens on 127.0.0.1 only. The first line from a client must be the secret (passed via env, not
 * argv, so it doesn't show up in process listings). Then one command per line:
 *   T code   tap (down + up)          D code   key down (auto-repeats while held)
 *   U code   key up                   X b64    type UTF-8 text (base64)
 *   P        ping -> "P"
 */
public final class Injector {
    private static final int INJECT_MODE_ASYNC = 0;
    private static final long REPEAT_DELAY_MS = 400;
    private static final long REPEAT_EVERY_MS = 50;
    private static final long MAX_HOLD_MS = 10_000;
    private static final int MAX_LINE = 8192;

    private final Object inputManager;
    private final Method injectMethod;
    private final KeyCharacterMap charMap;
    private final ScheduledExecutorService repeater = Executors.newSingleThreadScheduledExecutor();
    private final Map<Integer, Held> held = new HashMap<>();

    private static final class Held {
        final long downTime;
        int repeat;
        ScheduledFuture<?> task;
        Held(long downTime) { this.downTime = downTime; }
    }

    private Injector() throws Exception {
        Object im;
        Class<?> cls;
        try {
            cls = Class.forName("android.hardware.input.InputManager");
            im = cls.getDeclaredMethod("getInstance").invoke(null);
        } catch (ReflectiveOperationException e) {
            // Android 14+: the injection entry point moved to InputManagerGlobal.
            cls = Class.forName("android.hardware.input.InputManagerGlobal");
            im = cls.getDeclaredMethod("getInstance").invoke(null);
        }
        inputManager = im;
        injectMethod = cls.getMethod("injectInputEvent", InputEvent.class, int.class);
        charMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    }

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(args[0]);
        String secret = System.getenv("KORODI_INJECT_SECRET");
        if (secret == null || secret.length() < 32) {
            System.err.println("missing secret");
            System.exit(2);
        }
        Looper.prepareMainLooper();
        Injector injector = new Injector();

        ServerSocket server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 4);
        while (true) {
            Socket s = server.accept();
            Thread t = new Thread(() -> injector.serve(s, secret), "korodi-inject-client");
            t.setDaemon(true);
            t.start();
        }
    }

    private void serve(Socket socket, String secret) {
        try (Socket s = socket) {
            s.setTcpNoDelay(true);
            s.setSoTimeout(3000);
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8), 1024);
            OutputStream out = s.getOutputStream();
            String first = in.readLine();
            if (first == null || !MessageDigest.isEqual(first.getBytes(StandardCharsets.UTF_8), secret.getBytes(StandardCharsets.UTF_8))) {
                return;
            }
            s.setSoTimeout(0);
            out.write("OK\n".getBytes(StandardCharsets.UTF_8));
            out.flush();
            String line;
            while ((line = in.readLine()) != null) {
                if (line.length() > MAX_LINE || line.isEmpty()) continue;
                try {
                    handle(line, out);
                } catch (Exception e) {
                    System.err.println("bad command: " + e);
                }
            }
        } catch (Exception e) {
            System.err.println("client error: " + e);
        } finally {
            releaseAll();
        }
    }

    private void handle(String line, OutputStream out) throws Exception {
        char op = line.charAt(0);
        String arg = line.length() > 2 ? line.substring(2) : "";
        switch (op) {
            case 'T': {
                int code = Integer.parseInt(arg);
                long now = SystemClock.uptimeMillis();
                inject(key(now, now, KeyEvent.ACTION_DOWN, code, 0, 0));
                inject(key(now, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, code, 0, 0));
                break;
            }
            case 'D': down(Integer.parseInt(arg)); break;
            case 'U': up(Integer.parseInt(arg)); break;
            case 'X': type(new String(Base64.decode(arg, Base64.DEFAULT), StandardCharsets.UTF_8)); break;
            case 'P': out.write("P\n".getBytes(StandardCharsets.UTF_8)); out.flush(); break;
            default: break;
        }
    }

    private synchronized void down(int code) {
        if (held.containsKey(code)) return;
        long now = SystemClock.uptimeMillis();
        Held h = new Held(now);
        held.put(code, h);
        inject(key(now, now, KeyEvent.ACTION_DOWN, code, 0, 0));
        // Injected keys don't auto-repeat; emulate the kernel's repeat so holds scroll / long-press.
        h.task = repeater.scheduleAtFixedRate(() -> repeat(code), REPEAT_DELAY_MS, REPEAT_EVERY_MS, TimeUnit.MILLISECONDS);
    }

    private synchronized void repeat(int code) {
        Held h = held.get(code);
        if (h == null) return;
        long now = SystemClock.uptimeMillis();
        if (now - h.downTime > MAX_HOLD_MS) { // lost the "up" (dropped phone connection etc.)
            up(code);
            return;
        }
        h.repeat++;
        int flags = h.repeat == 1 ? KeyEvent.FLAG_LONG_PRESS : 0;
        inject(key(h.downTime, now, KeyEvent.ACTION_DOWN, code, h.repeat, flags));
    }

    private synchronized void up(int code) {
        Held h = held.remove(code);
        if (h == null) return;
        if (h.task != null) h.task.cancel(false);
        inject(key(h.downTime, SystemClock.uptimeMillis(), KeyEvent.ACTION_UP, code, 0, 0));
    }

    private synchronized void releaseAll() {
        for (Integer code : held.keySet().toArray(new Integer[0])) up(code);
    }

    private void type(String text) {
        KeyEvent[] events = charMap.getEvents(text.toCharArray());
        if (events == null) {
            // Some characters have no key mapping; type what we can one by one.
            for (char c : text.toCharArray()) {
                KeyEvent[] one = charMap.getEvents(new char[] {c});
                if (one != null) injectAll(one);
            }
            return;
        }
        injectAll(events);
    }

    private void injectAll(KeyEvent[] events) {
        for (KeyEvent e : events) {
            long now = SystemClock.uptimeMillis();
            KeyEvent ev = KeyEvent.changeTimeRepeat(e, now, 0);
            ev.setSource(InputDevice.SOURCE_KEYBOARD);
            inject(ev);
        }
    }

    private static KeyEvent key(long downTime, long eventTime, int action, int code, int repeat, int flags) {
        return new KeyEvent(downTime, eventTime, action, code, repeat, 0,
            KeyCharacterMap.VIRTUAL_KEYBOARD, 0, flags, InputDevice.SOURCE_KEYBOARD);
    }

    private void inject(KeyEvent event) {
        try {
            injectMethod.invoke(inputManager, event, INJECT_MODE_ASYNC);
        } catch (Exception e) {
            System.err.println("inject failed: " + e);
        }
    }
}
