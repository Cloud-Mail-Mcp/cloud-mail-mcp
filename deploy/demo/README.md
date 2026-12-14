# Demo server

A Cloud Mail MCP filled with made-up mail, for app store reviewers (Apple and Microsoft need a login
that works) and for anyone who wants to look around. **Never connect a real mailbox to it.**

- The demo login is a _member_: it can read, write and send mail, but not change settings,
  mailboxes or agents.
- The mail server is a pretend one that delivers nothing, so mail sent from the demo reaches nobody.
- The original mail comes back every night at 08:00 UTC, and whenever the `demo` service restarts.

## Set it up

You need a small Linux server with Docker (2 GB of memory is enough), and a domain that points to it.

```sh
mkdir cloud-mail-demo && cd cloud-mail-demo
curl -fsSLO https://raw.githubusercontent.com/Cloud-Mail-Mcp/cloud-mail-mcp/main/deploy/demo/compose.yml
cat > .env <<END
DOMAIN=demo.example.com
COMPOSE_PROFILES=https
DEMO_EMAIL=demo@example.com
DEMO_PASSWORD=$(openssl rand -hex 8)
END
docker compose up -d
grep DEMO_ .env
```

The last line shows the login for reviewers. After a minute, `docker compose logs demo` says "ready".

Behind a hosting panel or another proxy that already does HTTPS, leave `COMPOSE_PROFILES` out and
point the proxy at `127.0.0.1:8787` (or set `DEMO_BIND`).

- **Update:** `docker compose pull && docker compose up -d`
- **Start over, or change the login:** edit `.env`, then `docker compose down -v && docker compose up -d`
