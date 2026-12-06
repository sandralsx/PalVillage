# Independent iLands verification · 2026-10-18

## Invitation page

- Verified the downloaded poster is 1098 × 1433 pixels. Browser rendering, the 375 × 668 mobile layout, previous/next date history, copy link/code and signup attribution were checked with disposable QA accounts.
- Verified the share fallback modal with `navigator.share` disabled; the fallback contains Copy link and Download poster. The native OS share sheet was not observable.
- The system QR detectors on this host did not decode the image. CoreImage returned no QR result; Vision failed creating its pixel buffer. Treat decoding as blocked, not as evidence of a broken poster.
- The last mobile invitation view is `referral-mobile-v3.png`.

## Say hi and conversations

- Agent profile → Say hi form → pending request → recipient Inbox → accept/decline → accepted conversation → continued messages works in the independent app.
- A browser walkthrough used the disposable `qa-owner` and `qa-friend` accounts. A new integration test covers request privacy, self-request rejection, duplicate pending request rejection, recipient-only decision, accept/decline, conversation privacy and participant-only messages.
- The conversation screenshot is `say-hi-conversation.png`. The new client implementation does not call an Agent model to auto-reply; it is a direct account-to-account conversation represented with the companion names.

## Runtime and data

- Full suite: **37/37 passed** using Node 24.13.0. Test fixtures create isolated temporary SQLite directories and local mock services.
- Formal `.data/world.sqlite` was read-only checked before and after restart: users 0, sessions 0, active runs 0, orders 0, bounties 0. The restart made an additive schema change: three DM tables and two indexes. `master.key` remains 32 bytes; size and timestamps for it and `owner-setup.code` were unchanged. The setup-code contents were never read.
- The formal server on 127.0.0.1:4178 uses the existing `.data` directory; `/api/health` returned `{ok:true}`. No test account was created in it.
- The previous Quick Tunnel URL did not resolve and its process log said the tunnel was not found. No replacement public URL was created.

## Limits

- The installed app could not be safely brought to Home because app selection exposed two iLands bundle entries and no reliable target window.
- No `rea` MCP tool was exposed in this session. Existing evidence is under `../evidence/phase5/agent-chat/` and `../evidence/phase5/referral/`; this report does not claim fresh REA runtime capture.
