import { config } from "./config.js";

const googleAdsApiBase = "https://googleads.googleapis.com/v24";

async function readGoogleAdsJson(response, fallbackMessage) {
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    const snippet = text.slice(0, 180).replace(/\s+/g, " ").trim();
    throw new Error(`${fallbackMessage}: HTTP ${response.status}. Non-JSON response: ${snippet}`);
  }

  if (!response.ok) {
    const detail = payload.error?.details?.[0]?.errors?.[0];
    const code =
      detail?.errorCode &&
      Object.entries(detail.errorCode)
        .map(([key, value]) => `${key}.${value}`)
        .join(", ");
    const message = payload.error?.message || payload.error_description || payload.error || fallbackMessage;
    throw new Error(code ? `${message} (${code})` : message);
  }
  return payload;
}

function buildGoogleAdsHeaders(accessToken, { json = false, loginCustomerId = null } = {}) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "developer-token": config.google.developerToken
  };
  if (json) headers["content-type"] = "application/json";
  if (loginCustomerId) headers["login-customer-id"] = loginCustomerId;
  return headers;
}

export function moneyFromMicros(micros, currencyCode = "USD") {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currencyCode,
    maximumFractionDigits: 2
  }).format((micros || 0) / 1_000_000);
}

export function requireLiveAdsConfig() {
  if (config.google.mode !== "live") return;
  const missing = [];
  if (!config.google.developerToken) missing.push("GOOGLE_ADS_DEVELOPER_TOKEN");
  if (!config.google.clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!config.google.clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (missing.length) {
    throw new Error(`Missing live Google Ads config: ${missing.join(", ")}`);
  }
}

export async function searchGoogleAds({ accessToken, customerId, query, loginCustomerId = null }) {
  requireLiveAdsConfig();

  const response = await fetch(`${googleAdsApiBase}/customers/${customerId}/googleAds:search`, {
    method: "POST",
    headers: buildGoogleAdsHeaders(accessToken, { json: true, loginCustomerId }),
    body: JSON.stringify({ query })
  });

  const payload = await readGoogleAdsJson(response, "Google Ads search failed");
  return payload.results || [];
}

export async function listAccessibleCustomers(accessToken) {
  requireLiveAdsConfig();
  const response = await fetch(`${googleAdsApiBase}/customers:listAccessibleCustomers`, {
    headers: buildGoogleAdsHeaders(accessToken)
  });

  const payload = await readGoogleAdsJson(response, "List accessible customers failed");
  return payload.resourceNames || [];
}

export async function mutateCampaignStatus({ accessToken, customerId, campaignId, status, loginCustomerId = null }) {
  requireLiveAdsConfig();

  const response = await fetch(`${googleAdsApiBase}/customers/${customerId}/campaigns:mutate`, {
    method: "POST",
    headers: buildGoogleAdsHeaders(accessToken, { json: true, loginCustomerId }),
    body: JSON.stringify({
      operations: [
        {
          updateMask: "status",
          update: {
            resourceName: `customers/${customerId}/campaigns/${campaignId}`,
            status
          }
        }
      ]
    })
  });

  const payload = await readGoogleAdsJson(response, "Campaign status mutate failed");
  return payload;
}

export async function mutateBudgetAmount({
  accessToken,
  customerId,
  budgetResourceName,
  amountMicros,
  loginCustomerId = null
}) {
  requireLiveAdsConfig();

  const response = await fetch(
    `${googleAdsApiBase}/customers/${customerId}/campaignBudgets:mutate`,
    {
      method: "POST",
      headers: buildGoogleAdsHeaders(accessToken, { json: true, loginCustomerId }),
      body: JSON.stringify({
        operations: [
          {
            updateMask: "amount_micros",
            update: {
              resourceName: budgetResourceName,
              amountMicros: String(amountMicros)
            }
          }
        ]
      })
    }
  );

  const payload = await readGoogleAdsJson(response, "Budget mutate failed");
  return payload;
}
