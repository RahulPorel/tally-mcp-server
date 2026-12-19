# Step-by-Step Guide: Zero-Prompt Teams SSO (Hide Connection Manager)

> **Status:** `UNVERIFIED` live cloud rollout steps matching the locally tested Teams SSO + Entra OBO bridge ([TEAMS_SSO_OBO_PLAN.md](../architecture/TEAMS_SSO_OBO_PLAN.md)). Perform Azure/Entra steps only under IT (`aniket.sawant@matrix3d.com`) approval. Never commit client secrets or API keys into Git.

---

## Before You Start — What You Need

1. **Microsoft Entra ID Admin Access** (to create one new App Registration + click **Grant admin consent** — ask `aniket.sawant@matrix3d.com` if you don't have permission).
2. **Azure Portal Subscription Access** (to create one **Azure Bot** resource + one **Azure OpenAI / Microsoft Foundry** model deployment like `gpt-4o`).
   - *Why Azure OpenAI?* When we hide Copilot Studio's Connection Manager by replacing Copilot Studio's Teams bot endpoint with our own server (`/api/messages`), our server needs an Azure OpenAI deployment inside Matrix3D's Azure tenant to understand chat messages and call Tally tools.
3. Your already-working Staging values:
   - **Tenant ID:** `48af3af8-817e-42f2-b1e6-a7407e682b7e`
   - **Existing MCP App (`Tally-MCP-Staging`) Client ID:** `5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`
   - **Public Domain:** `https://tally.rahulporel.com`

---

## Part 1: Create App #2 in Microsoft Entra (`Tally-Teams-Bot-Staging`)

Open [https://entra.microsoft.com](https://entra.microsoft.com) → **Identity → Applications → App registrations → + New registration**.

1. **Register the App:**
   - **Name:** `Tally-Teams-Bot-Staging`
   - **Supported account types:** `Accounts in this organizational directory only (Single tenant)`
   - **Redirect URI:** Platform = **Web**, URL =
     ```text
     https://token.botframework.com/.auth/web/redirect
     ```
   - Click **Register**.
   - From **Overview**, copy **Application (client) ID** — call this `<BOT_APP_ID>`.

2. **Create a Client Secret:**
   - Left menu → **Certificates & secrets → + New client secret**
   - Description: `tally-teams-bot-vm`
   - Copy the **Value** right away (not the Secret ID!) — call this `<BOT_CLIENT_SECRET>`.

3. **Set Token Version = 2:**
   - Left menu → **Manifest**
   - Find `"requestedAccessTokenVersion"` (inside `"api": { ... }`) and change its value from `null` to **`2`**.
   - Click **Save**.

4. **Expose API + Pre-Authorize Microsoft Teams:**
   - Left menu → **Expose an API**
   - Next to **Application ID URI**, click **Add** and set it to (replace `<BOT_APP_ID>` with your exact ID from step 1):
     ```text
     api://botid-<BOT_APP_ID>
     ```
     Click **Save**.
   - Click **+ Add a scope**:
     - **Scope name:** `access_as_user`
     - **Who can consent?:** `Admins and users`
     - **Admin consent display name:** `Access Tally Assistant as signed-in user`
     - **Admin consent description:** `Allows Microsoft Teams to sign in silently to Matrix3D Tally Assistant.`
     - **User consent display name:** `Access Tally Assistant as you`
     - **User consent description:** `Allows Teams to connect your Matrix3D account to Tally Assistant.`
     - **State:** `Enabled`
     - Click **Add scope**.
   - Scroll to **Authorized client applications → + Add a client application** and add **both** of these Microsoft official Teams IDs (checking `access_as_user` for each):
     1. `1fec8e78-0432-4aaf-bb5b-5a9951761b21` *(Teams Desktop & Mobile)*
     2. `5e3ce6c0-2b1f-4285-8d4b-75ee78787346` *(Teams Web)*

5. **Grant Permission to Call `Tally-MCP-Staging`:**
   - Left menu → **API permissions → + Add a permission → APIs my organization uses**
   - Search and click **`Tally-MCP-Staging`** (`5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`)
   - Choose **Delegated permissions** → check **`Tally.Read`** → click **Add permissions**
   - Click **Grant admin consent for ...** → **Yes** (status turns green).

---

## Part 2: Allow App #2 on Existing `Tally-MCP-Staging`

Stay in **App registrations**:

1. Open **`Tally-MCP-Staging`** (`5d430b98-d7c9-4c19-a2ce-4e24874d8cc3`).
2. Left menu → **Expose an API**.
3. Under **Authorized client applications → + Add a client application**:
   - Paste **`<BOT_APP_ID>`** (from Part 1)
   - Check `api://5d430b98-d7c9-4c19-a2ce-4e24874d8cc3/Tally.Read`
   - Click **Add application**.
   - *(Keep `https://tally.rahulporel.com/reports/auth/callback` untouched under Authentication -> Web so Excel/PDF downloads stay working.)*

---

## Part 3: Create the Azure Bot Resource (`portal.azure.com`)

Open [https://portal.azure.com](https://portal.azure.com) → **+ Create a resource** → search **Azure Bot** → **Create**.

1. **Basics Tab:**
   - **Bot handle:** `matrix3d-tally-staging`
   - **Pricing tier:** Choose **F0 (Free)** if available (or **Standard S1** as allowed by IT)
   - **Type of App:** `Single Tenant`
   - **Creation type:** `Use existing app registration`
   - **App ID:** `<BOT_APP_ID>`
   - **App tenant ID:** `48af3af8-817e-42f2-b1e6-a7407e682b7e`
   - Click **Review + create → Create**.

2. **Set Messaging Endpoint & SSO OAuth Connection:**
   - Open the created `matrix3d-tally-staging` Azure Bot resource → **Settings → Configuration**.
   - **Messaging endpoint:**
     ```text
     https://tally.rahulporel.com/api/messages
     ```
     Click **Apply**.
   - Still on **Configuration**, scroll to **OAuth Connection Settings → + Add Setting**:
     - **Name:** `Matrix3DTeamsSSO`
     - **Service Provider:** `Azure Active Directory v2`
     - **Client id:** `<BOT_APP_ID>`
     - **Client secret:** `<BOT_CLIENT_SECRET>`
     - **Token Exchange URL:** `api://botid-<BOT_APP_ID>`
     - **Tenant ID:** `48af3af8-817e-42f2-b1e6-a7407e682b7e`
     - **Scopes:** `api://botid-<BOT_APP_ID>/access_as_user`
     - Click **Save**.

3. **Turn On Teams Channel:**
   - Left menu → **Settings → Channels** → click **Microsoft Teams** icon → agree to terms → **Apply**.

---

## Part 4: Deploy Azure OpenAI / Microsoft Foundry Model

1. In Azure Portal (`portal.azure.com`), open your **Azure OpenAI** (or **Azure AI Foundry**) resource (create one in your approved Azure region if none exists).
2. Deploy a tool-calling chat model (for example **`gpt-4o`** or **`gpt-4.1`**).
3. From **Keys and Endpoint** + **Deployments**, note:
   - Endpoint URL (e.g. `https://<your-resource>.openai.azure.com`)
   - Deployment Name (e.g. `gpt-4o`)
   - Key 1 (`<AZURE_OPENAI_API_KEY>`)

---

## Part 5: Update Your Staging VM (`104.211.88.161`)

### 5.1 Copy the Latest ZIP from Your PC
```powershell
scp D:\Projects\tally-mcp-server\dist-release\Matrix3D-Tally-MCP-0.11.5.zip adminuser@104.211.88.161:C:/Temp/
```

### 5.2 Extract Code + Enable Caddy `/api/messages` on the VM (Administrator PowerShell)
```powershell
# 1. Verify ZIP checksum:
$hash = (Get-FileHash 'C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip' -Algorithm SHA256).Hash.ToUpperInvariant()
if ($hash -ne 'C97FF4D377CD799DD16ACD6B46BD46A2A30FA7F93BF837C8EF487A9CF1A243A') {
  throw "Wrong ZIP! Got $hash"
}

# 2. Stop services cleanly & extract updated files (keeps existing node_modules & .env):
& 'C:\Tools\nssm\nssm.exe' stop Matrix3D-Tally-MCP 2>$null | Out-Null
Start-Sleep -Seconds 2
Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
  Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
}
Expand-Archive -LiteralPath 'C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip' -DestinationPath 'C:\Apps\Matrix3D-Tally-MCP\releases\0.11.5' -Force
Expand-Archive -LiteralPath 'C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip' -DestinationPath 'C:\Apps\Matrix3D-Tally-MCP\current' -Force

# 3. Copy updated Caddyfile (adds POST /api/messages while keeping /, /status blocked):
Copy-Item 'C:\Apps\Matrix3D-Tally-MCP\current\scripts\deploy\Caddyfile.example' 'C:\Tools\caddy\Caddyfile' -Force
$caddyExe = (Get-Command caddy).Source
& $caddyExe validate --config 'C:\Tools\caddy\Caddyfile' --adapter caddyfile
if ($LASTEXITCODE -ne 0) { throw 'Caddyfile validation failed' }
& 'C:\Tools\nssm\nssm.exe' restart Matrix3D-Caddy
```

### 5.3 Add Your Part 1–4 Secrets to `.env` on the VM (Administrator PowerShell)
Fill the 4 `<...>` placeholders with your real values from Parts 1–4, then run:
```powershell
$botAppId   = '<BOT_APP_ID>'
$botSecret  = '<BOT_CLIENT_SECRET>'
$aoaiUrl    = 'https://<YOUR-RESOURCE>.openai.azure.com'
$aoaiDeploy = 'gpt-4o'
$aoaiKey    = '<AZURE_OPENAI_API_KEY>'

$envPath = 'C:\ProgramData\Matrix3D-Tally-MCP\.env'
$lines = Get-Content -LiteralPath $envPath -Encoding UTF8 | Where-Object {
  $_ -notmatch '^(ENABLE_TEAMS_BOT=|TEAMS_BOT_|AZURE_OPENAI_)'
}
$lines += @(
  "ENABLE_TEAMS_BOT=true",
  "TEAMS_BOT_APP_ID=$botAppId",
  "TEAMS_BOT_APP_SECRET=$botSecret",
  "TEAMS_BOT_OAUTH_CONNECTION_NAME=Matrix3DTeamsSSO",
  "TEAMS_BOT_TOKEN_EXCHANGE_URI=api://botid-$botAppId",
  "AZURE_OPENAI_ENDPOINT=$aoaiUrl",
  "AZURE_OPENAI_DEPLOYMENT=$aoaiDeploy",
  "AZURE_OPENAI_API_VERSION=2024-10-21",
  "AZURE_OPENAI_API_KEY=$aoaiKey"
)
[System.IO.File]::WriteAllText($envPath, ($lines -join "`r`n") + "`r`n", (New-Object System.Text.UTF8Encoding($false)))

& 'C:\Tools\nssm\nssm.exe' start Matrix3D-Tally-MCP
Start-Sleep -Seconds 3
Get-Service Matrix3D-Caddy, Matrix3D-Tally-MCP
```
*(If `Matrix3D-Tally-MCP` doesn't stay Running, check `Get-Content C:\ProgramData\Matrix3D-Tally-MCP\logs\service-stderr.log -Tail 30`.)*

---

## Part 6: Package & Upload the Teams App (On Your PC)

1. Copy these 3 files into a new empty folder `C:\Temp\teams-pkg\`:
   - [manifest.json](../../deploy/teams-app/manifest.json)
   - `color.png` *(any 192×192 PNG company logo)*
   - `outline.png` *(any 32×32 white-on-transparent outline PNG)*
2. Open `C:\Temp\teams-pkg\manifest.json` in Notepad and replace **all 4 occurrences** of `<BOT_APP_ID>` with your exact `<BOT_APP_ID>` from Part 1 → **Save**.
3. Zip those 3 files into `Matrix3D-Tally-Teams.zip`:
   ```powershell
   Compress-Archive -Path 'C:\Temp\teams-pkg\*' -DestinationPath 'C:\Temp\Matrix3D-Tally-Teams.zip' -Force
   ```
4. Upload `C:\Temp\Matrix3D-Tally-Teams.zip` in **Microsoft Teams Admin Center (`https://admin.teams.microsoft.com`) → Teams apps → Manage apps → + Upload new app** (or inside Microsoft Teams → **Apps → Manage your apps → Upload an app → Upload a custom app** if sideloading is allowed).
5. Also add Ravindra's Entra Object ID (`oid`) and teammate `oid`s to `C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json` if not using `defaultCompanies`.
6. Open **Matrix3D Tally** in Microsoft Teams and type **`Hi`** — it logs in silently and replies immediately with zero `Open connection manager` popup.
