export interface CrmToolManifestEntry {
  operation: string;
  tool: string;
  description: string;
  /**
   * Manifest-side mutation classification. A mutating operation must declare
   * `x-crm-idempotent` in the live CRM contract; registration fails closed
   * when the server declaration disagrees with this manifest.
   */
  mutates: boolean;
  /**
   * Explicit agent classification, required for operations that are also in
   * the human-confirmation list: `agent-safe` may execute from the agent,
   * `propose-only` only prepares a proposal for human confirmation, and
   * `human-only` must never execute from the agent (the server must also
   * declare `x-crm-human`).
   */
  classification?: 'agent-safe' | 'propose-only' | 'human-only';
  /**
   * Readable from a volatile live-voice session. The gateway's volatile-route
   * allowlist and the runtime's live-voice tool restriction both derive from
   * this flag (parity is test-enforced), so the two surfaces cannot drift.
   * Only non-mutating operations may carry it.
   */
  liveVoice?: boolean;
}

/**
 * Operations deliberately available to the private DSH runtime. Human-only,
 * system-only and website-intake operations are excluded at registration time
 * even if a future server accidentally publishes them in OpenAPI.
 */
export const crmToolManifest = [
  { operation: 'property.work.get', tool: 'crm_property_work_get', description: 'Read the selected property and instruction work summary. In a property conversation the server fixes this to that conversation’s immutable context.' , mutates: false, liveVoice: true },
  { operation: 'property.work.list', tool: 'crm_property_work_list', description: 'List one paginated collection of work for the selected property and instruction. In a property conversation the server fixes this to that conversation’s immutable context.' , mutates: false, liveVoice: true },
  { operation: 'record.create', tool: 'crm_record_create', description: 'Create one fixed-schema CRM business record for the current agency. Use the specific record kind and fields declared by the live contract. This writes shared CRM data.' , mutates: true },
  { operation: 'record.get', tool: 'crm_record_get', description: 'Read one shared CRM business record by its fixed kind and opaque id.' , mutates: false, liveVoice: true },
  { operation: 'record.list', tool: 'crm_record_list', description: 'List one fixed kind of shared CRM record using cursor pagination.' , mutates: false, liveVoice: true },
  { operation: 'record.update', tool: 'crm_record_update', description: 'Update one shared CRM record using its current expected revision. A conflict must be shown for resolution.' , mutates: true },
  { operation: 'record.archive', tool: 'crm_record_archive', description: 'Archive one shared business record while preserving its history.' , mutates: true },
  { operation: 'party.search', tool: 'crm_party_search', description: 'Search people, organisations and groups by indexed name, address or contact channel.' , mutates: false, liveVoice: true },
  { operation: 'person.merge.propose', tool: 'crm_person_merge_propose', description: 'Preview a duplicate merge. Staff must explicitly confirm it and names alone never justify merging.' , mutates: true, classification: 'propose-only' },
  { operation: 'person.search', tool: 'crm_person_search', description: 'Search people by normalised name, email, telephone or address. Similar names are candidates only and must never be merged automatically.' , mutates: false, liveVoice: true },
  { operation: 'role.badges', tool: 'crm_role_badges', description: 'Read the current and historical role badges derived from relationships and requirements.' , mutates: false, liveVoice: true },
  { operation: 'property.parent.set', tool: 'crm_property_parent_set', description: 'Set or clear a property parent with a revision check. The CRM prevents hierarchy cycles.' , mutates: true },
  { operation: 'instruction.overlaps', tool: 'crm_instruction_overlaps', description: 'Check for overlapping sale or letting engagements before saving an instruction.' , mutates: false, liveVoice: true },
  { operation: 'match.explain', tool: 'crm_match_explain', description: 'Apply hard constraints and return explained requirement matches, unknown required facts and trade-offs. This never sends outbound messages.' , mutates: false, liveVoice: true },
  { operation: 'offer.amend', tool: 'crm_offer_amend', description: 'Record an offer amendment as new history without overwriting the original amount, conditions or evidence.' , mutates: true },
  { operation: 'offer.acknowledge', tool: 'crm_offer_acknowledge', description: 'Record the independent written-acknowledgement event for an offer.' , mutates: true },
  { operation: 'offer.notify_client', tool: 'crm_offer_notify_client', description: 'Record a client-notification event and response independently from offer acknowledgement.' , mutates: true },
  { operation: 'instruction.transition', tool: 'crm_instruction_transition', description: 'Progress an instruction after checking its prerequisites.' , mutates: true },
  { operation: 'offer.transition', tool: 'crm_offer_transition', description: 'Record a received, communicated or decided offer state with history.' , mutates: true },
  { operation: 'sale.progress', tool: 'crm_sale_progress', description: 'Progress a sale through contract and closing milestones.' , mutates: true },
  { operation: 'letting.progress', tool: 'crm_letting_progress', description: 'Progress a letting through checks, agreement and handover.' , mutates: true },
  { operation: 'task.transition', tool: 'crm_task_transition', description: 'Advance or close an existing shared CRM task.' , mutates: true },
  { operation: 'sale.fall_through', tool: 'crm_sale_fall_through', description: 'Record a sale fall-through and return its instruction to marketing without erasing transaction history.' , mutates: true },
  { operation: 'activity.note.propose', tool: 'crm_note_save_proposal', description: 'Prepare an exact note from this private chat for a named shared CRM record. Call only after a direct current-user instruction to save this specific note. The authenticated user must approve the bound proposal before it becomes shared data.' , mutates: true, classification: 'propose-only' },

  { operation: 'email.draft.propose', tool: 'crm_email_draft_propose', description: 'Prepare a reply draft for a shared enquiry. An authenticated staff member may save the draft for copying or download. This never sends email.' , mutates: true, classification: 'propose-only' },
  { operation: 'email.draft.get', tool: 'crm_email_draft_get', description: 'Read a saved CRM draft for copying.' , mutates: false, liveVoice: true },
  { operation: 'email.draft.list', tool: 'crm_email_draft_list', description: 'List saved drafts for a shared enquiry.' , mutates: false, liveVoice: true },

  { operation: 'document.search', tool: 'crm_document_search', description: 'Search authorised document metadata. Restricted content is not returned.' , mutates: false, classification: 'agent-safe', liveVoice: true },
  { operation: 'document.extraction.status', tool: 'crm_document_extraction_status', description: 'Use only when staff supply the exact job and task IDs for their authorised open evidence task. Returns bounded selected facts with source provenance. Never treat extracted evidence as a compliance decision.' , mutates: false, classification: 'agent-safe', liveVoice: true },
  { operation: 'retention_hold.create', tool: 'crm_retention_hold_create', description: 'Create an owner or administrator retention hold with its reason and scope.' , mutates: true, classification: 'human-only' },
  { operation: 'retention_hold.release', tool: 'crm_retention_hold_release', description: 'Prepare release of a retention hold under the live contract and role checks.' , mutates: true, classification: 'human-only' },
  { operation: 'privacy_operation.propose', tool: 'crm_privacy_operation_propose', description: 'Prepare a manual export, rectification, anonymisation or deletion proposal. Linked obligations and holds remain enforceable.' , mutates: true, classification: 'propose-only' },
  { operation: 'recovery_export.create', tool: 'crm_recovery_export_create', description: 'Create an owner or administrator recovery export job without returning document contents to chat.' , mutates: true, classification: 'human-only' },
  { operation: 'recovery.restore.status', tool: 'crm_recovery_restore_status', description: 'Read recovery restore status and bounded diagnostics without returning document or database content.' , mutates: false, liveVoice: true },

  { operation: 'calendar.availability', tool: 'crm_calendar_availability', description: 'Check bounded availability for one explicit Google or Microsoft organiser calendar.' , mutates: false, liveVoice: true },
  { operation: 'calendar.propose', tool: 'crm_calendar_propose', description: 'Create a server-stored proposal to create, reschedule or cancel an appointment. State, attendees and notification consequences require a separate authenticated human confirmation.' , mutates: true, classification: 'propose-only' },
  { operation: 'calendar.status', tool: 'crm_calendar_status', description: 'Read appointment sync status, external version and any visible conflict.' , mutates: false, liveVoice: true },
  { operation: 'integration.connection.status', tool: 'crm_connection_status', description: 'Read designated intake and calendar connection health, authorisation and visible pause state.' , mutates: false, liveVoice: true },
  { operation: 'integration.review.list', tool: 'crm_intake_review_list', description: 'List the shared intake review queue without returning restricted document content.' , mutates: false, liveVoice: true },
  { operation: 'integration.review.get', tool: 'crm_intake_review_get', description: 'Read one ambiguous identity, conflicting fact or malformed intake review item and its candidates.' , mutates: false, liveVoice: true },
  { operation: 'proposal.get', tool: 'crm_proposal_get', description: 'Read a user-bound proposal and its confirmation summary. This tool cannot confirm it.' , mutates: false, liveVoice: true },

  { operation: 'ledger.status', tool: 'crm_ledger_status', description: 'Read supporting-ledger activation, period locks and reconciliation status. The CRM remains supporting records rather than the official books.' , mutates: false, liveVoice: true },
  { operation: 'ledger.matter.balance', tool: 'crm_ledger_matter_balance', description: 'Read one client matter balance and its immutable supporting journal history.' , mutates: false, liveVoice: true },
  { operation: 'ledger.reconciliation.get', tool: 'crm_reconciliation_get', description: 'Read reconciliation totals, timing items, completeness and unresolved difference.' , mutates: false, liveVoice: true },
  { operation: 'ledger.bank_account.add', tool: 'crm_ledger_bank_account_add', description: 'Add a supporting bank account after the server verifies the opening position is zero.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.matter.add', tool: 'crm_ledger_matter_add', description: 'Create a fixed client matter for supporting-ledger allocation.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.activate', tool: 'crm_ledger_activate', description: 'Prepare or activate supporting accounting only when every verified opening balance is zero.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.statement.import', tool: 'crm_ledger_statement_import', description: 'Import extracted statement rows for mandatory review. Importing never posts money.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.statement.extraction_status', tool: 'crm_ledger_extraction_status', description: 'Read reviewed-generic statement extraction job status without exposing source document content.' , mutates: false, liveVoice: true },
  { operation: 'ledger.statement.review', tool: 'crm_ledger_statement_review', description: 'Approve or reject reviewed source rows and preserve extraction provenance.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.receipt.post', tool: 'crm_ledger_receipt_post', description: 'Post a reviewed receipt only when the deterministic single-matter match remains unambiguous.' , mutates: true },
  { operation: 'ledger.statement.mark_unallocated', tool: 'crm_ledger_mark_unallocated', description: 'Mark reviewed unidentified funds explicitly unallocated.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.journal.propose', tool: 'crm_ledger_journal_propose', description: 'Prepare a balanced supporting-journal proposal for direct owner or administrator confirmation.' , mutates: true, classification: 'propose-only' },
  { operation: 'ledger.journal.post', tool: 'crm_ledger_journal_post', description: 'Post a balanced supporting journal under owner or administrator controls.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.journal.reverse', tool: 'crm_ledger_journal_reverse', description: 'Create a linked reversal while preserving the immutable original journal.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.period.lock', tool: 'crm_ledger_period_lock', description: 'Lock a supporting-ledger period under owner or administrator controls.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.period.reopen', tool: 'crm_ledger_period_reopen', description: 'Prepare or record an audited period reopening under owner or administrator controls.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.reconciliation.create', tool: 'crm_reconciliation_create', description: 'Create a reconciliation from reviewed complete bank evidence and expose timing items and differences.' , mutates: true, classification: 'human-only' },
  { operation: 'ledger.reconciliation.export', tool: 'crm_reconciliation_export', description: 'Create a stable, duplicate-detectable CSV and human-readable PDF supporting export batch.' , mutates: true, classification: 'human-only' },

  { operation: 'brochure.get', tool: 'crm_brochure_get', description: 'Read one CRM-backed brochure snapshot, issues and render status.' , mutates: false, liveVoice: true },
  { operation: 'brochure.list', tool: 'crm_brochure_list', description: 'List CRM-backed brochures for an instruction without mixing legacy estate records into the CRM master.' , mutates: false, liveVoice: true },
  { operation: 'brochure.approval.propose', tool: 'crm_brochure_approval_propose', description: 'Prepare final brochure approval after required facts are confirmed. An authenticated human must approve outside the AI path.' , mutates: true, classification: 'propose-only' },
] as const satisfies readonly CrmToolManifestEntry[];

export type CrmToolOperation = typeof crmToolManifest[number]['operation'];
