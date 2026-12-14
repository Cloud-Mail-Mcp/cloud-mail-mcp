# Run a demo server

A public Cloud Mail MCP filled with made-up mail. App store reviewers (Apple and Microsoft) need a login that works, and visitors can look around without installing anything.

In demo mode:

- **No real mail.** The mailboxes live in the server's memory. They connect to no mail server, and no real mailbox can be added.
- **Nothing is sent out.** Mail from one demo mailbox to another arrives there; mail to anyone else goes nowhere.
- **The demo login can't change anything** except the demo mail: no settings, mailboxes or AI agents.
- **It cleans itself.** The original mail comes back every night at 08:00 UTC and whenever the server restarts.

Use a **separate website and an empty database**. Demo mode refuses to start on a server that has a real mailbox.

## On Enhance

1. Follow the [Enhance guide](enhance.md) up to step 3, with the branch **`dist-edge`**.
2. In step 3, add `--demo` to the startup command:

   ```
   node server.mjs --host 0.0.0.0 --port 3000 --demo
   ```

3. Open the website and connect the empty database (step 4, points 1 to 3). Skip the setup wizard: the demo sets itself up.
4. In **File Manager**, open **`cloud-mail-mcp-data/demo-login.txt`**. That's the login to give to reviewers, together with the website's address.

To get a new password, delete that file and restart the worker process.

## With Docker

Set `CLOUD_MAIL_MCP_DEMO=true` in the environment of the `cloud-mail-mcp` container. The login is in `/data/demo-login.txt`.
