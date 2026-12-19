# Favor Tokens

A Discord bot for a private friend-group server implementing an untaxed, escrow-backed favor token economy with bounties, 1v1 wagers, perks, Group Bonus votes, dispute resolution, pair-capped seasonal titles, privacy-preserving ledger logging, and automated SQLite backups.

## Features (Season 1 Spec)

- **Escrow & Debt Floor**: Starting grant of `5` tokens (`JOIN_GRANT`), debt floor of `-2` (`DEBT_FLOOR`), untaxed 1-for-1 transfers, `available = balance - locked`.
- **Append-Only Ledger**: Every balance mutation writes one append-only row in `ledger_events` (enforced by SQLite triggers) and balances reconstruct 100% from `ledger_events`. Verified on startup and via `/favor admin-audit`.
- **Trade & Wager State Machines**: Transactional `better-sqlite3` state transitions with persistent `favor:<action>:<id>` buttons that survive restarts, idempotent double-click handling, 1-minute tick processor, and one-time reminders before every silence-means-yes auto-action.
- **Privacy**: Private favors DM the target (with Discord 50007 fallback + "Switch to Public" button), stay in `/favor inbox`, log only `"Private Favor Completed - X tokens"` to `#favor-ledger`, never log private text to stdout/logs, and expose private dispute evidence only ephemerally to eligible voters via **View Evidence**.
- **Voting & Group Bonuses**: Quorum-based 48h votes excluding involved parties, soft cap (`12`) and Manila monthly cap (`2`, configurable or `null` to disable) checked at proposal and resolution.
- **Perks**: Configured in `perks.json` with per-person Asia/Manila cooldowns; `set-nickname-1-week` respects opt-out and role hierarchy and reverts automatically after 7 days.
- **Seasons & Lifecycle**: Pair-capped Most Favors Completed (unordered pair per Manila-week, unique-requestor tie-breaker), Most Tokens Burned (perks only), double-confirmed idempotent `/favor season-reset`, `guildMemberRemove` cleanup hook, Season 2 daily telemetry snapshots, and daily SQLite backups (last 14 kept).

---

## 1. Discord Developer Portal Setup

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Copy the **Application ID** (this is your `CLIENT_ID`).
3. Open the **Bot** tab:
   - Click **Reset Token** and copy the token (this is your `DISCORD_TOKEN`).
   - Under **Privileged Gateway Intents**:
     - **ENABLE** `SERVER MEMBERS INTENT` (`GuildMembers` — required for the member leave hook and eligible voter counts).
     - **DO NOT enable** `MESSAGE CONTENT INTENT` (not needed and not requested by the bot).
4. Open **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions:
     - `View Channels`
     - `Send Messages`
     - `Embed Links`
     - `Read Message History`
     - `Manage Nicknames` (required for the `set-nickname-1-week` perk)
   - Open the generated invite URL and add the bot to your private friend-group server.

### Server Channel & Role Setup

1. Create a `#favor-ledger` channel:
   - Deny `Send Messages` and `Create Public/Private Threads` for `@everyone`.
   - Allow `View Channel`, `Send Messages`, and `Embed Links` for the bot role (bot-write-only).
2. Position the bot's role **above** regular member roles if you want `set-nickname-1-week` to work on them (Discord never allows renaming the server owner or roles equal/above the bot).
3. Enable **Developer Mode** in Discord (`Settings → Advanced → Developer Mode`) and copy:
   - Server ID → `GUILD_ID`
   - `#favor-ledger` Channel ID → `LEDGER_CHANNEL_ID`
   - Admin Role ID → `ADMIN_ROLE_ID`

---

## 2. Local Setup & Running

Requirements: **Node.js 20+** (tested on Node 22).

```bash
git clone https://github.com/Auroriana/Favor-Tokens.git
cd Favor-Tokens
npm install
cp .env.example .env
# Edit .env with your DISCORD_TOKEN, CLIENT_ID, GUILD_ID, LEDGER_CHANNEL_ID, ADMIN_ROLE_ID
```

Edit `perks.json` before launch if you want to customize perks, costs, or cooldowns. Economy constants live exclusively in `src/config.ts`.

### Commands

```bash
# Run unit & state-machine tests
npm test

# Type-check and compile TypeScript to dist/
npm run build

# Register /favor slash commands to GUILD_ID (also runs automatically on bot startup)
npm run deploy

# Start in development (tsx)
npm run dev

# Start compiled production build
npm start
```

---

## 3. Commands Reference (`/favor`)

| Command | Visibility | Description |
| --- | --- | --- |
| `/favor request user amount description private` | Public or Ephemeral (if private) | Direct favor; locks requestor escrow immediately. |
| `/favor bounty amount description` | Public | Open bounty; first eligible member to press Claim takes it. |
| `/favor wager user amount description` | Public | 1v1 bet; creator stake locks on post, opponent stake locks on accept. |
| `/favor perk name [target]` | Public | Burn tokens for a perk from `perks.json`. |
| `/favor bonus user reason` | Public | Propose a `+1` Group Bonus 48h vote. |
| `/favor inbox` | Ephemeral | Source of truth for your pending, active, and awaiting-action trades/wagers with action buttons. |
| `/favor balance` | Ephemeral | Shows balance, locked escrow, available balance, DM status, monthly bonuses, and lockout timer. |
| `/favor leaderboard` | Public | Current season titles (pair-capped favors, perk burns) and raw stats. |
| `/favor setup` | Ephemeral | Sends a test DM, records DM status, and lets you toggle nickname perk opt-out. |
| `/favor help` | Ephemeral | Interactive 4-tab quick guide (Overview, How Deals Work, Perks & Bonuses, Rules & Limits). |
| `/favor season-reset` | Ephemeral (Admin only) | Double-confirmed, idempotent season snapshot & reset; announces winners in `#favor-ledger`. |
| `/favor admin-audit` | Ephemeral (Admin only) | Ledger consistency check, reciprocal/net-zero pair flags, unusual title activity, and telemetry. Never posts publicly. |

---

## 4. Deployment

### Option A: Docker

```bash
docker build -t favor-tokens .
docker run -d \
  --name favor-tokens \
  --restart unless-stopped \
  --env-file .env \
  -e DB_PATH=/app/data/favor-tokens.db \
  -e BACKUP_DIR=/app/data/backups \
  -v favor_tokens_data:/app/data \
  favor-tokens
```

### Option B: systemd (Linux VPS / Raspberry Pi)

1. Build on the server (e.g. in `/opt/favor-tokens`):
   ```bash
   npm ci && npm run build
   ```
2. Place your `.env` in `/opt/favor-tokens/.env` (chmod `600`) and create `/opt/favor-tokens/data`.
3. Copy `deploy/favor-tokens.service` to `/etc/systemd/system/favor-tokens.service`, adjust user/paths if needed, then:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now favor-tokens
   sudo journalctl -u favor-tokens -f
   ```

---

## 5. Backups & Recovery

- **Automated daily backups**: Once per Asia/Manila calendar day, the background tick runs SQLite's online backup API (`better-sqlite3`'s `db.backup()`) into `BACKUP_DIR` (default `./data/backups`) as `favor-tokens-YYYY-MM-DD.db`, retaining the **last 14** files and pruning older ones.
- **Restoring from a backup**:
  1. Stop the bot (`systemctl stop favor-tokens` or `docker stop favor-tokens`).
  2. Back up the current database files (`favor-tokens.db`, `favor-tokens.db-wal`, `favor-tokens.db-shm`).
  3. Remove the `-wal` and `-shm` files and copy the chosen `data/backups/favor-tokens-YYYY-MM-DD.db` over `DB_PATH`.
  4. Start the bot — it automatically runs `verifyConsistency()` on startup and logs the result.

---

## 6. Assumptions

Where the spec left minor implementation details open, the simplest consistent choice was made:

1. **Slash command registration on boot**: Guild slash commands are registered automatically on `ClientReady` (and can also be registered manually via `npm run deploy`) so updates to `perks.json` take effect immediately on restart.
2. **Perks cannot burn into debt**: Perks require `available >= cost` (so balance stays `>= 0`), reserving the `-2` debt floor for favors, bounties, and wagers.
3. **Nickname perk input via modal**: To keep `/favor perk` options strictly `name` and `[target]`, redeeming `set-nickname-1-week` opens a Discord Modal asking for the new nickname (1–32 chars) after pre-checking balance, cooldown, opt-out, and role hierarchy. If a second nickname perk is applied before the first 7-day timer expires, the original pre-perk nickname is preserved for the final revert.
4. **Dispute vote resolution (3-way)**: For trade disputes (`completed` / `flaked` / `void`) and wager disputes (`creator_wins` / `opponent_wins` / `void`), an option wins if quorum is met (`>= VOTE_QUORUM`) and it has strictly more votes than every other option; any tie or below-quorum vote resolves to `Void` (full refund, no penalty).
5. **Cancelled-after-start and titles**: When a requestor cancels after start, the acceptor is paid in full, but only `completed`, `auto_completed`, and `resolved_completed` trades count toward the "Most Favors Completed" title.
6. **Season reset blockers**: `/favor season-reset` checks non-terminal `trades`, non-terminal `wagers`, and open `votes`, refusing the reset until all are settled.
7. **Rejoining after leaving**: If a member leaves (archiving their row and zeroing their balance via `leave_debt_forgiven` or `leave_balance_removed`) and later rejoins in the same season, they are unarchived without re-minting `JOIN_GRANT` to prevent leave/rejoin token farming; if they rejoin in a later season where they have not yet received a join grant, `JOIN_GRANT` is minted.
8. **Private dispute vote channel**: When a private favor is disputed, the public dispute vote (with all task text and parties redacted behind the eligible-voter-only ephemeral **View Evidence** button) is posted in the channel where `/favor request` was originally invoked (falling back to `LEDGER_CHANNEL_ID` if unavailable).
9. **Unique-requestor tie-breaker scope**: For "Most Favors Completed", the unique-requestor tie-breaker counts distinct requestors across the member's pair-capped counted favors in the current season.
10. **Reminder delivery fallback**: Before auto-actions fire (24h before 48h windows, 6h before the 24h flake window), the bot sends a one-time DM; if the user's DMs are disabled and the item is public, it pings them in the item's channel (private items never ping publicly).