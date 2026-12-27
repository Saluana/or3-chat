import { Or3RunsBridge, createOr3RunsHttpHandler } from "./src/bridge.js";
import { createOr3ChannelPlugin } from "./src/channel-plugin.js";
import { MAX_MEDIA_BYTES } from "./src/media.js";
import { resolveApprovalOverGateway } from "openclaw/plugin-sdk/approval-gateway-runtime";
import * as gatewayRuntime from "openclaw/plugin-sdk/gateway-runtime";

const { callGatewayFromCli, GatewayClient } = gatewayRuntime;

function connection(client) {
  client.start();
  return {
    request: (method, params) => client.request(method, params),
    stop: () => client.stopAndWait().catch(() => client.stop()),
  };
}

export default {
  id: "or3-runs",
  name: "OR3",
  description: "Two-way OR3 Chat channel for OpenClaw",
  register(api) {
    const agentId =
      typeof api.pluginConfig?.agentId === "string" &&
      api.pluginConfig.agentId.trim()
        ? api.pluginConfig.agentId.trim()
        : "main";
    const pluginToken =
      typeof api.pluginConfig?.token === "string"
        ? api.pluginConfig.token.trim()
        : "";
    const configuredGatewayToken =
      typeof api.pluginConfig?.gatewayToken === "string"
        ? api.pluginConfig.gatewayToken.trim()
        : "";
    const pluginOrigins = Array.isArray(api.pluginConfig?.allowedOrigins)
      ? api.pluginConfig.allowedOrigins.filter(
          (value) => typeof value === "string" && value.trim(),
        )
      : [];
    const resolveAccess = () => {
      const config = api.runtime.config.current();
      const gatewayToken = config.gateway?.auth?.token;
      return {
        token:
          pluginToken ||
          (typeof gatewayToken === "string" ? gatewayToken.trim() : "") ||
          process.env.OPENCLAW_GATEWAY_TOKEN?.trim() ||
          "",
        gatewayToken:
          configuredGatewayToken ||
          (typeof gatewayToken === "string" ? gatewayToken.trim() : "") ||
          process.env.OPENCLAW_GATEWAY_TOKEN?.trim() ||
          "",
        allowedOrigins:
          pluginOrigins.length > 0
            ? pluginOrigins
            : (config.gateway?.controlUi?.allowedOrigins ?? []),
      };
    };
    const gatewayRequest = (method, params, scopes, options = {}) =>
      callGatewayFromCli(
        method,
        { token: resolveAccess().gatewayToken, expectFinal: false, ...options },
        params,
        { expectFinal: false, scopes },
      );
    const gatewayAddress = () => {
      const { tls, port } = api.runtime.config.current().gateway ?? {};
      return { secure: tls?.enabled === true, port: Number(process.env.OPENCLAW_GATEWAY_PORT ?? port ?? 18789) };
    };
    const { registerAgentEventSubscription } = api.agent?.events ?? {};
    api.registerChannel({
      plugin: createOr3ChannelPlugin({
        agentId,
        pluginId: "or3-runs",
        request: gatewayRequest,
        resolveIdentity: (agentId) => gatewayRequest("agent.identity.get", { agentId }, ["operator.read"]),
        resizeAvatar: async (buffer) => {
          const sdk = await import("openclaw/plugin-sdk/media-runtime").catch(() => undefined);
          if (!sdk?.resizeToJpeg) return buffer;
          return sdk.resizeToJpeg({ buffer, maxSide: 96, quality: 82, withoutEnlargement: true, maxInputPixels: 16_000_000 });
        },
        // Absent from older gateways, which then keep refusing such actions.
        connectApprovals: gatewayRuntime.createOperatorApprovalsGatewayClient && (async ({ onReady, onEvent }) => {
          const client = await gatewayRuntime.createOperatorApprovalsGatewayClient({
            config: api.runtime.config.current(),
            clientDisplayName: "OR3 Chat",
            onHelloOk: onReady,
            onEvent,
          });
          return connection(client);
        }),
        // Its own connection, so that answering a question never comes with the right to approve.
        connectQuestions: async ({ onReady, onEvent }) => {
          const { secure, port } = gatewayAddress();
          return connection(new GatewayClient({
            url: `${secure ? "wss" : "ws"}://127.0.0.1:${port}`,
            token: resolveAccess().gatewayToken,
            deviceIdentity: null,
            clientName: "gateway-client",
            clientDisplayName: "OR3 Chat",
            mode: "backend",
            role: "operator",
            scopes: ["operator.questions"],
            onHelloOk: onReady,
            onEvent,
          }));
        },
        subscribe: registerAgentEventSubscription && ((handle) =>
          registerAgentEventSubscription({
            id: "or3-channel-live",
            streams: ["assistant", "thinking", "item"],
            handle,
          })),
        gatewayOrigin: () => {
          const { secure, port } = gatewayAddress();
          return `${secure ? "https" : "http"}://127.0.0.1:${port}`;
        },
        loadFile: async (mediaUrl, { mediaAccess, mediaLocalRoots, mediaReadFile }) => {
          const { loadOutboundMediaFromUrl } = await import("openclaw/plugin-sdk/outbound-media");
          return loadOutboundMediaFromUrl(mediaUrl, { maxBytes: MAX_MEDIA_BYTES, mediaAccess, mediaLocalRoots, mediaReadFile });
        },
        resolveStateDir: () => api.runtime.state.resolveStateDir(process.env),
        log: api.logger,
      }),
    });
    // The older Sessions/Runs API holds operator.admin and accepts commands, so
    // it exists only when the owner asks for it.
    if (api.pluginConfig?.enableLegacyRunsApi !== true) return;

    let bridge;
    let eventClient;
    let eventReady;
    let eventReadyResolve;
    let eventReadyReject;
    let eventConnected = false;
    let eventStopping = false;
    const ensureEventStream = () => {
      if (eventClient && eventConnected) return Promise.resolve(eventClient);
      if (eventReady) return eventReady;
      if (eventStopping)
        return Promise.reject(new Error("OR3 event stream is stopping"));
      if (eventClient && !eventConnected) {
        // A previously connected client can have lost its socket while a new
        // request is waiting. Stop it before replacing it so reconnect timers
        // and listeners do not accumulate across failed cycles.
        const previous = eventClient;
        eventClient = undefined;
        try {
          const stopped = previous.stopAndWait?.() ?? previous.stop?.();
          if (stopped && typeof stopped.then === "function")
            stopped.catch(() => undefined);
        } catch {
          // The replacement connection is still safe to attempt.
        }
      }
      const gatewayConfig = api.runtime.config.current().gateway ?? {};
      const gatewayPort = Number(
        process.env.OPENCLAW_GATEWAY_PORT ?? gatewayConfig.port ?? 18789,
      );
      eventReady = new Promise((resolve, reject) => {
        eventReadyResolve = resolve;
        eventReadyReject = reject;
      });
      let client;
      let clientEverConnected = false;
      const rejectConnection = (error) => {
        if (eventClient !== client) return;
        eventConnected = false;
        const reject = eventReadyReject;
        eventReady = undefined;
        eventReadyResolve = undefined;
        eventReadyReject = undefined;
        reject?.(error);
        // A client that has never completed a handshake may be permanently
        // failed. Drop it so the next request starts a clean connection.
        // Once connected, GatewayClient owns reconnect/backoff; retaining the
        // instance lets active runs resume without another API request.
        if (!clientEverConnected) eventClient = undefined;
      };
      client = new GatewayClient({
        url: `${gatewayConfig.tls?.enabled === true ? "wss" : "ws"}://127.0.0.1:${gatewayPort}`,
        token: resolveAccess().gatewayToken,
        deviceIdentity: null,
        clientName: "gateway-client",
        clientDisplayName: "OR3 Runs",
        mode: "backend",
        role: "operator",
        scopes: ["operator.admin"],
        onEvent: (event) => {
          if (eventClient === client && event.event === "chat") {
            bridge.handleChatEvent(event.payload);
          }
        },
        onHelloOk: () => {
          if (eventClient !== client) return;
          eventConnected = true;
          clientEverConnected = true;
          const resolve = eventReadyResolve;
          eventReady = undefined;
          eventReadyResolve = undefined;
          eventReadyReject = undefined;
          resolve?.(client);
        },
        onConnectError: (error) => {
          api.logger.warn(
            `OR3 event stream connection failed: ${error.message}`,
          );
          rejectConnection(error);
        },
        onClose: (code, reason) => {
          rejectConnection(
            new Error(`OR3 event stream closed (${code}): ${reason}`),
          );
        },
      });
      eventClient = client;
      const ready = eventReady;
      eventClient.start();
      return ready;
    };
    bridge = new Or3RunsBridge({
      agentId,
      control: {
        start: async (params) => {
          const client = await ensureEventStream();
          return client.request("chat.send", params, {
            expectFinal: false,
          });
        },
        wait: (params) =>
          gatewayRequest(
            "agent.wait",
            { ...params, timeoutMs: 60_000 },
            ["operator.write"],
            { timeout: "70000" },
          ),
        messages: (params) =>
          gatewayRequest("chat.history", params, ["operator.read"]),
        sessions: (params) =>
          gatewayRequest("sessions.list", params, ["operator.read"]),
        models: () =>
          gatewayRequest("models.list", { view: "configured" }, [
            "operator.read",
          ]),
        commands: (params) =>
          gatewayRequest(
            "commands.list",
            { ...params, includeArgs: true, scope: "text" },
            ["operator.read"],
          ),
        agents: () => gatewayRequest("agents.list", {}, ["operator.read"]),
        configure: ({ key, ...patch }) =>
          gatewayRequest("sessions.patch", { key, ...patch }, [
            "operator.admin",
            "operator.write",
          ]),
        createSession: (params) =>
          gatewayRequest("sessions.create", params, [
            "operator.admin",
            "operator.write",
          ]),
        stop: async (params) => {
          const client = await ensureEventStream();
          return client.request("chat.abort", params, {
            expectFinal: false,
          });
        },
        decide: ({ method, id, decision }) =>
          resolveApprovalOverGateway({
            cfg: api.runtime.config.current(),
            approvalId: id,
            decision,
            resolveMethod:
              method === "plugin.approval.resolve" ? "plugin" : undefined,
            allowPluginFallback: true,
            clientDisplayName: "OR3 Chat",
          }),
      },
    });

    api.lifecycle.registerRuntimeLifecycle({
      id: "or3-runs-chat-events",
      cleanup: async () => {
        const client = eventClient;
        eventStopping = true;
        eventConnected = false;
        const reject = eventReadyReject;
        eventReady = undefined;
        eventReadyResolve = undefined;
        eventReadyReject = undefined;
        reject?.(new Error("OR3 event stream stopped"));
        eventClient = undefined;
        if (!client) return;
        await client.stopAndWait().catch(() => client.stop());
      },
    });

    api.agent.events.registerAgentEventSubscription({
      id: "or3-runs-events",
      streams: ["tool", "approval"],
      handle: (event) => bridge.handleAgentEvent(event),
    });
    api.registerHttpRoute({
      path: "/or3",
      auth: "plugin",
      match: "prefix",
      handler: createOr3RunsHttpHandler(bridge, resolveAccess),
    });
  },
};

export { Or3RunsBridge, createOr3RunsHttpHandler };
