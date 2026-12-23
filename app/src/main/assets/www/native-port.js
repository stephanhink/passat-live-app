// KKL-Kabel (FTDI FT232R) über die Android-App statt WebUSB.
// Gleiche Schnittstelle wie FtdiPort in ftdi.js, damit kw1281.js und poller.js unverändert bleiben.
// window.PassatNative ist die Java-Brücke (UsbBridge.java); alle Aufrufe sind synchron.

const REQ = { RESET: 0, MODEM: 1, FLOW: 2, BAUD: 3, DATA: 4, LATENCY: 9 };
const IFACE = 1;
const N = () => window.PassatNative;

export const isApp = () => typeof window.PassatNative !== "undefined";

// Kurz die Kontrolle abgeben, ohne setTimeout: Chrome bremst Timer im Hintergrund auf 1/s
// oder sogar 1/min, Nachrichten über einen MessageChannel dagegen nicht.
const ch = new MessageChannel(), queue = [];
ch.port1.onmessage = () => queue.shift()?.();
export const yieldTask = () => new Promise(r => { queue.push(r); ch.port2.postMessage(0); });

// Genaues Warten in kleinen Schritten (Java blockiert je höchstens 20 ms).
export async function appSleep(ms) {
  const end = performance.now() + ms;
  for (;;) {
    const left = end - performance.now();
    if (left <= 0) return;
    // Nur in längeren Pausen: Die 200-ms-Takte der 5-Baud-Anmeldung bleiben ungestört.
    if (ms > 250) globalThis.passatIdle?.();
    window.PassatNative.pause(Math.max(1, Math.min(20, Math.ceil(left))));
    await yieldTask();
  }
}
if (isApp()) globalThis.passatSleep = appSleep;

export class NativePort {
  constructor() { this.breakOn = false; this.log = () => {}; }

  static async known() { return N().hasPermission() ? new NativePort() : null; }

  static async request() {
    if (!N().hasDevice()) throw new Error("Kein KKL-Kabel gefunden");
    N().requestPermission();
    const end = performance.now() + 30000;
    while (performance.now() < end) {
      if (N().hasPermission()) return new NativePort();
      await new Promise(r => setTimeout(r, 300));
    }
    throw new Error("USB-Zugriff nicht erlaubt");
  }

  #ctrl(request, value, index = IFACE) {
    if (!N().ctrl(request, value, index)) throw new Error("USB-Steuerbefehl fehlgeschlagen");
  }

  async open(baud) {
    if (!N().isOpen()) {
      this.log("USB: Kabel wird geöffnet (App)");
      const err = N().open();
      if (err) throw new Error(err);
    }
    this.#ctrl(REQ.RESET, 0);
    this.#ctrl(REQ.RESET, 1);
    this.#ctrl(REQ.RESET, 2);
    this.#ctrl(REQ.FLOW, 0);
    this.#ctrl(REQ.LATENCY, 1);
    this.#ctrl(REQ.MODEM, 0x0101);
    this.#ctrl(REQ.MODEM, 0x0200);
    await this.setBaud(baud);
    this.breakOn = false;
    this.#setData();
    N().discard();
  }

  async setBaud(baud) {
    const div8 = Math.round(3000000 * 8 / baud);
    const int = Math.floor(div8 / 8), frac = div8 % 8;
    const enc = int | ([0, 3, 2, 4, 1, 5, 6, 7][frac] << 14);
    if (!N().ctrl(REQ.BAUD, enc & 0xffff, (enc >> 16) & 0xffff)) throw new Error("Baudrate nicht gesetzt");
  }

  #setData() { this.#ctrl(REQ.DATA, 8 | (this.breakOn ? 1 << 14 : 0)); }

  async setBreak(on) { this.breakOn = on; this.#setData(); }

  async readByte(timeoutMs) {
    const end = performance.now() + Math.max(1, timeoutMs);
    for (;;) {
      const left = end - performance.now();
      if (left <= 0) return -1;
      const b = N().read(Math.max(1, Math.min(25, Math.ceil(left))));
      if (b >= 0) return b;
      if (!N().isOpen()) return -1;
      await yieldTask(); // Anzeige kurz zum Zug kommen lassen
    }
  }

  async writeByte(b) { if (!N().write(b)) throw new Error("Senden fehlgeschlagen"); }

  discardInput() { N().discard(); }

  async close() { try { if (N().isOpen()) { this.breakOn = false; this.#setData(); } } catch { /* abgezogen */ } }

  async release() { try { N().close(); } catch { /* egal */ } }
}
