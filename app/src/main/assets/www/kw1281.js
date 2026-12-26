// KW1281 (VAG K-Leitung) im Browser – Umsetzung von PassatDiag.Core/Kw1281Connection.cs.
// Läuft gegen jeden "Port" mit: open(baud), close(), setBreak(on), readByte(timeoutMs) -> -1|Byte,
// writeByte(b), discardInput(). FtdiPort (WebUSB) liegt in ftdi.js.

export class Kw1281Error extends Error {}
export class Kw1281Nak extends Kw1281Error {}
/** Antwort unbrauchbar, die Sitzung läuft aber weiter: Anfrage einfach wiederholen. */
export class Kw1281Garbled extends Kw1281Error {}

const ACK = 0x09, NAK = 0x0a, END = 0x06, READ_GROUP = 0x29, GROUP_RESP = 0xe7, GROUP_RAW = 0x02, ASCII = 0xf6;

// In der Android-App ersetzt native-port.js das Warten (Timer werden bei Display aus gebremst).
const sleep = ms => globalThis.passatSleep ? globalThis.passatSleep(ms) : new Promise(r => setTimeout(r, ms));

export class Kw1281Connection {
  constructor(port, opt = {}) {
    this.port = port;
    this.counter = 0;
    this.fiveBaudBitMs = opt.fiveBaudBitMs ?? 200;
    this.idleBeforeInitMs = opt.idleBeforeInitMs ?? 300;
    this.syncTimeoutMs = opt.syncTimeoutMs ?? 1500;
    this.byteTimeoutMs = opt.byteTimeoutMs ?? 500;
    this.log = opt.log ?? (() => {});
    this.connected = false;
    this.identification = [];
    // Diagnose: wie lange braucht das Handy für "Byte senden + Echo lesen" (ms)
    this.echoMaxMs = 0;
    this.echoSumMs = 0;
    this.echoCount = 0;
  }

  takeEchoStats() {
    const s = { max: this.echoMaxMs, avg: this.echoCount ? this.echoSumMs / this.echoCount : 0 };
    this.echoMaxMs = 0; this.echoSumMs = 0; this.echoCount = 0;
    return s;
  }

  async connect(address, bauds = [10400, 9600]) {
    const msgs = [];
    for (const baud of bauds) {
      try { await this.#connectOnce(address, baud); return; }
      catch (e) {
        if (!(e instanceof Kw1281Error)) throw e;
        msgs.push(e.message);
        this.log(`Verbindung mit ${baud} Baud fehlgeschlagen: ${e.message}`);
        await this.port.close();
        await sleep(this.idleBeforeInitMs * 2);
      }
    }
    throw new Kw1281Error(msgs.join(" | ") || "Keine Verbindung.");
  }

  async #connectOnce(address, baud) {
    this.connected = false; this.identification = []; this.idBlocks = []; this.address = address; this.baud = baud;
    this.log(`Öffne K-Leitung mit ${baud} Baud, reize Adresse ${hex(address)} …`);
    await this.port.open(baud);
    await this.port.setBreak(false);
    await sleep(this.idleBeforeInitMs);
    this.port.discardInput();
    await this.#fiveBaud(address);

    const t0 = performance.now();
    let sync = -1;
    const seen = [];
    while (performance.now() - t0 < this.syncTimeoutMs) {
      const b = await this.port.readByte(this.syncTimeoutMs - (performance.now() - t0));
      if (b < 0) break;
      if (b === 0x55) { sync = b; break; }
      if (seen.length < 16) seen.push(b);
    }
    if (sync !== 0x55) {
      const what = seen.length ? "empfangen: " + seen.map(hex).join(" ") : "Leitung still";
      throw new Kw1281Error(`Kein Sync-Byte vom Steuergerät bei ${baud} Baud (${what}). Zündung an?`);
    }
    const kw1 = await this.#read("Schlüsselbyte 1"), kw2 = await this.#read("Schlüsselbyte 2");
    if ((kw1 & 0x7f) !== 0x01 || kw2 !== 0x8a) throw new Kw1281Error(`Unerwartete Schlüsselbytes ${hex(kw1)} ${hex(kw2)}`);
    await sleep(25);
    await this.#writeEcho(~kw2 & 0xff);

    let block = await this.receiveBlock();
    while (block.title === ASCII) {
      this.idBlocks.push(block.data); // Rohdaten für Diagnose (Teilenummer, Codierung)
      const t = String.fromCharCode(...block.data.map(b => b & 0x7f)).replace(/[\x00-\x1f]/g, " ").trim();
      if (t) this.identification.push(t);
      await this.sendBlock(ACK);
      block = await this.receiveBlock();
    }
    if (block.title !== ACK) throw new Kw1281Error("Unerwarteter Block nach Kennung.");
    this.connected = true;
    this.log("Verbunden: " + this.identification.join(" | "));
  }

  async #fiveBaud(address) {
    const bits = [false];
    let ones = 0;
    for (let i = 0; i < 7; i++) { const b = ((address >> i) & 1) !== 0; if (b) ones++; bits.push(b); }
    bits.push(ones % 2 === 0); // ungerade Parität
    bits.push(true);           // Stoppbit
    const t0 = performance.now();
    for (let i = 0; i < bits.length; i++) {
      await this.port.setBreak(!bits[i]);
      if (i === bits.length - 1) break;
      const wait = t0 + (i + 1) * this.fiveBaudBitMs - performance.now();
      if (wait > 0) await sleep(wait);
    }
    await sleep(Math.min(this.fiveBaudBitMs / 2, 50));
    this.port.discardInput();
  }

  async receiveBlock() {
    const len = await this.#read("Blocklänge");
    await this.#writeEcho(~len & 0xff);
    if (len < 3) throw new Kw1281Error(`Ungültige Blocklänge ${len}`);
    const body = [];
    for (let i = 0; i < len - 1; i++) {
      const b = await this.#read("Blockdaten");
      body.push(b);
      await this.#writeEcho(~b & 0xff);
    }
    const end = await this.#read("Blockende");
    if (end !== 0x03) {
      // Ein Byte kam doppelt an, "end" ist deshalb das letzte Datenbyte (Messfahrt 26.12.2026: 8 von 8
      // Fällen). Quittieren und das echte Blockende abholen, dann bleibt die Sitzung bestehen.
      // Eine neue Anmeldung nimmt das Motorsteuergerät bei hoher Drehzahl nicht an.
      const expected = (this.counter + 1) & 0xff;
      await this.#writeEcho(~end & 0xff);
      if (await this.#read("Blockende") !== 0x03) throw new Kw1281Error(`Falsches Blockende ${hex(end)}`);
      this.counter = expected;
      throw new Kw1281Garbled(`Doppeltes Byte im Block (statt Blockende ${hex(end)})`);
    }
    this.counter = body[0];
    return { counter: body[0], title: body[1], data: body.slice(2) };
  }

  async sendBlock(title, data = []) {
    this.counter = (this.counter + 1) & 0xff;
    const bytes = [data.length + 3, this.counter, title, ...data, 0x03];
    for (let i = 0; i < bytes.length; i++) {
      await this.#writeEcho(bytes[i]);
      if (i === bytes.length - 1) break;
      const c = await this.#read("Quittung");
      if (c !== (~bytes[i] & 0xff)) throw new Kw1281Error(`Falsche Quittung ${hex(c)} für ${hex(bytes[i])}`);
    }
  }

  async transact(title, data = []) {
    if (!this.connected) throw new Kw1281Error("Nicht verbunden.");
    await this.sendBlock(title, data);
    const r = await this.receiveBlock();
    if (r.title === NAK) throw new Kw1281Nak(`Steuergerät lehnt ab (${hex(title)}).`);
    return r;
  }

  async keepAlive() {
    const r = await this.transact(ACK);
    if (r.title !== ACK) throw new Kw1281Error("Unerwartete Antwort auf ACK.");
  }

  async readGroup(group) {
    const r = await this.transact(READ_GROUP, [group]);
    if (r.title === GROUP_RESP) {
      const out = [];
      for (let i = 0; i + 2 < r.data.length; i += 3) out.push(decode(r.data[i], r.data[i + 1], r.data[i + 2]));
      return out;
    }
    if (r.title === GROUP_RAW) return [];
    throw new Kw1281Error(`Unerwartete Antwort auf Gruppe ${group}.`);
  }

  async disconnect() {
    if (this.connected) { try { await this.sendBlock(END); } catch { /* egal */ } }
    this.connected = false;
    await this.port.close();
  }

  async #read(what) {
    const b = await this.port.readByte(this.byteTimeoutMs);
    if (b < 0) { this.connected = false; throw new Kw1281Error(`Zeitüberschreitung beim Lesen (${what}).`); }
    return b;
  }

  async #writeEcho(b) {
    const t0 = performance.now();
    await this.port.writeByte(b);
    const e = await this.#read("Echo");
    const ms = performance.now() - t0;
    if (ms > this.echoMaxMs) this.echoMaxMs = ms;
    this.echoSumMs += ms; this.echoCount++;
    if (e !== b) throw new Kw1281Error(`Echo ${hex(e)} statt ${hex(b)} – Kabel gestört?`);
  }
}

const hex = b => "0x" + (b & 0xff).toString(16).toUpperCase().padStart(2, "0");

// Umrechnung (Formel, a, b) -> {value, text, unit}; Auszug aus Formulas.cs (alle bisher gesehenen Formeln).
export function decode(f, a, b) {
  const A = a, B = b;
  const num = (v, unit) => ({ value: v, text: String(v), unit });
  const txt = (t, unit = "") => ({ value: null, text: t, unit });
  switch (f) {
    case 0x01: return num(0.2 * A * B, "/min");
    case 0x02: return num(A * 0.002 * B, "%");
    case 0x04: return num(Math.abs(B - 127) * 0.01 * A, B >= 127 ? "° n.OT" : "° v.OT");
    case 0x05: return num(A * (B - 100) * 0.1, "°C");
    case 0x06: return num(0.001 * A * B, "V");
    case 0x07: return num(0.01 * A * B, "km/h");
    case 0x08: return num(0.1 * A * B, "");
    case 0x0c: return num(0.001 * A * B, "Ω");
    case 0x0e: return num(0.005 * A * B, "bar");
    case 0x10: return txt((b & a).toString(2).padStart(8, "0"));
    case 0x12: return num(0.04 * A * B, "mbar");
    case 0x13: return num(A * B * 0.01, "l");
    case 0x14: return num(A * (B - 128) / 128, "%");
    case 0x15: return num(0.001 * A * B, "V");
    case 0x17: return num(B / 256 * A, "%");
    case 0x1a: return num(B - A, "°C");
    case 0x1f: return num(B / 2560 * A, "°C");
    case 0x21: return num(a === 0 ? 100 * B : 100 * B / A, "%");
    case 0x22: return num((B - 128) * 0.01 * A, "kW");
    case 0x23: return num(0.01 * A * B, "l/h");
    case 0x24: return num(A * 2560 + B * 10, "km");
    case 0x25: return txt(b.toString(2).padStart(8, "0"));
    case 0x27: return num(B / 256 * A, "mg/H");
    case 0x2c: return txt(`${String(a).padStart(2, "0")}:${String(b).padStart(2, "0")}`);
    case 0x31: return num(B / 4 * A * 0.1, "mg/H");
    case 0x33: return num((B - 128) / 255 * A, "mg/H");
    case 0x34: return num(B * 0.02 * A - A, "Nm");
    default: return txt(`${a}/${b}`, `(F${f.toString(16)})`);
  }
}
