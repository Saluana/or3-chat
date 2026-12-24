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
and 443 open.

1. In `relay.toml`, change `hostname` and `contact`.
2. Copy `.env.example` to `.env` and fill it in.
3. On the OR3 server, set:
   - `NUXT_AGENT_RELAY_TOKEN` to the same secret (at least 32 characters).
   - `OR3_AGENT_RELAY_ORIGINS="https://relay.example.com wss://relay.example.com"`, so the web app is
     allowed to reach the relay. This applies to the managed public setup (the Caddy file). Write the
     name without a dot at the end.
   - `NUXT_PUBLIC_AGENT_RELAY_URL=https://relay.example.com/`, so the web app uses this relay.
   Start the computer's connector with `OR3_AGENT_RELAY_URL` set to the same address.
4. Keep logs for 7 days at most. On the relay server, create
   `/etc/systemd/journald.conf.d/or3-relay.conf`, then run `sudo systemctl restart systemd-journald`:

   ```ini
   [Journal]
   MaxRetentionSec=6day
   MaxFileSec=1day
   ```

   This applies to the whole server's journal, so give the relay its own server. Don't run the relay
   with `RELAY_LOG=debug`: that log level writes the shared secret down.
5. Run `docker compose up -d`.
6. Check `https://relay.example.com/healthz`, and point an uptime monitor with an alert at it. When the
   relay is down, linked devices say they can't reach the computer. The computer itself keeps working.

## Limits

| Limit | Value | Where |
| --- | --- | --- |
| Speed of one connection | 4 MiB a second, 8 MiB burst | `relay.toml` |
| Connections from one address | 32 | `gate.conf.template` |
| Logs | 7 days | journald, step 4 |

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
