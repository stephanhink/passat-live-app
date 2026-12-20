package de.passatlive.app;

import android.app.PendingIntent;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;

import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Brücke zwischen der Webseite (native-port.js) und dem KKL-Kabel (FTDI FT232R).
 * Alle Methoden sind für JavaScript synchron; JavaScript ruft sie auf einem eigenen Thread auf.
 */
public class UsbBridge {

    private static final int FTDI_VID = 0x0403;
    private static final String ACTION_PERMISSION = "de.passatlive.app.USB_PERMISSION";

    private final Context ctx;
    private final UsbManager mgr;
    final GpsTracker gps;

    private UsbDeviceConnection conn;
    private UsbInterface intf;
    private UsbEndpoint epIn, epOut;
    private volatile boolean running;
    private Thread reader;

    // Empfangspuffer (Ring)
    private final byte[] ring = new byte[8192];
    private int head, tail;
    private final Object lock = new Object();

    UsbBridge(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.mgr = (UsbManager) ctx.getSystemService(Context.USB_SERVICE);
        this.gps = new GpsTracker(ctx);
    }

    private UsbDevice findDevice() {
        for (UsbDevice d : mgr.getDeviceList().values()) if (d.getVendorId() == FTDI_VID) return d;
        return null;
    }

    @JavascriptInterface
    public boolean hasDevice() { return findDevice() != null; }

    @JavascriptInterface
    public boolean hasPermission() {
        UsbDevice d = findDevice();
        return d != null && mgr.hasPermission(d);
    }

    @JavascriptInterface
    public void requestPermission() {
        UsbDevice d = findDevice();
        if (d == null || mgr.hasPermission(d)) return;
        Intent i = new Intent(ACTION_PERMISSION).setPackage(ctx.getPackageName());
        int flags = Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0;
        mgr.requestPermission(d, PendingIntent.getBroadcast(ctx, 0, i, flags));
    }

    /** Öffnet das Kabel. Rückgabe: leer bei Erfolg, sonst Fehlermeldung. */
    @JavascriptInterface
    public synchronized String open() {
        if (isOpen()) return "";
        UsbDevice d = findDevice();
        if (d == null) return "Kein KKL-Kabel gefunden";
        if (!mgr.hasPermission(d)) return "Kein USB-Zugriff erlaubt";
        conn = mgr.openDevice(d);
        if (conn == null) return "Kabel lässt sich nicht öffnen";
        intf = d.getInterface(0);
        if (!conn.claimInterface(intf, true)) { conn.close(); conn = null; return "Kabel ist belegt"; }
        epIn = null; epOut = null;
        for (int i = 0; i < intf.getEndpointCount(); i++) {
            UsbEndpoint ep = intf.getEndpoint(i);
            if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
            if (ep.getDirection() == UsbConstants.USB_DIR_IN) epIn = ep; else epOut = ep;
        }
        if (epIn == null || epOut == null) { close(); return "Unbekanntes Kabel (keine Bulk-Endpunkte)"; }
        discard();
        running = true;
        reader = new Thread(this::readLoop, "kkl-reader");
        reader.setPriority(Thread.MAX_PRIORITY);
        reader.start();
        return "";
    }

    private void readLoop() {
        final int mps = Math.max(8, epIn.getMaxPacketSize());
        final byte[] buf = new byte[512];
        while (running) {
            UsbDeviceConnection c = conn;
            if (c == null) break;
            int n = c.bulkTransfer(epIn, buf, buf.length, 100);
            if (n <= 2) continue; // nur Statusbytes oder Zeitablauf
            synchronized (lock) {
                for (int p = 0; p < n; p += mps) {
                    int end = Math.min(p + mps, n);
                    for (int i = p + 2; i < end; i++) {
                        ring[head] = buf[i];
                        head = (head + 1) % ring.length;
                        if (head == tail) tail = (tail + 1) % ring.length; // Überlauf: ältestes Byte weg
                    }
                }
                lock.notifyAll();
            }
        }
    }

    @JavascriptInterface
    public boolean isOpen() { return running && conn != null; }

    @JavascriptInterface
    public boolean ctrl(int request, int value, int index) {
        UsbDeviceConnection c = conn;
        if (c == null) return false;
        return c.controlTransfer(0x40, request, value, index, null, 0, 1000) >= 0;
    }

    @JavascriptInterface
    public boolean write(int b) {
        UsbDeviceConnection c = conn;
        if (c == null) return false;
        return c.bulkTransfer(epOut, new byte[]{(byte) b}, 1, 1000) == 1;
    }

    /** Ein Byte lesen, höchstens waitMs warten. -1 = nichts empfangen. */
    @JavascriptInterface
    public int read(int waitMs) {
        long end = System.nanoTime() + waitMs * 1_000_000L;
        synchronized (lock) {
            while (head == tail) {
                long left = (end - System.nanoTime()) / 1_000_000L;
                if (left <= 0 || !running) return -1;
                try { lock.wait(left); } catch (InterruptedException e) { return -1; }
            }
            int b = ring[tail] & 0xff;
            tail = (tail + 1) % ring.length;
            return b;
        }
    }

    @JavascriptInterface
    public void pause(int ms) {
        try { Thread.sleep(Math.max(0, Math.min(ms, 50))); } catch (InterruptedException ignored) { }
    }

    @JavascriptInterface
    public void discard() { synchronized (lock) { head = tail = 0; } }

    @JavascriptInterface
    public synchronized void close() {
        running = false;
        synchronized (lock) { lock.notifyAll(); }
        if (reader != null) { try { reader.join(500); } catch (InterruptedException ignored) { } reader = null; }
        if (conn != null) {
            try { if (intf != null) conn.releaseInterface(intf); } catch (Exception ignored) { }
            conn.close();
            conn = null;
        }
    }

    void onDetached() { close(); }

    /** Hält die App mit Benachrichtigung am Leben, solange gemessen wird. */
    @JavascriptInterface
    public void running(boolean on) {
        Intent i = new Intent(ctx, KeepAliveService.class);
        measuring = on;
        if (on) { ctx.startForegroundService(i); gps.start(); }
        else { ctx.stopService(i); gps.stop(); }
    }

    private volatile boolean measuring;

    /** Nach erteilter Standort-Erlaubnis: GPS nachträglich starten, falls schon gemessen wird. */
    void onLocationPermission() { if (measuring) gps.start(); }

    /** Letzte GPS-Position des Handys als JSON, z. B. {"status":"ok","lat":52.1,"lon":9.7,...}. */
    @JavascriptInterface
    public String gps() { return gps.json(); }

    /** Speichert (bzw. überschreibt) eine CSV in Download/Passat. Rückgabe: Pfad oder leer. */
    @JavascriptInterface
    public String saveCsv(String name, String text) { return saveFile(name, text, "text/csv"); }

    /** Textdatei (z. B. Fehlerprotokoll) in Download/Passat speichern. */
    @JavascriptInterface
    public String saveText(String name, String text) { return saveFile(name, text, "text/plain"); }

    /** Text über das Android-Teilen-Menü weitergeben (WhatsApp, Mail …). */
    @JavascriptInterface
    public void shareText(String subject, String text) {
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_SUBJECT, subject)
                .putExtra(Intent.EXTRA_TEXT, text);
        Intent chooser = Intent.createChooser(send, "Fehlerprotokoll teilen");
        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(chooser);
    }

    /** Direkt an die Claude-App schicken; ist sie nicht installiert, normales Teilen-Menü. */
    @JavascriptInterface
    public void shareToClaude(String text) {
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
                .setPackage("com.anthropic.claude").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try { ctx.startActivity(send); }
        catch (Exception e) { shareText("Fehlerprotokoll Passat", text); }
    }

    private String saveFile(String name, String text, String mime) {
        String dir = "Download/Passat/";
        ContentResolver cr = ctx.getContentResolver();
        Uri coll = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        Uri uri = null;
        try (Cursor c = cr.query(coll, new String[]{MediaStore.Downloads._ID},
                MediaStore.Downloads.DISPLAY_NAME + "=? AND " + MediaStore.Downloads.RELATIVE_PATH + "=?",
                new String[]{name, dir}, null)) {
            if (c != null && c.moveToFirst()) uri = Uri.withAppendedPath(coll, String.valueOf(c.getLong(0)));
        } catch (Exception ignored) { }
        try {
            if (uri == null) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(MediaStore.Downloads.MIME_TYPE, mime);
                v.put(MediaStore.Downloads.RELATIVE_PATH, dir);
                uri = cr.insert(coll, v);
            }
            if (uri == null) return "";
            try (OutputStream os = cr.openOutputStream(uri, "wt")) {
                os.write(text.getBytes(StandardCharsets.UTF_8));
            }
            return dir + name;
        } catch (Exception e) {
            return "";
        }
    }
}
