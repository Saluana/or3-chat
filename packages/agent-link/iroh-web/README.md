# Agent Link wasm and iroh providers

The browser loads the transport on the first call to `connect`. Node loads its native iroh binding on the first call to `start`. Import the [device](../src/providers/iroh/device.ts) and [host](../src/providers/iroh/host.ts) entry points separately so the browser never bundles Node code.

```ts
const device = createIrohDeviceProvider({ relayUrl });
const pipe = await device.connect(route, signal);
```

```ts
const host = createIrohHostProvider({ secretKey, relayUrl, onRouteChange });
const running = await host.start();
```

The caller supplies the same dedicated 32-byte iroh secret on every start, from the connector's protected storage. Keep it separate from the Noise and signing keys. Keep the input valid through `start()` and wipe the caller's temporary copy when done. The host publishes no address through discovery. Its initial route contains only the public endpoint ID and home relay. Read `running.route` for the current route. Send changes from `onRouteChange` through the authenticated session. Call `running.stop()` to close all connections and unregister the watcher.

Use the same trusted HTTPS relay URL on both sides. HTTP is allowed only on loopback for testing. Omitting the URL selects iroh's public development relays. Use these only with synthetic data. A route cannot expand the configured relay list.

Each pipe uses one QUIC bidirectional stream with ALPN `or3/agent-link/1`. A four-byte big-endian length includes one kind byte, followed by at most 65,536 bytes. Kind 1 carries data, 2 opens or keeps the stream alive, 3 requests closure and 4 acknowledges closure after earlier writes. Only data reaches the caller. Await each send for backpressure. Closing is bounded, and an unresponsive peer ends the pipe as lost. Reconnect and resume from the application journal at the session layer.

## A relay that asks first

OR3's own relay admits only the endpoint IDs that OR3 knows. A page makes its ID when it first connects, so `beforeConnect` tells OR3 about it before dialling:

```ts
const device = createIrohDeviceProvider({
    relayUrl,
    beforeConnect: (ids, signal) => register(ids.host, ids.device, signal),
});
```

- A page keeps its ID in memory and uses it again on every reconnect, so OR3 is asked once, then after a failed attempt or 12 hours. Two connections at once have two IDs, because the relay serves only the newest connection of an ID. Never store an ID: a copied tab would copy it.
- Connecting goes on after 5 seconds or an error from the hook. The relay decides, and it still admits a page it knows while OR3 is away. Without the hook nothing is called.
- The computer's ID never changes. Before its first link OR3 doesn't know it, so with a `relayUrl` the host's `start()` returns its route although the relay said no, and asks the relay again every 2 seconds, or every 30 after ten minutes. The first device registers it through `ids.host`. A relay that can't be reached still fails with `host_unreachable`.

## Noise for both runtimes

Both runtimes load the same `dist/noise_bg.wasm` through `dist/noise.js`. Neither needs the transport wasm to use Noise. In a browser, dynamically import the JS module and await its default initializer. In Node 24, pass the file bytes explicitly. This example runs from a module in this directory.

```js
import { readFile } from 'node:fs/promises';
const noise = await import('./dist/noise.js');
const module_or_path = await readFile(new URL('./dist/noise_bg.wasm', import.meta.url));
await noise.default({ module_or_path });
```

- `new_key(pattern)` returns 32 private bytes followed by 32 public bytes. `Channel(pattern, first, privateKey, peer, prologue)` takes a 32-byte private key. Supply a 32-byte peer public key only for the IK initiator, otherwise pass `null`. The supported names are `Noise_XX_25519_ChaChaPoly_SHA256` and `Noise_IK_25519_ChaChaPoly_SHA256`, plus their BLAKE2s variants. The protocol must choose a fixed suite locally. Never negotiate down or take a pattern from the wire.
- Use `new Channel(...)`, alternate `write` and `read`, and take `handshake_hash()` before `finish()`. Authenticate `peer_key()` in the trust layer. The first XX message is public. The caller owns the prologue, verification and authorization policy.
- A failed read makes the channel unusable. Dispose with `free()` in a finally block. Wipe JS secret buffers with `fill(0)`. The wrapper zeroes owned temporary key and plaintext buffers on drop. Copies in the JS engine, wasm stack and snow internals cannot be guaranteed erased.
- Noise has a 65,535-byte ciphertext maximum. Its transport tag occupies 16 bytes. Use the smaller application frame limit from the contract.

## Rebuild

Use rustup, wasi-sdk 35.0, wasm-bindgen CLI 0.2.130 and Binaryen 134.a. The tested Mac compiler is wasi-sdk's Clang 23.1.6. Apple Clang lacks this wasm target. Run from this directory with the extracted tool directories set in the environment.

```sh
export PATH="$WASM_BINDGEN_DIR:$BINARYEN_DIR/bin:$PATH"
export CC_wasm32_unknown_unknown="$WASI_SDK_PATH/bin/clang"
export AR_wasm32_unknown_unknown="$WASI_SDK_PATH/bin/llvm-ar"
export CARGO_TARGET_DIR="$(mktemp -d)"
rustup toolchain install 1.100.1 --profile minimal --target wasm32-unknown-unknown
./build.sh
./build.sh --check
cargo clean --target-dir "$CARGO_TARGET_DIR"
```

The build uses Cargo.lock and rust-toolchain.toml. It runs wasm-bindgen with the web target twice, then wasm-opt with its normal feature detection. Enabling every wasm feature generated compact imports that failed in Node 24 and Chromium. Keep each JS file next to its matching wasm. Serve wasm as `application/wasm`.

Run `./build.sh --check` in ordinary CI. It needs only shasum and diff and checks the source and artifact manifest. A manifest alone cannot verify provenance. For qualification, rebuild from a fresh target directory and require no differences in dist or SHA256SUMS. Recheck the [third-party notices](THIRD-PARTY.md) when updating dependencies.

## Verify

Run on Node 24 with the checkout's Playwright browsers and native @number0/iroh package installed.

```sh
node --test test/*.test.mjs
node --experimental-test-module-mocks --test test/host-route.mjs
node test/vectors.mjs "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/snow-0.10.3/tests/vectors/cacophony.txt
```

Use iroh-relay 1.7.0 and [the loopback config](test/relay.toml) for the full browser checks. The runner serves only test modules on loopback port 24686 (24688 for the public smoke test). From one shell, run the following.

```sh
iroh-relay --dev --config-path test/relay.toml &
relay_pid=$!
trap 'kill "$relay_pid" 2>/dev/null || true' EXIT
IROH_RUNS=100 node test/browser.mjs
```

With `test/gated-relay.toml` instead, `IROH_GATE=1 node test/browser.mjs` checks the relay that asks first. The runner plays OR3 on port 24693.

Omit `IROH_RUNS` for one round. `IROH_ENGINE=webkit` runs one browser. Set `IROH_RELAY_URL` for another local relay. The loop requires a loopback relay. A separate optional `IROH_PUBLIC=1 node test/browser.mjs` runs one synthetic 64 KiB smoke test per browser on public development relays. Keep the 32 MiB backpressure test local.

See [measurements and limitations](TEST-RESULTS.md).
