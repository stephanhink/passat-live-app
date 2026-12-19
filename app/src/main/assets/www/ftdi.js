// FTDI FT232R (KKL-Kabel 0403:6001) direkt über WebUSB – für Chrome auf Android mit USB-OTG.
// Steuerbefehle wie in libftdi. Jedes 64-Byte-Paket vom Chip beginnt mit 2 Statusbytes.

const REQ = { RESET: 0, MODEM: 1, FLOW: 2, BAUD: 3, DATA: 4, LATENCY: 9 };
const IFACE = 1; // Interface A

export const FTDI_FILTERS = [{ vendorId: 0x0403 }];

export class FtdiPort {
  constructor(device) {
    this.dev = device;
    this.buf = [];
    this.waiters = [];
    this.reading = false;
    this.breakOn = false;
    this.log = () => {};
  }

  static async request() {
    const dev = await navigator.usb.requestDevice({ filters: FTDI_FILTERS });
    return new FtdiPort(dev);
  }

  static async known() {
    const list = await navigator.usb.getDevices();
    const dev = list.find(d => d.vendorId === 0x0403);
    return dev ? new FtdiPort(dev) : null;
  }

  async #ctrl(request, value, index = IFACE) {
    const r = await this.dev.controlTransferOut({ requestType: "vendor", recipient: "device", request, value, index });
    if (r.status !== "ok") throw new Error("USB-Steuerbefehl fehlgeschlagen");
  }

  async open(baud) {
    if (!this.dev.opened) {
      this.log("USB: Kabel wird geöffnet");
      await this.dev.open();
      if (this.dev.configuration === null) await this.dev.selectConfiguration(1);
      await this.dev.claimInterface(0);
    }
    await this.#ctrl(REQ.RESET, 0);
    await this.#ctrl(REQ.RESET, 1); // Empfang leeren
    await this.#ctrl(REQ.RESET, 2); // Senden leeren
    await this.#ctrl(REQ.FLOW, 0);
    await this.#ctrl(REQ.LATENCY, 1); // 1 ms statt 16 ms, wichtig für KW1281
    await this.#ctrl(REQ.MODEM, 0x0101); // DTR an (Kabelversorgung)
    await this.#ctrl(REQ.MODEM, 0x0200); // RTS aus
    await this.setBaud(baud);
    this.breakOn = false;
    await this.#setData();
    this.buf = [];
    if (!this.reading) this.#readLoop();
  }

  async setBaud(baud) {
    // FT232R: 3 MHz / Teiler, Teiler mit Achtel-Nachkommastellen
    const div8 = Math.round(3000000 * 8 / baud);
    let int = Math.floor(div8 / 8), frac = div8 % 8;
    const fracCode = [0, 3, 2, 4, 1, 5, 6, 7][frac];
    const enc = int | (fracCode << 14);
    const r = await this.dev.controlTransferOut({ requestType: "vendor", recipient: "device", request: REQ.BAUD, value: enc & 0xffff, index: (enc >> 16) & 0xffff });
    if (r.status !== "ok") throw new Error("Baudrate nicht gesetzt");
  }

  async #setData() {
    await this.#ctrl(REQ.DATA, 8 | (this.breakOn ? 1 << 14 : 0)); // 8N1, optional Break
  }

  async setBreak(on) {
    this.breakOn = on;
    await this.#setData();
  }

  async #readLoop() {
    this.reading = true;
    try {
      while (this.dev.opened) {
        const r = await this.dev.transferIn(1, 512);
        if (r.status === "stall") { this.log("USB: Empfang blockiert (stall), wird freigegeben"); await this.dev.clearHalt("in", 1); continue; }
        if (r.status !== "ok" || !r.data) continue;
        const d = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
        for (let p = 0; p < d.length; p += 64) {
          for (let i = p + 2; i < Math.min(p + 64, d.length); i++) this.buf.push(d[i]);
        }
        if (this.buf.length) this.#wake();
      }
    } catch (e) {
      this.log("USB: Empfang beendet: " + (e?.message || e));
    }
    this.reading = false;
    this.#wake();
  }

  #wake() { const w = this.waiters; this.waiters = []; w.forEach(f => f()); }

  async readByte(timeoutMs) {
    const end = performance.now() + Math.max(1, timeoutMs);
    while (!this.buf.length) {
      const left = end - performance.now();
      if (left <= 0 || !this.reading) return -1;
      await new Promise(res => { const t = setTimeout(res, left); this.waiters.push(() => { clearTimeout(t); res(); }); });
    }
    return this.buf.shift();
  }

  async writeByte(b) {
    const r = await this.dev.transferOut(2, new Uint8Array([b]));
    if (r.status === "stall") { await this.dev.clearHalt("out", 2); throw new Error("Senden blockiert (stall)"); }
    if (r.status !== "ok") throw new Error("Senden fehlgeschlagen");
  }

  discardInput() { this.buf = []; }

  // Verbindung zum Steuergerät endet; das USB-Gerät bleibt offen (schnelles Umschalten Motor <-> Kombi).
  async close() {
    try { if (this.dev.opened) { this.breakOn = false; await this.#setData(); } } catch { /* abgezogen */ }
  }

  async release() {
    try { await this.dev.close(); } catch { /* egal */ }
  }
}
