# Forgot your password

Whoever runs the server can give any login a new password. It takes access to the server's files,
not to the admin panel:

1. In the server's data folder, make a file named **`reset-password.txt`** with the email address
   you sign in with on the first line.
2. Restart Cloud Mail MCP.
3. Open `reset-password.txt` again. It now holds a new password, and every browser and app signed
   in as that person has been signed out.
4. Sign in with the new password, choose your own under **Settings → Your password**, then delete
   the file.

If the email address matches nobody, the file says so and nothing changes. Once the file holds a
password, restarting again doesn't reset it a second time.

## Where the data folder is

| Install                                                   | Data folder                                        |
| --------------------------------------------------------- | -------------------------------------------------- |
| [Enhance](enhance.md), [cPanel, Plesk](shared-hosting.md) | `cloud-mail-mcp-data` in the website's home folder |
| Docker (the installer, or a [panel](panels.md))           | `/data` in the `cloud-mail-mcp` container          |

**Enhance:** in **File Manager**, open `cloud-mail-mcp-data`, create `reset-password.txt`, type your
email address and save. Then restart the worker process (Node.js app → the process → **Restart**),
and open the file again.

**Docker installer:** in the `cloud-mail-mcp` folder,

```bash
echo you@example.com | docker compose exec -T mailmcp sh -c 'cat > /data/reset-password.txt'
docker compose restart mailmcp
docker compose exec mailmcp cat /data/reset-password.txt
```

In a panel (Easypanel, Coolify, Portainer…), create the file in the container's `/data` volume with
the panel's file browser or console, then restart the app.

## Changing your password

Signed in, go to **Settings → Your password**. You need your current password; the new one needs at
least 10 characters. Other browsers and apps signed in as you are signed out; the one you're using
stays in.
