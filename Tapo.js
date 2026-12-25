// =============================================================================
// Tapo — SignalRGB Plugin  v4.1.0
// Controls Tapo lights directly on your LAN over KLAP: no tapo-rest, no cloud.
// Supports L5xx/L6xx bulbs, L9xx strips and P1xx plugs (on/off).
// Lights must speak KLAP: in the Tapo app, Me > Third-Party Services >
// Third-Party Compatibility on (otherwise newer firmware uses TPAP).
// Transport: XMLHttpRequest, plus a UDP broadcast to find the lights
// =============================================================================

// The default import: `import { udp } from ...` stops the plugin loading
// (SignalRGB 2.5.86).
import udp from "@SignalRGB/udp";

// Controllable parameter globals — declared as var so the SignalRGB runtime
// can overwrite them; defaults are used until the first Render() injection.
var LightingMode    = "Canvas";
var forcedColor     = "0099ff";
var brightnessScale = "100";

// -- Configuration ------------------------------------------------------------

// Minimum canvas frames between sends (at most ~5/s at SignalRGB's default
// 30fps). A Tapo light answers about 3 updates/s and a send waits for the last
// one, so anything below ~10 runs at the light's own pace.
let FRAME_SKIP = 6;

// Minimum HSV delta (0–100) before sending a new command
let MIN_DELTA  = 3;

// Retry backoff after a failed request: doubles per consecutive failure,
// resets on success.
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;

const REQUEST_TIMEOUT_MS = 5000;
const LOCKED_RETRY_MS    = 5 * 60 * 1000;   // a light locked after failed logins
const TPAP_RETRY_MS      = 60 * 1000;       // waiting for Third-Party Compatibility

// Finding lights: Tapo's UDP discovery (as python-kasa). This query, broadcast
// to port 20002, gets a reply from every Tapo device on the network with its
// IP, model, MAC and protocol. Its rsa_key can be anything for those fields.
const DISCOVERY_PORT   = 20002;
const DISCOVERY_QUERY  = [2,0,0,1,0,26,17,0,18,52,86,120,97,198,114,49,123,34,112,97,114,97,109,115,34,58,123,34,114,115,97,95,107,101,121,34,58,34,120,34,125,125];
const SCAN_INTERVAL_MS = 60 * 1000;       // scan this often, and on Scan
const SCAN_SENDS       = 3;               // broadcasts per scan (UDP can drop one)
const SCAN_SEND_GAP_MS = 1000;
const SCAN_LISTEN_MS   = 3000;            // a scan's results are in after this
const SCAN_FORGET_MS   = 5 * 60 * 1000;   // a scanned light not seen this long is dropped
const SCAN_TYPES       = /^SMART\.(TAPOBULB|TAPOPLUG)$/;   // bulbs, strips, plugs; not cameras or hubs

const SETTINGS = "tapoDirect";              // SignalRGB settings group
const TERMINAL_UUID = makeTerminalUuid();

// -- Device identity ----------------------------------------------------------

export function Name()      { return "Tapo"; }
export function Publisher() { return "SignalRGB Community"; }
export function Version()   { return "4.1.0"; }
export function Type()      { return "network"; }

export function SubdeviceController() { return true; }

export function ImageUrl() { return "https://i.ibb.co/0ytq0n9Q/tapo.jpg"; }

export function DefaultPosition() { return [0, 0]; }
export function DefaultScale()    { return 1.0; }

export function Size() { return [1, 1]; }

// -- Device capability detection ----------------------------------------------

// Returns what a given model can do.
// color  → hue/saturation
// dim    → brightness
// leds   → how many LEDs to register in the channel
function deviceCaps(type) {
    const t = String(type || "").toLowerCase();
    if (/^l9(00|20|30)/.test(t))   return { color: true,  dim: true,  leds: 40 }; // RGBIC strips
    if (/^l(530|535|630)/.test(t)) return { color: true,  dim: true,  leds: 1  }; // color bulbs
    if (/^l(510|520|610)/.test(t)) return { color: false, dim: true,  leds: 1  }; // dimmable bulbs
    return                                { color: false, dim: false, leds: 1  }; // plugs / unknown
}

// =============================================================================
// Discovery service
// =============================================================================

export function DiscoveryService() {
    const disc = this;
    this.IconUrl = "https://i.ibb.co/0ytq0n9Q/tapo.jpg";

    let ips      = [];     // light IPs typed into the panel
    let authHash = null;   // KLAP auth hash, SHA256(SHA1(email) + SHA1(password))
    let gen      = 0;      // bumped on every config change; stale answers are ignored

    // Lights found by scanning: IP → { mac, model, lastSeen }
    const found = new Map();
    let scanner    = null;   // UDP socket; null when SignalRGB has none
    let scan       = null;   // { startedAt, sent } while a scan runs
    let nextScanAt = 0;
    let scanLine   = null;   // the panel's scan status line (kept across refreshes)

    // Per IP: { session, gen, state, retryAt, backoff }
    const probes = new Map();

    // Status lines for the panel. Never announced, so never a device.
    const status = new TapoStatus();
    const statusByKey = new Map();

    function setStatus(key, line) {
        if (line === null) statusByKey.delete(key);
        else statusByKey.set(key, line);
        status.lines = Array.from(statusByKey.values());
        service.log("[Tapo] " + (line === null ? key + ": cleared" : line));
        pushStatus();
    }

    function pushStatus() {
        if (service.getController(status.id) !== undefined && typeof service.updateController === "function") {
            service.updateController(status);
        }
    }

    // The panel reads the saved settings from the status object: values set
    // on `this` reach QML's `discovery` only as function stubs.
    function publishSettings() {
        status.ipsText   = ips.join(", ");
        status.frameSkip = FRAME_SKIP;
        status.minDelta  = MIN_DELTA;
    }

    function getSetting(key) {
        if (typeof service.getSetting !== "function") return undefined;
        try { return service.getSetting(SETTINGS, key); } catch (e) { return undefined; }
    }
    function saveSetting(key, value) {
        if (typeof service.saveSetting !== "function") return;
        try { service.saveSetting(SETTINGS, key, value); } catch (e) { /* not saved */ }
    }

    // Called once when SignalRGB loads the plugin.
    this.Initialize = function() {
        ips = parseIps(getSetting("ips") || "");
        let hex = getSetting("klapHash");
        if (hex === undefined || hex === null) {
            // A login saved by the Tapo direct probe plugin, used once.
            try { hex = service.getSetting("tapoProbe", "klapHash"); } catch (e) { hex = null; }
            if (typeof hex === "string" && /^[0-9a-f]{64}$/.test(hex)) saveSetting("klapHash", hex);
        }
        authHash = typeof hex === "string" && /^[0-9a-f]{64}$/.test(hex) ? hexToBytes(hex) : null;
        const fs = parseInt(getSetting("frameSkip"));
        const md = parseInt(getSetting("minDelta"));
        if (!isNaN(fs) && fs >= 1) FRAME_SKIP = fs;
        if (!isNaN(md) && md >= 0) MIN_DELTA  = md;

        publishSettings();
        service.addController(status);
        startScanner();
        refresh();
    };

    // Called periodically by SignalRGB.
    this.Update = function() {
        if (scanner) {
            if (!scan && Date.now() >= nextScanAt) startScan();
            if (scan) {
                const t = Date.now() - scan.startedAt;
                if (scan.sent < SCAN_SENDS && t >= scan.sent * SCAN_SEND_GAP_MS) {
                    scan.sent++;
                    sendQuery();
                }
                if (t >= SCAN_LISTEN_MS) finishScan();
            }
        }
        for (const [ip, p] of probes) {
            p.session.tick();
            if (p.state === "retry" && Date.now() >= p.retryAt) probe(ip);
        }
        for (const cont of service.controllers) {
            const obj = cont.obj;
            if (obj.isStatus || obj.announced) continue;
            obj.announced = true;
            service.log("[Tapo] Announcing: " + obj.name);
            service.announceController(obj);
        }
    };

    this.Discovered = function(value) {
        if (service.getController(value.id) === undefined) {
            service.addController(new TapoBridge(value));
        }
    };

    // From QML: look for lights now.
    this.scanNow = function() {
        if (!scanner) return;
        if (!scan) startScan();
        setScanLine("Scan: looking for Tapo lights…");
    };

    // From QML: the light IPs, separated by commas or spaces.
    this.setDevices = function(text) {
        ips = parseIps(text);
        saveSetting("ips", ips.join(","));
        publishSettings();
        refresh();
    };

    // From QML: the Tapo app's email and password. Only the KLAP hash is
    // kept; the email and password are dropped right here.
    this.setLogin = function(email, password) {
        email = String(email || "").trim();
        password = String(password || "");
        if (!email || !password) {
            setStatus("login", "Login: enter both the email and the password.");
            return;
        }
        authHash = sha256(concatBytes(sha1(utf8Encode(email)), sha1(utf8Encode(password))));
        saveSetting("klapHash", bytesToHex(authHash));
        refresh();
    };

    this.forgetLogin = function() {
        authHash = null;
        saveSetting("klapHash", "");
        refresh();
    };

    // From QML: render tuning, saved and pushed to running devices.
    this.setRenderConfig = function(newFrameSkip, newMinDelta) {
        const fs = parseInt(newFrameSkip);
        const md = parseInt(newMinDelta);
        if (!isNaN(fs) && fs >= 1) FRAME_SKIP = fs;
        if (!isNaN(md) && md >= 0) MIN_DELTA  = md;

        saveSetting("frameSkip", String(FRAME_SKIP));
        saveSetting("minDelta",  String(MIN_DELTA));

        publishSettings();
        pushStatus();

        for (const cont of service.controllers) {
            if (cont.obj.isStatus) continue;
            cont.obj.frameSkip = FRAME_SKIP;
            cont.obj.minDelta  = MIN_DELTA;
        }
    };

    // Drops every device and checks each IP again with the current login.
    function refresh() {
        gen++;
        // Iterate over a copy: removing while iterating skips entries.
        for (const cont of Array.from(service.controllers)) {
            if (!cont.obj.isStatus) service.removeController(cont);
        }
        probes.clear();
        statusByKey.clear();
        setStatus("login", authHash ? "Login: saved (only its KLAP hash, never the password)." : "Login: not set. Enter your Tapo email and password above.");
        if (scanLine) setStatus("scan", scanLine);
        const all = allIps();
        if (all.length === 0) {
            setStatus("ips", scanner
                ? "No lights found yet. Scanning; lights on another network need their IP entered above."
                : "No lights yet. Enter their IPs above (comma-separated) and press Apply.");
        }
        for (const ip of all) probe(ip);
        startScan();
    }

    // Typed IPs first, then any found by scanning.
    function allIps() {
        const all = ips.slice();
        for (const ip of found.keys()) if (!all.includes(ip)) all.push(ip);
        return all;
    }

    function setScanLine(line) {
        scanLine = line;
        setStatus("scan", line);
    }

    function startScanner() {
        try {
            if (typeof udp === "undefined" || !udp || typeof udp.createSocket !== "function") throw new Error("no udp module");
            scanner = udp.createSocket();
            scanner.on("message", onScanReply);
            scanner.on("error", (e) => service.log("[Tapo] scan socket error: " + JSON.stringify(e)));
            scanner.bind(0);
        } catch (e) {
            scanner = null;
            setScanLine("Scan: not available in this SignalRGB version. Enter the lights' IPs above.");
        }
    }

    function startScan() {
        if (!scanner || scan) return;
        scan = { startedAt: Date.now(), sent: 0 };
        nextScanAt = Date.now() + SCAN_INTERVAL_MS;
    }

    function sendQuery() {
        // An ArrayBuffer goes out as the raw bytes; a Uint8Array would be sent as text.
        try {
            scanner.write(new Uint8Array(DISCOVERY_QUERY).buffer, "255.255.255.255", DISCOVERY_PORT);
        } catch (e) {
            service.log("[Tapo] scan send failed: " + e);
        }
    }

    // A reply: { address, port, buffer: ArrayBuffer, data, ... }. The JSON
    // starts after a 16-byte header; `data` is the same bytes decoded as text,
    // which mangles the header, so read `buffer`.
    function onScanReply(msg) {
        const r = parseDiscoveryReply(msg);
        if (!r || !SCAN_TYPES.test(r.type)) return;
        const ip = r.ip;
        found.set(ip, { mac: r.mac, model: r.model, lastSeen: Date.now() });

        if (r.mac) {
            // The same light at another IP (the router gave it a new one):
            // drop the old address and its device, then add it again here.
            const id = "tapo/" + r.mac;
            for (const cont of Array.from(service.controllers)) {
                if (cont.obj.id === id && cont.obj.ip !== ip) {
                    service.log("[Tapo] " + cont.obj.name + " moved from " + cont.obj.ip + " to " + ip);
                    service.removeController(cont);
                    forgetIp(cont.obj.ip);
                }
            }
            for (const [other, f] of Array.from(found)) {
                if (other !== ip && f.mac === r.mac) forgetIp(other);
            }
        }

        if (!probes.has(ip)) {
            if (statusByKey.has("ips")) setStatus("ips", null);
            probe(ip);
        }
    }

    // Stops using an address that came from a scan. Typed IPs stay.
    function forgetIp(ip) {
        found.delete(ip);
        if (ips.includes(ip)) return;
        probes.delete(ip);
        if (statusByKey.has(ip)) setStatus(ip, null);
    }

    function finishScan() {
        scan = null;
        const now = Date.now();
        for (const [ip, f] of Array.from(found)) {
            if (now - f.lastSeen <= SCAN_FORGET_MS) continue;
            // Gone for a while. A connected device keeps its own connection.
            const p = probes.get(ip);
            if (p && p.state === "done") continue;
            forgetIp(ip);
        }
        const list = Array.from(found.keys());
        setScanLine(list.length
            ? "Scan: found " + list.length + " Tapo light" + (list.length === 1 ? "" : "s") + " (" + list.join(", ") + ")."
            : "Scan: no Tapo lights answered. Lights on another network need their IP entered above.");
    }

    function retryLater(ip, ms) {
        const p = probes.get(ip);
        if (!p) return;
        p.backoff = ms || nextBackoff(p.backoff);
        p.retryAt = Date.now() + p.backoff;
        p.state   = "retry";
    }

    // discover → (KLAP) handshake → get_device_info → a device.
    function probe(ip) {
        const g = gen;
        const prev = probes.get(ip);
        const p = { session: new KlapSession(ip, authHash), gen: g, state: "busy", retryAt: 0, backoff: prev ? prev.backoff : 0 };
        probes.set(ip, p);
        const s = p.session;

        s.discover((kind) => {
            if (g !== gen) return;
            if (kind === "unreachable") {
                setStatus(ip, ip + ": no answer. Retrying.");
                return retryLater(ip);
            }
            if (kind === "locked") {
                setStatus(ip, ip + ": locked after too many failed logins. Retrying in 5 minutes.");
                return retryLater(ip, LOCKED_RETRY_MS);
            }
            if (kind === "tpap") {
                setStatus(ip, ip + ": uses TPAP. In the Tapo app turn on Me > Third-Party Services > Third-Party Compatibility. Checking again every minute.");
                return retryLater(ip, TPAP_RETRY_MS);
            }
            if (!authHash) {
                p.state = "idle";
                setStatus(ip, ip + ": found (KLAP). Waiting for your Tapo login.");
                return;
            }
            s.connect((err) => {
                if (g !== gen) return;
                if (err === "wrong-login") {
                    // Stops before handshake 2, so this doesn't count towards a lockout.
                    p.state = "idle";
                    setStatus(ip, ip + ": rejected the login. Check the email and password and log in again.");
                    return;
                }
                if (err) {
                    setStatus(ip, ip + ": " + err + ". Retrying.");
                    return retryLater(ip);
                }
                s.call({ method: "get_device_info", params: null }, (err2, reply) => {
                    if (g !== gen) return;
                    if (err2) {
                        setStatus(ip, ip + ": get_device_info failed (" + err2 + "). Retrying.");
                        return retryLater(ip);
                    }
                    const info  = (reply && reply.result) || {};
                    const model = String(info.model || "unknown");
                    const nick  = decodeNickname(info.nickname) || model;
                    p.state = "done";
                    p.backoff = 0;
                    setStatus(ip, ip + ": " + model + " \"" + nick + "\" connected.");
                    disc.Discovered({
                        id:          "tapo/" + (info.mac || ip),
                        name:        "Tapo " + model + " – " + nick,
                        ip:          ip,
                        deviceName:  nick,
                        deviceType:  model.toLowerCase(),
                        authHashHex: bytesToHex(authHash),
                        frameSkip:   FRAME_SKIP,
                        minDelta:    MIN_DELTA,
                    });
                });
            });
        });
    }
}

// Holds per-device state. Passed to the device instance as `controller`.
class TapoBridge {
    constructor(value) {
        this.id          = value.id;
        this.name        = value.name;
        this.ip          = value.ip;
        this.deviceName  = value.deviceName;
        this.deviceType  = value.deviceType;
        this.authHashHex = value.authHashHex;
        this.frameSkip   = value.frameSkip !== undefined ? value.frameSkip : FRAME_SKIP;
        this.minDelta    = value.minDelta  !== undefined ? value.minDelta  : MIN_DELTA;
        this.announced   = false;  // set true by Update() before announcing

        service.log("[Tapo] Controller ready: " + this.name + " @ " + this.ip);
    }
}

// The panel's status lines. Added as a controller (the one object a panel can
// read) but never announced.
class TapoStatus {
    constructor() {
        this.id       = "tapo-status";
        this.name     = "Tapo status";
        this.isStatus = true;
        this.lines    = [];
        this.ipsText  = "";
        this.frameSkip = FRAME_SKIP;
        this.minDelta  = MIN_DELTA;
    }
}

export function ControllableParameters() {
    return [
        {
            property: "LightingMode",
            group:    "lighting",
            label:    "Lighting Mode",
            type:     "combobox",
            values:   ["Canvas", "Forced"],
            default:  "Canvas"
        },
        {
            property: "forcedColor",
            group:    "lighting",
            label:    "Forced Color",
            type:     "color",
            default:  "0099ff"
        },
        {
            property: "brightnessScale",
            group:    "lighting",
            label:    "Brightness (%)",
            type:     "number",
            min:      "1",
            max:      "100",
            step:     "1",
            default:  "100"
        }
    ];
}

// =============================================================================
// Device instance (one per light)
// =============================================================================

let session      = null;
let frameCounter = 0;
let sending      = false;   // a connect or command is in flight
let loginBad     = false;   // the light rejected the login: stop until re-added
let lastHue      = -1;
let lastSat      = -1;
let lastBri      = -1;
let backoffMs    = 0;       // current backoff; 0 = no failures
let retryAt      = 0;       // no requests before this timestamp

function nextBackoff(current) {
    return current === 0 ? BACKOFF_MIN_MS : Math.min(current * 2, BACKOFF_MAX_MS);
}

function noteFailure() {
    backoffMs = nextBackoff(backoffMs);
    retryAt   = Date.now() + backoffMs;
}

function noteSuccess() {
    backoffMs = 0;
    retryAt   = 0;
}

function dlog(msg) {
    device.log(`[Tapo] [${controller.deviceName}] ${msg}`);
}

export function Initialize() {
    const caps = deviceCaps(controller.deviceType);
    device.setName(controller.name);
    device.addChannel("Strip", caps.leds);
    session = new KlapSession(controller.ip, hexToBytes(controller.authHashHex || ""));
    dlog(`type=${controller.deviceType} color=${caps.color} dim=${caps.dim} leds=${caps.leds} ip=${controller.ip}`);
}

export function Render() {
    if (!session) return;
    session.tick();
    if (loginBad) return;

    // Frames count even while a command is in flight, so Frame Skip caps how
    // often we send: every N frames, or as soon as the light answers if it
    // takes longer than that.
    frameCounter++;
    if (sending || Date.now() < retryAt) return;

    if (!session.ready) {
        connect();
        return;
    }

    if (frameCounter < controller.frameSkip) return;
    frameCounter = 0;

    let r, g, b;
    if (LightingMode === "Forced") {
        [r, g, b] = hexToRgb(forcedColor);
    } else {
        [r, g, b] = averageCanvas();
    }

    const [h, s, v] = rgbToHsv(r, g, b);
    const scaledBri = Math.round(v * (parseInt(brightnessScale) / 100));
    const caps      = deviceCaps(controller.deviceType);
    if (!changedEnough(caps, h, s, scaledBri, controller.minDelta)) return;

    // Only remember the color once the light has taken it, so a failed send
    // is retried on the next tick.
    sendColor(caps, h, s, scaledBri, (ok) => {
        if (ok) {
            lastHue = h;
            lastSat = s;
            lastBri = scaledBri;
            noteSuccess();
        } else {
            noteFailure();
        }
    });
}

export function Shutdown() {
    if (!session || !session.ready) return;
    const caps = deviceCaps(controller.deviceType);
    // Color lights go back to warm white; everything else turns off.
    // Fire-and-forget: SignalRGB may tear the plugin down before this returns.
    const params = caps.color ? { device_on: true, color_temp: 3000 } : { device_on: false };
    session.call(setRequest(params), () => {});
}

function connect() {
    sending = true;
    session.connect((err) => {
        sending = false;
        if (!err) {
            noteSuccess();
            dlog("connected");
            return;
        }
        if (err === "wrong-login") {
            // Stopped before handshake 2, so no lockout strike. Don't retry.
            loginBad = true;
            dlog("the light rejected the login; log in again in the Tapo panel");
            return;
        }
        noteFailure();
        dlog(`connect failed: ${err}; retrying in ${backoffMs / 1000}s`);
    });
}

// Whether the new color differs enough from the last one the light took.
function changedEnough(caps, h, s, bri, minDelta) {
    const wasOff = lastBri === 0;
    const isOff  = bri === 0;
    if (lastBri < 0 || wasOff !== isOff) return true;   // first send, or on/off flips
    if (isOff) return false;
    if (caps.color) {
        return hueDelta(h, lastHue) >= minDelta || Math.abs(s - lastSat) >= minDelta || Math.abs(bri - lastBri) >= minDelta;
    }
    if (caps.dim) return Math.abs(bri - lastBri) >= minDelta;
    return false;   // on/off only, and it hasn't flipped
}

function setRequest(params) {
    return { method: "set_device_info", params: params, requestTimeMils: Date.now(), terminalUUID: TERMINAL_UUID };
}

// One color update as a single set_device_info, then done(true | false).
function sendColor(caps, hue, saturation, bri, done) {
    let params;
    if (bri === 0) {
        params = { device_on: false };
    } else if (caps.color) {
        // The light rejects saturation and brightness of 0 (white/grey would
        // otherwise fail forever).
        params = { device_on: true, hue: hue, saturation: Math.max(1, saturation), brightness: Math.max(1, bri), color_temp: 0 };
    } else if (caps.dim) {
        params = { device_on: true, brightness: Math.max(1, bri) };
    } else {
        params = { device_on: true };
    }

    sending = true;
    session.call(setRequest(params), (err) => {
        sending = false;
        if (err) dlog(`set_device_info failed: ${err}`);
        done(!err);
    });
}

// Hue difference on the colour wheel (359° and 1° are 2° apart), scaled to the
// same 0–100 range as saturation and brightness so one Min Delta fits all three.
function hueDelta(a, b) {
    if (a < 0 || b < 0) return Infinity;  // nothing sent yet
    const d = Math.abs(a - b) % 360;
    return Math.min(d, 360 - d) * 100 / 360;
}

// =============================================================================
// KLAP session with one light (works in the service and in device instances)
// =============================================================================
//
// SignalRGB's XMLHttpRequest, as measured on 2.5.86:
//  - binary bodies must be sent as an ArrayBuffer (a Uint8Array goes out as
//    the text "1,2,3") and read with responseType "arraybuffer";
//  - Set-Cookie can't be read and a Cookie header can't be set, but its own
//    cookie jar sends TP_SESSIONID back by itself;
//  - new Uint8Array() on an empty reply throws, so check byteLength first;
//  - xhr.timeout may not work, so tick() times requests out.

class KlapSession {
    constructor(ip, authHash) {
        this.ip       = ip;
        this.authHash = authHash;
        this.cipher   = null;
        this.cookie   = null;    // only if Set-Cookie is readable (not in SignalRGB)
        this.inflight = null;    // { xhr, startedAt, finish }
    }

    get ready() { return this.cipher !== null; }
    get busy()  { return this.inflight !== null; }

    reset() {
        this.cipher = null;
        this.cookie = null;
    }

    // Times out a request that never finished. Call often.
    tick() {
        const f = this.inflight;
        if (f && Date.now() - f.startedAt > REQUEST_TIMEOUT_MS) {
            this.inflight = null;
            try { f.xhr.abort(); } catch (e) { /* ignore */ }
            f.finish({ status: 0, timedOut: true, bytes: null, text: null, setCookie: null });
        }
    }

    // done({ status, bytes | text, setCookie, timedOut })
    http(path, body, binary, done) {
        const xhr = new XMLHttpRequest();
        const r = { status: 0, timedOut: false, bytes: null, text: null, setCookie: null };
        let finished = false;
        const finish = (res) => {
            if (finished) return;
            finished = true;
            if (this.inflight && this.inflight.xhr === xhr) this.inflight = null;
            done(res);
        };

        try {
            xhr.open("POST", "http://" + this.ip + path, true);
        } catch (e) {
            return finish(r);
        }
        if (binary) {
            try { xhr.responseType = "arraybuffer"; } catch (e) { /* read as text below */ }
        } else {
            try { xhr.setRequestHeader("Content-Type", "application/json"); } catch (e) { /* ignore */ }
        }
        if (this.cookie) {
            try { xhr.setRequestHeader("Cookie", this.cookie); } catch (e) { /* the jar has it */ }
        }

        xhr.onreadystatechange = () => {
            if (xhr.readyState !== 4) return;
            // Whatever goes wrong reading the reply, still finish: an exception
            // here would leave the request hanging until the timeout.
            try {
                r.status = xhr.status;
                try { r.setCookie = xhr.getResponseHeader("Set-Cookie"); } catch (e) { r.setCookie = null; }
                if (binary) r.bytes = responseBytes(xhr);
                else r.text = xhr.responseText;
            } catch (e) { /* report what we have */ }
            finish(r);
        };

        this.inflight = { xhr: xhr, startedAt: Date.now(), finish: finish };

        let payload = body;
        if (body instanceof Uint8Array) payload = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
        try {
            xhr.send(payload === undefined ? null : payload);
        } catch (e) {
            finish(r);
        }
    }

    // done("klap" | "tpap" | "locked" | "unreachable")
    discover(done) {
        this.http("/", JSON.stringify({ method: "login", params: { sub_method: "discover" } }), false, (r) => {
            if (r.status === 0) return done("unreachable");
            let json = null;
            try { json = JSON.parse(r.text); } catch (e) { json = null; }
            if (json && json.error_code === -2101) return done("locked");
            if (json && json.result && json.result.tpap_preferred === true) return done("tpap");
            done("klap");   // includes older firmware answering error 1003
        });
    }

    // done(null) on success, or done("wrong-login" | "unreachable" | "handshake N got HTTP x").
    // The light's handshake 1 hash is checked first: with a wrong login,
    // handshake 2 (the one that counts towards a lockout) is never sent.
    connect(done) {
        this.reset();
        if (!this.authHash || this.authHash.length !== 32) return done("wrong-login");
        const local = randomSeed();
        this.http("/app/handshake1", local, true, (r) => {
            if (r.status === 0) return done("unreachable");
            if (r.status !== 200 || !r.bytes || r.bytes.length !== 48) return done("handshake 1 got HTTP " + r.status);
            const remote = r.bytes.slice(0, 16);
            if (!equalBytes(sha256(concatBytes(local, remote, this.authHash)), r.bytes.slice(16, 48))) return done("wrong-login");
            const m = typeof r.setCookie === "string" ? /TP_SESSIONID=[^;]+/.exec(r.setCookie) : null;
            if (m) this.cookie = m[0];
            this.http("/app/handshake2", sha256(concatBytes(remote, local, this.authHash)), true, (r2) => {
                if (r2.status === 0) return done("unreachable");
                if (r2.status !== 200) return done("handshake 2 got HTTP " + r2.status);
                this.cipher = klapCipher(local, remote, this.authHash);
                done(null);
            });
        });
    }

    // One encrypted request. done(err, reply). A transport failure drops the
    // session, so the next call reconnects.
    call(obj, done) {
        const c = this.cipher;
        if (!c) return done("not connected", null);
        const seq = c.nextSeq();
        this.http("/app/request?seq=" + seq, c.encrypt(seq, JSON.stringify(obj)), true, (r) => {
            if (r.status !== 200 || !r.bytes || r.bytes.length < 32) {
                this.reset();
                return done(r.status === 0 ? "no answer" : "HTTP " + r.status, null);
            }
            let reply = null;
            try { reply = JSON.parse(c.decrypt(seq, r.bytes)); } catch (e) {
                this.reset();
                return done("unreadable reply", null);
            }
            if (reply.error_code !== 0) return done("error_code " + reply.error_code, reply);
            done(null, reply);
        });
    }
}

function responseBytes(xhr) {
    let resp = null;
    try { resp = xhr.response; } catch (e) { resp = null; }
    if (resp && typeof resp === "object" && typeof resp.byteLength === "number") {
        if (resp.byteLength === 0) return new Uint8Array(0);
        try { return new Uint8Array(resp); } catch (e) { return new Uint8Array(0); }
    }
    let text = null;
    try { text = xhr.responseText; } catch (e) { text = null; }
    if (typeof text !== "string") return new Uint8Array(0);
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 255;
    return bytes;
}

// -- Small helpers --------------------------------------------------------------

// A Tapo UDP discovery reply → { ip, mac, model, type }, or null.
function parseDiscoveryReply(msg) {
    let bytes = null;
    try {
        const buf = msg && msg.buffer;
        if (buf && typeof buf.byteLength === "number" && buf.byteLength > 16) bytes = new Uint8Array(buf);
    } catch (e) {
        bytes = null;
    }
    if (!bytes) return null;
    let json = null;
    try { json = JSON.parse(utf8Decode(bytes.slice(16))); } catch (e) { return null; }
    const r = json && json.result;
    if (!r || typeof r !== "object") return null;
    const ip = parseIps(String(r.ip || (msg && msg.address) || ""))[0];
    if (!ip) return null;
    return {
        ip:    ip,
        mac:   typeof r.mac === "string" ? r.mac : "",
        model: String(r.device_model || ""),
        type:  String(r.device_type || ""),
    };
}

function parseIps(text) {
    const seen = new Set();
    for (const part of String(text || "").split(/[\s,;]+/)) {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part);
        if (m && m.slice(1).every((n) => parseInt(n) <= 255)) seen.add(part);
    }
    return Array.from(seen);
}

// Tapo reports nicknames base64-encoded.
function decodeNickname(b64) {
    if (typeof b64 !== "string" || !b64) return "";
    try { return utf8Decode(base64Decode(b64)).trim(); } catch (e) { return ""; }
}

function base64Decode(s) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const clean = s.replace(/[^A-Za-z0-9+/]/g, "");
    const out = [];
    let bits = 0, value = 0;
    for (const ch of clean) {
        value = (value << 6) | alphabet.indexOf(ch);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push((value >> bits) & 0xff);
        }
    }
    return new Uint8Array(out);
}

function makeTerminalUuid() {
    const h = bytesToHex(randomSeed()).toUpperCase();
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20, 32);
}

// -- Canvas / color helpers ---------------------------------------------------

function averageCanvas() {
    const colors = device.channel("Strip").getColors("Inline"); // [R,G,B, R,G,B, ...]
    const count  = colors.length / 3;
    let rSum = 0, gSum = 0, bSum = 0;

    for (let i = 0; i < colors.length; i += 3) {
        rSum += colors[i];
        gSum += colors[i + 1];
        bSum += colors[i + 2];
    }

    return [
        Math.round(rSum / count),
        Math.round(gSum / count),
        Math.round(bSum / count)
    ];
}

// RGB (0–255) → [H 0–360, S 0–100, V 0–100]
function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;

    const max  = Math.max(r, g, b);
    const min  = Math.min(r, g, b);
    const diff = max - min;

    let h = 0;
    if (diff !== 0) {
        if      (max === r) h = 60 * (((g - b) / diff) % 6);
        else if (max === g) h = 60 * (((b - r) / diff) + 2);
        else                h = 60 * (((r - g) / diff) + 4);
    }
    if (h < 0) h += 360;

    const s = max === 0 ? 0 : (diff / max) * 100;
    const v = max * 100;

    return [Math.round(h) % 360, Math.round(s), Math.round(v)];
}

function hexToRgb(hex) {
    const n = parseInt(hex.replace("#", ""), 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

// =============================================================================
// KLAP cipher (as tapo/src/api/protocol/klap_cipher.rs)
// =============================================================================

function klapCipher(localSeed, remoteSeed, authHash) {
	const base = concatBytes(localSeed, remoteSeed, authHash);
	const key = sha256(concatBytes(asciiBytes("lsk"), base)).slice(0, 16);
	const ivHash = sha256(concatBytes(asciiBytes("iv"), base));
	const iv = ivHash.slice(0, 12);
	let seq = readI32BE(ivHash, 28);
	const sig = sha256(concatBytes(asciiBytes("ldk"), base)).slice(0, 28);
	const ivFor = (s) => concatBytes(iv, i32BE(s));

	return {
		nextSeq() { seq = (seq + 1) | 0; return seq; },
		encrypt(s, text) {
			const cipherBytes = aes128CbcEncrypt(key, ivFor(s), utf8Encode(text));
			const signature = sha256(concatBytes(sig, i32BE(s), cipherBytes));
			return concatBytes(signature, cipherBytes);
		},
		decrypt(s, bytes) {
			if (bytes.length < 32) throw new Error("response shorter than its 32-byte signature");
			return utf8Decode(aes128CbcDecrypt(key, ivFor(s), bytes.slice(32)));
		},
	};
}

// =============================================================================
// Bytes
// =============================================================================

function randomSeed() {
	const seed = new Uint8Array(16);
	for (let i = 0; i < 16; i++) seed[i] = Math.floor(Math.random() * 256);
	return seed;
}

function concatBytes() {
	let n = 0;
	for (const a of arguments) n += a.length;
	const out = new Uint8Array(n);
	let o = 0;
	for (const a of arguments) { out.set(a, o); o += a.length; }
	return out;
}

function bytesToHex(b) {
	let s = "";
	for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16);
	return s;
}

function hexToBytes(hex) {
	const b = new Uint8Array(hex.length / 2);
	for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.substr(i * 2, 2), 16);
	return b;
}

function equalBytes(a, b) {
	if (a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
	return d === 0;
}

function asciiBytes(s) {
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}

function bytesToLatin1(bytes) {
	let s = "";
	for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
	return s;
}

function i32BE(n) {
	return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function readI32BE(b, o) {
	return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) | 0;
}

function utf8Encode(s) {
	const out = [];
	for (let i = 0; i < s.length; i++) {
		let c = s.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
			const d = s.charCodeAt(i + 1);
			if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
		}
		if (c < 0x80) out.push(c);
		else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
		else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
		else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
	}
	return new Uint8Array(out);
}

function utf8Decode(b) {
	let s = "";
	for (let i = 0; i < b.length;) {
		const c = b[i++];
		let cp;
		if (c < 0x80) cp = c;
		else if (c < 0xe0) cp = ((c & 31) << 6) | (b[i++] & 63);
		else if (c < 0xf0) cp = ((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
		else cp = ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
		s += String.fromCodePoint(cp);
	}
	return s;
}

// =============================================================================
// SHA-1 and SHA-256 (FIPS 180-4)
// =============================================================================

function shaPad(bytes) {
	const bitLen = bytes.length * 8;
	const n = ((bytes.length + 9 + 63) >> 6) << 6;
	const m = new Uint8Array(n);
	m.set(bytes);
	m[bytes.length] = 0x80;
	// Message length in bits, big-endian, in the last 8 bytes (inputs here are small).
	const hi = Math.floor(bitLen / 0x100000000);
	m[n - 8] = (hi >>> 24) & 255; m[n - 7] = (hi >>> 16) & 255; m[n - 6] = (hi >>> 8) & 255; m[n - 5] = hi & 255;
	m[n - 4] = (bitLen >>> 24) & 255; m[n - 3] = (bitLen >>> 16) & 255; m[n - 2] = (bitLen >>> 8) & 255; m[n - 1] = bitLen & 255;
	return m;
}

function wordsToBytes(words) {
	const out = new Uint8Array(words.length * 4);
	for (let i = 0; i < words.length; i++) {
		out[i * 4] = words[i] >>> 24; out[i * 4 + 1] = (words[i] >>> 16) & 255;
		out[i * 4 + 2] = (words[i] >>> 8) & 255; out[i * 4 + 3] = words[i] & 255;
	}
	return out;
}

function sha1(bytes) {
	const m = shaPad(bytes);
	const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
	const w = new Array(80);
	for (let o = 0; o < m.length; o += 64) {
		for (let i = 0; i < 16; i++) w[i] = (m[o + i * 4] << 24) | (m[o + i * 4 + 1] << 16) | (m[o + i * 4 + 2] << 8) | m[o + i * 4 + 3];
		for (let i = 16; i < 80; i++) { const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (x << 1) | (x >>> 31); }
		let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
		for (let i = 0; i < 80; i++) {
			let f, k;
			if (i < 20)      { f = (b & c) | (~b & d);          k = 0x5a827999; }
			else if (i < 40) { f = b ^ c ^ d;                   k = 0x6ed9eba1; }
			else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
			else             { f = b ^ c ^ d;                   k = 0xca62c1d6; }
			const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
			e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
		}
		h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
	}
	return wordsToBytes(h);
}

const SHA256_K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256(bytes) {
	const m = shaPad(bytes);
	const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
	const w = new Array(64);
	const rotr = (x, n) => (x >>> n) | (x << (32 - n));
	for (let o = 0; o < m.length; o += 64) {
		for (let i = 0; i < 16; i++) w[i] = (m[o + i * 4] << 24) | (m[o + i * 4 + 1] << 16) | (m[o + i * 4 + 2] << 8) | m[o + i * 4 + 3];
		for (let i = 16; i < 64; i++) {
			const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
		}
		let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
		for (let i = 0; i < 64; i++) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = (e & f) ^ (~e & g);
			const t1 = (k + S1 + ch + SHA256_K[i] + w[i]) | 0;
			const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) | 0;
			k = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
		}
		h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
		h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + k) | 0;
	}
	return wordsToBytes(h);
}

// =============================================================================
// AES-128-CBC with PKCS#7 padding (FIPS 197)
// =============================================================================

const AES_SBOX = new Uint8Array(256);
const AES_INV_SBOX = new Uint8Array(256);
(function buildSbox() {
	const rotl8 = (x, s) => ((x << s) | (x >>> (8 - s))) & 255;
	let p = 1, q = 1;
	do {
		// p walks the multiplicative group by 3; q tracks its inverse.
		p = (p ^ ((p << 1) & 255) ^ (p & 0x80 ? 0x1b : 0)) & 255;
		q ^= (q << 1) & 255; q ^= (q << 2) & 255; q ^= (q << 4) & 255;
		if (q & 0x80) q ^= 0x09;
		AES_SBOX[p] = (q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63) & 255;
	} while (p !== 1);
	AES_SBOX[0] = 0x63;
	for (let i = 0; i < 256; i++) AES_INV_SBOX[AES_SBOX[i]] = i;
})();

function gmul(a, b) {
	let r = 0;
	while (b) {
		if (b & 1) r ^= a;
		a = ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 255;
		b >>= 1;
	}
	return r;
}

function aesExpandKey(key) {
	const w = new Uint8Array(176);
	w.set(key);
	let rcon = 1;
	for (let i = 16; i < 176; i += 4) {
		let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
		if (i % 16 === 0) {
			const x = t0;
			t0 = AES_SBOX[t1] ^ rcon; t1 = AES_SBOX[t2]; t2 = AES_SBOX[t3]; t3 = AES_SBOX[x];
			rcon = gmul(rcon, 2);
		}
		w[i] = w[i - 16] ^ t0; w[i + 1] = w[i - 15] ^ t1; w[i + 2] = w[i - 14] ^ t2; w[i + 3] = w[i - 13] ^ t3;
	}
	return w;
}

function aesEncryptBlock(s, w) {
	for (let i = 0; i < 16; i++) s[i] ^= w[i];
	for (let round = 1; round <= 10; round++) {
		const t = new Uint8Array(16);
		for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * c] = AES_SBOX[s[r + 4 * ((c + r) % 4)]];
		if (round < 10) {
			for (let c = 0; c < 4; c++) {
				const a0 = t[4 * c], a1 = t[4 * c + 1], a2 = t[4 * c + 2], a3 = t[4 * c + 3];
				s[4 * c]     = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3;
				s[4 * c + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3;
				s[4 * c + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3);
				s[4 * c + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2);
			}
		} else {
			s.set(t);
		}
		for (let i = 0; i < 16; i++) s[i] ^= w[round * 16 + i];
	}
}

function aesDecryptBlock(s, w) {
	for (let i = 0; i < 16; i++) s[i] ^= w[160 + i];
	for (let round = 9; round >= 0; round--) {
		const t = new Uint8Array(16);
		for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * ((c + r) % 4)] = AES_INV_SBOX[s[r + 4 * c]];
		for (let i = 0; i < 16; i++) t[i] ^= w[round * 16 + i];
		if (round > 0) {
			for (let c = 0; c < 4; c++) {
				const a0 = t[4 * c], a1 = t[4 * c + 1], a2 = t[4 * c + 2], a3 = t[4 * c + 3];
				s[4 * c]     = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
				s[4 * c + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
				s[4 * c + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
				s[4 * c + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
			}
		} else {
			s.set(t);
		}
	}
}

function aes128CbcEncrypt(key, iv, data) {
	const w = aesExpandKey(key);
	const pad = 16 - (data.length % 16);
	const m = new Uint8Array(data.length + pad);
	m.set(data);
	m.fill(pad, data.length);
	let prev = iv;
	for (let o = 0; o < m.length; o += 16) {
		const block = m.subarray(o, o + 16);
		for (let i = 0; i < 16; i++) block[i] ^= prev[i];
		aesEncryptBlock(block, w);
		prev = block;
	}
	return m;
}

function aes128CbcDecrypt(key, iv, data) {
	if (data.length === 0 || data.length % 16 !== 0) throw new Error("ciphertext is not a whole number of blocks");
	const w = aesExpandKey(key);
	const out = new Uint8Array(data.length);
	let prev = iv;
	for (let o = 0; o < data.length; o += 16) {
		const block = data.slice(o, o + 16);
		aesDecryptBlock(block, w);
		for (let i = 0; i < 16; i++) out[o + i] = block[i] ^ prev[i];
		prev = data.subarray(o, o + 16);
	}
	const pad = out[out.length - 1];
	if (pad < 1 || pad > 16) throw new Error("bad padding");
	for (let i = out.length - pad; i < out.length; i++) if (out[i] !== pad) throw new Error("bad padding");
	return out.slice(0, out.length - pad);
}
