import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.js";
import { buildAuthUrl, exchangeCodeForTokens, isLiveOAuthConfigured, refreshAccessToken } from "./googleOAuth.js";
import {
  listAccessibleCustomers,
  mutateBudgetAmount,
  mutateCampaignStatus,
  searchGoogleAds
} from "./googleAds.js";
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
  const connections = state.connections.filter((connection) => connection.userId === userId);
  return connections.find((connection) => connection.mode === config.google.mode) || connections[0];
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

function customerIdFromResourceName(resourceName) {
  return String(resourceName || "").replace("customers/", "");
}

function mapGoogleAdsCampaign(row, customerId, loginCustomerId = null) {
  const campaign = row.campaign || {};
  const campaignBudget = row.campaignBudget || {};
  const metrics = row.metrics || {};
  const costMicros = Number(metrics.costMicros || 0);

  return {
    id: String(campaign.id || customerIdFromResourceName(campaign.resourceName)),
    customerId,
    resourceName: campaign.resourceName,
    name: campaign.name || `Campaign ${campaign.id}`,
    status: campaign.status || "UNKNOWN",
    channelType: campaign.advertisingChannelType || "UNKNOWN",
    budgetResourceName: campaignBudget.resourceName || campaign.campaignBudget || null,
    loginCustomerId,
    budgetMicros: Number(campaignBudget.amountMicros || 0),
    metrics: {
      impressions: Number(metrics.impressions || 0),
      clicks: Number(metrics.clicks || 0),
      costMicros,
      conversions: Number(metrics.conversions || 0),
      conversionValue: Number(metrics.conversionsValue || 0)
    }
  };
}

async function getLiveAccessToken(connection) {
  if (!connection.accessToken) {
    throw new Error("Missing Google Ads access token. Reconnect Google Ads.");
  }
  if (!connection.expiresAt || Date.now() < Number(connection.expiresAt) - 60_000) {
    return connection.accessToken;
  }
  if (!connection.refreshToken) {
    throw new Error("Missing Google Ads refresh token. Reconnect Google Ads.");
  }

  const accessToken = await refreshAccessToken(connection.refreshToken);
  updateStore((draft) => {
    const item = draft.connections.find((entry) => entry.id === connection.id);
    if (!item) return;
    item.accessToken = accessToken;
    item.expiresAt = Date.now() + 3600 * 1000;
  });
  return accessToken;
}

async function fetchLiveAccount(accessToken, connection, customerId) {
  try {
    const rows = await searchGoogleAds({
      accessToken,
      customerId,
      query: `
        SELECT
          customer.id,
          customer.descriptive_name,
          customer.currency_code,
          customer.time_zone,
          customer.manager
        FROM customer
        LIMIT 1
      `
    });
    const customer = rows[0]?.customer || {};
    return {
      id: String(customer.id || customerId),
      connectionId: connection.id,
      name: customer.descriptiveName || `Google Ads Customer ${customerId}`,
      currencyCode: customer.currencyCode || "USD",
      timeZone: customer.timeZone || "UTC",
      manager: Boolean(customer.manager)
    };
  } catch (error) {
    return {
      id: customerId,
      connectionId: connection.id,
      name: `Google Ads Customer ${customerId}`,
      currencyCode: "USD",
      timeZone: "UTC",
      manager: false,
      warning: error.message
    };
  }
}

async function fetchManagedAccounts(accessToken, connection, managerCustomerId) {
  try {
    const rows = await searchGoogleAds({
      accessToken,
      customerId: managerCustomerId,
      query: `
        SELECT
          customer_client.id,
          customer_client.client_customer,
          customer_client.descriptive_name,
          customer_client.currency_code,
          customer_client.time_zone,
          customer_client.manager,
          customer_client.status,
          customer_client.level
        FROM customer_client
        WHERE customer_client.status = 'ENABLED'
      `
    });

    return rows
      .map((row) => row.customerClient)
      .filter((client) => client?.id)
      .map((client) => ({
        id: String(client.id),
        connectionId: connection.id,
        name: client.descriptiveName || `Google Ads Customer ${client.id}`,
        currencyCode: client.currencyCode || "USD",
        timeZone: client.timeZone || "UTC",
        manager: Boolean(client.manager),
        parentCustomerId: managerCustomerId,
        resourceName: client.clientCustomer,
        level: Number(client.level || 0)
      }));
  } catch {
    return [];
  }
}

async function fetchLiveAccounts(connection) {
  const accessToken = await getLiveAccessToken(connection);
  const resourceNames = await listAccessibleCustomers(accessToken);
  const customerIds = resourceNames.map(customerIdFromResourceName).filter(Boolean);
  const accountMap = new Map();

  for (const customerId of customerIds) {
    const account = await fetchLiveAccount(accessToken, connection, customerId);
    accountMap.set(account.id, account);
    const managedAccounts = await fetchManagedAccounts(accessToken, connection, customerId);
    for (const managedAccount of managedAccounts) {
      accountMap.set(managedAccount.id, managedAccount);
    }
  }
  const accounts = [...accountMap.values()].sort((a, b) => {
    if (a.manager !== b.manager) return Number(a.manager) - Number(b.manager);
    return a.name.localeCompare(b.name);
  });

  updateStore((draft) => {
    draft.accounts = draft.accounts.filter((account) => account.connectionId !== connection.id);
    draft.accounts.push(...accounts);
  });

  return accounts;
}

async function fetchLiveCampaigns(connection, customerId) {
  if (!customerId) return [];
  const accessToken = await getLiveAccessToken(connection);
  const state = readStore();
  const account = state.accounts.find((item) => item.connectionId === connection.id && item.id === customerId);
  const loginCustomerId = account?.parentCustomerId || null;
  const rows = await searchGoogleAds({
    accessToken,
    customerId,
    loginCustomerId,
    query: `
      SELECT
        campaign.id,
        campaign.resource_name,
        campaign.name,
        campaign.status,
        campaign.advertising_channel_type,
        campaign_budget.resource_name,
        campaign_budget.amount_micros,
        metrics.impressions,
        metrics.clicks,
        metrics.cost_micros,
        metrics.conversions,
        metrics.conversions_value
      FROM campaign
      WHERE segments.date DURING LAST_30_DAYS
        AND campaign.status IN ('ENABLED', 'PAUSED')
      ORDER BY metrics.cost_micros DESC
      LIMIT 50
    `
  });
  const campaigns = rows.map((row) => mapGoogleAdsCampaign(row, customerId, loginCustomerId));

  updateStore((draft) => {
    draft.campaigns = draft.campaigns.filter((campaign) => campaign.customerId !== customerId);
    draft.campaigns.push(...campaigns);
  });

  return campaigns;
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
      const accountIds = draft.accounts
        .filter((account) => connectionIds.includes(account.connectionId))
        .map((account) => account.id);
      draft.connections = draft.connections.filter((connection) => connection.userId !== session.userId);
      draft.accounts = draft.accounts.filter((account) => !connectionIds.includes(account.connectionId));
      draft.campaigns = draft.campaigns.filter((campaign) => !accountIds.includes(campaign.customerId));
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
    if (connection.mode === "live") {
      const accounts = await fetchLiveAccounts(connection);
      return sendJson(res, 200, { accounts });
    }
    return sendJson(res, 200, {
      accounts: state.accounts.filter((account) => account.connectionId === connection.id)
    });
  }

  if (req.method === "GET" && url.pathname === "/api/campaigns") {
    const customerId = url.searchParams.get("customerId");
    const connection = getCurrentConnection(state, session.userId);
    if (!connection) return sendJson(res, 200, { campaigns: [] });
    if (connection.mode === "live") {
      const campaigns = await fetchLiveCampaigns(connection, customerId);
      return sendJson(res, 200, { campaigns: campaigns.map((campaign) => ({ ...campaign, kpis: calculateKpis(campaign) })) });
    }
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
        resourceNames: {
          campaign: campaign.resourceName || `customers/${campaign.customerId}/campaigns/${campaign.id}`,
          budget: campaign.budgetResourceName || null
        },
        loginCustomerId: campaign.loginCustomerId || null,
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
    const connection = getCurrentConnection(state, session.userId);
    if (!connection) return sendJson(res, 401, { error: "Google Ads is not connected" });
    const existingChange = state.pendingChanges.find((entry) => entry.id === applyMatch[1]);
    if (!existingChange) return sendJson(res, 404, { error: "Change not found" });
    if (existingChange.status !== "approved") return sendJson(res, 200, { change: existingChange });

    if (connection.mode === "live") {
      try {
        const accessToken = await getLiveAccessToken(connection);
        if (existingChange.afterState.status) {
          await mutateCampaignStatus({
            accessToken,
            customerId: existingChange.customerId,
            campaignId: existingChange.entityId,
            status: existingChange.afterState.status,
            loginCustomerId: existingChange.loginCustomerId || null
          });
        }
        if (existingChange.afterState.budgetMicros) {
          const budgetResourceName = existingChange.resourceNames?.budget;
          if (!budgetResourceName) {
            throw new Error("Missing campaign budget resource name. Reload campaigns and create a new proposal.");
          }
          await mutateBudgetAmount({
            accessToken,
            customerId: existingChange.customerId,
            budgetResourceName,
            amountMicros: existingChange.afterState.budgetMicros,
            loginCustomerId: existingChange.loginCustomerId || null
          });
        }

        const change = updateStore((draft) => {
          const item = draft.pendingChanges.find((entry) => entry.id === applyMatch[1]);
          if (!item) return null;
          item.status = "applied";
          item.appliedAt = new Date().toISOString();
          item.error = null;
          const campaign = draft.campaigns.find(
            (entry) => entry.customerId === item.customerId && entry.id === item.entityId
          );
          if (campaign) {
            if (item.afterState.status) campaign.status = item.afterState.status;
            if (item.afterState.budgetMicros) campaign.budgetMicros = item.afterState.budgetMicros;
          }
          draft.auditLogs.push({
            id: createId("log"),
            userId: session.userId,
            action: "apply_change_live",
            changeId: item.id,
            createdAt: new Date().toISOString()
          });
          return item;
        });
        return sendJson(res, 200, { change });
      } catch (error) {
        const change = updateStore((draft) => {
          const item = draft.pendingChanges.find((entry) => entry.id === applyMatch[1]);
          if (!item) return null;
          item.status = "failed";
          item.error = error.message;
          draft.auditLogs.push({
            id: createId("log"),
            userId: session.userId,
            action: "apply_change_failed",
            changeId: item.id,
            createdAt: new Date().toISOString()
          });
          return item;
        });
        if (!change) return sendJson(res, 404, { error: "Change not found" });
        return sendJson(res, 500, { error: error.message, change });
      }
    }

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
        const oldConnectionIds = draft.connections
          .filter((item) => item.userId === session.userId)
          .map((item) => item.id);
        const oldAccountIds = draft.accounts
          .filter((account) => oldConnectionIds.includes(account.connectionId))
          .map((account) => account.id);
        draft.connections = draft.connections.filter((item) => item.userId !== session.userId);
        draft.accounts = draft.accounts.filter((account) => !oldConnectionIds.includes(account.connectionId));
        draft.campaigns = draft.campaigns.filter((campaign) => !oldAccountIds.includes(campaign.customerId));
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
