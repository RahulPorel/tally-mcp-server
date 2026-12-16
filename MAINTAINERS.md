# Maintainers

## Current Maintainers

| Name | GitHub | Role |
|------|--------|------|
| Tapan Jain | [@jain-t](https://github.com/jain-t) | Lead maintainer |

**Organization:** [Jina Code Systems LLP](https://github.com/JINA-CODE-SYSTEMS)

## Original Author

This project was originally created by [Dhananjay Gokhale](https://github.com/dhananjay1405/tally-mcp-server).

## Responsibilities

Maintainers are responsible for:

- Reviewing and merging pull requests
- Triaging issues
- Managing releases and deployments
- Ensuring security of the codebase
- Maintaining CI/CD pipelines

## Downstream Fork (Matrix3D Tally MCP)

Matrix3D maintains internal enterprise read-only hardening (Entra ID JWT authentication, company/tool RBAC, and Excel management reporting) in this fork under AGPL-3.0-or-later, preserving Jina Code Systems LLP and Dhananjay Gokhale attribution as required by [NOTICE](NOTICE).

## Deployment

- **Windows Service (NSSM/WinSW)** runs `dist/server.mjs` bound to `127.0.0.1:3000`
- **Caddy** reverse proxy terminates HTTPS (`:443`) in front of `/mcp`

## Becoming a Maintainer

Active contributors who demonstrate sustained, quality contributions may be invited to become maintainers. Open an issue or reach out to the current maintainers if interested.
