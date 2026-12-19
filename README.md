# Passat Live (Android-App)

Live-Anzeige für den VW Passat 3BG 1.9 TDI (Motor AVD, EDC15) über ein KKL-Kabel (FTDI FT232R) am Handy.
Die App enthält das Dashboard von passat-live.vercel.app (Version 1) und spricht das Kabel direkt über die
USB-Schnittstelle von Android an.

## Was die App zusätzlich kann
- Startet von selbst, wenn das KKL-Kabel eingesteckt wird (einmal „Immer öffnen“ wählen).
- Läuft weiter, wenn das Display ausgeht oder eine andere App im Vordergrund ist (Benachrichtigung „Messung läuft“).
- Speichert jede Fahrt automatisch alle 5 Minuten und beim Trennen als CSV unter `Download/Passat`.

## Aufbau
- `app/src/main/assets/www/` – das Dashboard (HTML/JS). `native-port.js` ersetzt WebUSB durch die App-Brücke.
- `app/src/main/java/.../UsbBridge.java` – FTDI-Zugriff, Empfangspuffer, CSV-Speicherung.
- `KeepAliveService.java` – Vordergrund-Dienst, damit Android die Messung nicht beendet.

## Bauen
Jeder Push auf `main` baut über GitHub Actions eine APK und legt sie unter *Releases* ab.
Für Updates ohne Deinstallation braucht es einen festen Signierschlüssel in den Repository-Secrets
`KEYSTORE_B64` und `KEYSTORE_PASSWORD`. Fehlen sie, wird bei jedem Build ein neuer Schlüssel erzeugt.
