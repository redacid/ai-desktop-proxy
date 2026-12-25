# Agents' vault

Give Claude Code, Codex and other agents accounts to work with, without pasting passwords into a chat. The agents
connect to the app over MCP; the app reads the accounts from a separate login on your Bitwarden or Vaultwarden
server, fills the password in, and sends the request itself.

An agent sees the names, addresses, usernames and notes of the accounts. It does not see the passwords. It learns how
to use the vault when it connects, so there is nothing to explain in each session.

## Prepare the account

A Vaultwarden server must be version 1.37.4 or newer: with older ones the Bitwarden CLI fails to unlock the vault.

1. Make a **new account** on the server, only for agents. Never use your own: everything in the account is available
   to every agent that has the vault's key.
2. Add a login for each service, with credentials made for agents and as few rights as possible: a token for one
   repository, a read-only user.
3. In each entry fill in:
    - **Website (URI)**: the service's address. Requests go only to the same scheme, host and port. Entries whose match
      detection is *Regular expression* or *Never* cannot be used with that address.
    - **Password**, or a custom field of the type *Hidden* (or *Text*) for tokens.
    - **Notes**: what the account is for, how to sign in (for example "header `PRIVATE-TOKEN` with the field `token`"),
      and what the agent must not do. Agents read the notes, so keep secrets out of them.
4. In the account's web vault open **Settings → Security → Keys** and view the **API key**: you need its
   `client_id` and `client_secret`.

To share entries you manage from another account, put them in an organization's collection and give the agents'
account read-only access to it.

## On the desktop

1. On the **API** tab turn **Local API** on, and find the **Agents' vault** card.
2. Enter the server address, the client ID and secret, and the account's master password, and press **Check and save**.
   When the Bitwarden CLI (`bw`) is missing, the app asks before installing it with npm into its own folder; Node.js 22
   or newer is needed. The settings are kept only if the vault opens.
3. Press **Add to Claude Code** and **Add to Codex**, once. The vault is added for all your projects. Restart the
   agents' sessions.

For Claude Code the app runs `claude mcp add-json` at user scope; the key stays in a file of the app that only you can
read. For Codex it adds a marked block at the end of `~/.codex/config.toml`, after a backup, and makes the file private,
as the block contains the key. **Update** appears when the address or key has changed; **Remove from …** takes out only
what the app added. A server named `vault` that you set up yourself is left alone.

For agents on other computers use **Copy command for Claude Code** and **Copy config for Codex**.

The secret and the master password are encrypted with the system keyring (GNOME Keyring or KWallet); without a keyring
the app does not store them. The app keeps its own `bw` data folder, so your own Bitwarden login in `bw`, the browser
or the desktop app is not used or changed.

An agent that runs commands on your computer runs them as you, so on the desktop the vault keeps passwords out of the
conversation, but it cannot lock a determined agent out of files and keyrings you can open yourself. Use the
agent's own permissions and sandbox for that, or run the vault in Kubernetes and connect the desktop agents to it.

## In Kubernetes

Create a Secret with the account's details and a key for the agents, then turn the vault on in the chart:

```bash
kubectl -n ai create secret generic agents-vault \
  --from-literal=client-id='user.…' \
  --from-literal=client-secret='…' \
  --from-literal=password='the master password' \
  --from-literal=mcp-key="$(openssl rand -hex 32)"
```

```yaml
vault:
  enabled: true
  url: https://vault.example.com
  existingSecret: agents-vault
```

The vault answers at `/mcp/vault` on the API's address, for example `https://api.example.com/mcp/vault`. The
**Agents' vault** card shows whether it opened, and copies the same settings for Claude Code and Codex, on any computer
that reaches the address. After changing the Secret, restart the pod.

Expose the address only over TLS: whoever has the key can use every account in the vault. Without Helm, set
`ADP_VAULT_URL`, `ADP_VAULT_CLIENT_ID`, `ADP_VAULT_CLIENT_SECRET`, `ADP_VAULT_PASSWORD` and `ADP_VAULT_KEY`.

### Agents in the pod

The image contains Claude Code and Codex. **Add to Claude Code** and **Add to Codex** on the card add the vault to them,
as on the desktop: once, kept in the volume. They connect inside the pod, so no ingress is needed. After changing
`mcp-key`, press **Update**. Both use the logins made on the API tab:

```bash
kubectl -n ai exec -it deploy/adp-ai-desktop-proxy -- sh -c 'cd /data && claude'
kubectl -n ai exec -it deploy/adp-ai-desktop-proxy -- sh -c 'cd /data && codex'
```

- Requests to the API (`/v1/...`) do not get the vault from these buttons; see
  [Programs that use the API](#programs-that-use-the-api).
- An agent that runs commands in the pod runs them as the app, and can read the vault's login from the app's
  environment. To keep the login out of its reach, run the agent in a pod of its own.
- The app cannot reach the configs of agents in other pods or on other computers. For them use **Copy command for Claude Code**
  and **Copy config for Codex**; inside the cluster replace the address with the Service's, for example
  `http://adp-ai-desktop-proxy-api.ai.svc:8879/mcp/vault`.

## Programs that use the API

A program that answers through the app's API, such as the n8n Assistant, an IDE or a chat, has no vault at first, although
Claude Code or Codex writes its answers. Turn on **Give the vault to API requests** on the card (`vault.apiRequests: true`
in the chart, or `ADP_VAULT_API_REQUESTS=true`). The program itself needs no setting. Then ask it: "Which accounts can you use?"

- **The API key now opens the vault too**: whoever has it can use every account through an agent. Give the key only to
  programs you trust with that.
- The program does not see or approve the vault's calls; they are in the app's output (the pod's log). Text that reaches
  the program, such as an e-mail or a web page, can mislead the agent, so leave `vault.autoApprove` off here.
- Only Claude Code and Codex get it. Gemini and requests passed straight to Anthropic (the
  [native route](api.md#claude-code-in-auto-mode)) do not.

## What agents can do

| Tool | What |
|---|---|
| `list_accounts` | The accounts with their addresses, usernames, notes and placeholders |
| `http_request` | Sends an HTTP request with placeholders filled in and returns the answer |
| `add_account` | Saves a new account; the app can generate the password |
| `add_account_template` | Saves an account without its secrets and returns a link, for you to fill them in |
| `update_account` | Changes the name, username, password, addresses, notes or custom fields |
| `add_ssh_key` | Makes an Ed25519 key pair, saves it and returns the public key; or saves an existing key |

The last four are there only when you let agents change the vault, see below.

Placeholders go in a header or the body: `{{username}}`, `{{password}}`, `{{basic}}` (username and password for a
`Basic` header) and `{{field:name}}` for a custom field. For example:

```json
{ "account": "GitLab", "url": "https://git.example.com/api/v4/projects", "headers": { "PRIVATE-TOKEN": "{{field:token}}" } }
```

Changes on the server show up within a minute; **Read again** on the card takes them at once.

## Letting agents change the vault

Turn on **Agents may add and change accounts and SSH keys** on the card (`vault.write: true` in the chart, or
`ADP_VAULT_WRITE=true`), and restart the agents' sessions. It is off by default. The agents' account needs write access
to entries shared through an organization; new entries go into the account's own vault.

- Generated passwords and private keys are not shown to the agent. A password, token or key the agent already has
  passes through the conversation when it saves it.
- **A new address** for an account that already has a secret waits for your approval in the app, because it lets the
  secret be sent there. So do a new name and the removal of an address, as you recognize the account by them. In the server build the question appears in the web interface; with no tab open it is refused.
- Agents cannot delete entries, but they can replace a password or the notes. Agents follow the notes of an entry, so
  look over notes an agent wrote.

### Templates to fill in

When only you can get the credentials, ask the agent: "make a template for X in the vault". It saves the name, the
addresses, notes on how to use the account, and empty fields, and gives you a link. Then:

1. Open the entry in Vaultwarden, signed in to the agents' account.
2. **Check the addresses**: agents can send what you type there, and nobody asks again. Compare them with the service's own site.
3. Fill in the empty fields and save. Agents can use the entry within a minute, or at once after **Read again**.

The credentials never pass through the conversation.

### Without approval

Where nobody is there to answer, as in a cluster, turn on **…without asking for approval** under that switch
(`vault.autoApprove: true` in the chart, or `ADP_VAULT_AUTO_APPROVE=true`; it needs `vault.write` too). Changes are then
made at once, and those that would have waited are written to the app's output (the pod's log) with what changed.

This removes the protection against sending a secret elsewhere: an agent misled by a web page or a file can add an
address to an account and send its password there. Keep only accounts with narrow rights in this vault, use tokens
rather than main passwords, and keep a backup of Vaultwarden.

## Limits

- Only HTTP requests: agents can store SSH keys but not connect with them yet; databases and login forms in a browser are not supported yet.
- Redirects are returned to the agent, not followed. Cookies are not shown.
- The password and the text and hidden custom fields (four characters or longer) are replaced with `[hidden]` in answers, also when encoded for a URL, JSON or base64.
  Tokens a service creates during the work are not known to the app and stay visible.
- The app does not enforce what the notes say. The rights of the credentials decide what an agent can do.
- Each request and change is written to the app's output (the pod's log) with the account, and for requests the method and address without the query.
- An answer longer than 100,000 characters is cut.
