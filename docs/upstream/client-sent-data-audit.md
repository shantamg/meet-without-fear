
# Audit: client sends data the server already holds

Follow-up to decision 4, which made `POST /sessions/:id/reconciler/refinement/finalize` take only `offerId` and share
the server's stored suggestion. This is a targeted review of the session, sharing and AI routes, not an exhaustive
review of every endpoint.

## Routes

| # | Route | What the client sends | What the server already holds or could derive | Recommendation |
|---|---|---|---|---|
| 1 | `POST /sessions/:id/needs/consent` | `needIds` and `sharedTexts`: the text of each need that will be shared with the partner | The user's needs. `POST /sessions/:id/needs/share-preview` generates the texts but writes nothing. Consent checks only length and that the text does not carry private text; it does not check that the text is the one the preview generated. | **High priority, before beta.** Store the generated preview, or issue a server-side id or signature for it, and accept only need ids. Needs a schema or storage decision. |
| 2 | `POST /sessions/:id/reconciler/refinement/message` | `offerId`, conversation `messages`, and previously `proposedContent` | The offer's stored suggestion (since decision 4, the latest version the refinement chat proposed). The refinement conversation itself is not stored. | **Fixed for `proposedContent`:** the server uses its stored suggestion and mobile no longer sends the field. The `messages` history remains client-supplied. Store refinement turns if that history must also be trusted, since any version generated from it can later be shared. |
| 3 | `POST /sessions/:id/empathy/validate` and `POST /sessions/:id/feel-heard` | The validation decision and `feedback` text | The user may have saved a validation-feedback draft (`VALIDATION_FEEDBACK`), produced with the feedback coach. | For the partner-facing feedback, accept the saved draft's id and share the stored draft. Check whether every path through these routes has a stored draft first. |
| 4 | `POST /sessions/:id/empathy/resubmit` | The rewritten empathy `content` | The current empathy attempt. The server only compares the new text with the previous attempt to reject an unchanged one. | Require the rewrite to come from a stored AI refinement or saved draft if the rule that only AI-refined text reaches the partner applies here too. Not changed: product behavior needs confirmation. |
| 5 | `POST /sessions/:id/stage4/subchat/:subChatId/resolve` | `acceptedProposals` and `updatedProposals`, with description, needs, duration and measure of success, recorded as source `AI_SUBCHAT` | The sub-chat conversation. No check that the returned proposal matches text the AI generated was found in this handler. | Read the suggested proposals from stored server data by id, or record them as user-authored when the client supplies the text. Accepted new proposals are private drafts until shared; updates can change shared proposals. |
| 6 | `POST /sessions/:id/needs/capture` | Needs, descriptions, categories and `evidence` taken from an AI summary card | The conversation messages that the summary came from. | Capture needs on the server from its stored conversation, and let the client confirm stored proposals by id. Lower priority: capture does not itself share the needs. |
| 7 | `POST /sessions/:id/needs/apply-edits` | The edit `operations` produced by `POST /sessions/:id/needs/interpret-edit-request` | The user's needs. The interpreted plan is not stored. | Leave for now, or store the plan and apply it by id. These edits affect the user's own needs before sharing. |
| 8 | `POST /sessions/:id/needs/interpret-edit-request` | New `request`, `targetNeedId`, and `conversationHistory` | The session's main conversation and the user's needs. | Use server-stored history if the editing conversation is persisted; otherwise document that this private coaching history is client-held. |
| 9 | ``POST /sessions/:id/empathy/validation-feedback/refine` | New `message` and `history`. The mobile app puts the partner's empathy statement into the initial message. | The partner's revealed empathy statement and any saved feedback draft. | Load the partner statement on the server and send only the user's new message. Store coaching history if the client should not supply assistant turns. |
| 10 | `POST` and `GET /tts` | `text` to read aloud, plus voice options | Many of these texts are stored chat messages; some may be other content. | Accept a message id where the text is a stored message, and load it with the caller's permissions. This would also keep message text out of GET query strings. Mobile-native playback uses GET, so this needs a coordinated client change. |
| 11 | `POST /memories/confirm` and `POST /memories/:id/confirm-update` | The AI-formatted or AI-updated memory `content` and category | The existing memory for an update. Preview formatting results are not stored. | Leave: these are the user's own private memories, and the content is validated again. Store previews only if provenance matters. |
| 12 | `POST /inner-thoughts` and `POST /inner-work` | Optional `linkedAtStage` and `linkedTrigger` when linking a partner session | The session's current stage. | No change needed now: the server already accepts and drops both fields. Remove them from the shared and mobile contracts when convenient. |

## Already server-controlled

- `POST /sessions/:id/empathy/consent` carries consent only.
- `POST /sessions/:id/reconciler/share-offer/respond` shares the stored suggestion on accept. `shownSuggestionSha256` is only a conflict check.
- `POST /sessions/:id/reconciler/refinement/finalize` takes only `offerId` (decision 4).
- `POST /sessions/:id/stage4/close` lets the server write the summary.
- Sharing a Tending entry names the entry; the server reads the stored entry.
- `POST /sessions/:id/needs/confirm` sends need ids, with optional new corrections from the user.
