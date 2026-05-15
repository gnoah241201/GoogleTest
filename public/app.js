const state = {
  selectedCustomerId: null
};

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2
});

function formatMicros(micros) {
  return money.format((micros || 0) / 1_000_000);
}

function pct(value) {
  return `${(value * 100).toFixed(2)}%`;
}

function toast(message) {
  const node = document.createElement("div");
  node.className = "toast";
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 3200);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "Request failed");
  return payload;
}

function renderConnection(me) {
  const title = document.querySelector("#connectionTitle");
  const meta = document.querySelector("#connectionMeta");
  const pill = document.querySelector("#modePill");

  pill.textContent = me.mode;
  if (!me.connection) {
    title.textContent = "Not connected";
    meta.textContent = me.mode === "live" && !me.liveConfigured
      ? "Live mode selected, but OAuth env vars are missing."
      : "Connect a Google Ads account or use mock mode for local testing.";
    return;
  }

  title.textContent = me.connection.mode === "live" ? "Google Ads connected" : "Mock connection active";
  meta.textContent = `${me.connection.email || "OAuth user"} connected at ${new Date(
    me.connection.connectedAt
  ).toLocaleString()}`;
}

function renderAccounts(accounts) {
  const root = document.querySelector("#accounts");
  root.innerHTML = "";

  if (!accounts.length) {
    root.innerHTML = '<p class="muted">No accounts loaded.</p>';
    return;
  }

  if (!state.selectedCustomerId) state.selectedCustomerId = accounts[0].id;

  for (const account of accounts) {
    const node = document.createElement("button");
    node.className = "account ghost";
    node.type = "button";
    node.innerHTML = `<strong>${account.name}</strong><br><span class="muted">${account.id} · ${account.currencyCode}</span>`;
    node.addEventListener("click", async () => {
      state.selectedCustomerId = account.id;
      await refreshCampaigns();
    });
    root.append(node);
  }
}

function renderCampaigns(campaigns) {
  const root = document.querySelector("#campaigns");
  const template = document.querySelector("#campaignTemplate");
  root.innerHTML = "";

  if (!campaigns.length) {
    root.innerHTML = '<p class="muted">No campaigns loaded.</p>';
    return;
  }

  for (const campaign of campaigns) {
    const node = template.content.firstElementChild.cloneNode(true);
    node.querySelector("h3").textContent = campaign.name;
    node.querySelector(".muted").textContent = `${campaign.channelType} · ${campaign.id}`;
    const status = node.querySelector(".status");
    status.textContent = campaign.status;
    status.classList.add(campaign.status);

    node.querySelector(".metrics").innerHTML = [
      ["Budget", formatMicros(campaign.budgetMicros)],
      ["Cost", formatMicros(campaign.metrics.costMicros)],
      ["Clicks", campaign.metrics.clicks.toLocaleString()],
      ["CPA", money.format(campaign.kpis.cpa)],
      ["ROAS", campaign.kpis.roas.toFixed(2)]
    ]
      .map(([label, value]) => `<div class="metric"><span class="label">${label}</span><b>${value}</b></div>`)
      .join("");

    const budgetInput = node.querySelector("[data-budget-input]");
    budgetInput.value = Math.round(campaign.budgetMicros / 1_000_000);

    node.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", async () => {
        const actionType = button.dataset.action;
        const body = {
          customerId: campaign.customerId,
          campaignId: campaign.id,
          actionType
        };
        if (actionType === "update_campaign_budget") {
          body.amountMicros = Number(budgetInput.value) * 1_000_000;
        }
        try {
          await api("/api/changes", { method: "POST", body });
          toast("Proposal created");
          await refreshChanges();
        } catch (error) {
          toast(error.message);
        }
      });
    });

    root.append(node);
  }
}

function renderChanges(changes) {
  const root = document.querySelector("#changes");
  root.innerHTML = "";

  if (!changes.length) {
    root.innerHTML = '<p class="muted">No changes proposed yet.</p>';
    return;
  }

  for (const change of changes) {
    const node = document.createElement("article");
    node.className = "change";
    const before = Object.entries(change.beforeState)
      .map(([key, value]) => `${key}: ${key.includes("Micros") ? formatMicros(value) : value}`)
      .join(", ");
    const after = Object.entries(change.afterState)
      .map(([key, value]) => `${key}: ${key.includes("Micros") ? formatMicros(value) : value}`)
      .join(", ");
    node.innerHTML = `
      <div class="change-head">
        <div>
          <h3>${change.entityName}</h3>
          <p class="muted">${change.actionType}</p>
        </div>
        <span class="tag ${change.status}">${change.status}</span>
      </div>
      <p class="muted">Before: ${before}</p>
      <p>After: ${after}</p>
      <div class="actions"></div>
    `;

    const actions = node.querySelector(".actions");
    if (change.status === "pending") {
      actions.append(actionButton("Approve", `/api/changes/${change.id}/approve`));
      actions.append(actionButton("Reject", `/api/changes/${change.id}/reject`, "ghost"));
    }
    if (change.status === "approved") {
      actions.append(actionButton("Apply", `/api/changes/${change.id}/apply`));
    }
    root.append(node);
  }
}

function actionButton(label, path, className = "") {
  const button = document.createElement("button");
  button.textContent = label;
  button.className = className;
  button.addEventListener("click", async () => {
    try {
      await api(path, { method: "POST" });
      toast(`${label} complete`);
      await refreshAll();
    } catch (error) {
      toast(error.message);
    }
  });
  return button;
}

function renderAuditLogs(logs) {
  const root = document.querySelector("#auditLogs");
  root.innerHTML = "";
  if (!logs.length) {
    root.innerHTML = '<p class="muted">No audit logs.</p>';
    return;
  }
  for (const log of logs) {
    const node = document.createElement("div");
    node.className = "log";
    node.innerHTML = `<strong>${log.action}</strong><p class="muted">${new Date(
      log.createdAt
    ).toLocaleString()} ${log.changeId ? `· ${log.changeId}` : ""}</p>`;
    root.append(node);
  }
}

async function refreshCampaigns() {
  const query = state.selectedCustomerId ? `?customerId=${state.selectedCustomerId}` : "";
  const { campaigns } = await api(`/api/campaigns${query}`);
  renderCampaigns(campaigns);
}

async function refreshChanges() {
  const { changes } = await api("/api/changes");
  renderChanges(changes);
}

async function refreshAll() {
  const [me, accountPayload, changePayload, auditPayload] = await Promise.all([
    api("/api/me"),
    api("/api/accounts"),
    api("/api/changes"),
    api("/api/audit-logs")
  ]);
  renderConnection(me);
  renderAccounts(accountPayload.accounts);
  await refreshCampaigns();
  renderChanges(changePayload.changes);
  renderAuditLogs(auditPayload.logs);
}

document.querySelector("#mockConnectBtn").addEventListener("click", async () => {
  await api("/api/mock/connect", { method: "POST" });
  toast("Mock connection ready");
  await refreshAll();
});

document.querySelector("#disconnectBtn").addEventListener("click", async () => {
  await api("/api/disconnect", { method: "POST" });
  state.selectedCustomerId = null;
  toast("Disconnected");
  await refreshAll();
});

const error = new URLSearchParams(location.search).get("error");
if (error) toast(error);

refreshAll().catch((error) => toast(error.message));
