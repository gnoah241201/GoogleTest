# Google Ads Approval Tool MVP

Version: 0.2.0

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
- Live Google Ads account and campaign reads
- Live Google Ads mutate calls after approval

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

Live OAuth token exchange is implemented. In live mode, the dashboard loads accessible customers with `customers:listAccessibleCustomers`, loads campaign data with `googleAds:search`, and applies approved campaign changes with live mutate calls.

The approval queue remains the boundary for write operations. Users can create a proposal, approve or reject it, and only approved changes can be applied.

Keep approval and audit logging in the app layer. Do not let an MCP server mutate Google Ads directly.

## Current Known Issue

OAuth with a Google Ads user can succeed, but live campaign reads can still fail with:

```text
authorizationError.DEVELOPER_TOKEN_NOT_APPROVED
```

This is a Google Ads API access-level issue, not an OAuth or application routing issue. The app can receive an access token for the connected Google account, but the current developer token is not approved for production Google Ads accounts.

To continue development before production approval, use Google Ads test accounts:

1. Create a Google Ads test manager account.
2. Create a test client account under that test manager.
3. Add the OAuth test user to the test account.
4. Create a few test campaigns in the test client account.
5. Reconnect the tool with that user and test the approval/apply flow against the test customer ID.

Production account reads and writes require the developer token to have Explorer, Basic, or Standard access as permitted by Google Ads API policy.

## Recommended Next Steps

1. Encrypt refresh tokens before writing to storage.
2. Replace JSON storage with PostgreSQL.
3. Create test manager/client accounts for development while waiting for developer token approval.
4. Apply for production Google Ads API access.
5. Add stricter approval rules for larger budget changes.
6. Add user identity from Google OAuth userinfo.
7. Add tests around live apply failure handling.
8. Add an MCP server that calls this backend to create proposals, not direct live changes.
