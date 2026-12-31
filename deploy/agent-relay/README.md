# OR3 relay for linked devices

A linked device and the computer running the agents meet through a relay. It passes sealed traffic
along. It can see network addresses, timing and sizes, and it can block traffic. It cannot read,
change or replay messages.

iroh's free relays are for development only. Invited testers and releases need this one, or a rented
one.

This folder runs [iroh-relay](https://github.com/n0-computer/iroh/tree/v1.7.0/iroh-relay) 1.7.0 with a
small nginx "gate" in front.

## Set it up

You need a Linux server with Docker, a name such as `relay.example.com` pointing at it, and ports 80
and 443 open and unused.

1. In OR3, open **Admin → Features**, turn on **Agents**, and choose **Set up** under **Agents from other
   devices**. Enter the relay's name and your email. OR3 downloads this folder with everything filled in.
2. Copy the folder to the relay's server and run `docker compose up -d` in it.
3. Back in OR3, choose **Check**. When it passes, linking turns on. Nothing has to be restarted.

The folder holds the relay's secret in `.env`, so keep it private. OR3 keeps only a fingerprint of it.
Lost the folder? **Download a new folder** makes another secret, and the old one stops working once the
new one has passed the check.

The check happens in your browser. It joins the relay under a made-up ID and waits for the relay to ask
OR3 about it, which proves the name, certificate, relay, secret and the way back in one go.

Your OR3 site's web server decides what its pages may connect to. The managed public setup (the Caddy
file) lets OR3 name the relay itself. With your own web server, add
`https://relay.example.com wss://relay.example.com` to `connect-src` in your content policy if you have
one. The check shows the exact text when it is needed.

### With settings instead

Environment values win over the admin page, which then only shows them.

1. In `relay.toml`, change `hostname` and `contact`.
2. Copy `.env.example` to `.env` and fill it in.
3. On the OR3 server, set `NUXT_AGENT_RELAY_TOKEN` to the same secret (at least 32 characters) and
   `NUXT_PUBLIC_AGENT_RELAY_URL=https://relay.example.com/`.
4. Run `docker compose up -d`.

The OR3 app for Mac gets the relay from its server. A connector without the app needs
`OR3_AGENT_RELAY_URL` set to the same address.

### Behind a web server you already have

For a family or a small team, the relay can share one machine with OR3. Your web server then holds the
certificate. With Caddy in Docker:

1. Prepare the folder from the admin page, and add `WEB_NETWORK=` to `.env` with the name of the Docker
   network Caddy is on.
2. Start it with `docker compose -f compose.yaml -f compose.behind-proxy.yaml up -d`. Those two extra files
   (`compose.behind-proxy.yaml` and `relay.behind-proxy.toml`) are in this folder in the OR3 source.
3. Give Caddy the name:

   ```
   relay.example.com {
       reverse_proxy agent-relay:8082
   }
   ```

The limits per address hold there too, as long as your web server sets `X-Forwarded-For` itself. Caddy does.
Large files sent to agents then share that machine with OR3. `or3.chat` keeps its relay on a server of its own.

### After that

- Problems are logged without addresses. To delete logs after 7 days, create
  `/etc/systemd/journald.conf.d/or3-relay.conf` on the relay's server, then run
  `sudo systemctl restart systemd-journald`. It applies to the whole server.

  ```ini
  [Journal]
  MaxRetentionSec=6day
  MaxFileSec=1day
  ```

  Don't run the relay with `RELAY_LOG=debug`: that log level writes the shared secret down.
- Point an uptime monitor with an alert at `https://relay.example.com/healthz`. When the relay is down,
  linked devices say they can't reach the computer. The computer itself keeps working.
- Moving the relay to another name keeps every link. Set up the new one with **Change**.

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| Speed of one connection | 4 MiB a second, 8 MiB burst | `relay.toml` |
| Connections from one address | 32 | `gate.conf.template` |
| Logs | 7 days, once you set it | journald |

People behind one shared address, such as an office, share the 32.

## Who may use it

The relay asks the OR3 server about every new connection. Only iroh IDs that a signed-in person
registered get in. This stops strangers using your bandwidth. It is not what protects anyone's chats:
the computer running the agents checks every device itself.

A signed-in app registers an ID with `POST /api/agents/relay/ids`, body `{"id": "<64 hex characters>",
"kind": "host" | "device"}`, with the header `x-or3-agents-intent: link`.

- A computer (`host`) stays registered for 30 days. Its linked devices renew it each time they
  register it before connecting, so the computer needs no signed-in session.
- A device (`device`) stays registered for a day.
- One account can have 4 computers and 32 devices. Past that, its oldest is dropped.

## What this does not do

- A computer nobody has visited for 30 days is refused until one of its devices opens Agents again.
- If the OR3 server is off, only IDs the gate has already let in (in the last 7 days, since the gate
  last started) can reconnect. A device that uses a new ID every time cannot.
- Turning Agents off on the OR3 server refuses new connections within about a minute. It does not cut
  connections that are already open; the computer does that.
- An ID that lapsed can still get in while OR3 is unreachable, if the gate remembers it.
- Anyone with an account on your OR3 site can register IDs. Only offer accounts to people you would
  let use your relay.

## Try it on your own computer

This uses plain HTTP and needs no name or certificate. With an OR3 server on port 3000:

```sh
OR3_URL=http://host.docker.internal:3000 \
OR3_AGENT_RELAY_TOKEN=local-test-secret-local-test-secret \
RELAY_CONFIG=./relay.local.toml RELAY_LOG_DRIVER=json-file \
RELAY_HTTP_BIND=127.0.0.1:23340 RELAY_HTTPS_BIND=127.0.0.1:23343 \
docker compose up -d
```

The relay is then at `http://127.0.0.1:23340`. Stop it with `docker compose down -v`.

## Mac workspace preview

Private workspaces reuse this authenticated relay. A workspace endpoint needs
a current hosted admission and a separate encrypted handshake. The Mac checks
a single-use account grant before proceeding with device approval or unlock.
The transport uses the existing iroh ALPN. Workspace keys and the handshake
purpose are separate from agent links.

Shared guests never receive an iroh admission. In staging they use paired
WebSockets on a single hosted Node process. See the
[hosted configuration](../../packages/hosted-billing/README.md#mac-remote-access-staging)
and [Mac build settings](../../desktop/README.md#run-a-server-on-this-mac).
Keep the gateway disabled until the actual edge, reconnects, revocations and
resource limits have been tested together.
