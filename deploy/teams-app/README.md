# Matrix3D Tally Assistant — Microsoft Teams App Package Template

> **Security Note:** Never store Entra client secrets in this folder. Only replace `<BOT_APP_ID>` and `tally.rahulporel.com` (if promoting to a production hostname) in a temporary build folder when zipping for Microsoft Teams Admin Center.

## Quick Packaging Steps (After Phase A Azure/Entra Approval)

1. Copy [manifest.json](manifest.json) into a temporary directory alongside two PNG icons:
   - `color.png`: 192×192 px color app icon
   - `outline.png`: 32×32 px transparent monochrome outline icon
2. Replace every `<BOT_APP_ID>` placeholder with the Application (client) ID of `Tally-Teams-Bot-Staging` (or `Tally-Teams-Bot-Prod`).
3. Ensure the hosting hostname is listed in `validDomains` (default: `tally.rahulporel.com` + `token.botframework.com`).
4. Zip the three files (`manifest.json`, `color.png`, `outline.png`) into `Matrix3D-Tally-Teams.zip`.
5. Upload `Matrix3D-Tally-Teams.zip` in **Microsoft Teams Admin Center -> Teams apps -> Manage apps -> + Upload new app** and assign an App Permission Policy for finance/pilot users.
6. Confirm the VM has:
   - Caddy configured with the `@teams_bot_routes` `POST /api/messages` block ([Caddyfile.example](../../scripts/deploy/Caddyfile.example))
   - `.env` configured with `ENABLE_TEAMS_BOT=true`, `TEAMS_BOT_*`, and `AZURE_OPENAI_*` ([.env.example](../../.env.example))
