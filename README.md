# Ruweida

Single-process Node.js WhatsApp burner status viewer with a browser pairing dashboard.

## Local setup

```powershell
Copy-Item .env.example .env
npm install
npm start
```

Set `PORT` only to the host-provided allocated port in production. The server always binds to `0.0.0.0`.

## Authentication

Create users in `DASH_USERS` as `username:role[:source]`, for example:

```text
DASH_USERS=owner:admin,alice:friend:alice
```

The login password is configured as a hardcoded application constant and must not be changed or placed in templates or logs.

## Operations

- Create `KILL` to pause burner sockets and status handling.
- Remove `KILL` to resume configured burners.
- SQLite feed data is stored in `ruweida.db`.
- Each burner auth database is stored in `auth_<source>.db`.
- Session data is stored in `sessions.db`.

This application interacts with an unofficial WhatsApp automation API and is for controlled private use only.
