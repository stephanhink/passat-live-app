package de.passatlive.app;

import android.Manifest;
import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

/** Zeigt das Dashboard (assets/www) im WebView und verbindet es mit dem KKL-Kabel. */
public class MainActivity extends Activity {

    private static final String START_URL = "https://appassets.androidplatform.net/assets/www/index.html";

    private WebView web;
    private UsbBridge bridge;

    private final BroadcastReceiver usbReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(intent.getAction())) {
                bridge.onDetached();
                dispatch("passat-usb-detached");
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setShowWhenLocked(true);
        setTurnScreenOn(true);

        bridge = new UsbBridge(this);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }
        });
        // Auch bei ausgeschaltetem Display mit voller Priorität weiterrechnen
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        web.addJavascriptInterface(bridge, "PassatNative");
        setContentView(web);
        // Nach einem Update alten Zwischenspeicher der Seiten verwerfen
        try {
            long ver = getPackageManager().getPackageInfo(getPackageName(), 0).getLongVersionCode();
            android.content.SharedPreferences sp = getSharedPreferences("app", MODE_PRIVATE);
            if (sp.getLong("ver", -1) != ver) { web.clearCache(true); sp.edit().putLong("ver", ver).apply(); }
        } catch (Exception ignored) { }
        web.getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        web.loadUrl(START_URL);

        IntentFilter f = new IntentFilter(UsbManager.ACTION_USB_DEVICE_DETACHED);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(usbReceiver, f, Context.RECEIVER_EXPORTED);
        else registerReceiver(usbReceiver, f);

        // Benachrichtigung (Dienst) und Standort (GPS in der Fahrt-CSV) erfragen
        java.util.List<String> ask = new java.util.ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ask.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!granted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            ask.add(Manifest.permission.ACCESS_FINE_LOCATION);
            ask.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        }
        if (!ask.isEmpty()) requestPermissions(ask.toArray(new String[0]), 1);
        else askBackgroundLocation();
    }

    private boolean granted(String p) { return checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED; }

    /** "Standort immer erlauben": damit das GPS auch bei ausgeschaltetem Display läuft. Nur einmal fragen. */
    private void askBackgroundLocation() {
        if (!granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) return;
        android.content.SharedPreferences sp = getSharedPreferences("app", MODE_PRIVATE);
        if (sp.getBoolean("bgLocAsked", false)) return;
        sp.edit().putBoolean("bgLocAsked", true).apply();
        requestPermissions(new String[]{Manifest.permission.ACCESS_BACKGROUND_LOCATION}, 2);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        super.onRequestPermissionsResult(code, perms, results);
        if (granted(Manifest.permission.ACCESS_FINE_LOCATION)) {
            bridge.onLocationPermission();
            if (code == 1) askBackgroundLocation();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) dispatch("passat-usb-attached");
    }

    private void dispatch(String event) {
        if (web != null) web.post(() -> web.evaluateJavascript("window.dispatchEvent(new Event('" + event + "'))", null));
    }

    @Override
    public void onBackPressed() {
        // Nicht beenden, sondern nur in den Hintergrund: die Messung läuft weiter.
        moveTaskToBack(true);
    }

    // Bewusst kein web.onPause()/pauseTimers(): die Abfrage soll auch bei ausgeschaltetem Display weiterlaufen.

    @Override
    protected void onDestroy() {
        try { unregisterReceiver(usbReceiver); } catch (Exception ignored) { }
        bridge.close();
        bridge.running(false);
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
