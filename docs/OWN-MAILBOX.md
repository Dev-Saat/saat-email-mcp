# Full access to each member’s own mailbox

Use `compose.owners.yaml` for one HTTP endpoint with individual OAuth logins.
Each mailbox ID must equal its owner's login ID. An administrator assigns IDs and
links the corresponding IMAP and SMTP credentials. Never reuse an ID for a different person.

This profile enables `OWN_MAILBOX_ONLY=true`. It rejects shared tokens, static tokens,
unmapped users, shared OAuth app mappings, multiple accounts per login and revoked clients.
A missing policy file grants no access. Health checks expose only status. The profile
excludes stdio and multi-tenant endpoints. Standard upstream deployments are unchanged
when the flag is unset.

## Prepare a new deployment

1. Build from this fork on a Docker Compose host. Use a dedicated service account.
   The image runs as the Node user (UID 1000). Give it write access to the data
   directory and read access to the separate key directory. Keep both outside
   the checkout and the Docker build context. Use a private shell for setup.
2. Set the paths and public HTTPS origin for the service. Use fresh directories.
   Generate a separate random server token once and store it in the host secret
   manager. Supply it as `AUTH_TOKEN` for every Compose command. The server still
   requires it at startup, but this profile rejects it as a login.

   ```sh
   umask 077
   export MAIL_DATA_DIR="$HOME/.local/share/mail-owners"
   export MAIL_KEY_DIR="$HOME/.config/mail-owner-keys"
   export PUBLIC_URL=https://mail.example.org
   mkdir -p "$MAIL_DATA_DIR" "$MAIL_KEY_DIR"
   # First installation only. Never overwrite existing keys.
   (set -C; openssl rand -hex 32 > "$MAIL_KEY_DIR/oauth")
   (set -C; openssl rand -hex 32 > "$MAIL_KEY_DIR/mail")
   export COMPOSE_FILE=compose.owners.yaml
   docker compose build
   ```

3. Create `accounts.json` in the data directory. Replace the example values locally.
   Add one object per owner inside the array. Check that IMAP user, SMTP user and
   defaultFrom are the same person's address. Use your provider's mail host.
   Forward-only addresses have no mailbox credentials.

   ```json
   {
     "version": 1,
     "accounts": [
       {
         "id": "alice",
         "label": "Alice",
         "imap": {
           "host": "mail.provider.example",
           "port": 993,
           "tls": true,
           "user": "alice@example.org",
           "pass": "REPLACE"
         },
         "smtp": {
           "host": "mail.provider.example",
           "port": 465,
           "tls": true,
           "user": "alice@example.org",
           "pass": "REPLACE"
         },
         "mail": {
           "defaultFrom": "alice@example.org",
           "sentFolder": "Sent",
           "draftsFolder": "Drafts"
         }
       }
     ]
   }
   ```

4. Encrypt passwords before starting. The CLI prints the name of its plaintext
   backup. After verifying encryption, secure or remove that backup before normal
   operations. Keep recovery copies of the keys separate from the data.

   ```sh
   docker compose run --rm mail secrets encrypt
   docker compose run --rm mail clients add alice --for chatgpt
   docker compose run --rm mail clients list
   docker compose up -d
   ```

   Repeat the add command for each unique mailbox ID. Give each owner their
   separate, one-time-displayed OAuth credentials privately. The new login gets
   `full` for its own ID. Existing logins retain their original preset. For
   an existing owner, back up the private configuration, stop the service and
   review the matching entry in `clients.json` before restarting. Preserve revocations
   and use a fresh OAuth secret and state file when migrating from shared logins.
   Each enabled entry should look like this.

   ```json
   {
     "id": "alice",
     "status": "active",
     "match": { "oauthUser": "alice" },
     "accounts": ["alice"],
     "preset": "full"
   }
   ```

5. Route the HTTPS origin to loopback port 3220, including OAuth discovery and
   callback routes. In ChatGPT, add a custom MCP server at the origin plus
   `/mcp`, select OAuth, and have each person sign in separately. Keep confirmation
   enabled for sending and deletion. This profile permits immediate sends and
   permanent deletion when invoked. It does not use a server approval queue.

## Check before rollout

Use two test accounts. Each login must see exactly one entry in `list_accounts`.
Verify reads with the account omitted, then use test drafts, attachments and a
controlled test recipient. Check the From address and Sent folder. Verify that
specifying the other ID fails for reads, writes and settings. To turn off access,
run `docker compose run --rm mail clients revoke alice` with the correct ID.
To suspend the entire service use `docker compose down`. Keep the data and key
directories. Do not restart with the isolation flag removed.
