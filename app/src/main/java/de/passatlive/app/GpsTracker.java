package de.passatlive.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Looper;
import android.os.SystemClock;

import java.util.Locale;

/**
 * Liest das GPS des Handys jede Sekunde und merkt sich die letzte Position.
 * JavaScript holt sie über UsbBridge.gps() ab und schreibt sie in die Fahrt-CSV.
 */
class GpsTracker implements LocationListener {

    private static final long INTERVAL_MS = 1000;   // jede Sekunde abfragen, gespeichert wird alle 5 s (dann ist die Position frisch)

    private final Context ctx;
    private final LocationManager lm;
    private volatile Location last;
    private boolean on;

    GpsTracker(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
    }

    boolean hasPermission() {
        return ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    /** Startet die Abfrage (falls erlaubt). Darf mehrfach aufgerufen werden. */
    synchronized void start() {
        if (on || lm == null || !hasPermission()) return;
        try {
            lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, INTERVAL_MS, 0f, this, Looper.getMainLooper());
            on = true;
        } catch (SecurityException | IllegalArgumentException ignored) { }
    }

    synchronized void stop() {
        if (!on) return;
        try { lm.removeUpdates(this); } catch (Exception ignored) { }
        on = false;
    }

    /** Status für die Anzeige/CSV: "aus", "keine Erlaubnis", "GPS am Handy aus", "sucht", "ok". */
    String state() {
        if (!hasPermission()) return "keine Erlaubnis";
        if (lm == null || !lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) return "GPS am Handy aus";
        if (!on) return "aus";
        Location l = last;
        if (l == null || ageMs(l) > 15000) return "sucht";
        return "ok";
    }

    /** Letzte Position als JSON (leer, wenn keine). Punkt als Dezimaltrenner. */
    String json() {
        Location l = last;
        String st = state();
        if (l == null) return "{\"status\":\"" + st + "\"}";
        StringBuilder b = new StringBuilder("{");
        b.append("\"status\":\"").append(st).append('"');
        b.append(String.format(Locale.ROOT, ",\"zeit\":%d,\"alter\":%.1f,\"lat\":%.6f,\"lon\":%.6f",
                l.getTime(), ageMs(l) / 1000.0, l.getLatitude(), l.getLongitude()));
        if (l.hasAltitude()) b.append(String.format(Locale.ROOT, ",\"hoehe\":%.0f", l.getAltitude()));
        if (l.hasSpeed()) b.append(String.format(Locale.ROOT, ",\"tempo\":%.1f", l.getSpeed() * 3.6));
        if (l.hasBearing()) b.append(String.format(Locale.ROOT, ",\"richtung\":%.0f", l.getBearing()));
        if (l.hasAccuracy()) b.append(String.format(Locale.ROOT, ",\"genau\":%.0f", l.getAccuracy()));
        return b.append('}').toString();
    }

    private static long ageMs(Location l) {
        return (SystemClock.elapsedRealtimeNanos() - l.getElapsedRealtimeNanos()) / 1_000_000L;
    }

    @Override public void onLocationChanged(Location l) { last = l; }
    @Override public void onProviderEnabled(String p) { }
    @Override public void onProviderDisabled(String p) { }
    @Override public void onStatusChanged(String p, int s, Bundle b) { }
}
