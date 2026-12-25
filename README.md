# SignalRGB — Tapo Plugin

A community plugin for [SignalRGB](https://signalrgb.com) that syncs TP-Link Tapo smart lights to your canvas lighting in real time.

Since v4 it talks to the lights **directly on your LAN** (Tapo's KLAP protocol): no tapo-rest bridge, no TP-Link cloud, nothing else to install. Since v4.1 it also **finds the lights by itself**: log in once and every Tapo light on your network shows up.

![The Tapo panel in SignalRGB: Scan, light IPs, login, rendering settings, a scan that found the strip, and a connected L900](docs/panel.png)

---

## Supported Devices

| Model | Type | What it shows |
|---|---|---|
| L900, L920, L930 | Light strip | One color: the average of the canvas under it ([why one](#no-per-segment-addressable-control)) |
| L530, L535, L630 | Color bulb | The average color |
| L510, L520, L610 | Dimmable white bulb | The average brightness, in white |
| P100, P110, etc. | Smart plug | On while the canvas under it isn't black, off when it is |

Models not listed above are treated like plugs (on/off).

> **Tested hardware:** L900 (firmware 1.4.3) only. Other models use the same commands but have not been verified. Community reports welcome.

---

## Prerequisites

### 1. Third-Party Compatibility on (newer firmware)

Recent Tapo firmware uses a newer protocol (TPAP) that this plugin doesn't speak. In the **Tapo app** go to **Me → Third-Party Services** and turn on **Third-Party Compatibility**; the lights then accept KLAP again. The panel tells you when a light still needs this.

### 2. The lights on the same network as the PC

The plugin finds lights with a broadcast on your local network and talks to them there, so the PC running SignalRGB must be on the same network as the lights. If your router gives a light a new IP, the plugin follows it.

Broadcasts don't cross routers: a light on another subnet won't be found, so type its IP into the panel, and give it a DHCP reservation in your router so that IP doesn't change.

### 3. One Tapo account

You log in once, with the Tapo app account the lights are registered to. Lights on a different account will reject that login.

### 4. SignalRGB

[Download SignalRGB](https://signalrgb.com) if you haven't already.

---

## Installation

1. Open SignalRGB → **Settings** → **Addons** → **Add**
2. Paste the URL of this repository and confirm
3. Navigate to the **Devices** tab → **Third Party Services** — the Tapo service panel will appear

---

## Configuration

All settings are saved persistently and survive plugin reloads.

### Lights and login (service panel)

| Field | Description |
|---|---|
| Scan | Looks for lights now. The plugin also scans when it starts and every minute, so you rarely need it. |
| Light IPs | Optional: lights the scan can't reach, such as ones on another subnet. Separate them with commas or spaces. **Apply** saves them and connects to each. |
| Email / Password | Your **Tapo app** login. **Log in** saves it and reconnects; each light's status line then says whether it accepted the login. |
| Forget | Deletes the saved login and disconnects the lights. |

The email and password themselves are never stored. The plugin keeps only the key the lights check, derived from them as `SHA256(SHA1(email) + SHA1(password))`, in SignalRGB's settings. The password field clears as soon as you press Log in. The key isn't your password and doesn't log in to the Tapo app, but anything that has it can control your lights.

A wrong login is caught before the step that counts towards Tapo's lockout, so mistyping it won't lock you out of a light. Under **Status and lights**, the panel shows a line for the login, one for the last scan, and one for each light; see [Troubleshooting](#troubleshooting) for what each means.

### Rendering (service panel)

| Field | Default | Description |
|---|---|---|
| Frame Skip | `6` | Sends at most once every N frames: `6` ≈ 5/s at SignalRGB's 30 fps tick. A light answers about 3 updates/s and a new color waits for the last answer, so anything up to ~10 runs at the light's own pace (~3/s on an L900); higher values send less often. |
| Min Delta | `3` | How much the color must change before it's sent: hue, saturation or brightness has to move by at least this much on a 0–100 scale. Hue is measured around the color wheel, so `3` ≈ 11°. `0` re-sends every N frames even when nothing changed. Higher = fewer updates for small flickers. |

### Per-device (device settings panel)

| Setting | Default | Description |
|---|---|---|
| Lighting Mode | `Canvas` | `Canvas` follows the average of the canvas under the device; `Forced` uses a fixed color |
| Forced Color | `#0099ff` | Color used when Lighting Mode is set to Forced |
| Brightness | `100%` | Scales the brightness sent to the light (1–100%). Black still turns the light off. |

---

## How It Works

```
SignalRGB canvas
      │
      ▼  (at most every N frames, once the light has answered the last command)
  averageCanvas()         ← reads LED channel colors
      │
      ▼
  rgbToHsv()              ← convert to HSV
      │
      ▼
  delta check             ← skip if color hasn't changed enough
      │
      ▼
  KLAP, straight to the light's IP
    POST /app/handshake1  ← session setup; the light proves it knows your
    POST /app/handshake2     login before we prove ours (mismatch → stop)
    POST /app/request     ← AES-encrypted set_device_info, e.g. for a color light
                            {device_on, hue, saturation, brightness, color_temp: 0}
                            or {device_on: false} for black
```

The plugin uses SignalRGB's **network device / SubdeviceController** model.

**Finding lights.** The discovery service broadcasts Tapo's discovery query (UDP, port 20002; the same one [python-kasa](https://github.com/python-kasa/python-kasa) uses) three times, a second apart, when it starts and every minute. Every Tapo device on the network replies with its IP, model, MAC and protocol. Bulbs, strips and plugs are kept (`SMART.TAPOBULB`, `SMART.TAPOPLUG`); cameras, hubs and the rest are ignored. A light that replies from a new IP is moved there, keeping its device. A scanned light that hasn't replied for 5 minutes is dropped, unless it's connected or typed in.

**Connecting.** The discovery service then checks each light (discover → handshake → `get_device_info`) and registers each light as "Tapo MODEL – nickname". Each device then keeps its own session and sends one `set_device_info` per color change, with at most one request in flight. It reconnects when the light restarts and backs off 1 s → 30 s while a light is unreachable. When SignalRGB closes, color lights go to warm white and the rest turn off.

### Notes on SignalRGB's networking

Measured on SignalRGB 2.5.86.

UDP, used for scanning:

- Import it as `import udp from "@SignalRGB/udp"`. The braced form `import { udp } from "@SignalRGB/udp"` stops the plugin loading.
- Without the module (another SignalRGB version), the import would stop the whole plugin loading. On 2.5.86 it's there.
- `socket.write(data, address, port)` sends an `ArrayBuffer` or a plain number array as bytes; a `Uint8Array` goes out as text. Broadcasting to `255.255.255.255` works without any extra setting.
- A reply arrives as `message({ address, port, buffer, data, timestamp })`. Read `buffer` (an `ArrayBuffer`); `data` is the same bytes decoded as text, which mangles binary.

XMLHttpRequest, used for everything else (handled in `KlapSession`):

- Binary bodies must be sent as an `ArrayBuffer`. A `Uint8Array` is sent as the text `1,2,3,…`.
- Read binary replies with `responseType = "arraybuffer"`. `new Uint8Array()` of an empty reply throws, so the length is checked first.
- `Set-Cookie` can't be read and a `Cookie` header can't be set, but SignalRGB's cookie jar sends the light's `TP_SESSIONID` back by itself.
- There is no working request timeout, so the plugin times requests out itself (5 s).
- `TextEncoder` and `BigInt` don't exist; SHA-1, SHA-256 and AES-128-CBC are plain JavaScript in `Tapo.js`.

---

## Development

No build step, no package manager. The plugin is plain JavaScript loaded directly by SignalRGB.

```
Tapo.js              ← plugin logic (discovery service, device render loop, KLAP)
Tapo.qml             ← service panel UI (lights, login, rendering, status)
test/tapo.test.mjs   ← tests against fake lights and a fake SignalRGB
```

Run the tests with Node 18 or newer:

```
node test/tapo.test.mjs
```

They run the real `Tapo.js` against fake lights that speak KLAP (checked with `node:crypto`) and a fake SignalRGB with the quirks above.

To try your changes in SignalRGB:
1. Copy `Tapo.js` and `Tapo.qml` into `Documents\WhirlwindFX\Plugins`
2. `Tapo.qml` changes show up by themselves: SignalRGB reloads the panel when the file changes
3. `Tapo.js` changes load when SignalRGB starts, so restart it. If "Minimize to tray" is on, closing the window only hides it: quit from the tray icon.

### Adding a new device model

Edit `deviceCaps()` in `Tapo.js`:

```js
function deviceCaps(type) {
    const t = String(type || "").toLowerCase();
    if (/^l9(00|20|30)/.test(t)) return { color: true,  dim: true,  leds: 40 };
    if (/^l(530|535|630)/.test(t)) return { color: true,  dim: true,  leds: 1  };
    if (/^l(510|520|610)/.test(t)) return { color: false, dim: true,  leds: 1  };
    return                                 { color: false, dim: false, leds: 1  };
}
```

| Flag | Meaning |
|---|---|
| `color: true` | Device takes `hue` / `saturation` |
| `dim: true` | Device takes `brightness` |
| `leds` | Number of LEDs to register in the SignalRGB layout (only sets its size on the canvas; one color is sent) |

A device with neither flag is switched on and off.

---

## Known Limitations

### No per-segment (addressable) control

All RGBIC strips — including the L900, L920, and L930 — are currently driven as a **single solid color**, computed by averaging the SignalRGB canvas. The strip is registered as 40 LEDs in the layout intentionally, to give it a wider canvas footprint for a more representative color sample — not because 40 colors are sent to the hardware. Per-segment color control is not supported.

This is a limitation of what Tapo exposes, not the plugin itself:

- **L900** — Not addressable: the whole strip always shows one color.

- **L920 / L930** — These strips do have individually addressable segments, but `set_device_info` sets one color for the whole strip, and per-segment control isn't implemented.

### Lights on TPAP

A light that hasn't had Third-Party Compatibility turned on can't be controlled: TPAP isn't implemented. The panel says so and checks again every minute.

---

## Troubleshooting

| Status line | What to do |
|---|---|
| `Login: not set` | Enter your Tapo app email and password and press **Log in**. |
| `found (KLAP). Waiting for your Tapo login.` | The light is reachable; log in. |
| `rejected the login` | The email or password is wrong, or the light is on another Tapo account. Log in again. The plugin doesn't retry by itself, so it can't trip the lockout. |
| `no answer. Retrying.` | Check the IP, that the light is powered, and that the PC is on the same network. It keeps retrying (up to every 30 s). |
| `uses TPAP` | Turn on Third-Party Compatibility (see [Prerequisites](#1-third-party-compatibility-on-newer-firmware)). It checks again every minute. |
| `locked after too many failed logins` | Wait; it tries again every 5 minutes. |
| `connected` | Working. If the light isn't on your canvas yet, place it in SignalRGB under **Lighting → Layout**. |
| `Scan: no Tapo lights answered` | Check the lights are powered and on the same network as the PC. Some routers block broadcasts between Wi-Fi and wired devices, or on guest networks; type those lights' IPs in instead. |
| `Scan: not available in this SignalRGB version` | This SignalRGB has no UDP module for plugins. Type the lights' IPs in. |

If the light feels slow to follow the screen: about 3 updates a second is the most a Tapo light accepts. Lower **Frame Skip** only helps up to that point.

---

## Upgrading from v3 (tapo-rest)

v4 no longer uses tapo-rest; you can stop it. In the panel, enter your Tapo app login once; the lights are found by themselves. The lights get new device IDs, so place them on the layout again.

The tapo-rest version is still available: tag [`v3.0.0`](https://github.com/sedbytes/signalrgb-tapo/tree/v3.0.0) and branch [`legacy/tapo-rest`](https://github.com/sedbytes/signalrgb-tapo/tree/legacy/tapo-rest). It works with tapo-rest **up to v0.4.7**: tapo-rest v0.5.0 replaced the `POST /login` password sessions with API keys, which v3 doesn't support.

---

## License

MIT — do whatever you want, attribution appreciated.
