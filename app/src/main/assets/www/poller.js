// Abfrage-Schleife: Motor (01) laufend, alle kombiEverySec kurz das Kombiinstrument (17).
// Gleiches Vorgehen wie PassatDiagCli "messen 1 11 3 8 6 --kombi 120".
import { Kw1281Connection, Kw1281Garbled, Kw1281Nak } from "./kw1281.js";

// In der Android-App ersetzt native-port.js das Warten (Timer werden bei Display aus gebremst).
const sleep = ms => globalThis.passatSleep ? globalThis.passatSleep(ms) : new Promise(r => setTimeout(r, ms));

// Feldnamen wie im Live-Dashboard am Laptop (Spalten "G001 Drehzahl [/min]" usw.)
const ENGINE_FIELDS = {
  1: ["Drehzahl", "Einspritzmenge", "Wert 3", "Kühlmitteltemperatur"],
  3: ["Drehzahl", "Luftmasse Soll", "Luftmasse Ist", "AGR-Ventil"],
  6: ["Geschwindigkeit", "Wert 2", "Wert 3", "Wert 4"],
  8: ["Drehzahl", "Wunschmenge", "Begrenzung Drehmoment", "Begrenzung Rauch"],
  11: ["Drehzahl", "Ladedruck Soll", "Ladedruck Ist", "N75"],
};
const KOMBI_FIELDS = {
  1: ["Geschwindigkeit", "Drehzahl", "Status Warnungen", "Uhrzeit"],
  2: ["Kilometerstand", "Tankinhalt", "Tankgeber", "Außentemperatur"],
  3: ["Kühlmitteltemperatur", "Status 2", "Öltemperatur"],
};

export class Poller {
  constructor(port, opt = {}) {
    this.port = port;
    this.groups = opt.groups ?? [1, 11, 6, 3];
    this.kombiEverySec = opt.kombiEverySec ?? 120;
    this.kombiMaxDelaySec = opt.kombiMaxDelaySec ?? 300; // bei Tempomat Kombi (Öltemperatur) spätestens nach 5 min holen
    this.firstKombiSec = opt.firstKombiSec ?? 15;
    // Ab ca. 1950/min nimmt das Motorsteuergerät keine neue Anmeldung an (Messfahrten 17. und 26.12.2026),
    // eine bestehende Verbindung läuft weiter. Darüber haben die Motorwerte Vorrang vor dem Kombi (Öltemperatur).
    this.maxLoginRpm = opt.maxLoginRpm ?? 1900;
    this.calmSec = opt.calmSec ?? 5;                    // so lange muss die Drehzahl vor dem Kombi-Abruf darunter liegen
    this.connOpt = opt.connOpt ?? {};
    this.onEngine = opt.onEngine ?? (() => {});   // (t, {"G001 Drehzahl": 860, ...})
    this.onKombi = opt.onKombi ?? (() => {});     // (t, {...})
    this.onStatus = opt.onStatus ?? (() => {});   // (text, level)
    this.onEvent = opt.onEvent ?? (() => {});     // (art, text) – landet in der CSV
    this.onIdle = opt.onIdle ?? (() => {});       // Leitung ruht gerade (nach Kombi) – Zeit für Speichern o. Ä.
    this.log = opt.log ?? (() => {});
    this.running = false;
  }

  stop() { this.running = false; }

  async run() {
    this.running = true;
    let nextKombi = performance.now() + this.firstKombiSec * 1000;
    let lastKombi = performance.now();
    let fails = 0;
    let cruise = false, postponed = false;
    let rpm = 0, rising = false, calmSince = performance.now();
    while (this.running) {
      const conn = new Kw1281Connection(this.port, { ...this.connOpt, log: this.log });
      const tStart = performance.now();
      let rowsOk = 0, lastStep = "Anmeldung";
      try {
        this.onStatus("Verbinde mit Motorsteuergerät …", "wait");
        // Dein EDC15 antwortet nur mit 9600 Baud; zweiter Versuch ebenfalls mit 9600.
        await conn.connect(0x01, [9600, 9600]);
        if (fails > 0) this.onEvent("Motor wieder verbunden", `nach ${fails} Fehlversuch(en)`);
        fails = 0;
        this.onStatus("Verbunden: " + (conn.identification[0] ?? "Motor"), "ok");
        let groups = [...this.groups];
        // Tempomat aktiv (G006 Wert 4 = 32): Das Steuergerät nimmt eine neue Anmeldung dann manchmal
        // erst verzögert an (Messfahrten 17.–20.12.2026: meist nach ca. 20 s, einmal nach 69 s).
        // Deshalb die Verbindung halten und den Kombi-Abruf aufschieben (höchstens kombiMaxDelaySec).
        // Bei hoher oder steigender Drehzahl ohne Höchstdauer aufschieben: Der Motor käme sonst nicht zurück.
        const loginBlocked = () => rpm > this.maxLoginRpm || rising || performance.now() - calmSince < this.calmSec * 1000;
        const kombiDue = () => performance.now() >= nextKombi && !loginBlocked() &&
          !(cruise && performance.now() - lastKombi < this.kombiMaxDelaySec * 1000);
        while (this.running && !kombiDue() && groups.length) {
          if ((cruise || rpm > this.maxLoginRpm) && performance.now() >= nextKombi && !postponed) {
            postponed = true;
            this.onEvent("Kombi verschoben", `${rpm > this.maxLoginRpm ? "Drehzahl hoch" : "Tempomat aktiv"} – Motorverbindung wird gehalten`);
          }
          const row = {};
          for (const g of [...groups]) {
            try {
              lastStep = `Gruppe ${g}`;
              const vals = await this.#readGroupAgain(conn, g);
              vals.forEach((v, i) => { row[colName(g, i, ENGINE_FIELDS, v.unit)] = v.value ?? v.text; });
            } catch (e) {
              if (e instanceof Kw1281Nak) { groups = groups.filter(x => x !== g); this.log(`Gruppe ${g} nicht vorhanden`); }
              else throw e;
            }
          }
          const s = conn.takeEchoStats();
          row["Diag Antwortzeit max [ms]"] = Math.round(s.max);
          row["Diag Antwortzeit Mittel [ms]"] = Math.round(s.avg * 10) / 10;
          rowsOk++;
          const n = row["G001 Drehzahl [/min]"];
          if (typeof n === "number") {
            rising = rpm > 0 && n - rpm > 50;
            if (n > this.maxLoginRpm) calmSince = performance.now();
            rpm = n;
          }
          if ("G006 Wert 4 []" in row) cruise = Math.round(row["G006 Wert 4 []"]) === 32;
          this.onEngine(Date.now(), row);
        }
        lastStep = "Abmeldung vor Kombi";
        await conn.disconnect();
      } catch (e) {
        try { await conn.disconnect(); } catch { /* egal */ }
        fails++;
        const s = conn.takeEchoStats();
        const dauer = Math.round((performance.now() - tStart) / 1000);
        this.onEvent("Störung Motor", `${e.message} · Fehlversuch ${fails} · Verbindung lief ${dauer} s mit ${rowsOk} Zeilen · zuletzt: ${lastStep} · Antwortzeit max ${Math.round(s.max)} ms`);
        this.onStatus(`Verbindung gestört: ${e.message} – verbinde neu …`, fails > 2 ? "bad" : "wait");
        // Leitung länger in Ruhe lassen, damit das Steuergerät seine alte Sitzung sicher beendet
        // (KW1281: nach Abbruch mindestens ca. 2,5 s Ruhe vor neuer Anmeldung).
        await sleep(fails === 1 ? 3000 : fails <= 3 ? 6000 : 10000);
        if (performance.now() < nextKombi) continue;
      }
      if (this.running && performance.now() >= nextKombi) {
        await sleep(400);
        await this.readKombi();
        lastKombi = performance.now(); postponed = false;
        nextKombi = performance.now() + this.kombiEverySec * 1000;
        // Jetzt ist kein Steuergerät angemeldet: Blockierende Arbeit (CSV speichern) stört hier
        // keinen laufenden Datenblock. Mitten in der Motorsitzung gingen dabei Bytes verloren.
        const tIdle = performance.now();
        try { this.onIdle(); } catch (e) { this.log("onIdle: " + e.message); }
        // Leitung nach dem Kombi länger ruhen lassen: Der erste Anmeldeversuch beim Motor
        // schlug sonst fast immer fehl.
        await sleep(Math.max(0, 2500 - (performance.now() - tIdle)));
      }
    }
    this.onStatus("Gestoppt", "off");
  }

  /** Gruppe lesen; kam ein Byte doppelt an, in derselben Sitzung bis zu zweimal wiederholen. */
  async #readGroupAgain(conn, g) {
    for (let i = 0; ; i++) {
      try { return await conn.readGroup(g); }
      catch (e) {
        if (!(e instanceof Kw1281Garbled) || i >= 2) throw e;
        this.onEvent("Übertragungsfehler abgefangen", `Gruppe ${g}: ${e.message}`);
      }
    }
  }

  async readKombi() {
    const conn = new Kw1281Connection(this.port, { ...this.connOpt, log: this.log });
    try {
      this.onStatus("Lese Kombiinstrument (Öl, Tank) …", "wait");
      await conn.connect(0x17, [10400, 9600]);
      const row = {};
      for (const g of [1, 2, 3]) {
        try {
          const vals = await this.#readGroupAgain(conn, g);
          vals.forEach((v, i) => { row[colName(g, i, KOMBI_FIELDS, v.unit)] = v.value ?? v.text; });
        } catch (e) { if (!(e instanceof Kw1281Nak)) throw e; }
      }
      const s = conn.takeEchoStats();
      row["Diag Antwortzeit max [ms]"] = Math.round(s.max);
      row["Diag Antwortzeit Mittel [ms]"] = Math.round(s.avg * 10) / 10;
      await conn.disconnect();
      this.onKombi(Date.now(), row);
    } catch (e) {
      try { await conn.disconnect(); } catch { /* egal */ }
      this.onEvent("Störung Kombi", e.message);
      this.log("Kombi nicht lesbar: " + e.message);
    }
  }
}

function colName(g, i, fields, unit) {
  const name = fields[g]?.[i] ?? `Wert ${i + 1}`;
  return `G${String(g).padStart(3, "0")} ${name} [${unit}]`;
}
