<div align="center">

# Matrix3D Tally MCP

**Drive Tally Prime with AI.** An enterprise-hardened, read-only Tally Prime ERP ↔ [MCP](https://modelcontextprotocol.io/) server for Microsoft Copilot Studio, Microsoft 365, and compatible MCP clients.

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)

</div>

**Modified version by Matrix3D.**  
Based on **Tally Prime MCP Server** — a [Jina Code Systems LLP](https://github.com/JINA-CODE-SYSTEMS) project.  
Copyright © 2026 Jina Code Systems LLP. Licensed under [AGPL-3.0-or-later](LICENSE).  
This attribution is a required notice under AGPL-3.0 § 7(b) and **must be preserved** in all copies, forks, and derivative works — see [NOTICE](NOTICE) for the full clause (including original MIT copyright © 2025 Dhananjay Gokhale).

**Matrix3D Tally MCP** bridges **Tally Prime ERP** with Microsoft Copilot Studio (Streamable HTTP `/mcp`, Microsoft Entra ID single-tenant JWT auth, company/tool RBAC, and formatted Excel reporting).

## 📖 Documentation

- **System Specification & Setup:** [TALLY_MCP_SRS.md](docs/TALLY_MCP_SRS.md)
- **Excel Reports:** [EXCEL_REPORTING.md](docs/reports/EXCEL_REPORTING.md)
- **Architecture & Security:** [docs/architecture/MODULAR_CLAUDALLY_PLAN.md](docs/architecture/MODULAR_CLAUDALLY_PLAN.md) · [docs/security/SECURITY_REVIEW.md](docs/security/SECURITY_REVIEW.md)
- **Deployment & Rollback:** [docs/server-setup-windows.md](docs/server-setup-windows.md) · [docs/deployment/ROLLBACK.md](docs/deployment/ROLLBACK.md)

## Quick start (from source)

```powershell
npm install
npx tsc
npm test
```

## License

[AGPL-3.0-or-later](LICENSE). Copyright © 2026 Jina Code Systems LLP (and upstream MIT © 2025 Dhananjay Gokhale). Modifications by Matrix3D are conveyed under AGPL-3.0-or-later. The attribution above and in [NOTICE](NOTICE) must be preserved (AGPL § 7(b)).
