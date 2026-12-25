# SignalRGB — Tapo Plugin

A community plugin for [SignalRGB](https://signalrgb.com) that syncs TP-Link Tapo smart lights to your canvas lighting in real time.

Since v4 it talks to the lights **directly on your LAN** (Tapo's KLAP protocol): no tapo-rest bridge, no TP-Link cloud, nothing else to install.

![The Tapo panel in SignalRGB: light IPs, login, rendering settings, and a connected L900](docs/panel.png)

---

## Supported Devices

| Model | Type | LEDs | Addressable |
|---|---|---|---|
| L900, L920, L930 | RGBIC light strip | 40 (averaged to one color) | ❌ See below |
| L530, L535, L630 | Color bulb | 1 | — |
| L510, L520, L610 | Dimmable white bulb | 1 | — |
| P100, P110, etc. | Smart plug (on/off only) | 1 | — |

Models not listed above are treated as on/off switches.

> **Tested hardware:** L900 (firmware 1.4.3) only. Other models use the same commands but have not been verified. Community reports welcome.

---

## Prerequisites

### 1. Third-Party Compatibility on (newer firmware)

Recent Tapo firmware speaks a newer protocol (TPAP) that only TP-Link's app can use. In the **Tapo app** go to **Me → Third-Party Services** and turn on **Third-Party Compatibility**; the lights then speak KLAP again. The panel tells you when a light still needs this.

### 2. A fixed IP for each light

The plugin reaches each light by its IP address. Give each one a DHCP reservation in your router so it doesn't change. (Your router's list of connected devices shows each light's IP.)

### 3. SignalRGB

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
| Light IPs | The lights' IP addresses, separated by commas. **Apply** saves them and connects. |
| Email / Password | Your **Tapo app** login. **Log in** checks it against your lights. |
| Forget | Deletes the saved login. |

The email and password are never stored. The plugin keeps only the KLAP key derived from them (`SHA256(SHA1(email) + SHA1(password))`), which is what the lights check. The password field clears as soon as you press Log in.

A wrong login is detected before the step that counts towards Tapo's lockout, so mistyping it won't lock you out of a light. Under the cards, the panel shows a status line for the login and one for each IP (connected, waiting for login, wrong login, no answer, needs Third-Party Compatibility, locked).

### Rendering (service panel)

| Field | Default | Description |
|---|---|---|
| Frame Skip | `6` | Sends at most once every N frames: `6` ≈ 5/s at SignalRGB's 30 fps tick. A light answers about 3 updates/s and a new color waits for the last answer, so anything up to ~10 runs at the light's own pace (~3/s on an L900); higher values send less often. |
| Min Delta | `3` | Minimum HSV change (0–100) required to trigger a send. Hue is measured around the colour wheel and scaled to the same 0–100 range (`3` ≈ 11°). `0` sends every frame (after skip). Higher = less chatter. |

### Per-device (device settings panel)

| Setting | Default | Description |
|---|---|---|
| Lighting Mode | `Canvas` | `Canvas` syncs to screen average; `Forced` uses a fixed color |
| Forced Color | `#0099ff` | Color used when Lighting Mode is set to Forced |
| Brightness | `100%` | Scales the brightness output (1–100%) |

---

## How It Works

```
SignalRGB canvas
      │
      ▼  (every Nth frame)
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
    POST /app/request     ← AES-encrypted set_device_info
                            {device_on, hue, saturation, brightness, color_temp: 0}
```

The plugin uses SignalRGB's **network device / SubdeviceController** model. The discovery service checks each IP (discover → handshake → `get_device_info`) and registers each light, named after its Tapo nickname. Each device then keeps its own session, sends one `set_device_info` per color change, reconnects when the light restarts, and backs off 1 s → 30 s while a light is unreachable. On shutdown, color lights go to warm white and others turn off.

### Notes on SignalRGB's XMLHttpRequest

Measured on SignalRGB 2.5.86, and handled in `KlapSession`:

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

To iterate:
1. Edit `Tapo.js` or `Tapo.qml`
2. For QML-only changes: SignalRGB hot-reloads the interface automatically when the file changes
3. For JS changes: **disable and re-enable** the plugin in SignalRGB (or restart) to reload the service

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
| `leds` | Number of LEDs to register in the SignalRGB layout |

---

## Known Limitations

### No per-segment (addressable) control

All RGBIC strips — including the L900, L920, and L930 — are currently driven as a **single solid color**, computed by averaging the SignalRGB canvas. The strip is registered as 40 LEDs in the layout intentionally, to give it a wider canvas footprint for a more representative color sample — not because 40 colors are sent to the hardware. Per-segment color control is not supported.

This is a limitation of what Tapo exposes, not the plugin itself:

- **L900** — Single color only by design. TP-Link does not expose per-segment control for this model at the hardware level. The entire strip always shows one solid color.

- **L920 / L930** — These strips do have individually addressable segments, but `set_device_info` sets one color for the whole strip, and per-segment control isn't implemented.

### Lights on TPAP

A light that hasn't had Third-Party Compatibility turned on can't be controlled: TPAP isn't implemented. The panel says so and checks again every minute.

---

## Upgrading from v3 (tapo-rest)

v4 no longer uses tapo-rest; you can stop it. In the panel, enter the lights' IPs and your Tapo app login once. The lights get new device IDs, so place them on the layout again.

---

## License

MIT — do whatever you want, attribution appreciated.
