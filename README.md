# Google Ads Approval Tool MVP

MVP web app for connecting Google Ads with OAuth2, reviewing campaign data, creating proposed changes, approving them, and applying them through a guarded workflow.

The app is dependency-free and runs on native Node.js so you can test the product flow before wiring production infrastructure.

## Quick Start

```powershell
Copy-Item .env.example .env
node src/server.js
```

Open:

```text
http://localhost:3000
```

Use **Use mock connection** to test the full approval flow without Google credentials.

## What Is Implemented

- Local web dashboard
- Google Ads OAuth start/callback endpoints
- Mock Google Ads connection
- Account and campaign dashboard
- Campaign metrics display
- Proposal creation:
  - pause campaign
  - enable campaign
  - update daily budget
- Approval / reject flow
- Apply approved changes
- Audit log
- Google Ads API adapter stubs for live search and mutate calls

## Environment

Set these values in `.env` for live OAuth:

```text
PORT=3000
APP_BASE_URL=http://localhost:3000
SESSION_SECRET=replace-with-a-long-random-string

GOOGLE_CLIENT_ID=your-google-oauth-client-id
GOOGLE_CLIENT_SECRET=your-google-oauth-client-secret
GOOGLE_REDIRECT_URI=http://localhost:3000/auth/google-ads/callback

GOOGLE_ADS_DEVELOPER_TOKEN=your-google-ads-developer-token
GOOGLE_ADS_LOGIN_CUSTOMER_ID=optional-mcc-id-without-dashes
GOOGLE_ADS_MODE=live
```

In Google Cloud Console, add this authorized redirect URI:

```text
http://localhost:3000/auth/google-ads/callback
```

Required OAuth scope:

```text
https://www.googleapis.com/auth/adwords
```

## Current Boundary

Live OAuth token exchange is implemented. The live Google Ads adapter is present in `src/googleAds.js`, but the dashboard still uses local/mock campaign data for the first MVP loop. The next production step is to replace the mock account/campaign reads in `src/server.js` with:

- `customers:listAccessibleCustomers`
- `googleAds:search` GAQL queries for account/campaign metrics
- live mutate calls from the apply endpoint

Keep approval and audit logging in the app layer. Do not let an MCP server mutate Google Ads directly.

## Recommended Next Steps

1. Encrypt refresh tokens before writing to storage.
2. Replace JSON storage with PostgreSQL.
3. Load live accounts after OAuth callback.
4. Load live campaigns via GAQL.
5. Wire apply endpoint to `mutateCampaignStatus` and `mutateBudgetAmount`.
6. Add an MCP server that calls this backend to create proposals, not direct live changes.
