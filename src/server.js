import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.js";
import { buildAuthUrl, exchangeCodeForTokens, isLiveOAuthConfigured } from "./googleOAuth.js";
import { createId, readStore, seedMockData, updateStore } from "./storage.js";

const sessions = new Map();

function parseCookies(header = "") {
  return Object.fromEntries(
    header
      .split(";")
      .map((cookie) => cookie.trim())
      .filter(Boolean)
      .map((cookie) => {
        const [name, ...valueParts] = cookie.split("=");
        return [name, decodeURIComponent(valueParts.join("="))];
      })
  );
}

function getSession(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let sessionId = cookies.sid;
  if (!sessionId || !sessions.has(sessionId)) {
    sessionId = crypto.randomBytes(16).toString("hex");
    sessions.set(sessionId, { userId: "local-user" });
    res.setHeader("set-cookie", `sid=${sessionId}; Path=/; HttpOnly; SameSite=Lax`);
  }
  return sessions.get(sessionId);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { location });
  res.end();
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function serveStatic(req, res) {
  const url = new URL(req.url, config.appBaseUrl);
  const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
  const normalized = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(paths.publicDir, normalized);

  if (!filePath.startsWith(paths.publicDir) || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath);
  const type =
    ext === ".html"
      ? "text/html; charset=utf-8"
      : ext === ".css"
        ? "text/css; charset=utf-8"
        : ext === ".js"
          ? "application/javascript; charset=utf-8"
          : "application/octet-stream";
  res.writeHead(200, { "content-type": type });
  fs.createReadStream(filePath).pipe(res);
}

function ensureMockConnection(userId) {
  return updateStore((state) => {
    let connection = state.connections.find((item) => item.userId === userId);
    if (!connection) {
      connection = {
        id: "mock-connection",
        userId,
        provider: "google_ads",
        mode: "mock",
        email: "demo-user@example.com",
        connectedAt: new Date().toISOString()
      };
      state.connections.push(connection);
    }
    return connection;
  });
}

function getCurrentConnection(state, userId) {
  return state.connections.find((connection) => connection.userId === userId);
}

function calculateKpis(campaign) {
  const metrics = campaign.metrics || {};
  const cost = (metrics.costMicros || 0) / 1_000_000;
  return {
    ctr: metrics.impressions ? metrics.clicks / metrics.impressions : 0,
    cpc: metrics.clicks ? cost / metrics.clicks : 0,
    cpa: metrics.conversions ? cost / metrics.conversions : 0,
    roas: cost ? (metrics.conversionValue || 0) / cost : 0
  };
}

async function handleApi(req, res, session) {
  const url = new URL(req.url, config.appBaseUrl);
  const state = readStore();

  if (req.method === "GET" && url.pathname === "/api/me") {
    const connection = getCurrentConnection(state, session.userId);
    return sendJson(res, 200, {
      user: state.users.find((user) => user.id === session.userId),
      connection: connection || null,
      mode: config.google.mode,
      liveConfigured: isLiveOAuthConfigured()
    });
  }

  if (req.method === "POST" && url.pathname === "/api/mock/connect") {
    const connection = ensureMockConnection(session.userId);
    seedMockData(connection.id);
    return sendJson(res, 200, { connection });
  }

  if (req.method === "POST" && url.pathname === "/api/disconnect") {
    updateStore((draft) => {
      const connectionIds = draft.connections
        .filter((connection) => connection.userId === session.userId)
        .map((connection) => connection.id);
      draft.connections = draft.connections.filter((connection) => connection.userId !== session.userId);
      draft.accounts = draft.accounts.filter((account) => !connectionIds.includes(account.connectionId));
      draft.auditLogs.push({
        id: createId("log"),
        userId: session.userId,
        action: "disconnect",
        createdAt: new Date().toISOString()
      });
    });
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/api/accounts") {
    const connection = getCurrentConnection(state, session.userId);
    if (!connection) return sendJson(res, 200, { accounts: [] });
    return sendJson(res, 200, {
      accounts: state.accounts.filter((account) => account.connectionId === connection.id)
    });
  }

  if (req.method === "GET" && url.pathname === "/api/campaigns") {
    const customerId = url.searchParams.get("customerId");
    const campaigns = state.campaigns
      .filter((campaign) => !customerId || campaign.customerId === customerId)
      .map((campaign) => ({ ...campaign, kpis: calculateKpis(campaign) }));
    return sendJson(res, 200, { campaigns });
  }

  if (req.method === "GET" && url.pathname === "/api/changes") {
    return sendJson(res, 200, {
      changes: state.pendingChanges.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    });
  }

  if (req.method === "POST" && url.pathname === "/api/changes") {
    const body = await readJson(req);
    const campaign = state.campaigns.find(
      (item) => item.customerId === body.customerId && item.id === body.campaignId
    );
    if (!campaign) return sendJson(res, 404, { error: "Campaign not found" });

    const allowedActions = new Set(["pause_campaign", "enable_campaign", "update_campaign_budget"]);
    if (!allowedActions.has(body.actionType)) {
      return sendJson(res, 400, { error: "Unsupported action type" });
    }

    const afterState = {};
    if (body.actionType === "pause_campaign") afterState.status = "PAUSED";
    if (body.actionType === "enable_campaign") afterState.status = "ENABLED";
    if (body.actionType === "update_campaign_budget") {
      const amountMicros = Number(body.amountMicros);
      if (!Number.isFinite(amountMicros) || amountMicros <= 0) {
        return sendJson(res, 400, { error: "Budget must be a positive number of micros" });
      }
      if (amountMicros > campaign.budgetMicros * 1.5) {
        return sendJson(res, 400, { error: "Budget increases above 50% require a stricter approval rule" });
      }
      afterState.budgetMicros = amountMicros;
    }

    const change = updateStore((draft) => {
      const item = {
        id: createId("chg"),
        userId: session.userId,
        customerId: campaign.customerId,
        entityType: "campaign",
        entityId: campaign.id,
        entityName: campaign.name,
        actionType: body.actionType,
        beforeState: {
          status: campaign.status,
          budgetMicros: campaign.budgetMicros
        },
        afterState,
        status: "pending",
        createdBy: body.createdBy || "user",
        createdAt: new Date().toISOString(),
        approvedAt: null,
        appliedAt: null,
        error: null
      };
      draft.pendingChanges.push(item);
      draft.auditLogs.push({
        id: createId("log"),
        userId: session.userId,
        action: "create_change",
        changeId: item.id,
        createdAt: new Date().toISOString()
      });
      return item;
    });

    return sendJson(res, 201, { change });
  }

  const approveMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/approve$/);
  if (req.method === "POST" && approveMatch) {
    const change = updateStore((draft) => {
      const item = draft.pendingChanges.find((entry) => entry.id === approveMatch[1]);
      if (!item) return null;
      if (item.status !== "pending") return item;
      item.status = "approved";
      item.approvedAt = new Date().toISOString();
      draft.auditLogs.push({
        id: createId("log"),
        userId: session.userId,
        action: "approve_change",
        changeId: item.id,
        createdAt: new Date().toISOString()
      });
      return item;
    });
    if (!change) return sendJson(res, 404, { error: "Change not found" });
    return sendJson(res, 200, { change });
  }

  const rejectMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/reject$/);
  if (req.method === "POST" && rejectMatch) {
    const change = updateStore((draft) => {
      const item = draft.pendingChanges.find((entry) => entry.id === rejectMatch[1]);
      if (!item) return null;
      if (item.status !== "pending") return item;
      item.status = "rejected";
      draft.auditLogs.push({
        id: createId("log"),
        userId: session.userId,
        action: "reject_change",
        changeId: item.id,
        createdAt: new Date().toISOString()
      });
      return item;
    });
    if (!change) return sendJson(res, 404, { error: "Change not found" });
    return sendJson(res, 200, { change });
  }

  const applyMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/apply$/);
  if (req.method === "POST" && applyMatch) {
    const change = updateStore((draft) => {
      const item = draft.pendingChanges.find((entry) => entry.id === applyMatch[1]);
      if (!item) return null;
      if (item.status !== "approved") return item;
      const campaign = draft.campaigns.find(
        (entry) => entry.customerId === item.customerId && entry.id === item.entityId
      );
      if (!campaign) {
        item.status = "failed";
        item.error = "Campaign not found";
        return item;
      }

      if (item.afterState.status) campaign.status = item.afterState.status;
      if (item.afterState.budgetMicros) campaign.budgetMicros = item.afterState.budgetMicros;
      item.status = "applied";
      item.appliedAt = new Date().toISOString();
      draft.auditLogs.push({
        id: createId("log"),
        userId: session.userId,
        action: "apply_change",
        changeId: item.id,
        createdAt: new Date().toISOString()
      });
      return item;
    });
    if (!change) return sendJson(res, 404, { error: "Change not found" });
    return sendJson(res, 200, { change });
  }

  if (req.method === "GET" && url.pathname === "/api/audit-logs") {
    return sendJson(res, 200, {
      logs: state.auditLogs.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    });
  }

  return sendJson(res, 404, { error: "API route not found" });
}

async function handleAuth(req, res, session) {
  const url = new URL(req.url, config.appBaseUrl);

  if (url.pathname === "/auth/google-ads/start") {
    if (!isLiveOAuthConfigured()) {
      return redirect(res, "/?error=live_oauth_not_configured");
    }
    const { url: authUrl, state } = buildAuthUrl();
    session.oauthState = state;
    return redirect(res, authUrl);
  }

  if (url.pathname === "/auth/google-ads/callback") {
    if (url.searchParams.get("state") !== session.oauthState) {
      return redirect(res, "/?error=invalid_oauth_state");
    }
    const code = url.searchParams.get("code");
    if (!code) return redirect(res, "/?error=missing_oauth_code");

    try {
      const tokens = await exchangeCodeForTokens(code);
      updateStore((draft) => {
        draft.connections = draft.connections.filter((item) => item.userId !== session.userId);
        draft.connections.push({
          id: createId("conn"),
          userId: session.userId,
          provider: "google_ads",
          mode: "live",
          email: "google-oauth-user",
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
          connectedAt: new Date().toISOString()
        });
        draft.auditLogs.push({
          id: createId("log"),
          userId: session.userId,
          action: "connect_google_ads",
          createdAt: new Date().toISOString()
        });
      });
      return redirect(res, "/");
    } catch (error) {
      return redirect(res, `/?error=${encodeURIComponent(error.message)}`);
    }
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const session = getSession(req, res);

  try {
    if (req.url.startsWith("/auth/")) {
      const handled = await handleAuth(req, res, session);
      if (handled !== false) return;
    }
    if (req.url.startsWith("/api/")) {
      return await handleApi(req, res, session);
    }
    return serveStatic(req, res);
  } catch (error) {
    console.error(error);
    return sendJson(res, 500, { error: error.message || "Internal server error" });
  }
});

server.listen(config.port, () => {
  console.log(`Google Ads approval tool running at ${config.appBaseUrl}`);
});
