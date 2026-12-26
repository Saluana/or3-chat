# Agent Link transport measurements

Measured 24 December 2026 on Apple Silicon with Node 24.22.1, Playwright 1.66.1, iroh 1.7.0 and @number0/iroh 2.0.0. These are individual development runs on one network. The public relay was usw1-1.relay.n0.iroh.link. All identities were temporary and all bytes synthetic.

## Scratch decision

**Continue with iroh.** Both browsers met all four decision limits. The comparison used one page, the same test driver and a second, loopback WebSocket pipe. Loopback has no internet hop. Its figures are a control for the harness.

| Browser and transport | Connect, ms | First echo, ms | 5 MiB upload, ms | 1,000 echoes, ms | Reconnect, ms | Unique records after cut |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chromium 161.0.8219.4, public iroh | 340.9 | 71.6 | 112,414.3 | 1,849.9 | 209.2 | 1,000 |
| WebKit 27.2, public iroh | 133 | 68 | 112,374 | 1,532 | 92 | 1,000 |
| Chromium, loopback WebSocket | 2.9 | 1.3 | 73.1 | 16.9 | 1.1 | 1,000 |
| WebKit, loopback WebSocket | 8 | 5 | 107 | 52 | 2 | 1,000 |

- The scratch JS and wasm together were 698,524 bytes with Brotli and 876,699 with gzip level 9. Both are under 1,500,000 bytes. The final separate transport and Noise modules, including generated JS, total 718,070 Brotli bytes or 897,593 gzip bytes. These counts exclude TypeScript application code.
- Connect measured from before dynamic import on a fresh page to a usable stream on an already online host. The local server delivered the scratch artifacts with Brotli. Both took under 3,000 ms. The first 64-byte echo was under 300 ms even including the whole trip.
- The upload used 80 ordered 65,536-byte messages, including test sequence fields. The host checked every payload byte and acknowledged each chunk with five bytes. The very slow transfer on the free relay warrants a separate check on the intended production relay. An earlier bidirectional 5 MiB echo hit the harness's 120-second deadline in Chromium. The reported figures are one-way uploads plus acknowledgements.
- The 1,000-message check verified the sequence and contents of every 64-byte echo. A separate run sent 500 numbered records, cut the stream after reading 250 replies, then opened a new stream in the same tab, queried the host cursor and continued up to 1,000. The host rejected any sequence gap or duplicate. Both public runs resumed at 500. On a local iroh relay the scratch test also resumed from partial delivery at 261 in Chromium and 256 in WebKit. This tests application-level resumption. The provider never retries a send.
- WebKit initially rejected the certificate for the public hostname ending in a DNS root dot. The successful runs and provider use the ordinary hostname without that dot. TLS checks remained enabled.

## Production wrapper and providers

- The local suite uses [the shared provider checks](../test-kit/provider-checks.ts). Thirteen device checks run inside a real page, including a raw QUIC disconnect below the pipe, isolation, final-message delivery, 5 MiB download and a 32 MiB backpressure test. The host restart check runs in Node with the same browser device. Independent restart checks overlap the serial device rounds. Run the [browser command](README.md#verify) to repeat.
- A separate public-relay smoke check passed on Chromium 161.0.8219.4, WebKit 27.2 and Firefox 162.0.1. Each sent 65,536 bytes to the native host and read the last reply and clean close. The stress suite stays on loopback.
- A scratch failure test stopped the entire loopback relay for 60 seconds. With a dedicated 20-second timer, Chromium, WebKit and Firefox reported loss at both ends in 17.85 to 18.35 seconds in the last run. At 65 seconds all three reconnected from the original tab and delivered a new message using the saved route. One prior run with only one reconnect attempt timed out on Firefox while the host was rejoining. Retrying belongs to the session layer. Actual screen locking, Wi-Fi to cellular, Mac sleep and a live switch between two different home relays remain untested.
- The host route test simulated a change of home relay, loss of relay and duplicate notifications. Browser requests were observed before connecting, after loading Noise and during iroh use. A standalone Vite 8.4.4 client build with dynamic device and Noise imports had no wasm dependency in its initial entry. All lazy assets, including the provider and both wasm files, totalled 717,495 bytes with Brotli or 896,820 bytes with gzip level 9. This measures a standalone build. The integrated app still needs a check.
- The two wasm builds from separate empty Cargo target directories produced identical JS, type declarations and wasm checksums. The offline check rejected deliberate changes to Rust source, generated JS and wasm in a scratch copy.
- Each browser and Node completed both XX and IK with identical handshake hashes and successfully exchanged a transport message. Node tested XX and IK, malformed handshakes, tampering, gaps, replay, truncation and oversize. The responder opened the first message from the four compatible Cacophony vectors bundled in snow 0.10.3. Later vector steps require predetermined ephemeral keys, which the production wrapper never accepts.

## Local relay qualification

**Passed 100 consecutive rounds in each of Chromium 161.0.8219.4, WebKit 27.2 and Firefox 162.0.1.** All 13 device checks plus the separate host restart check passed 100 times per engine, for 4,200 total, zero failed or skipped. This run completed after the simultaneous-close fix. The relay process logged 26 connection-establishment timeouts and one incomplete HTTP message during the run. The provider checks observed no resulting failure. The cause of those relay diagnostics was not isolated.

The first round of the final loop used iroh-relay 1.7.0 on 127.0.0.1 with metrics and QUIC address discovery disabled. The table gives elapsed milliseconds for each whole check, including its own setup. The restart check starts and stops two hosts. These timings have different boundaries from the scratch upload test.

| Shared check | Chromium | WebKit | Firefox |
| --- | ---: | ---: | ---: |
| its route is valid | 1 | 1 | 0 |
| messages of every size arrive unchanged | 64 | 60 | 150 |
| a message may be reused after sending | 11 | 13 | 20 |
| a message above the limit is refused and the pipe still works | 9 | 13 | 332 |
| 1,000 messages arrive in order, once, both ways | 114 | 224 | 119 |
| 5 MB arrives whole | 214 | 225 | 617 |
| pipes do not mix | 60 | 52 | 113 |
| sending waits when the other end is not reading | 2106 | 2102 | 3201 |
| closing here ends both sides as closed | 27 | 22 | 512 |
| the last message before closing arrives | 136 | 106 | 969 |
| connecting can be given up | 0 | 1 | 1 |
| a wrong address fails instead of hanging | 1 | 0 | 0 |
| a lost connection says so, and connecting again works | 27 | 25 | 298 |
| stopping ends every pipe, and a restart keeps the address | 8025 | 8027 | 8023 |
