# Staging VM Deployment Runbook: Matrix3D Tally MCP

**Target Topology (Single Staging VM):**  
`Copilot Studio / HTTPS Client` → **Caddy (`:443`)** → **Matrix3D Tally MCP Windows Service (`127.0.0.1:3000`)** → **TallyPrime (`127.0.0.1:9000`)**

> [!CAUTION]
> **Security & Governance Rules Before You Begin:**
> 1. **Change exposed credentials first:** Never leave passwords pasted in chat/email active. Inside RDP on the VM, rotate the administrator password immediately and lock down Azure NSG port `3389` (RDP) / `22` (SSH) strictly to your approved admin IP, VPN, or Azure Bastion.
> 2. **Temporary domain data boundary:** While temporarily routing `tally.rahulporel.com` to Staging, run **strictly synthetic or IT/Finance-approved sanitized/dummy company data**—never live corporate production financials. Switch to your company-owned domain (`tally.matrix3d.com`) before testing real corporate data.
> 3. **Keep secrets off the repo:** Never copy your laptop's `.env`, `.oauth-*.json`, or passwords into Git or release ZIPs.

---

## Step 0: Secure the Staging VM & Azure NSG (In Azure Portal / RDP)

1. **Rotate Admin Password (via RDP):**
   - Press `Ctrl + Alt + End` inside RDP → **Change a password** (or run `net user <admin-account> *` in elevated PowerShell).
2. **Verify Azure NSG + Windows Firewall Rules:**
   - **Allow inbound:** TCP `443` (HTTPS) — plus TCP `80` only if Caddy uses ACME HTTP-01 TLS issuance (not needed if using Cloudflare Tunnel temporarily or DNS-01).
   - **Deny inbound (public IPv4 & IPv6):** TCP `3000` (MCP), TCP `9000` (Tally XML).
   - **Restrict inbound:** TCP `3389` (RDP) only from your approved admin IP / VPN / Bastion; close TCP `22` (SSH) if unused.

---

## Step 1: Build a Clean Release Package on Your Dev PC

On your development machine inside `d:\Projects\tally-mcp-server`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy\package-release.ps1
```

*(If your Staging VM cannot access the public npm registry—and you are packaging on a machine with **Node.js 22 LTS**—run `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy\package-release.ps1 -BundleDeps` so production-only `node_modules` are included inside the ZIP.)*

Outputs:
- `dist-release\Matrix3D-Tally-MCP-<version>.zip` (compiled `dist/`, `pull/`, `push/`, `package.json`, `package-lock.json`, `LICENSE`, `NOTICE`, `README.md`, deployment scripts — **no `.env`, no tests, no dev tools**)
- `dist-release\Matrix3D-Tally-MCP-<version>.zip.sha256`

---

## Step 2: Install VM Prerequisites (Inside Staging VM via RDP)

Open **PowerShell as Administrator** on the Staging VM and install Node.js 22 LTS + NSSM + Caddy:

```powershell
# 1. Node.js 22 LTS (win-x64)
winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements

# 2. Microsoft Visual C++ 2015-2022 Redistributable (x64) - required by DuckDB native bindings
winget install --id Microsoft.VCRedist.2015+.x64 -e --accept-source-agreements --accept-package-agreements

# 3. NSSM (Windows Service Wrapper)
winget install --id nssm.nssm -e --accept-source-agreements --accept-package-agreements

# 4. Caddy Web Server (if using direct HTTPS :443)
winget install --id CaddyServer.Caddy -e --accept-source-agreements --accept-package-agreements
```

Open a **new** Administrator PowerShell window so `PATH` refreshes, and verify:
```powershell
node --version   # Must be v22.x or newer
nssm version
caddy version
```

*(If `winget` is unavailable on your Windows Server build, install the official `node-v22.x-x64.msi`, `nssm.exe` into `C:\Tools\nssm\`, and `caddy_windows_amd64.exe` into `C:\Tools\caddy\`.)*

---

## Step 3: Copy, Verify & Extract the Release on the VM

Copy `Matrix3D-Tally-MCP-<version>.zip` and `.sha256` into `C:\Temp\` on the Staging VM (via RDP copy/paste or approved internal transfer), then run:

```powershell
# Verify checksum against your dev PC output:
Get-FileHash C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip -Algorithm SHA256
Get-Content  C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip.sha256

# Extract into versioned release folder + clean 'current' folder:
New-Item -ItemType Directory -Path 'C:\Apps\Matrix3D-Tally-MCP\releases\0.11.5' -Force | Out-Null
Expand-Archive -LiteralPath 'C:\Temp\Matrix3D-Tally-MCP-0.11.5.zip' -DestinationPath 'C:\Apps\Matrix3D-Tally-MCP\releases\0.11.5' -Force

# Update 'current' copy (keep previous version folder for instant rollback):
if (Test-Path 'C:\Apps\Matrix3D-Tally-MCP\current') { Remove-Item 'C:\Apps\Matrix3D-Tally-MCP\current' -Recurse -Force }
Copy-Item 'C:\Apps\Matrix3D-Tally-MCP\releases\0.11.5' 'C:\Apps\Matrix3D-Tally-MCP\current' -Recurse -Force

# Install production dependencies ONLY (skip if you packaged with -BundleDeps):
Set-Location 'C:\Apps\Matrix3D-Tally-MCP\current'
npm ci --omit=dev --ignore-scripts
```

---

## Step 4: Verify TallyPrime XML Server on the VM (`127.0.0.1:9000`)

1. Open **TallyPrime** on the Staging VM and load **only** your approved Staging/sanitized company.
2. Press **`F1` (Help) → Settings → Connectivity → Client/Server Configuration**:
   - **TallyPrime acts as:** `Server`
   - **Port:** `9000`
3. Dismiss any startup popups so Tally sits cleanly at **Gateway of Tally**.
4. Confirm XML responds on loopback:
   ```powershell
   Invoke-WebRequest -Uri 'http://127.0.0.1:9000' -Method POST -Body '<ENVELOPE><HEADER><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>Ping</ID></HEADER></ENVELOPE>' -UseBasicParsing
   ```
5. **Unattended requirement:** When disconnecting from RDP, **close the RDP window only (`X`) — do NOT click Sign Out**, or Windows closes TallyPrime. Confirm with IT how Tally stays loaded across host reboots.

---

## Step 5: Configure Isolated State & Hardened `.env` (`C:\ProgramData\Matrix3D-Tally-MCP`)

Create the config directory separate from code binaries:
```powershell
New-Item -ItemType Directory -Path 'C:\ProgramData\Matrix3D-Tally-MCP\logs' -Force | Out-Null
```

Create `C:\ProgramData\Matrix3D-Tally-MCP\.env` as UTF-8 **without BOM** (`[System.IO.File]::WriteAllText(..., (New-Object System.Text.UTF8Encoding($false)))` — avoid PowerShell 5.1 `Set-Content -Encoding UTF8`, which adds a BOM):

```powershell
# Example Mode A write without BOM:
$envBody = @"
AUTH_MODE=local-oauth-password
MCP_PROFILE=review-readonly
PASSWORD=<generate-long-random-password-never-reuse>
MCP_DOMAIN=https://tally.rahulporel.com
PORT=3000
BIND_HOST=127.0.0.1
TRUST_PROXY=loopback
REPORT_DOWNLOAD_AUTH=signed-token
TALLY_HOST=127.0.0.1
TALLY_PORT=9000
READONLY_MODE=true
ENABLE_GUI_CONTROL=false
UPDATE_CHECK=false
"@
[System.IO.File]::WriteAllText('C:\ProgramData\Matrix3D-Tally-MCP\.env', ($envBody + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
```

### Mode A — Right Now (Pre-Entra Loopback / Temporary Pilot Verification)
Use this **strictly** while testing VM connectivity before IT creates the Entra App Registration (`tally.rahulporel.com` + dummy/sanitized company only):

```ini
AUTH_MODE=local-oauth-password
MCP_PROFILE=review-readonly
PASSWORD=<generate-long-random-password-never-reuse>
MCP_DOMAIN=https://tally.rahulporel.com
PORT=3000
BIND_HOST=127.0.0.1
REPORT_DOWNLOAD_AUTH=signed-token

TALLY_HOST=127.0.0.1
TALLY_PORT=9000
READONLY_MODE=true
ENABLE_GUI_CONTROL=false
UPDATE_CHECK=false
```

### Mode B — Target Staging Entra Auth (Switch Immediately Once Entra App Is Registered)
Replace Mode A `.env` with:

```ini
AUTH_MODE=entra-jwt
MCP_PROFILE=review-readonly
ENTRA_TENANT_ID=<your-single-tenant-directory-id>
ENTRA_AUDIENCE=api://<client-id>,<client-id>
ENTRA_REQUIRED_SCOPE=Tally.Read
AUTH_POLICY_PATH=C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json

MCP_DOMAIN=https://tally.rahulporel.com
PORT=3000
BIND_HOST=127.0.0.1
TRUST_PROXY=loopback
TALLY_HOST=127.0.0.1
TALLY_PORT=9000
READONLY_MODE=true
ENABLE_GUI_CONTROL=false
UPDATE_CHECK=false
```

And create `C:\ProgramData\Matrix3D-Tally-MCP\auth-policy.json` (restricting users to exact Staging company name):
```json
{
  "users": {
    "<entra-user-object-id-oid>": {
      "companies": ["Approved Staging Co"]
    }
  }
}
```

*(Optional least-privilege Windows service account creation — run only if IT approves local service accounts on the VM):*
Create a non-admin local user (e.g. `svc-tallymcp`) with **Log on as a service** (`secpol.msc`), and pass `-ServiceAccount .\svc-tallymcp -ConfigureNtfsAcls` in Step 6 so the service has **read-only** rights to `current\` & `.env`, and write access **only** to `logs\`.

---

## Step 6: Install & Start the Windows Service (`Matrix3D-Tally-MCP`)

In elevated PowerShell on the VM:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\Apps\Matrix3D-Tally-MCP\current\scripts\deploy\install-service.ps1' `
  -InstallDir 'C:\Apps\Matrix3D-Tally-MCP\current' `
  -StateDir   'C:\ProgramData\Matrix3D-Tally-MCP'
```
*(Add `-ServiceAccount .\svc-tallymcp -ConfigureNtfsAcls` when using a dedicated service account.)*

Verify loopback binding & health **on the VM**:
```powershell
netstat -ano -p TCP | Select-String ':3000'
# Must show 127.0.0.1:3000 LISTENING (never 0.0.0.0:3000)

Invoke-WebRequest 'http://127.0.0.1:3000/.well-known/oauth-protected-resource' -UseBasicParsing
```

Check logs at `C:\ProgramData\Matrix3D-Tally-MCP\logs\service-stderr.log` and `service-stdout.log`.

---

## Step 7: Connect Public HTTPS Domain (`tally.rahulporel.com` → VM)

**First, stop `cloudflared` / local MCP server on your dev laptop** so traffic stops going to your laptop.

Then choose **one** ingress option for the Staging VM:

### Option 7A (Recommended — Direct Caddy HTTPS `:443` matching Production)
1. In Cloudflare DNS for `tally.rahulporel.com`: point the **`A`** record to your **Staging VM public IP** with **Proxy status = DNS only (grey cloud)** so Caddy handles ACME TLS certificates directly cleanly.
2. Confirm Azure NSG + Windows Defender Firewall allow TCP `443` and TCP `80` inbound.
3. Copy `C:\Apps\Matrix3D-Tally-MCP\current\scripts\deploy\Caddyfile.example` → `C:\Tools\caddy\Caddyfile`:
   - If testing **Mode A** (`local-oauth-password`) temporarily, uncomment the `@pilot_oauth` block inside `Caddyfile`.
   - When switching to **Mode B** (`entra-jwt`), delete/comment out `@pilot_oauth` and run `caddy reload`.
4. Register Caddy as an NSSM Windows Service so it runs headless at boot:
   ```powershell
   $caddyExe = (Get-Command caddy).Source
   New-Item -ItemType Directory -Path 'C:\Tools\caddy\logs' -Force | Out-Null
   nssm install Matrix3D-Caddy $caddyExe 'run --config C:\Tools\caddy\Caddyfile --adapter caddyfile'
   nssm set Matrix3D-Caddy AppDirectory 'C:\Tools\caddy'
   nssm set Matrix3D-Caddy AppStdout 'C:\Tools\caddy\logs\caddy-stdout.log'
   nssm set Matrix3D-Caddy AppStderr 'C:\Tools\caddy\logs\caddy-stderr.log'
   nssm start Matrix3D-Caddy
   ```

### Option 7B (Fallback Only If Azure NSG Blocks Inbound `:443`)
Run `cloudflared` as a Windows service **on the Staging VM** routing `tally.rahulporel.com` → `http://127.0.0.1:3000` (only while waiting on `:443` NSG approval).

### External Verification (Run From Your Laptop)
```powershell
# Should return 200 OK JSON metadata:
Invoke-WebRequest 'https://tally.rahulporel.com/.well-known/oauth-protected-resource' -UseBasicParsing

# Should return 404 (status endpoint disabled):
try { Invoke-WebRequest 'https://tally.rahulporel.com/status' -UseBasicParsing } catch { $_.Exception.Response.StatusCode }
```
Also confirm direct HTTP to `<VM-PUBLIC-IP>:3000` and `<VM-PUBLIC-IP>:9000` times out (blocked by NSG/loopback).

---

## Step 8: Register Entra App & Cut Over Staging (`Mode B`)

Once Step 7 passes:
1. Create the single-tenant Entra App Registration **`Tally-MCP-Staging`** (or use IT-issued IDs):
   - Expose API `api://<client-id>/Tally.Read`
   - Manifest `"api": { "requestedAccessTokenVersion": 2 }`
   - Enterprise Application **Assignment required = Yes** + assigned UAT testers
   - Client Secret (paste into Copilot Studio **Manual OAuth 2.0** only, then copy Copilot Studio's generated **Redirect URI** back into Entra **Authentication → Web**).
2. Update `C:\ProgramData\Matrix3D-Tally-MCP\.env` to **Mode B** (`AUTH_MODE=entra-jwt` + `auth-policy.json`), remove the temporary `@pilot_oauth` block from `Caddyfile`, and restart both services:
   ```powershell
   nssm restart Matrix3D-Tally-MCP
   nssm restart Matrix3D-Caddy
   ```
3. **Final Staging Gates Before UAT:**
   - Disconnect RDP (keep session signed in) and verify Copilot Studio still runs a read-only tool cleanly.
   - Verify two Entra users (`User A` allowed vs `User B` denied) respect `auth-policy.json` and `/reports/*` ownership (`403` cross-user).
   - Before any real company data test: move DNS from `tally.rahulporel.com` to `tally.matrix3d.com` and obtain Finance + IT sign-off.
