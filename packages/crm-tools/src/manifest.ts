export interface CrmToolManifestEntry {
  operation: string;
  tool: string;
  description: string;
}

/**
 * Operations deliberately available to the private DSH runtime. Human-only,
 * system-only and website-intake operations are excluded at registration time
 * even if a future server accidentally publishes them in OpenAPI.
 */
export const crmToolManifest = [
  { operation: 'property.work.get', tool: 'crm_property_work_get', description: 'Read the selected property and instruction work summary. In a property conversation the server fixes this to that conversation’s immutable context.' },
  { operation: 'property.work.list', tool: 'crm_property_work_list', description: 'List one paginated collection of work for the selected property and instruction. In a property conversation the server fixes this to that conversation’s immutable context.' },
  { operation: 'record.create', tool: 'crm_record_create', description: 'Create one fixed-schema CRM business record for the current agency. Use the specific record kind and fields declared by the live contract. This writes shared CRM data.' },
  { operation: 'record.get', tool: 'crm_record_get', description: 'Read one shared CRM business record by its fixed kind and opaque id.' },
  { operation: 'record.list', tool: 'crm_record_list', description: 'List one fixed kind of shared CRM record using cursor pagination.' },
  { operation: 'record.update', tool: 'crm_record_update', description: 'Update one shared CRM record using its current expected revision. A conflict must be shown for resolution.' },
  { operation: 'record.archive', tool: 'crm_record_archive', description: 'Archive one shared business record while preserving its history.' },
  { operation: 'party.search', tool: 'crm_party_search', description: 'Search people, organisations and groups by indexed name, address or contact channel.' },
  { operation: 'person.merge.propose', tool: 'crm_person_merge_propose', description: 'Preview a duplicate merge. Staff must explicitly confirm it and names alone never justify merging.' },
  { operation: 'person.search', tool: 'crm_person_search', description: 'Search people by normalised name, email, telephone or address. Similar names are candidates only and must never be merged automatically.' },
  { operation: 'role.badges', tool: 'crm_role_badges', description: 'Read the current and historical role badges derived from relationships and requirements.' },
  { operation: 'property.parent.set', tool: 'crm_property_parent_set', description: 'Set or clear a property parent with a revision check. The CRM prevents hierarchy cycles.' },
  { operation: 'instruction.overlaps', tool: 'crm_instruction_overlaps', description: 'Check for overlapping sale or letting engagements before saving an instruction.' },
  { operation: 'match.explain', tool: 'crm_match_explain', description: 'Apply hard constraints and return explained requirement matches, unknown required facts and trade-offs. This never sends outbound messages.' },
  { operation: 'offer.amend', tool: 'crm_offer_amend', description: 'Record an offer amendment as new history without overwriting the original amount, conditions or evidence.' },
  { operation: 'offer.acknowledge', tool: 'crm_offer_acknowledge', description: 'Record the independent written-acknowledgement event for an offer.' },
  { operation: 'offer.notify_client', tool: 'crm_offer_notify_client', description: 'Record a client-notification event and response independently from offer acknowledgement.' },
  { operation: 'instruction.transition', tool: 'crm_instruction_transition', description: 'Progress an instruction after checking its prerequisites.' },
  { operation: 'offer.transition', tool: 'crm_offer_transition', description: 'Record a received, communicated or decided offer state with history.' },
  { operation: 'sale.progress', tool: 'crm_sale_progress', description: 'Progress a sale through contract and closing milestones.' },
  { operation: 'letting.progress', tool: 'crm_letting_progress', description: 'Progress a letting through checks, agreement and handover.' },
  { operation: 'task.transition', tool: 'crm_task_transition', description: 'Advance or close an existing shared CRM task.' },
  { operation: 'sale.fall_through', tool: 'crm_sale_fall_through', description: 'Record a sale fall-through and return its instruction to marketing without erasing transaction history.' },
  { operation: 'activity.note.propose', tool: 'crm_note_save_proposal', description: 'Prepare an exact note from this private chat for a named shared CRM record. Call only after a direct current-user instruction to save this specific note. The authenticated user must approve the bound proposal before it becomes shared data.' },

  { operation: 'email.draft.propose', tool: 'crm_email_draft_propose', description: 'Prepare a reply draft for a shared enquiry. An authenticated staff member may save the draft for copying or download. This never sends email.' },
  { operation: 'email.draft.get', tool: 'crm_email_draft_get', description: 'Read a saved CRM draft for copying.' },
  { operation: 'email.draft.list', tool: 'crm_email_draft_list', description: 'List saved drafts for a shared enquiry.' },

  { operation: 'document.search', tool: 'crm_document_search', description: 'Search authorised document metadata. Restricted content is not returned.' },
  { operation: 'document.extraction.status', tool: 'crm_document_extraction_status', description: 'Use only when staff supply the exact job and task IDs for their authorised open evidence task. Returns bounded selected facts with source provenance. Never treat extracted evidence as a compliance decision.' },
  { operation: 'retention_hold.create', tool: 'crm_retention_hold_create', description: 'Create an owner or administrator retention hold with its reason and scope.' },
  { operation: 'retention_hold.release', tool: 'crm_retention_hold_release', description: 'Prepare release of a retention hold under the live contract and role checks.' },
  { operation: 'privacy_operation.propose', tool: 'crm_privacy_operation_propose', description: 'Prepare a manual export, rectification, anonymisation or deletion proposal. Linked obligations and holds remain enforceable.' },
  { operation: 'recovery_export.create', tool: 'crm_recovery_export_create', description: 'Create an owner or administrator recovery export job without returning document contents to chat.' },
  { operation: 'recovery.restore.status', tool: 'crm_recovery_restore_status', description: 'Read recovery restore status and bounded diagnostics without returning document or database content.' },

  { operation: 'calendar.availability', tool: 'crm_calendar_availability', description: 'Check bounded availability for one explicit Google or Microsoft organiser calendar.' },
  { operation: 'calendar.propose', tool: 'crm_calendar_propose', description: 'Create a server-stored proposal to create, reschedule or cancel an appointment. State, attendees and notification consequences require a separate authenticated human confirmation.' },
  { operation: 'calendar.status', tool: 'crm_calendar_status', description: 'Read appointment sync status, external version and any visible conflict.' },
  { operation: 'integration.connection.status', tool: 'crm_connection_status', description: 'Read designated intake and calendar connection health, authorisation and visible pause state.' },
  { operation: 'integration.review.list', tool: 'crm_intake_review_list', description: 'List the shared intake review queue without returning restricted document content.' },
  { operation: 'integration.review.get', tool: 'crm_intake_review_get', description: 'Read one ambiguous identity, conflicting fact or malformed intake review item and its candidates.' },
  { operation: 'proposal.get', tool: 'crm_proposal_get', description: 'Read a user-bound proposal and its confirmation summary. This tool cannot confirm it.' },

  { operation: 'ledger.status', tool: 'crm_ledger_status', description: 'Read supporting-ledger activation, period locks and reconciliation status. The CRM remains supporting records rather than the official books.' },
  { operation: 'ledger.matter.balance', tool: 'crm_ledger_matter_balance', description: 'Read one client matter balance and its immutable supporting journal history.' },
  { operation: 'ledger.reconciliation.get', tool: 'crm_reconciliation_get', description: 'Read reconciliation totals, timing items, completeness and unresolved difference.' },
  { operation: 'ledger.bank_account.add', tool: 'crm_ledger_bank_account_add', description: 'Add a supporting bank account after the server verifies the opening position is zero.' },
  { operation: 'ledger.matter.add', tool: 'crm_ledger_matter_add', description: 'Create a fixed client matter for supporting-ledger allocation.' },
  { operation: 'ledger.activate', tool: 'crm_ledger_activate', description: 'Prepare or activate supporting accounting only when every verified opening balance is zero.' },
  { operation: 'ledger.statement.import', tool: 'crm_ledger_statement_import', description: 'Import extracted statement rows for mandatory review. Importing never posts money.' },
  { operation: 'ledger.statement.review_queue', tool: 'crm_ledger_review_queue', description: 'Read supporting statement review status and outstanding source rows. A human must review the evidence.' },
  { operation: 'ledger.statement.extraction_status', tool: 'crm_ledger_extraction_status', description: 'Read reviewed-generic statement extraction job status without exposing source document content.' },
  { operation: 'ledger.statement.review', tool: 'crm_ledger_statement_review', description: 'Approve or reject reviewed source rows and preserve extraction provenance.' },
  { operation: 'ledger.receipt.post', tool: 'crm_ledger_receipt_post', description: 'Post a reviewed receipt only when the deterministic single-matter match remains unambiguous.' },
  { operation: 'ledger.statement.mark_unallocated', tool: 'crm_ledger_mark_unallocated', description: 'Mark reviewed unidentified funds explicitly unallocated.' },
  { operation: 'ledger.journal.propose', tool: 'crm_ledger_journal_propose', description: 'Prepare a balanced supporting-journal proposal for direct owner or administrator confirmation.' },
  { operation: 'ledger.journal.post', tool: 'crm_ledger_journal_post', description: 'Post a balanced supporting journal under owner or administrator controls.' },
  { operation: 'ledger.journal.reverse', tool: 'crm_ledger_journal_reverse', description: 'Create a linked reversal while preserving the immutable original journal.' },
  { operation: 'ledger.period.lock', tool: 'crm_ledger_period_lock', description: 'Lock a supporting-ledger period under owner or administrator controls.' },
  { operation: 'ledger.period.reopen', tool: 'crm_ledger_period_reopen', description: 'Prepare or record an audited period reopening under owner or administrator controls.' },
  { operation: 'ledger.reconciliation.create', tool: 'crm_reconciliation_create', description: 'Create a reconciliation from reviewed complete bank evidence and expose timing items and differences.' },
  { operation: 'ledger.reconciliation.export', tool: 'crm_reconciliation_export', description: 'Create a stable, duplicate-detectable CSV and human-readable PDF supporting export batch.' },

  { operation: 'brochure.get', tool: 'crm_brochure_get', description: 'Read one CRM-backed brochure snapshot, issues and render status.' },
  { operation: 'brochure.list', tool: 'crm_brochure_list', description: 'List CRM-backed brochures for an instruction without mixing legacy estate records into the CRM master.' },
  { operation: 'brochure.approval.propose', tool: 'crm_brochure_approval_propose', description: 'Prepare final brochure approval after required facts are confirmed. An authenticated human must approve outside the AI path.' },
] as const satisfies readonly CrmToolManifestEntry[];

export type CrmToolOperation = typeof crmToolManifest[number]['operation'];
