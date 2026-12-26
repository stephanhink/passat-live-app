// Diagnose für den Passat 3BG über KW1281: Steuergeräte suchen, Fehlerspeicher lesen/löschen,
// Messwertblöcke frei wählen, Service-Intervall zurücksetzen.
import { Kw1281Connection, Kw1281Error, Kw1281Garbled, Kw1281Nak } from "./kw1281.js";
import { decodeAny } from "./formeln.js";

// In der Android-App ersetzt native-port.js das Warten (Timer werden bei Display aus gebremst).
const sleep = ms => globalThis.passatSleep ? globalThis.passatSleep(ms) : new Promise(r => setTimeout(r, ms));

const ACK = 0x09, NAK = 0x0a, FAULTS_READ = 0x07, FAULTS_CLEAR = 0x05, FAULTS_RESP = 0xfc;
const BASIC = 0x28, BASIC_RESP = 0xf4, RAW_RESP = 0x02;
const ADAPT_READ = 0x21, ADAPT_TEST = 0x22, ADAPT_SAVE = 0x2a, ADAPT_RESP = 0xe6, GROUP = 0x29, GROUP_RESP = 0xe7;

// Typische Steuergeräte im Passat B5/3BG
export const MODULES = [
  { addr: 0x01, name: "Motorelektronik", bauds: [9600, 9600] },
  { addr: 0x02, name: "Getriebeelektronik" },
  { addr: 0x03, name: "ABS / Bremsen" },
  { addr: 0x08, name: "Klima / Heizung" },
  { addr: 0x15, name: "Airbag" },
  { addr: 0x16, name: "Lenkradelektronik" },
  { addr: 0x17, name: "Kombiinstrument" },
  { addr: 0x25, name: "Wegfahrsperre" },
  { addr: 0x35, name: "Zentralverriegelung" },
  { addr: 0x45, name: "Innenraumüberwachung" },
  { addr: 0x46, name: "Komfortsystem" },
  { addr: 0x55, name: "Leuchtweitenregelung" },
  { addr: 0x56, name: "Radio" },
  { addr: 0x37, name: "Navigation" },
  { addr: 0x77, name: "Telefon" },
];
export const moduleName = a => MODULES.find(m => m.addr === a)?.name ?? "Steuergerät";
export const hex2 = a => a.toString(16).toUpperCase().padStart(2, "0");

let texts = null;
async function loadTexts() {
  if (!texts) texts = await (await fetch("fehlertexte.json")).json();
  return texts;
}

/** Kennung aus den Rohblöcken: Teilenummer, Bezeichnung, Codierung, Betriebsnummer (WSC). */
export function parseIdent(blocks) {
  const str = d => String.fromCharCode(...d.map(b => b & 0x7f)).replace(/[\x00-\x1f]/g, " ").trim();
  const out = { partNumber: "", component: "", coding: null, wsc: null };
  // Codierblock: 5 Bytes mit Binärwerten. Nicht über die Position suchen, manche Geräte schicken
  // ihre Kennung in unterschiedlich vielen Blöcken.
  const isCoding = d => d.length === 5 && d.slice(1).some(b => b < 0x20 || b >= 0x80);
  const text = blocks.filter((d, i) => i === 0 || !isCoding(d));
  const c = blocks.slice(1).find(isCoding);
  if (text[0]) out.partNumber = str(text[0]);
  out.component = text.slice(1).map(str).join(" ").replace(/\s+/g, " ").trim();
  if (c) {
    out.coding = ((c[1] << 8) | c[2]) >> 1;
    out.wsc = ((c[2] & 1) << 16) | (c[3] << 8) | c[4];
  }
  return out;
}

/** Fehlercode lesbar machen (VAG-5-stellig oder OBD P/C/B/U). */
export async function describeFault(code, status) {
  const t = await loadTexts();
  const sporadic = (status & 0x80) !== 0;
  const ec = status & 0x7f;
  const raw = t.e[ec];
  const etext = !raw || raw === "-" ? "keine genauere Angabe vom Steuergerät" : raw;
  // Schreibweise wie VCDS: Fehlerart-Nummer, dahinter 10 = sporadisch, 00 = dauerhaft
  const elab = `${etext} (Fehlerart ${String(ec).padStart(2, "0")}-${sporadic ? "10" : "00"})`;
  let label = String(code).padStart(5, "0"), text = t.k[code];
  if (code >= 0x4000 && code <= 0x7fff) {
    const cat = "PCBU"[(code >> 12) - 4];
    const catCode = ((code >> 8) & 0xf) >> 2;
    const rest = code - (((((code >> 12) & 0xf) << 4) | (catCode << 2)) << 8);
    if (rest <= 999) {
      const obd = `${cat}${catCode}${String(rest).padStart(3, "0")}`;
      label = `${obd} (${String(code).padStart(5, "0")})`;
      const key = parseInt(obd.slice(1), 16) | (((code >> 12) & 0xf) - 4) << 14;
      text = t.o[key] ?? text;
    }
  }
  return { code, label, text: text ?? "Unbekannter Fehler", elab, sporadic };
}

export class Diag {
  constructor(port, log = () => {}) { this.port = port; this.log = log; this.conn = null; this.addr = null; }

  async open(addr) {
    if (this.conn && this.addr === addr && this.conn.connected) return this.conn;
    await this.close();
    const m = MODULES.find(x => x.addr === addr);
    const conn = new Kw1281Connection(this.port, { log: this.log });
    await conn.connect(addr, m?.bauds ?? [10400, 9600]);
    this.conn = conn; this.addr = addr;
    return conn;
  }

  async close() {
    if (this.conn) { try { await this.conn.disconnect(); } catch { /* egal */ } }
    this.conn = null; this.addr = null;
  }

  ident() { return parseIdent(this.conn?.idBlocks ?? []); }

  async readFaults(addr) {
    const c = await this.open(addr);
    let r = await c.transact(FAULTS_READ);
    const raw = [];
    while (r.title === FAULTS_RESP) {
      for (let i = 0; i + 2 < r.data.length; i += 3) raw.push([(r.data[i] << 8) | r.data[i + 1], r.data[i + 2]]);
      r = await c.transact(ACK);
    }
    if (r.title !== ACK) throw new Kw1281Error("Unerwartete Antwort beim Fehlerlesen");
    const list = raw.filter(([code, st]) => !(code === 0xffff && st === 0x88));
    return Promise.all(list.map(([code, st]) => describeFault(code, st)));
  }

  async clearFaults(addr) {
    const c = await this.open(addr);
    let r = await c.transact(FAULTS_CLEAR);
    while (r.title === FAULTS_RESP) r = await c.transact(ACK); // manche Geräte schicken die Liste mit
    if (r.title !== ACK) throw new Kw1281Error("Löschen nicht bestätigt");
  }

  async readGroup(addr, group) {
    const c = await this.open(addr);
    const r = await c.transact(GROUP, [group]);
    if (r.title !== GROUP_RESP) return null;
    const out = [];
    for (let i = 0; i + 2 < r.data.length; i += 3) out.push(decodeAny(r.data[i], r.data[i + 1], r.data[i + 2]));
    return out;
  }

  /** Gruppe lesen, doppelte Bytes wiederholen; null, wenn es die Gruppe nicht gibt. */
  async #tryGroup(addr, group) {
    for (let i = 0; ; i++) {
      try { return await this.readGroup(addr, group); }
      catch (e) {
        if (e instanceof Kw1281Nak) return null;
        if (!(e instanceof Kw1281Garbled) || i >= 2) throw e;
      }
    }
  }

  /** Anderes Steuergerät anmelden: Leitung erst ruhen lassen, bei Misserfolg mit längerer Pause wiederholen. */
  async #switchTo(addr) {
    for (let i = 1; ; i++) {
      await this.close();
      await sleep(2500 * i);
      try { await this.open(addr); return; }
      catch (e) { if (i >= 4) throw e; this.log(`${hex2(addr)}: Versuch ${i} erfolglos (${e.message})`); }
    }
  }

  async #kombiTemps() {
    const v = await this.#tryGroup(0x17, 3);
    const n = i => parseFloat(String(v?.[i]?.text).replace(",", "."));
    if (!Number.isFinite(n(2))) throw new Kw1281Error("Öltemperatur im Kombi nicht lesbar");
    return { cool: n(0), oil: n(2) };
  }

  /**
   * Sucht im Motorsteuergerät ein Feld, das der Öltemperatur des Kombis folgt. Liest nur.
   * Zwei Durchgänge, davor, dazwischen und danach das Kombi: Ein Treffer muss beide Male passen.
   */
  async findOil(progress = () => {}, lastGroup = 255, tolerance = 3) {
    const kombi = [], all = [], temps = [];
    let problem = null;
    const readKombi = async () => { progress("Lese Kombiinstrument", ""); await this.#switchTo(0x17); kombi.push(await this.#kombiTemps()); };
    await readKombi();
    // Ab hier gehen bei einem Fehler die schon gelesenen Werte nicht mehr verloren.
    try { await this.#scanEngine({ kombi, all, temps, lastGroup, progress, readKombi }); }
    catch (e) { problem = e.message; }
    await this.close();
    const oil = kombi.map(k => k.oil);
    const fits = (v, a, b = a) => v >= Math.min(a, b) - tolerance && v <= Math.max(a, b) + tolerance;
    for (const t of temps) t.hit = fits(t.first, oil[0], oil[1]) && (t.second == null || fits(t.second, oil[1], oil[2]));
    // Liegen Öl und Kühlmittel dicht beieinander, kann ein Treffer auch das Kühlmittel sein.
    const ambiguous = kombi.some(k => Math.abs(k.cool - k.oil) < 2 * tolerance);
    return { kombi, temps, all, ambiguous, problem };
  }

  async #scanEngine({ kombi, all, temps, lastGroup, progress, readKombi }) {
    await this.#switchTo(0x01);
    for (let g = 1; g <= lastGroup; g++) {
      progress(`Gruppe ${g} von ${lastGroup}`, `Öl laut Kombi: ${kombi[0].oil} °C`);
      const vals = await this.#tryGroup(0x01, g);
      if (!vals?.length) continue;
      all.push({ group: g, text: vals.map(v => `${v.text} ${v.unit}`.trim()).join(" | ") });
      vals.forEach((v, i) => { if (v.unit === "°C") temps.push({ group: g, field: i + 1, first: parseFloat(String(v.text).replace(",", ".")) }); });
    }
    await readKombi();
    await this.#switchTo(0x01);
    for (const g of [...new Set(temps.map(t => t.group))]) {
      progress(`Prüfe Gruppe ${g} noch einmal`, `Öl laut Kombi: ${kombi[1].oil} °C`);
      const vals = await this.#tryGroup(0x01, g);
      for (const t of temps) if (t.group === g) t.second = parseFloat(String(vals?.[t.field - 1]?.text).replace(",", "."));
    }
    await readKombi();
  }

  /** Grundeinstellung (VCDS Funktion 04): muss wiederholt gesendet werden, solange sie laufen soll. */
  async basicSetting(addr, group) {
    const c = await this.open(addr);
    const r = await c.transact(BASIC, [group]);
    if (r.title !== BASIC_RESP && r.title !== GROUP_RESP) return r.title === RAW_RESP ? [] : null;
    const out = [];
    for (let i = 0; i + 2 < r.data.length; i += 3) out.push(decodeAny(r.data[i], r.data[i + 1], r.data[i + 2]));
    return out;
  }

  async keepAlive() { if (this.conn?.connected) await this.conn.keepAlive(); }

  async readAdaptation(addr, channel) {
    const c = await this.open(addr);
    const r = await c.transact(ADAPT_READ, [channel]);
    if (r.title !== ADAPT_RESP) throw new Kw1281Error("Kanal nicht lesbar");
    return (r.data[1] << 8) | r.data[2];
  }

  /** Anpassung schreiben: erst testen, dann speichern (wie VCDS). */
  async adapt(addr, channel, value) {
    const c = await this.open(addr);
    const hi = (value >> 8) & 0xff, lo = value & 0xff;
    const t = await c.transact(ADAPT_TEST, [channel, hi, lo]);
    if (t.title !== ADAPT_RESP) throw new Kw1281Error("Testwert abgelehnt");
    const wsc = this.ident().wsc ?? 0;
    const s = await c.transact(ADAPT_SAVE, [channel, hi, lo, (wsc >> 16) & 1, (wsc >> 8) & 0xff, wsc & 0xff]);
    if (s.title !== ADAPT_RESP && s.title !== ACK) throw new Kw1281Error("Speichern nicht bestätigt");
  }
}
