# Security Group Specification — `logstalgia-server-sg`

This standalone EC2 Security Group isolates `logstalgia.adriandrummond.com` from all other AWS workloads and enforces minimal public surface area.

## Inbound Rules (Ingress)

| Protocol | Port | Source | Purpose | Notes |
| --- | --- | --- | --- | --- |
| TCP | `22` | `<ADMIN_SSH_CIDR>` (`/32` only) | Administrative SSH | Strictly single-host `/32` CIDR. **Never** open `0.0.0.0/0` or `::/0`. Update via `docs/operations-runbook.md` when campus/home IP changes. |
| TCP | `80` | `0.0.0.0/0` and `::/0` | HTTP (ACME HTTP-01 + 301 redirect to HTTPS) | Required for Let's Encrypt Certbot verification and automatic HTTP $\to$ HTTPS redirection. |
| TCP | `443` | `0.0.0.0/0` and `::/0` | HTTPS (Nginx SPA, CMAF/fMP4 HLS, SSE telemetry) | Public viewer traffic over TLS 1.2/1.3 with HSTS and strict CSP headers. |

### Explicitly Closed / Loopback-Only Ports
- **`3080/tcp` (Node.js HTTP/SSE/Health/Metrics):** Bound strictly to `127.0.0.1:3080` and **NEVER** opened in the Security Group.
- **`6099/tcp` (Xvfb `:99`):** Xvfb runs with `-nolisten tcp` (Unix domain socket only) and **NEVER** listens on any network interface.
- **`/metrics`:** Kept loopback-only (`127.0.0.1:3080/metrics`) in Nginx production config (`return 403;` externally) unless explicitly enabled for temporary diagnostics.

## Outbound Rules (Egress)

| Protocol | Port | Destination | Purpose |
| --- | --- | --- | --- |
| TCP | `443` | `0.0.0.0/0` | AWS Kinesis API (`kinesis.us-east-1.amazonaws.com`), GitHub clone/updates, Ubuntu/NodeSource HTTPS repositories, Let's Encrypt ACME API |
| TCP | `80` | `0.0.0.0/0` | Ubuntu apt package mirrors (if HTTP mirrors are used) |
| UDP/TCP | `53` | VPC Resolver / `0.0.0.0/0` | DNS resolution |
| UDP | `123` | AWS Time Sync (`169.254.169.123/32`) | Accurate UTC clock sync for Kinesis watermarks and `#EXT-X-PROGRAM-DATE-TIME` |

*(Standard AWS default outbound `All traffic -> 0.0.0.0/0` is acceptable on EC2 and satisfies all items above; tightening egress to ports `53/80/123/443` is optional.)*

## Host-Level Defense in Depth
- Enforce **EC2 IMDSv2** (`HttpEndpoint=enabled`, `HttpTokens=required`, `HttpPutResponseHopLimit=1`) so SSRF or container escapes cannot fetch IAM credentials without a `PUT` session token.
- Run `logstalgia-server` under an unprivileged dedicated Linux account (`logstalgia`, `/usr/sbin/nologin`, zero `sudo`) with systemd sandboxing (`NoNewPrivileges=true`, `PrivateTmp=true`, `ProtectSystem=strict`).
