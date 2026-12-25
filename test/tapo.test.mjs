// Runs Tapo.js outside SignalRGB, against fake Tapo lights that speak real KLAP
// and a fake SignalRGB whose XMLHttpRequest has the quirks measured on 2.5.86.
// Run: node test/tapo.test.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../Tapo.js", import.meta.url), "utf8");

let passed = 0;
async function test(name, f) { await f(); passed++; console.log("ok  " + name); }
const tick = () => new Promise((r) => setImmediate(r));

// -- Fake lights -------------------------------------------------------------------

const EMAIL = "someone@example.com", PASSWORD = "correct horse";
const sha = (alg, ...parts) => crypto.createHash(alg).update(Buffer.concat(parts)).digest();
const authFor = (email, password) => sha("sha256", sha("sha1", Buffer.from(email)), sha("sha1", Buffer.from(password)));
const AUTH = authFor(EMAIL, PASSWORD);
const json = (obj) => ({ status: 200, body: Buffer.from(JSON.stringify(obj)), headers: { "content-type": "application/json" } });
const empty = (status) => ({ status, body: Buffer.alloc(0), headers: {} });

function fakeLight({ mode = "klap", model = "L900", nickname = "Desk Strip", mac = "AA-BB-CC-DD-EE-01", auth = AUTH,
		deviceType = "SMART.TAPOBULB" } = {}) {
	const sessions = new Map();
	const light = {
		mode, auth, deviceType, down: false, failedHandshake2: 0, requests: [], sets: [], udpQueries: 0,
		state: { device_on: true, brightness: 80, hue: 30, saturation: 100, color_temp: 0 },
		reboot() { sessions.clear(); },
	};
	// Tapo's UDP discovery (port 20002): a 16-byte header and a JSON query in,
	// a 16-byte header and the device's JSON out.
	light.discoveryReply = (ip, query) => {
		if (query.length < 17 || query[0] !== 2 || query.readUInt16BE(2) !== 1) return null;
		let q = null;
		try { q = JSON.parse(query.subarray(16).toString("utf8")); } catch { return null; }
		if (!q || !q.params || typeof q.params.rsa_key !== "string") return null;
		light.udpQueries++;
		const result = { device_id: "id-" + mac, owner: "owner", device_type: light.deviceType, device_model: model + "(EU)", ip, mac,
			is_support_iot_cloud: true, tpap_preferred: light.mode === "tpap", obd_src: "tplink", protocol_version: 1, factory_default: false,
			mgt_encrypt_schm: { is_support_https: false, http_port: 80, encrypt_type: light.mode === "tpap" ? "TPAP" : "KLAP", lv: 2 } };
		const header = Buffer.from([2, 0, 0, 1, 1, 0xab, 2, 0, 0x12, 0x34, 0x56, 0x78, 0x41, 0x9e, 0xcc, 0xaf]);
		return Buffer.concat([header, Buffer.from(JSON.stringify({ result, error_code: 0 }))]);
	};
	light.handle = (path, headers, body) => {
		light.requests.push(path);
		const sid = /TP_SESSIONID=([^;]+)/.exec(headers["cookie"] || "");
		if (path === "/") {
			if (light.mode === "tpap") return json({ result: { sub_method: "discover", tpap_preferred: true }, error_code: 0 });
			if (light.mode === "locked") return json({ error_code: -2101 });
			return json({ result: { sub_method: "discover", tpap_preferred: false }, error_code: 0 });
		}
		if (path === "/app/handshake1") {
			if (body.length !== 16) return empty(400);
			const remote = crypto.randomBytes(16), id = crypto.randomBytes(8).toString("hex").toUpperCase();
			sessions.set(id, { local: body, remote, ok: false });
			return { status: 200, body: Buffer.concat([remote, sha("sha256", body, remote, light.auth)]),
				headers: { "set-cookie": `TP_SESSIONID=${id};TIMEOUT=86400`, "content-type": "text/html" } };
		}
		const s = sid && sessions.get(sid[1]);
		if (path === "/app/handshake2") {
			if (!s) return empty(403);
			if (!sha("sha256", s.remote, s.local, light.auth).equals(body)) { light.failedHandshake2++; return empty(403); }
			s.ok = true;
			return empty(200);
		}
		if (path.startsWith("/app/request?seq=")) {
			if (!s || !s.ok) return empty(403);
			const seq = parseInt(path.split("=")[1], 10);
			const base = Buffer.concat([s.local, s.remote, light.auth]);
			const key = sha("sha256", Buffer.from("lsk"), base).subarray(0, 16);
			const ivh = sha("sha256", Buffer.from("iv"), base);
			const sig = sha("sha256", Buffer.from("ldk"), base).subarray(0, 28);
			const seqB = Buffer.alloc(4); seqB.writeInt32BE(seq);
			const iv = Buffer.concat([ivh.subarray(0, 12), seqB]);
			const ct = body.subarray(32);
			assert.deepEqual(body.subarray(0, 32), sha("sha256", sig, seqB, ct), "request signature");
			const d = crypto.createDecipheriv("aes-128-cbc", key, iv);
			const req = JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString());
			let answer;
			if (req.method === "set_device_info") {
				const p = req.params || {};
				const bad = (p.saturation !== undefined && (p.saturation < 1 || p.saturation > 100)) ||
					(p.brightness !== undefined && (p.brightness < 1 || p.brightness > 100)) ||
					(p.hue !== undefined && (p.hue < 0 || p.hue > 360)) ||
					(p.color_temp !== undefined && p.color_temp !== 0 && (p.color_temp < 2500 || p.color_temp > 6500));
				light.sets.push(p);
				if (!bad) Object.assign(light.state, p);
				answer = { error_code: bad ? -1008 : 0 };
			} else if (req.method === "get_device_info") {
				answer = { error_code: 0, result: { model, fw_ver: "1.4.3", hw_ver: "1.0", mac, ip: "x",
					nickname: Buffer.from(nickname).toString("base64"), ...light.state } };
			} else {
				answer = { error_code: -1002 };
			}
			const c = crypto.createCipheriv("aes-128-cbc", key, iv);
			const enc = Buffer.concat([c.update(JSON.stringify(answer)), c.final()]);
			return { status: 200, body: Buffer.concat([sha("sha256", sig, seqB, enc), enc]), headers: {} };
		}
		return empty(404);
	};
	return light;
}

// -- Fake SignalRGB --------------------------------------------------------------------

// What SignalRGB 2.5.86 measured: a Uint8Array body goes out as the text "1,2,3",
// ArrayBuffer bodies go out intact, Set-Cookie is hidden, a Cookie header is
// dropped, the cookie jar resends cookies, and new Uint8Array() on an empty
// reply throws.
const SIGNALRGB = { uint8AsText: true, hideSetCookie: true, jar: true, dropCookieHeader: true, emptyThrows: true };

function makeEnv(lights, engine = SIGNALRGB) {
	const clock = { now: 1_000_000 };
	const jar = {};
	const settings = {};
	const logs = [];
	const controllers = [];
	const announced = [];
	class XHR {
		constructor() { this.readyState = 0; this.headers = {}; this._rt = ""; }
		open(m, url) { this.url = new URL(url); }
		set responseType(v) { this._rt = v; }
		get responseType() { return this._rt; }
		setRequestHeader(k, v) { if (k.toLowerCase() === "cookie" && engine.dropCookieHeader) return; this.headers[k.toLowerCase()] = v; }
		abort() { this.aborted = true; }
		send(body) {
			let wire;
			if (body == null) wire = Buffer.alloc(0);
			else if (typeof body === "string") wire = Buffer.from(body, "utf8");
			else if (body instanceof Uint8Array) wire = engine.uint8AsText ? Buffer.from(String(body)) : Buffer.from(body);
			else if (body instanceof ArrayBuffer) wire = Buffer.from(new Uint8Array(body));
			const host = this.url.hostname;
			const light = lights[host];
			if (!light || light.down) return;   // never answers
			const headers = { ...this.headers };
			if (engine.jar && jar[host] && !headers.cookie) headers.cookie = jar[host];
			const due = clock.now + (light.delayMs || 0);   // answers after delayMs of fake time
			const answer = () => {
				if (this.aborted) return;
				if (clock.now < due) return void setImmediate(answer);
				const r = light.handle(this.url.pathname + this.url.search, headers, wire);
				const sc = r.headers["set-cookie"];
				if (sc && engine.jar) jar[host] = /^[^;]+/.exec(sc)[0];
				this.status = r.status;
				this._h = r.headers;
				if (this._rt === "arraybuffer") {
					if (r.body.length === 0 && engine.emptyThrows) {
						this.response = { byteLength: 0, get length() { throw new TypeError("bad buffer"); } };
					} else {
						this.response = r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.length);
					}
				} else {
					this.responseText = r.body.toString("utf8");
				}
				this.readyState = 4;
				this.onreadystatechange();
			};
			setImmediate(answer);
		}
		getResponseHeader(n) {
			if (engine.hideSetCookie && n.toLowerCase() === "set-cookie") return null;
			const v = this._h[n.toLowerCase()];
			return v === undefined ? null : v;
		}
	}
	// Fake "@SignalRGB/udp", as measured on 2.5.86: write(data, address, port)
	// sends an ArrayBuffer or number[] as bytes (a Uint8Array goes out as text);
	// replies arrive as message({ address, port, buffer, data, timestamp }).
	const udpSockets = [];
	const udp = engine.noUdp ? undefined : {
		createSocket() {
			const sock = { handlers: {}, writes: [],
				on(ev, cb) { this.handlers[ev] = cb; },
				bind() { this.bound = true; },
				write(data, address, port) {
					let bytes;
					if (data instanceof ArrayBuffer) bytes = Buffer.from(new Uint8Array(data));
					else if (data instanceof Uint8Array) bytes = Buffer.from(String(data));
					else if (Array.isArray(data)) bytes = Buffer.from(data);
					else return 0;
					this.writes.push({ address, port, bytes });
					if (port !== 20002) return bytes.length;
					const targets = address === "255.255.255.255" ? Object.entries(lights) : (lights[address] ? [[address, lights[address]]] : []);
					for (const [ip, light] of targets) {
						if (light.down || !light.discoveryReply) continue;
						const reply = light.discoveryReply(ip, bytes);
						if (!reply) continue;
						setImmediate(() => this.handlers.message && this.handlers.message({ address: ip, port: 20002,
							buffer: reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.length),
							data: reply.toString("latin1"), timestamp: clock.now, utf16: "" }));
					}
					return bytes.length;
				},
			};
			udpSockets.push(sock);
			return sock;
		},
	};
	const service = {
		controllers,
		log: (m) => logs.push(m),
		addController: (o) => controllers.push({ obj: o }),
		removeController: (c) => { const i = controllers.indexOf(c); if (i >= 0) controllers.splice(i, 1); },
		getController: (id) => controllers.find((c) => c.obj.id === id),
		announceController: (o) => announced.push(o),
		updateController: () => {},
		getSetting: (g, k) => settings[g + "/" + k],
		saveSetting: (g, k, v) => { settings[g + "/" + k] = v; },
	};
	return { clock, jar, settings, logs, controllers, announced, service, XHR, udp, udpSockets, Date: { now: () => clock.now } };
}

function load(env, device, controller) {
	const importLine = /^import udp from "@SignalRGB\/udp";$/m;
	assert.match(src, importLine, "Tapo.js imports the udp module the way that works in SignalRGB");
	const code = src.replace(importLine, "").replace(/^export /gm, "");
	const fn = new Function("service", "device", "controller", "XMLHttpRequest", "Date", "udp", code +
		"\nreturn { DiscoveryService, Initialize, Render, Shutdown, Version, rgbToHsv, parseIps," +
		" setParam: (k, v) => { if (k === 'LightingMode') LightingMode = v; else if (k === 'forcedColor') forcedColor = v; else brightnessScale = v; } };");
	return fn(env.service, device, controller, env.XHR, env.Date, env.udp);
}

// Starts the discovery service and runs it until `until()` or ~60 s of fake time.
async function startService(env, { ips, hash } = {}) {
	if (ips !== undefined) env.settings["tapoDirect/ips"] = ips;
	if (hash !== undefined) env.settings["tapoDirect/klapHash"] = hash;
	const plugin = load(env, undefined, undefined);
	const disc = {};
	plugin.DiscoveryService.call(disc);
	disc.Initialize();
	return disc;
}
async function runService(env, disc, until, ms = 60_000) {
	for (let t = 0; t < ms; t += 100) {
		if (until && until()) return;
		disc.Update();
		await tick();
		env.clock.now += 100;
	}
}
const statusLines = (env) => env.controllers.find((c) => c.obj.isStatus).obj.lines.join("\n");
const devices = (env) => env.controllers.filter((c) => !c.obj.isStatus).map((c) => c.obj);

// A device instance as SignalRGB would make it: its own copy of the script,
// with the controller's data.
function startDevice(env, bridge) {
	const dev = { color: [0, 0, 0], logs: [], channels: {},
		setName(n) { this.name = n; },
		addChannel(n, count) { this.channels[n] = count; },
		channel(n) { const self = this; return { getColors: () => Array(self.channels[n]).fill(0).flatMap(() => self.color) }; },
		log(m) { this.logs.push(m); },
	};
	const controller = JSON.parse(JSON.stringify(bridge));
	const inst = load(env, dev, controller);
	inst.Initialize();
	return { inst, dev, controller };
}
async function render(env, d, frames) {
	for (let i = 0; i < frames; i++) {
		d.inst.Render();
		await tick();
		env.clock.now += 33;
	}
}

function assertNoSecrets(text) {
	for (const s of [EMAIL, PASSWORD, AUTH.toString("hex")]) assert.ok(!text.includes(s), "leaked " + s);
}

// -- Service ---------------------------------------------------------------------------

await test("service: an IP and a saved login become a named device, announced once", async () => {
	const light = fakeLight();
	const env = makeEnv({ "192.168.88.4": light });
	const disc = await startService(env, { ips: "192.168.88.4", hash: AUTH.toString("hex") });
	await runService(env, disc, () => env.announced.length > 0);
	await runService(env, disc, null, 2000);
	assert.equal(env.announced.length, 1);
	const d = devices(env)[0];
	assert.equal(d.name, "Tapo L900 – Desk Strip");
	assert.equal(d.deviceType, "l900");
	assert.equal(d.id, "tapo/AA-BB-CC-DD-EE-01");
	assert.match(statusLines(env), /Login: saved \(only its KLAP hash, never the password\)\./);
	assert.match(statusLines(env), /192\.168\.88\.4: L900 "Desk Strip" connected\./);
	assert.deepEqual(light.requests.slice(0, 4), ["/", "/app/handshake1", "/app/handshake2", light.requests[3]]);
	assertNoSecrets(env.logs.join("\n"));
});

await test("service: logging in from the panel saves only the hash, then finds the lights", async () => {
	const a = fakeLight(), b = fakeLight({ model: "L530", nickname: "Lamp", mac: "AA-02" });
	const env = makeEnv({ "10.0.0.5": a, "10.0.0.6": b });
	const disc = await startService(env, {});
	assert.match(statusLines(env), /Login: not set/);
	assert.match(statusLines(env), /No lights found yet/);
	disc.setDevices(" 10.0.0.5, 10.0.0.6 ;10.0.0.5 junk 300.1.1.1");
	assert.equal(env.settings["tapoDirect/ips"], "10.0.0.5,10.0.0.6");
	const st = env.controllers.find((c) => c.obj.isStatus).obj;
	assert.deepEqual([st.ipsText, st.frameSkip, st.minDelta], ["10.0.0.5, 10.0.0.6", 6, 3], "the panel reads these");
	disc.setRenderConfig("4", "0");
	assert.deepEqual([st.frameSkip, st.minDelta], [4, 0]);
	disc.setRenderConfig("6", "3");
	await runService(env, disc, () => /10\.0\.0\.6: found/.test(statusLines(env)));
	assert.match(statusLines(env), /10\.0\.0\.5: found \(KLAP\)\. Waiting for your Tapo login\./);
	disc.setLogin("  " + EMAIL + " ", PASSWORD);
	assert.deepEqual(Object.keys(env.settings).sort(), ["tapoDirect/frameSkip", "tapoDirect/ips", "tapoDirect/klapHash", "tapoDirect/minDelta"]);
	assert.equal(env.settings["tapoDirect/klapHash"], AUTH.toString("hex"));
	await runService(env, disc, () => env.announced.length === 2);
	assert.deepEqual(env.announced.map((o) => o.name).sort(), ["Tapo L530 – Lamp", "Tapo L900 – Desk Strip"]);
	assert.ok(!JSON.stringify(env.settings).includes(PASSWORD) && !JSON.stringify(env.settings).includes(EMAIL));
	assertNoSecrets(env.logs.join("\n"));
});

await test("service: a wrong login is rejected before handshake 2 (no lockout strike), and nothing is added", async () => {
	const light = fakeLight();
	const env = makeEnv({ "10.0.0.5": light });
	const disc = await startService(env, { ips: "10.0.0.5" });
	disc.setLogin(EMAIL, "Xq7-not-the-password");
	await runService(env, disc, () => /rejected the login/.test(statusLines(env)));
	await runService(env, disc, null, 10_000);
	assert.match(statusLines(env), /10\.0\.0\.5: rejected the login\. Check the email and password and log in again\./);
	assert.equal(light.failedHandshake2, 0);
	assert.ok(!light.requests.includes("/app/handshake2"));
	assert.equal(light.requests.filter((r) => r === "/app/handshake1").length, 1, "doesn't keep trying");
	assert.equal(devices(env).length, 0);
});

await test("service: a TPAP light gets the Third-Party Compatibility hint, and is picked up once it's switched", async () => {
	const light = fakeLight({ mode: "tpap" });
	const env = makeEnv({ "10.0.0.5": light });
	const disc = await startService(env, { ips: "10.0.0.5", hash: AUTH.toString("hex") });
	await runService(env, disc, () => /uses TPAP/.test(statusLines(env)));
	assert.match(statusLines(env), /Third-Party Compatibility/);
	light.mode = "klap";
	await runService(env, disc, () => env.announced.length === 1, 120_000);
	assert.equal(env.announced.length, 1);
});

await test("service: an offline light is retried with backoff and added when it comes up; Forget drops devices", async () => {
	const light = fakeLight();
	light.down = true;
	const env = makeEnv({ "10.0.0.5": light });
	const disc = await startService(env, { ips: "10.0.0.5", hash: AUTH.toString("hex") });
	await runService(env, disc, () => /no answer/.test(statusLines(env)));
	light.down = false;
	await runService(env, disc, () => env.announced.length === 1);
	assert.equal(env.announced.length, 1);
	disc.forgetLogin();
	assert.equal(env.settings["tapoDirect/klapHash"], "");
	assert.equal(devices(env).length, 0);
	assert.match(statusLines(env), /Login: not set/);
});

await test("service: reuses a login the probe plugin saved, once", async () => {
	const env = makeEnv({ "10.0.0.5": fakeLight() });
	env.settings["tapoProbe/klapHash"] = AUTH.toString("hex");
	const disc = await startService(env, { ips: "10.0.0.5" });
	assert.equal(env.settings["tapoDirect/klapHash"], AUTH.toString("hex"));
	await runService(env, disc, () => env.announced.length === 1);
	disc.forgetLogin();
	const env2 = makeEnv({});
	Object.assign(env2.settings, env.settings);
	await startService(env2, {});
	assert.match(statusLines(env2), /Login: not set/, "Forget sticks");
});

// -- Scanning --------------------------------------------------------------------------

await test("scan: finds every Tapo light with no IPs typed in, skips cameras, and adds each light once", async () => {
	const strip = fakeLight({ mac: "AA-01" });
	const bulb = fakeLight({ model: "L530", nickname: "Lamp", mac: "AA-02" });
	const plug = fakeLight({ model: "P110", nickname: "Fan", mac: "AA-03", deviceType: "SMART.TAPOPLUG" });
	const camera = fakeLight({ model: "C200", nickname: "Door", mac: "AA-04", deviceType: "SMART.IPCAMERA" });
	const env = makeEnv({ "10.0.0.5": strip, "10.0.0.6": bulb, "10.0.0.7": plug, "10.0.0.8": camera });
	const disc = await startService(env, { hash: AUTH.toString("hex") });
	await runService(env, disc, () => env.announced.length === 3);
	await runService(env, disc, null, 130_000);   // two more scans
	assert.deepEqual(env.announced.map((o) => o.name).sort(), ["Tapo L530 – Lamp", "Tapo L900 – Desk Strip", "Tapo P110 – Fan"]);
	assert.equal(devices(env).length, 3);
	assert.equal(camera.requests.length, 0, "the camera is never contacted");
	assert.ok(strip.udpQueries >= 6, "scans repeat: " + strip.udpQueries);
	assert.match(statusLines(env), /Scan: found 3 Tapo lights \(10\.0\.0\.5, 10\.0\.0\.6, 10\.0\.0\.7\)\./);
	assert.doesNotMatch(statusLines(env), /No lights found yet/);
	assert.equal(strip.requests.filter((r) => r === "/app/handshake2").length, 1, "found again by later scans, not reconnected");
	const sock = env.udpSockets[0];
	assert.ok(sock.bound);
	assert.deepEqual(sock.writes[0], { address: "255.255.255.255", port: 20002, bytes: sock.writes[0].bytes });
	assert.equal(sock.writes[0].bytes.length, 42, "the raw 42-byte query, not text");
});

await test("scan: a light that gets a new IP is followed to it, keeping its device ID", async () => {
	const strip = fakeLight({ mac: "AA-01" });
	const lights = { "10.0.0.5": strip };
	const env = makeEnv(lights);
	const disc = await startService(env, { hash: AUTH.toString("hex") });
	await runService(env, disc, () => env.announced.length === 1);
	assert.equal(devices(env)[0].ip, "10.0.0.5");
	delete lights["10.0.0.5"];
	lights["10.0.0.9"] = strip;   // the router gave it a new address
	await runService(env, disc, () => devices(env).length === 1 && devices(env)[0].ip === "10.0.0.9", 70_000);
	await runService(env, disc, null, 5000);
	assert.equal(devices(env).length, 1);
	assert.equal(devices(env)[0].ip, "10.0.0.9");
	assert.equal(devices(env)[0].id, "tapo/AA-01");
	assert.doesNotMatch(statusLines(env), /10\.0\.0\.5/, "the old address is dropped");
	assert.match(statusLines(env), /10\.0\.0\.9: L900 "Desk Strip" connected\./);
});

await test("scan: Scan looks again right away; typed IPs still work alongside scanning", async () => {
	const strip = fakeLight({ mac: "AA-01" });
	const lights = { "10.0.0.5": strip };
	const env = makeEnv(lights);
	const disc = await startService(env, { hash: AUTH.toString("hex") });
	await runService(env, disc, () => env.announced.length === 1);
	await runService(env, disc, null, 5000);
	lights["10.0.0.6"] = fakeLight({ model: "L530", nickname: "Lamp", mac: "AA-02" });
	disc.scanNow();
	assert.match(statusLines(env), /Scan: looking for Tapo lights/);
	await runService(env, disc, () => env.announced.length === 2, 5000);
	assert.equal(env.announced.length, 2, "found within a few seconds, not at the next minute");
	// A light the broadcast can't reach (another subnet): typed in.
	const far = fakeLight({ model: "L510", nickname: "Hall", mac: "AA-03" });
	far.discoveryReply = null;
	lights["10.1.0.2"] = far;
	disc.setDevices("10.1.0.2");
	await runService(env, disc, () => env.announced.length === 5, 10_000);
	assert.deepEqual(devices(env).map((d) => d.ip).sort(), ["10.0.0.5", "10.0.0.6", "10.1.0.2"]);
});

await test("scan: a scanned light that stops answering is dropped after 5 minutes; a typed one stays", async () => {
	const strip = fakeLight({ mac: "AA-01" });
	const typed = fakeLight({ model: "L530", nickname: "Lamp", mac: "AA-02" });
	const env = makeEnv({ "10.0.0.5": strip, "10.0.0.6": typed });
	const disc = await startService(env, { ips: "10.0.0.6" });   // no login: both wait for it
	await runService(env, disc, () => /10\.0\.0\.5: found/.test(statusLines(env)) && /10\.0\.0\.6: found/.test(statusLines(env)));
	strip.down = true;
	typed.down = true;
	await runService(env, disc, null, 6 * 60_000);
	assert.doesNotMatch(statusLines(env), /10\.0\.0\.5/);
	assert.match(statusLines(env), /10\.0\.0\.6/);
	assert.match(statusLines(env), /Scan: no Tapo lights answered/);
});

await test("scan: a light on TPAP found by a scan gets the Third-Party Compatibility hint", async () => {
	const env = makeEnv({ "10.0.0.5": fakeLight({ mode: "tpap" }) });
	const disc = await startService(env, { hash: AUTH.toString("hex") });
	await runService(env, disc, () => /uses TPAP/.test(statusLines(env)));
	assert.match(statusLines(env), /10\.0\.0\.5: uses TPAP/);
});

await test("scan: without a UDP module the panel says so, and typed IPs work as before", async () => {
	const env = makeEnv({ "10.0.0.5": fakeLight() }, { ...SIGNALRGB, noUdp: true });
	const disc = await startService(env, { hash: AUTH.toString("hex") });
	assert.match(statusLines(env), /Scan: not available in this SignalRGB version/);
	assert.match(statusLines(env), /No lights yet\. Enter their IPs above/);
	disc.scanNow();
	disc.setDevices("10.0.0.5");
	await runService(env, disc, () => env.announced.length === 1);
	assert.equal(env.announced.length, 1);
	assert.match(statusLines(env), /Scan: not available/, "kept after Apply");
});

// -- Device ----------------------------------------------------------------------------

async function connectedDevice(lightOpts = {}, engine = SIGNALRGB) {
	const light = fakeLight(lightOpts);
	const env = makeEnv({ "10.0.0.5": light }, engine);
	const disc = await startService(env, { ips: "10.0.0.5", hash: AUTH.toString("hex") });
	await runService(env, disc, () => env.announced.length === 1);
	light.requests.length = 0;
	const d = startDevice(env, devices(env)[0]);
	return { light, env, d };
}

await test("device: canvas red becomes one set_device_info, and the light turns red", async () => {
	const { light, env, d } = await connectedDevice();
	assert.equal(d.dev.channels.Strip, 40);
	d.dev.color = [255, 0, 0];
	await render(env, d, 20);
	assert.deepEqual(light.sets[0], { device_on: true, hue: 0, saturation: 100, brightness: 100, color_temp: 0 });
	assert.equal(light.state.hue, 0);
	assert.equal(light.state.saturation, 100);
	assert.deepEqual(light.requests.slice(0, 3), ["/app/handshake1", "/app/handshake2", light.requests[2]]);
	assertNoSecrets(d.dev.logs.join("\n"));
});

await test("device: unchanged colors aren't resent, small changes wait for Min Delta, frame skip paces sends", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [0, 0, 255];
	await render(env, d, 30);
	assert.equal(light.sets.length, 1);
	d.dev.color = [0, 4, 255];   // hue moves ~1°
	await render(env, d, 30);
	assert.equal(light.sets.length, 1, "below Min Delta");
	d.dev.color = [0, 255, 0];
	await render(env, d, 10);
	assert.equal(light.sets.length, 2);
	assert.equal(light.state.hue, 120);
	// A color changing every frame: at most one send per 6 frames.
	const before = light.sets.length;
	for (let i = 0; i < 60; i++) {
		d.dev.color = [[255, 0, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255]][i % 5];
		await render(env, d, 1);
	}
	const sent = light.sets.length - before;
	assert.ok(sent >= 5 && sent <= 11, "sent " + sent + " in 60 frames");
});

await test("device: Frame Skip caps the send rate; a slow light sets the pace without waiting extra frames", async () => {
	// The real L900 takes ~300 ms per command; colors change every frame at 30fps.
	const rate = async (frameSkip, delayMs) => {
		const { light, env, d } = await connectedDevice();
		light.delayMs = delayMs;
		d.controller.frameSkip = frameSkip;
		// 7 colors, so no send interval lines up with the cycle (Min Delta would skip a repeat).
		const colors = [[255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0], [0, 255, 255], [0, 0, 255], [255, 0, 255]];
		const before = light.sets.length;
		for (let i = 0; i < 300; i++) {   // 10 s
			d.dev.color = colors[i % colors.length];
			await render(env, d, 1);
		}
		const sent = light.sets.length - before;
		env.clock.now += 10_000;   // let a reply still on its way finish
		await tick(); await tick();
		return sent / 10;
	};
	// This fake clock moves in 33 ms frames and the reply is noticed a frame or
	// two late, so a 300 ms light gives 11-12 frames per send here (~2.5-2.75/s).
	// Waiting another 6 frames after each reply, as v4.0.0 did, gives ~1.7/s.
	const slow = await rate(6, 300);
	assert.ok(slow >= 2.4 && slow <= 3.1, "Frame Skip 6 with a 300 ms light: " + slow + "/s");
	const fast = await rate(6, 0);
	assert.ok(fast >= 4.8 && fast <= 5.1, "Frame Skip 6 with an instant light: " + fast + "/s");
	const capped = await rate(30, 300);
	assert.ok(capped >= 0.9 && capped <= 1.1, "Frame Skip 30: " + capped + "/s");
});

await test("device: black turns the light off, then a color turns it back on in the same command", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [0, 255, 0];
	await render(env, d, 20);
	d.dev.color = [0, 0, 0];
	await render(env, d, 20);
	assert.deepEqual(light.sets.at(-1), { device_on: false });
	assert.equal(light.state.device_on, false);
	await render(env, d, 20);
	assert.equal(light.sets.length, 2, "off isn't repeated");
	d.dev.color = [255, 0, 255];
	await render(env, d, 20);
	assert.equal(light.state.device_on, true);
	assert.equal(light.state.hue, 300);
});

await test("device: white and grey send saturation 1, not 0 (which the light rejects)", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [200, 200, 200];
	await render(env, d, 20);
	assert.equal(light.sets[0].saturation, 1);
	assert.equal(light.sets[0].brightness, 78);
	assert.equal(light.state.saturation, 1, "accepted");
});

await test("device: Forced mode and the brightness scale", async () => {
	const { light, env, d } = await connectedDevice();
	d.inst.setParam("LightingMode", "Forced");
	d.inst.setParam("forcedColor", "#ff8000");
	d.inst.setParam("brightnessScale", "50");
	d.dev.color = [0, 0, 255];
	await render(env, d, 20);
	assert.deepEqual(light.sets[0], { device_on: true, hue: 30, saturation: 100, brightness: 50, color_temp: 0 });
});

await test("device: the light restarting (session gone) reconnects and resends the color", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [255, 0, 0];
	await render(env, d, 20);
	light.reboot();
	d.dev.color = [0, 0, 255];
	await render(env, d, 200);
	assert.equal(light.state.hue, 240);
	assert.equal(light.requests.filter((r) => r === "/app/handshake2").length, 2);
	assert.equal(light.failedHandshake2, 0);
});

await test("device: an unreachable light times out after 5 s and retries with backoff, not every frame", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [255, 0, 0];
	await render(env, d, 20);
	light.down = true;
	const before = light.requests.length;
	d.dev.color = [0, 255, 0];
	await render(env, d, 30 * 30);   // 30 s
	light.down = false;
	assert.ok(light.requests.length - before <= 8, "sent " + (light.requests.length - before) + " requests in 30 s");
	await render(env, d, 40 * 30);
	assert.equal(light.state.hue, 120, "recovers");
});

await test("device: a changed password stops it after handshake 1, without lockout strikes or retries", async () => {
	const { light, env, d } = await connectedDevice();
	light.auth = authFor(EMAIL, "new password");   // changed in the Tapo app
	light.reboot();                                 // and the session is gone
	d.dev.color = [255, 0, 0];
	await render(env, d, 300);
	assert.equal(light.requests.filter((r) => r === "/app/handshake1").length, 1);
	assert.ok(!light.requests.includes("/app/handshake2"));
	assert.ok(d.dev.logs.some((l) => /rejected the login/.test(l)));
});

await test("device: dimmable bulbs get brightness only; plugs only on/off when it flips", async () => {
	const dim = await connectedDevice({ model: "L510", nickname: "Hall" });
	dim.d.dev.color = [255, 0, 0];
	await render(dim.env, dim.d, 20);
	assert.deepEqual(dim.light.sets[0], { device_on: true, brightness: 100 });
	dim.d.dev.color = [0, 0, 255];   // same brightness, different hue
	await render(dim.env, dim.d, 30);
	assert.equal(dim.light.sets.length, 1);

	const plug = await connectedDevice({ model: "P110", nickname: "Fan" });
	assert.equal(plug.d.dev.channels.Strip, 1);
	plug.d.dev.color = [255, 0, 0];
	await render(plug.env, plug.d, 20);
	plug.d.dev.color = [0, 0, 100];
	await render(plug.env, plug.d, 30);
	assert.deepEqual(plug.light.sets, [{ device_on: true }]);
	plug.d.dev.color = [0, 0, 0];
	await render(plug.env, plug.d, 20);
	assert.deepEqual(plug.light.sets.at(-1), { device_on: false });
});

await test("device: Shutdown sets color lights to warm white", async () => {
	const { light, env, d } = await connectedDevice();
	d.dev.color = [255, 0, 0];
	await render(env, d, 20);
	d.inst.Shutdown();
	await tick();
	assert.deepEqual(light.sets.at(-1), { device_on: true, color_temp: 3000 });
	assert.equal(light.state.color_temp, 3000);
});

await test("a plain engine (Uint8Array bodies, readable Set-Cookie, Cookie header allowed, no jar) works too", async () => {
	const { light, env, d } = await connectedDevice({}, { uint8AsText: false, hideSetCookie: false, jar: false, dropCookieHeader: false, emptyThrows: false });
	d.dev.color = [0, 255, 255];
	await render(env, d, 20);
	assert.equal(light.state.hue, 180);
});

// -- Helpers ---------------------------------------------------------------------------

await test("helpers: HSV conversion wraps hue 360 to 0; IP parsing drops junk and duplicates", async () => {
	const env = makeEnv({});
	const p = load(env, undefined, undefined);
	assert.deepEqual(p.rgbToHsv(255, 0, 1), [0, 100, 100]);
	assert.deepEqual(p.rgbToHsv(0, 0, 0), [0, 0, 0]);
	assert.deepEqual(p.parseIps("1.2.3.4,1.2.3.4 256.1.1.1\n5.6.7.8;x"), ["1.2.3.4", "5.6.7.8"]);
	assert.equal(p.Version(), "4.1.0");
});

console.log(`\n${passed} passed`);
