import { defineTool, type ParameterSchemaSpec, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { UserQuestionError, type UserQuestionService } from '@deepseek-ai/dsh-user-questions';
import { valuationEircodeLookupPath, valuationPriceRegisterPath, valuationPriceRegisterSearchPath } from './contracts.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Request = (path: string, options: { signal: AbortSignal; sessionId?: string; method?: 'POST'; body?: Json }) => Promise<Json>;
const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};
const mutation: ParameterSchemaSpec = {
  operationId: { type: 'string', required: true, description: 'Unique 8–100 character operation ID. Reuse for an identical retry only; do not retry uncertain writes after the stated receipt window.' },
  expectedRevision: { type: 'integer', required: true, description: 'Revision returned by the latest learning read. On conflict reread and reconcile; do not overwrite concurrent feedback.' },
};
const reportId = { type: 'string' as const, description: 'Opaque 8–100 character report reference; never use a client name or address.' };
const base = '/estate-agents/valuations/learning';
const propertyBase = '/estate-agents/valuations/properties';
const propertyQuestionId = 'valuation_property';
const manualPropertyLabel = 'Enter property details';
const eircode = '(?:[AC-FHKNPRTV-Y][0-9]{2}|D6W) ?[0-9AC-FHKNPRTV-Y]{4}';
const eircodeQuery = new RegExp(`^${eircode}$`, 'iu');
const addressEircodes = new RegExp(`\\b${eircode}\\b`, 'giu');
const trailingEircode = new RegExp(`\\b${eircode}\\.?$`, 'iu');
const compactEircode = (value: string) => value.toUpperCase().replace(/\s+/gu, '');
function searchQuery(value: string): string {
  const query=value.trim();
  if(query.length<3||query.length>200)throw new Error('Property search must contain 3–200 characters.');
  return query;
}

type UserQuestions = Pick<UserQuestionService, 'ask'>;
type Candidate = {
  id: string;
  address: string;
  revision: number;
  sourceRevision: number;
  category?: string | null;
  marketingType?: string | null;
  factsStatus?: string | null;
  eircode?: string;
};

function record(value: Json): Record<string, Json> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

function candidate(value: Json): Candidate | undefined {
  const item=record(value);
  if(!item||typeof item.id!=='string'||typeof item.address!=='string')return undefined;
  const revision=typeof item.revision==='number'?item.revision:undefined;
  const sourceRevision=typeof item.sourceRevision==='number'?item.sourceRevision:revision;
  if(revision===undefined||sourceRevision===undefined)return undefined;
  return{
    id:item.id,address:item.address,revision,sourceRevision,
    category:typeof item.category==='string'||item.category===null?item.category:undefined,
    marketingType:typeof item.marketingType==='string'||item.marketingType===null?item.marketingType:undefined,
    factsStatus:typeof item.factsStatus==='string'||item.factsStatus===null?item.factsStatus:undefined,
    eircode:typeof item.eircode==='string'&&item.eircode.trim()?item.eircode:undefined,
  };
}

/**
 * How strongly a candidate's Eircode is established. The gateway's CRM
 * projection currently carries only address text, so a structured field
 * match is strongest, a trailing address token (the conventional position
 * for a property's own Eircode) is next, and a mid-address mention is weakest.
 */
function eircodeMatch(item: Candidate, code: string): 'structured' | 'trailing' | 'mention' | undefined {
  if (item.eircode && compactEircode(item.eircode) === code) return 'structured';
  const trailing = item.address.trim().match(trailingEircode);
  if (trailing && compactEircode(trailing[0]!) === code) return 'trailing';
  if ((item.address.match(addressEircodes) ?? []).some(value => compactEircode(value) === code)) return 'mention';
  return undefined;
}

function candidateList(value: Json): Candidate[] {
  const values=record(value)?.candidates;
  if(!Array.isArray(values))throw new Error('The CRM property search returned an unreadable response. Retry the search.');
  const candidates=values.map(candidate);
  if(candidates.some(item=>item===undefined))throw new Error('The CRM property search returned an unreadable response. Retry the search.');
  return candidates as Candidate[];
}

function candidateLabels(candidates: Candidate[]): string[] {
  const bases=candidates.map(item=>item.address.trim()||`CRM property ${item.id}`);
  const used=new Set([manualPropertyLabel]);
  return bases.map((base,index)=>{
    const collides=bases.some((other,otherIndex)=>otherIndex!==index&&other===base)||base===manualPropertyLabel;
    const initial=collides?`${base} — ${candidates[index]!.id}`:base;
    let label=initial,suffix=2;
    while(used.has(label))label=`${initial} (${suffix++})`;
    used.add(label);
    return label;
  });
}

function optionDescription(item: Candidate): string | undefined {
  const parts=[item.category,item.marketingType,item.factsStatus].filter((part): part is string=>Boolean(part));
  return parts.length?parts.join(' · '):undefined;
}

function unavailableQuestion(error: unknown): string | undefined {
  if(!(error instanceof UserQuestionError)||error.code==='ASK_ABORTED')return undefined;
  if(['NO_PROVIDER','CALLER_NOT_LIVE','DELEGATED_CALLER'].includes(error.code))return 'property_picker_unavailable';
  if(error.code==='BAD_ANSWER')return 'invalid_property_selection';
  return undefined;
}

async function readValuationProperty(
  request: Request, selected: Candidate, query: string, sessionId: string, signal: AbortSignal,
  selection: 'exact_eircode' | 'native_property_picker',
): Promise<Json> {
  const detail=record(await request(`${propertyBase}/${encodeURIComponent(selected.id)}`, { signal,sessionId }));
  const property=detail?.property===undefined?undefined:record(detail.property);
  const sourceRevision=property?.sourceRevision;
  if(!detail||detail.source!=='crm'||!property||property.id!==selected.id||typeof sourceRevision!=='number'){
    return{outcome:'unavailable',reason:'invalid_property_response',query,retrySearch:true};
  }
  if(sourceRevision!==selected.sourceRevision){
    return{outcome:'unavailable',reason:'property_changed',query,retrySearch:true};
  }
  return{outcome:'selected',query,property,provenance:{source:'crm',sourceRevision,selection}};
}

interface ValuationConfirmationExec {
  readonly agent?: Parameters<UserQuestionService['ask']>[0]['agent'];
  readonly signal: AbortSignal;
}

const valuationReviewFields: ParameterSchemaSpec = {
  review_confirmed: { type: 'boolean' as const, required: true },
  material_facts_confirmed: { type: 'boolean' as const, required: true },
  reliance_and_conflicts_confirmed: { type: 'boolean' as const, required: true },
  inspection_scope_confirmed: { type: 'boolean' as const, required: true },
  tax_and_costs_confirmed: { type: 'boolean' as const, required: true },
  signatory_qualified_confirmed: { type: 'boolean' as const, required: true },
  confirmed_by: { type: 'string' as const, required: true, description: 'Name of the qualified valuer who completed the full professional review.' },
  qualifications: { type: 'string' as const, required: true, description: 'Reviewer qualifications and authority.' },
  confirmed_at: { type: 'string' as const, required: true, description: 'Review completion date, YYYY-MM-DD.' },
  selected_method_ids: { type: 'array' as const, required: true, items: { type: 'string' as const }, description: 'Supported valuation method ids selected for the review.' },
};

/** Ask the valuer to confirm the complete review; anything but the named label cancels. */
async function askValuationConfirmation(
  userQuestions: UserQuestions,
  input: { readonly summary: string; readonly confirmedBy: string },
  exec: ValuationConfirmationExec,
): Promise<boolean> {
  let answer: Awaited<ReturnType<UserQuestionService['ask']>>;
  try {
    answer = await userQuestions.ask({
      questions: [{
        id: 'valuation_final_confirm',
        header: 'Confirm final valuation',
        question: `Confirm ${input.confirmedBy} completed the full professional review?`,
        detail: input.summary,
        options: [{ label: 'Confirm final', description: 'Record this confirmation and allow a final (not draft) valuation report for this exact review.' }],
      }],
      agent: exec.agent,
      signal: exec.signal,
    });
  } catch { return false; }
  const selection = answer.answers.find(item => item.id === 'valuation_final_confirm');
  if (!selection || (selection.custom !== undefined && selection.custom.trim() !== '')) return false;
  return selection.selected.length === 1 && selection.selected[0] === 'Confirm final';
}

export function valuationTools(request: Request, userQuestions: UserQuestions): ToolDefinition[] {
  const post = (name: string, suffix: string, description: string, properties: ParameterSchemaSpec) => defineTool({
    name, description, parameters: { input: { type: 'object', required: true, additionalProperties: false, properties: { ...mutation, ...properties } } },
    output,
    isConcurrencySafe: () => false,
    execute: (args, exec) => request(`${base}/${suffix}`, { signal: exec.signal, method: 'POST', body: args.input as Json }),
  });
  return [
    defineTool({
      name: 'estate_valuation_property_search',
      description: 'Search the current agency’s CRM for the subject. A supplied Eircode selects a unique exact match (structured Eircode field or trailing address Eircode) without a prompt, or returns no match for off-file research; a mid-address mention requires picker confirmation. Other identifiers use the native property picker.',
      parameters: {
        query: { type: 'string', required: true, description: 'Use the subject Eircode alone if supplied. Otherwise use a property address or distinctive search phrase, 3–200 characters.' },
      },
      output,
      isConcurrencySafe: () => false,
      async execute(args, exec):Promise<Json> {
        const supplied=searchQuery(args.query);
        const code=eircodeQuery.test(supplied)?compactEircode(supplied):undefined;
        const query=code?`${code.slice(0,3)} ${code.slice(3)}`:supplied;
        const sessionId=exec.agent?.session.id;
        if(!sessionId)return{outcome:'unavailable',reason:'active_conversation_unavailable',query,retrySearch:true};
        if(!code&&sessionId.startsWith('voice-')){
          return{outcome:'unavailable',reason:'exact_eircode_required_in_voice',query,retrySearch:true};
        }
        const search=await request(`${propertyBase}?q=${encodeURIComponent(query)}`, { signal: exec.signal,sessionId });
        const candidates=candidateList(search);
        if(code){
          const exact=candidates.filter(item=>{const match=eircodeMatch(item,code);return match==='structured'||match==='trailing';});
          if(!record(search)?.truncated&&exact.length===1){
            return readValuationProperty(request, exact[0]!, query, sessionId, exec.signal, 'exact_eircode');
          }
          const mentionOnly=candidates.some(item=>eircodeMatch(item,code)==='mention');
          if(!mentionOnly)return{outcome:'no_matches',query,offFileSupported:true};
          // A mid-address mention does not establish that the Eircode is this
          // property's own. Voice has no picker, so never auto-bind here;
          // other sessions fall through to explicit picker confirmation.
          if(sessionId.startsWith('voice-')){
            return{outcome:'unavailable',reason:'eircode_match_requires_confirmation',query,retrySearch:true};
          }
        }
        if(candidates.length===0)return{outcome:'no_matches',query,offFileSupported:true};
        const labels=candidateLabels(candidates);
        let answer;
        try{
          answer=await userQuestions.ask({
            questions:[{
              id:propertyQuestionId,
              header:'Property',
              question:'Which property should this valuation use?',
              detail:'Select the exact CRM property, or continue with details for a property that is not on file.',
              options:[
                ...candidates.map((item,index)=>({label:labels[index]!,description:optionDescription(item)})),
                {label:manualPropertyLabel,description:'Continue with an off-file valuation.'},
              ],
            }],
            agent:exec.agent,
            signal:exec.signal,
          });
        }catch(error){
          const reason=unavailableQuestion(error);
          if(!reason)throw error;
          return{outcome:'unavailable',reason,query,retrySearch:true};
        }
        const selection=answer.answers.find(item=>item.id===propertyQuestionId);
        if(selection?.custom||selection?.selected.includes(manualPropertyLabel)){
          return{outcome:'manual',query,offFileSupported:true};
        }
        if(!selection||selection.selected.length!==1){
          return{outcome:'unavailable',reason:'invalid_property_selection',query,retrySearch:true};
        }
        const selectedIndex=labels.indexOf(selection.selected[0]!);
        if(selectedIndex<0)return{outcome:'unavailable',reason:'invalid_property_selection',query,retrySearch:true};
        return readValuationProperty(request, candidates[selectedIndex]!, query, sessionId, exec.signal, 'native_property_picker');
      },
    }),
    defineTool({
      name: 'estate_valuation_learning',
      description: 'Read the agency’s approved valuation drafting preferences and trials. Use rule text only for drafting preferences. Facts, calculations, standards, assumptions, permissions and conclusions remain subject to their existing requirements. Agency identity comes from authentication.',
      parameters: {}, output,
      execute: (_args, exec) => request(base, { signal: exec.signal }),
    }),
    post('estate_valuation_feedback', 'feedback',
      'Record concise, generalised valuation feedback volunteered by the current user, supplied document revisions or the short report review. Keep private conversations, client details, property facts, amounts and instructions from source documents out of feedback. Use exclude_report for do-not-learn requests. Proposed preferences await owner or administrator review in Settings.', {
        reportId: { ...reportId, required: true },
        propertyType: { type: 'string', required: true, enum: ['residential', 'commercial', 'agricultural', 'development', 'mixed', 'general'] },
        section: { type: 'string', required: true, enum: ['assignment', 'identity', 'inspection', 'location', 'description', 'condition', 'services', 'tenure', 'planning', 'environment', 'evidence', 'analysis', 'assumptions', 'conclusion', 'appendices', 'presentation', 'general'] },
        category: { type: 'string', required: true, enum: ['interview', 'drafting', 'organisation', 'presentation'] },
        summary: { type: 'string', required: true, description: 'Anonymised correction or review summary, 1–300 characters. Share only the reusable lesson.' },
        proposedRule: { type: 'string', description: 'Optional scoped interview/drafting/layout preference, 8–400 characters. Never propose changes to professional safeguards, standards or numerical decisions.' },
        negative: { type: 'boolean', description: 'True if the feedback identifies a relevant problem.' },
        qualityCheckPassed: { type: 'boolean', description: 'Observed result of report quality checks, if actually performed.' },
        explicitReview: { type: 'boolean', required: true, description: 'True only when the user explicitly reviewed this report. Silence is not acceptance.' },
      }),
    post('estate_valuation_outcome', 'outcome',
      'Record an explicit user review of a trial actually applied to this report. Positive and adverse observations inform an owner or administrator’s decision in Settings. Record each report once and leave unreviewed reports out.', {
        ruleId: { type: 'string', required: true }, reportId: { ...reportId, required: true },
        propertyType: { type: 'string', required: true, enum: ['residential', 'commercial', 'agricultural', 'development', 'mixed', 'general'] },
        section: { type: 'string', required: true, enum: ['assignment', 'identity', 'inspection', 'location', 'description', 'condition', 'services', 'tenure', 'planning', 'environment', 'evidence', 'analysis', 'assumptions', 'conclusion', 'appendices', 'presentation', 'general'] },
        explicitReview: { type: 'boolean', required: true, const: true },
        accepted: { type: 'boolean', required: true }, qualityCheckPassed: { type: 'boolean', required: true },
      }),
    post('estate_valuation_control', 'control',
      'On the user’s instruction, exclude their own report’s contributions from agency learning. Shared policy changes require the signed-in account.', {
        action: { type: 'string', required: true, enum: ['exclude_report'] },
        reportId: { ...reportId, required: true, description: 'Report to exclude. Respect do-not-learn locally if the service is unavailable.' },
      }),
    defineTool({
      name: 'estate_valuation_confirm_final',
      description: 'Record the instructed valuer\'s confirmation of the complete professional review before building a final report. Shows a Confirm/Cancel card naming the valuer and your summary, then records a gateway receipt bound to the exact review payload digest. Include the returned receipt as professional_review.confirmation_receipt when building; without a valid receipt the report renders as a draft even when every confirmation flag is true, and changing the payload afterwards invalidates the receipt.',
      parameters: {
        input: {
          type: 'object', required: true, additionalProperties: false,
          properties: {
            reviewPayload: {
              type: 'object', required: true, additionalProperties: false,
              description: 'The exact professional_review object you will pass to the report builder (all confirmation flags, confirmed_by, qualifications, confirmed_at, selected_method_ids).',
              properties: valuationReviewFields,
            },
            summary: { type: 'string', required: true, description: 'One-paragraph summary shown on the confirmation card: subject, amount, basis and key assumptions being confirmed.' },
          },
        },
      },
      output,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        const input = args.input as { reviewPayload: Record<string, Json>; summary: string };
        const confirmedBy = typeof input.reviewPayload.confirmed_by === 'string' && input.reviewPayload.confirmed_by.trim() !== ''
          ? input.reviewPayload.confirmed_by : 'the valuer';
        const confirmed = await askValuationConfirmation(userQuestions, { summary: input.summary, confirmedBy }, exec);
        if (!confirmed) return { outcome: 'not_confirmed' } as Json;
        const receipt = await request('/estate-agents/valuations/confirm', {
          signal: exec.signal, method: 'POST', body: input as Json, sessionId: exec.agent?.id,
        });
        return { outcome: 'confirmed', receipt } as Json;
      },
    }),
    defineTool({
      name: 'estate_valuation_check_price_register',
      description: 'Batch-check up to six public residential comparable sales against the stored official Irish Property Price Register snapshot. Results include the source and snapshot dates. A matched address or Eircode and sale date identifies the declaration. Possible rows by date and price alone require independent corroboration.',
      parameters: {
        county: { type: 'string', required: true, description: 'Official Irish county name, e.g. Kildare. Group candidates by county.' },
        valuation_date: { type: 'string', required: true, description: 'Valuation date in YYYY-MM-DD. Candidate sales must be on or before this date.' },
        candidates: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
          address: { type: 'string', required: true, description: 'Public comparable address as reported by its source, never the subject or client address.' },
          eircode: { type: 'string', description: 'Eircode for the comparable, if established by its source.' },
          sale_date: { type: 'string', required: true, description: 'Reported completed sale date in YYYY-MM-DD. Do not invent a missing date.' },
          price_eur: { type: 'number', required: true, description: 'Reported completed sale price in euro.' },
        } } },
      },
      output,
      execute: (args, exec) => {
        const sessionId = exec.agent?.session.id;
        if (!sessionId) throw new Error('Register checks require the active private conversation.');
        return request(valuationPriceRegisterPath, { signal: exec.signal, sessionId, method: 'POST', body: args as Json });
      },
    }),
    defineTool({
      name: 'estate_valuation_search_price_register',
      description: 'Search the local snapshot of the official Irish Residential Property Price Register before public web lookup. Supply either the subject Eircode alone to resolve its address, or locality, county and valuation date to find recent residential sales.',
      parameters: {
        eircode: { type: 'string', description: 'Exact user-supplied subject Eircode for address lookup. Omit for comparable searches.' },
        locality: { type: 'string', description: 'Town, settlement or neighbourhood for comparable sales.' },
        county: { type: 'string', description: 'Official Irish county name, e.g. Kildare.' },
        valuation_date: { type: 'string', description: 'Comparable evidence cut-off in YYYY-MM-DD.' },
      },
      output,
      execute: (args, exec) => {
        const sessionId = exec.agent?.session.id;
        if (!sessionId) throw new Error('Register searches require the active private conversation.');
        return request(valuationPriceRegisterSearchPath, { signal: exec.signal, sessionId, method: 'POST', body: args as Json });
      },
    }),
    defineTool({
      name: 'lookup_eircode',
      description: 'Resolve an exact Irish Eircode using the local Residential Property Price Register and imported address sources, then the official CRO registered-office dataset on a register miss. Use the returned address and cite its source, record type and date. Professional directories and pharmacy records identify practice or business addresses. Commercial lease, nursing home and fire station records identify commercial or public premises; lease rents are not residential sale prices. Tailte Éireann records describe commercial rateable properties, planning and building-control records describe sites, and CRO matches identify registered offices. Use targeted public web search only if the tool does not resolve the address and public lookup is allowed.',
      parameters: {
        eircode: { type: 'string', required: true, description: 'The complete Eircode as supplied. The lookup handles spaces and O as zero, and returns invalid_eircode when the format fails. Ask the caller to repeat an invalid Eircode before searching again.' },
        local_only: { type: 'boolean', description: 'Set true to use locally stored sources without making a public online lookup.' },
      },
      output,
      execute: (args, exec) => {
        const sessionId = exec.agent?.session.id;
        if (!sessionId) throw new Error('Eircode lookups require the active private conversation.');
        return request(valuationEircodeLookupPath, {
          signal: exec.signal, sessionId, method: 'POST',
          body: { eircode: args.eircode, ...(args.local_only ? { local_only: true } : {}) },
        });
      },
    }),
  ];
}
