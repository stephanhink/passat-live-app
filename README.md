# Passat Live (Android-App)

Live-Anzeige für den VW Passat 3BG 1.9 TDI (Motor AVD, EDC15) über ein KKL-Kabel (FTDI FT232R) am Handy.
Die App enthält das Dashboard von passat-live.vercel.app (Version 1) und spricht das Kabel direkt über die
USB-Schnittstelle von Android an.

> [!WARNING]
> **Benutzung auf eigene Gefahr.** Dies ist ein privates Hobbyprojekt, kein geprüftes Werkstattwerkzeug.
> Es gibt keine Gewährleistung und keine Haftung für Schäden am Fahrzeug, an Steuergeräten oder
> an anderen Geräten (siehe auch Abschnitte 15 und 16 der `LICENSE.md`).
> - Einige Funktionen **schreiben ins Steuergerät**: Fehlerspeicher löschen, Grundeinstellung
>   (z. B. Klimaklappen kalibrieren) und Service-Reset. Nur nutzen, wenn du weißt, was sie bewirken.
> - Diese Funktionen nur im Stand mit Zündung an verwenden. Während der Fahrt die App nicht bedienen.
> - Getestet nur an einem Passat 3BG 1.9 TDI (AVD, EDC15). Andere Fahrzeuge und Steuergeräte
>   können anders reagieren.

## Warum diese App?
Ein günstiger OBD2-Bluetooth-Stecker zeigt beim Passat 3BG nur die genormten Abgaswerte. Die
VW-eigenen Steuergeräte (Motor, Kombi, Klima, ABS, Airbag …) erreicht man nur über die K-Leitung mit
dem VW-Protokoll KW1281. Genau das spricht diese App, direkt vom Handy aus, ohne Laptop:

- **Live-Anzeige im Auto:** Öl- und Kühlmitteltemperatur, Öldruckschalter, Tempo, Drehzahl, Ladedruck,
  Einspritzmenge, Verbrauch (aktuell und Ø der Fahrt), Tankinhalt und Außentemperatur.
- **Fahrtenbuch für die Auswertung:** Alle Messwerte plus GPS-Position landen in einer CSV pro Tag, die
  man später am Computer auswerten kann (Verbrauch, Strecken, Temperaturen).
- **Diagnose wie mit VCDS:** Steuergeräte suchen, Fehlerspeicher mit Klartext lesen und löschen,
  Messwertblöcke ansehen, Service-Intervall zurücksetzen, Klimaklappen per Grundeinstellung kalibrieren.
- **Kostenlos und offen:** Quellcode unter GPL-3.0, keine Werbung, kein Konto, die Daten bleiben auf dem Handy, solange du sie nicht selbst teilst.

## Was du brauchst
- **Android-Handy** ab Android 10.
- **USB-KKL-Kabel mit FTDI-Chip (FT232R)**, oft als „VAG KKL 409.1 USB“ oder „VAG-COM 409.1 FTDI“
  verkauft (USB-Kennung `0403:6001`). Kabel mit **CH340**- oder anderem Chip werden **nicht** erkannt.
  Beim Kauf auf „FTDI“ bzw. „FT232RL“ in der Beschreibung achten.
- **USB-OTG-Adapter** (USB-A-Buchse auf USB-C bzw. Micro-USB, passend zum Handy).
- Ein Fahrzeug mit **K-Leitung** am OBD-Stecker, z. B. Passat 3BG / B5 und ähnliche VW-Konzernfahrzeuge
  bis etwa Baujahr 2004. Reine CAN-Fahrzeuge (z. B. Passat 3C) funktionieren damit nicht.

Die APK gibt es unter [Releases](../../releases/latest). Kabel einstecken, Zündung an, „Verbinden“ tippen.

## Was die App zusätzlich kann
- Startet von selbst, wenn das KKL-Kabel eingesteckt wird (einmal „Immer öffnen“ wählen).
- Läuft weiter, wenn das Display ausgeht oder eine andere App im Vordergrund ist (Benachrichtigung „Messung läuft“).
- Speichert alle Fahrten eines Tages in eine CSV `Download/Passat/Fahrt_JJJJ-MM-TT.csv` (laufend, wenn die K-Leitung ruht, und beim Trennen). Nach einem Neustart der App läuft die Aufzeichnung im selben Tag weiter; am nächsten Tag beginnt beim Start automatisch eine neue Datei.
- Schreibt alle 5 s die GPS-Position des Handys mit (Spalten `GPS Breite/Länge/Höhe/Tempo/Richtung/Genauigkeit/Alter` in der Motorzeile; während die App das Kombi abfragt oder den Motor neu anmeldet, als eigene Zeile `GPS`). Dafür beim ersten Start den Standort erlauben, am besten „Immer erlauben“.
- Motorwerte haben bei hoher Drehzahl Vorrang: Über 1900/min holt die App keine Kombi-Werte (Öltemperatur, Tank, Außentemperatur), weil das Motorsteuergerät danach keine neue Anmeldung annimmt. Sobald die Drehzahl etwa 5 s darunter liegt, werden sie nachgeholt.

## Aufbau
- `app/src/main/assets/www/` – das Dashboard (HTML/JS). `native-port.js` ersetzt WebUSB durch die App-Brücke.
- `app/src/main/java/.../UsbBridge.java` – FTDI-Zugriff, Empfangspuffer, CSV-Speicherung.
- `app/src/main/java/.../GpsTracker.java` – GPS des Handys (Abfrage jede Sekunde, Speichern alle 5 s).
- `KeepAliveService.java` – Vordergrund-Dienst, damit Android die Messung nicht beendet.

## Bauen
Jeder Push auf `main` baut über GitHub Actions eine APK und legt sie unter *Releases* ab.
Für Updates ohne Deinstallation braucht es einen festen Signierschlüssel in den Repository-Secrets
`KEYSTORE_B64` und `KEYSTORE_PASSWORD`. Fehlen sie, wird bei jedem Build ein neuer Schlüssel erzeugt.

## Diagnose (Seite „Diagnose“)
- Steuergeräte suchen: Teilenummer, Bezeichnung, Codierung, Betriebsnummer und Anzahl der Fehler.
- Fehlerspeicher lesen und löschen (mit Klartexten, VAG- und OBD-Codes).
- Messwertblöcke 0–255 jedes Steuergeräts live ansehen.
- Öltemperatur suchen: vergleicht alle Messwertgruppen des Motorsteuergeräts mit der Öltemperatur im Kombi (liest nur).
- Service-Intervall zurücksetzen (Kombi, Anpassungskanal 02 → 0, mit Sicherheitsabfrage).
- Fehlerverlauf: jede Abfrage (auch vor dem Löschen) wird gespeichert, als Datei abgelegt und kann geteilt werden.

## Lizenz und Quellen
Fehlertexte, Fehlerarten und Messwertformeln stammen aus
[KLineKWP1281Lib](https://github.com/domnulvlad/KLineKWP1281Lib) von domnulvlad (GPL-3.0).
Deshalb steht auch diese App unter der GPL-3.0 (siehe `LICENSE.md`).
