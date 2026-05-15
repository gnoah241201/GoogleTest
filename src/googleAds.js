import { config } from "./config.js";

const googleAdsApiBase = "https://googleads.googleapis.com/v18";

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

export async function searchGoogleAds({ accessToken, customerId, query }) {
  requireLiveAdsConfig();
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "developer-token": config.google.developerToken,
    "content-type": "application/json"
  };
  if (config.google.loginCustomerId) {
    headers["login-customer-id"] = config.google.loginCustomerId;
  }

  const response = await fetch(`${googleAdsApiBase}/customers/${customerId}/googleAds:search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query })
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message || "Google Ads search failed");
  }
  return payload.results || [];
}

export async function listAccessibleCustomers(accessToken) {
  requireLiveAdsConfig();
  const response = await fetch(`${googleAdsApiBase}/customers:listAccessibleCustomers`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      "developer-token": config.google.developerToken
    }
  });

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message || "List accessible customers failed");
  }
  return payload.resourceNames || [];
}

export async function mutateCampaignStatus({ accessToken, customerId, campaignId, status }) {
  requireLiveAdsConfig();
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "developer-token": config.google.developerToken,
    "content-type": "application/json"
  };
  if (config.google.loginCustomerId) {
    headers["login-customer-id"] = config.google.loginCustomerId;
  }

  const response = await fetch(`${googleAdsApiBase}/customers/${customerId}/campaigns:mutate`, {
    method: "POST",
    headers,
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

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message || "Campaign status mutate failed");
  }
  return payload;
}

export async function mutateBudgetAmount({ accessToken, customerId, budgetResourceName, amountMicros }) {
  requireLiveAdsConfig();
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "developer-token": config.google.developerToken,
    "content-type": "application/json"
  };
  if (config.google.loginCustomerId) {
    headers["login-customer-id"] = config.google.loginCustomerId;
  }

  const response = await fetch(
    `${googleAdsApiBase}/customers/${customerId}/campaignBudgets:mutate`,
    {
      method: "POST",
      headers,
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

  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error?.message || "Budget mutate failed");
  }
  return payload;
}
