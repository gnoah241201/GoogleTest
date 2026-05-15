import crypto from "node:crypto";
import fs from "node:fs";
import { paths } from "./config.js";

const initialState = {
  users: [{ id: "local-user", name: "Local Admin" }],
  connections: [],
  accounts: [],
  campaigns: [],
  pendingChanges: [],
  auditLogs: []
};

function ensureStore() {
  if (!fs.existsSync(paths.dataFile)) {
    fs.writeFileSync(paths.dataFile, JSON.stringify(initialState, null, 2));
  }
}

export function readStore() {
  ensureStore();
  return JSON.parse(fs.readFileSync(paths.dataFile, "utf8"));
}

export function writeStore(state) {
  fs.writeFileSync(paths.dataFile, JSON.stringify(state, null, 2));
}

export function updateStore(mutator) {
  const state = readStore();
  const result = mutator(state);
  writeStore(state);
  return result;
}

export function createId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

export function seedMockData(connectionId = "mock-connection") {
  return updateStore((state) => {
    const existing = state.accounts.some((account) => account.connectionId === connectionId);
    if (existing) return;

    state.accounts.push({
      id: "1234567890",
      connectionId,
      name: "Demo Google Ads Account",
      currencyCode: "USD",
      timeZone: "Asia/Bangkok"
    });

    state.campaigns.push(
      {
        id: "111",
        customerId: "1234567890",
        name: "Search - Brand",
        status: "ENABLED",
        channelType: "SEARCH",
        budgetMicros: 150000000,
        metrics: {
          impressions: 18420,
          clicks: 1240,
          costMicros: 81200000,
          conversions: 86,
          conversionValue: 6420
        }
      },
      {
        id: "222",
        customerId: "1234567890",
        name: "Performance Max - Lead Gen",
        status: "ENABLED",
        channelType: "PERFORMANCE_MAX",
        budgetMicros: 300000000,
        metrics: {
          impressions: 96400,
          clicks: 3812,
          costMicros: 251900000,
          conversions: 132,
          conversionValue: 10880
        }
      },
      {
        id: "333",
        customerId: "1234567890",
        name: "Display - Retargeting",
        status: "PAUSED",
        channelType: "DISPLAY",
        budgetMicros: 80000000,
        metrics: {
          impressions: 50210,
          clicks: 610,
          costMicros: 31250000,
          conversions: 12,
          conversionValue: 740
        }
      }
    );
  });
}
