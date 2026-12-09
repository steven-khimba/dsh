import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions';
import { apply, estateValuationTools } from '../packages/estate-agents/src/index.js';

const exec = { signal: new AbortController().signal, agent: { session: { id: 'session-1' } } } as any;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('checks all residential comparables in a single active-session register request', async () => {
  const request = vi.fn(async () => ({ checks: [] }));
  const tool = estateValuationTools({ ask: vi.fn() }, request)
    .find(tool => tool.name === 'estate_valuation_check_price_register')!;
  const input = {
    county: 'Kildare', valuation_date: '2026-11-20',
    candidates: [{ address: '17 Example Road, Naas', sale_date: '2026-10-02', price_eur: 475000 }],
  };
  await expect(tool.execute(input, exec)).resolves.toEqual({ checks: [] });
  expect(request).toHaveBeenCalledExactlyOnceWith('/estate-agents/valuations/property-price-register', {
    signal: exec.signal, sessionId: 'session-1', method: 'POST', body: input,
  });
});

it('sends only the Eircode through the private workspace lookup tool', async () => {
  const request = vi.fn(async () => ({ outcome: 'no_match', match: null }));
  const tool = estateValuationTools({ ask: vi.fn() }, request).find(tool => tool.name === 'lookup_eircode')!;
  await expect(tool.execute({ eircode: 'W91 X0T2' }, exec)).resolves.toMatchObject({ outcome: 'no_match' });
  expect(request).toHaveBeenCalledExactlyOnceWith('/estate-agents/valuations/property-price-register/eircode', {
    signal: exec.signal, sessionId: 'session-1', method: 'POST', body: { eircode: 'W91 X0T2' },
  });
});

it('reads a uniquely matched valuation subject in voice without opening the property picker', async () => {
  const property = { id: 'property-1', address: 'Synthetic Valuation Subject, W91 Y04D', revision: 3, sourceRevision: 7 };
  const request = vi.fn<NonNullable<Parameters<typeof estateValuationTools>[1]>>()
    .mockResolvedValueOnce({ candidates: [property], truncated: false })
    .mockResolvedValueOnce({ source: 'crm', property });
  const ask = vi.fn();
  const tool = estateValuationTools({ ask }, request).find(item => item.name === 'estate_valuation_property_search')!;
  const voiceId = 'voice-223e4567-e89b-42d3-a456-426614174000';
  const voiceExec = { ...exec, agent: { session: { id: voiceId } } };

  await expect(tool.execute({ query: 'w91y04d' }, voiceExec)).resolves.toMatchObject({
    outcome: 'selected', property, provenance: { source: 'crm', sourceRevision: 7, selection: 'exact_eircode' },
  });
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/estate-agents/valuations/properties?q=W91%20Y04D',
    '/estate-agents/valuations/properties/property-1',
  ]);
  request.mockClear();
  await expect(tool.execute({ query: '17 Example Road' }, voiceExec)).resolves.toMatchObject({
    outcome: 'unavailable', reason: 'exact_eircode_required_in_voice',
  });
  expect(request).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});

it('releases the valuation turn even when the client keeps a timed question open', async () => {
  vi.useFakeTimers();
  const restrict = vi.fn(() => vi.fn());
  const include = vi.fn();
  const session = { id: 'session-1' };
  const agent = { session, ctx: { tools: { getAll: () => [{ name: 'prepare_voice_task' }], restrict } } };
  const listeners = new Map<string, (...args: any[]) => any>();
  await apply({
    agents: { get: () => agent },
    tools: { register: vi.fn(), include },
    subagents: { getProvider: () => undefined },
    userQuestions: { ask: vi.fn() },
    sessionProjections: { register: async () => ({ stateOf: () => ({ calls: [] }) }) },
    on: (event: string, listener: (...args: any[]) => any) => listeners.set(event, listener),
    effect: vi.fn(),
  } as unknown as Context);
  listeners.get('session/event')!(session, { type: 'user/message', data: { source: { kind: 'skill-invocation', name: 'property-valuation' } } });
  expect(restrict).toHaveBeenCalledExactlyOnceWith({
    allow: ['prepare_voice_task', 'document_render', 'document_convert', 'document_recalculate'],
  });
  expect(include.mock.calls[0]![0].getAll(agent)).toEqual([]);

  const question = listeners.get('user-questions/request')!;
  const timed = { agent, wait: { timed: true } };
  const answer = { answers: [{ id: 'identity', selected: [], custom: 'Example property' }] };
  await expect(question(timed, () => Promise.resolve(answer))).resolves.toEqual(answer);
  let answerHeldQuestion!: (value: typeof answer) => void;
  const held = new Promise<typeof answer>(resolve => { answerHeldQuestion = resolve; });
  const releasesTurn = expect(question(timed, () => held)).rejects.toMatchObject({ code: 'ASK_TIMED_OUT' });
  const blocking = question({ agent }, () => held);
  await vi.advanceTimersByTimeAsync(60_000);
  await releasesTurn;
  answerHeldQuestion(answer);
  await expect(blocking).resolves.toEqual(answer);
  expect(vi.getTimerCount()).toBe(0);
});

describe('valuation learning runtime tools', () => {
  it('reads shared learning and sends mutations as JSON without accepting an agency argument', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({ revision: 2, memory: {} }));
    const userQuestions = { ask: vi.fn() } as any;
    const tools = estateValuationTools(userQuestions, request);
    expect(tools.map(tool => tool.name)).toEqual(['estate_valuation_property_search', 'estate_valuation_learning', 'estate_valuation_feedback', 'estate_valuation_outcome', 'estate_valuation_control', 'estate_valuation_confirm_final', 'estate_valuation_check_price_register', 'estate_valuation_search_price_register', 'lookup_eircode']);
    await tools[1]!.execute({}, exec);
    const input = { operationId: 'feedback-0001', expectedRevision: 2, reportId: 'report-0001', propertyType: 'commercial', section: 'presentation', category: 'presentation', summary: 'Prefer smaller photo captions.', explicitReview: true };
    await tools[2]!.execute({ input }, exec);
    expect(request.mock.calls).toEqual([
      ['/estate-agents/valuations/learning', { signal: exec.signal }],
      ['/estate-agents/valuations/learning/feedback', { signal: exec.signal, method: 'POST', body: input }],
    ]);
  });

  it('uses the native answer to read exactly the selected CRM candidate', async () => {
    const request = vi.fn(async (path: string, _options: unknown): Promise<any> => path.includes('?q=')?{
      candidates:[
        {id:'crm.property:41',address:'1 Main Street',category:'residential',marketingType:'sale',factsStatus:'confirmed',revision:4,sourceRevision:4},
        {id:'crm.property:42',address:'2 Main Street',category:'commercial',marketingType:'sale',factsStatus:'unconfirmed',revision:7,sourceRevision:7},
      ],
    }:{source:'crm',property:{id:'crm.property:42',address:'2 Main Street',facts:{area:{value:123}},revision:7,sourceRevision:7}});
    const userQuestions = { ask: vi.fn(async () => ({answers:[{id:'valuation_property',selected:['2 Main Street']}]})) } as any;
    const [search]=estateValuationTools(userQuestions, request);
    await expect(search!.execute({query:'ab'},exec)).rejects.toThrow('3–200 characters');
    const result=await search!.execute({query:'  Main Street  '},exec);
    expect(result).toMatchObject({outcome:'selected',query:'Main Street',property:{id:'crm.property:42',sourceRevision:7},provenance:{source:'crm',sourceRevision:7,selection:'native_property_picker'}});
    expect(userQuestions.ask).toHaveBeenCalledWith(expect.objectContaining({
      signal:exec.signal,
      questions:[expect.objectContaining({
        id:'valuation_property',
        options:[
          expect.objectContaining({label:'1 Main Street'}),
          expect.objectContaining({label:'2 Main Street'}),
          expect.objectContaining({label:'Enter property details'}),
        ],
      })],
    }));
    expect(request.mock.calls).toEqual([
      ['/estate-agents/valuations/properties?q=Main%20Street',{signal:exec.signal,sessionId:'session-1'}],
      ['/estate-agents/valuations/properties/crm.property%3A42',{signal:exec.signal,sessionId:'session-1'}],
    ]);
  });

  it('uses a unique exact CRM Eircode without opening the property picker', async () => {
    const exact = { id: 'p1', address: '1 Main Street, W91 Y04D', revision: 2, sourceRevision: 2 };
    const other = { ...exact, id: 'p2', address: '2 Main Street, W91 Y05D' };
    const ask = vi.fn();
    const request = vi.fn()
      .mockResolvedValueOnce({ candidates: [other, exact] })
      .mockResolvedValueOnce({ source: 'crm', property: exact })
      .mockResolvedValueOnce({ candidates: [other] })
      .mockResolvedValueOnce({ candidates: [exact, { ...exact, id: 'p3' }] })
      .mockResolvedValueOnce({ candidates: [exact], truncated: true });
    const [search] = estateValuationTools({ ask }, request);
    await expect(search!.execute({ query: 'w91y04d' }, exec)).resolves.toMatchObject({
      outcome: 'selected', query: 'W91 Y04D', property: exact, provenance: { selection: 'exact_eircode' },
    });
    expect(request).toHaveBeenNthCalledWith(1, '/estate-agents/valuations/properties?q=W91%20Y04D', { signal: exec.signal, sessionId: 'session-1' });
    for (let i = 0; i < 3; i += 1) {
      await expect(search!.execute({ query: 'W91 Y04D' }, exec)).resolves.toMatchObject({ outcome: 'no_matches', offFileSupported: true });
    }
    expect(request).toHaveBeenCalledTimes(5);
    expect(ask).not.toHaveBeenCalled();
  });

  it('requires picker confirmation for a mid-address Eircode mention outside voice', async () => {
    const mention = { id: 'p9', address: 'Near W91 Y04D depot, 5 Other Road', revision: 1, sourceRevision: 1 };
    const request = vi.fn<NonNullable<Parameters<typeof estateValuationTools>[1]>>()
      .mockResolvedValueOnce({ candidates: [mention] })
      .mockResolvedValueOnce({ source: 'crm', property: mention });
    const ask = vi.fn(async () => ({ answers: [{ id: 'valuation_property', selected: ['Near W91 Y04D depot, 5 Other Road'] }] }));
    const [search] = estateValuationTools({ ask } as any, request);
    await expect(search!.execute({ query: 'W91 Y04D' }, exec)).resolves.toMatchObject({
      outcome: 'selected', provenance: { selection: 'native_property_picker' },
    });
    expect(ask).toHaveBeenCalledOnce();
  });

  it('never auto-binds a mid-address Eircode mention in voice', async () => {
    const mention = { id: 'p9', address: 'Near W91 Y04D depot, 5 Other Road', revision: 1, sourceRevision: 1 };
    const request = vi.fn<NonNullable<Parameters<typeof estateValuationTools>[1]>>()
      .mockResolvedValueOnce({ candidates: [mention] });
    const ask = vi.fn();
    const tool = estateValuationTools({ ask }, request).find(item => item.name === 'estate_valuation_property_search')!;
    const voiceExec = { ...exec, agent: { session: { id: 'voice-223e4567-e89b-42d3-a456-426614174000' } } };
    await expect(tool.execute({ query: 'W91 Y04D' }, voiceExec)).resolves.toMatchObject({
      outcome: 'unavailable', reason: 'eircode_match_requires_confirmation', retrySearch: true,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it('auto-selects on a structured Eircode field even when the address has none', async () => {
    const property = { id: 'p7', address: '5 Other Road', eircode: 'W91 Y04D', revision: 2, sourceRevision: 2 };
    const request = vi.fn<NonNullable<Parameters<typeof estateValuationTools>[1]>>()
      .mockResolvedValueOnce({ candidates: [property] })
      .mockResolvedValueOnce({ source: 'crm', property });
    const ask = vi.fn();
    const tool = estateValuationTools({ ask }, request).find(item => item.name === 'estate_valuation_property_search')!;
    const voiceExec = { ...exec, agent: { session: { id: 'voice-223e4567-e89b-42d3-a456-426614174000' } } };
    await expect(tool.execute({ query: 'w91y04d' }, voiceExec)).resolves.toMatchObject({
      outcome: 'selected', provenance: { selection: 'exact_eircode' },
    });
    expect(ask).not.toHaveBeenCalled();
  });

  it('does not read CRM facts for no-match, manual or invalid selections', async () => {
    const missingSessionRequest=vi.fn(async():Promise<any>=>({candidates:[]}));
    const [missingSession]=estateValuationTools({ask:vi.fn()} as any,missingSessionRequest);
    await expect(missingSession!.execute({query:'No session property'},{signal:exec.signal} as any)).resolves.toEqual({outcome:'unavailable',reason:'active_conversation_unavailable',query:'No session property',retrySearch:true});
    expect(missingSessionRequest).not.toHaveBeenCalled();

    const noMatchesRequest=vi.fn(async ():Promise<any>=>({candidates:[]}));
    const noMatchesQuestions={ask:vi.fn()} as any;
    const [noMatches]=estateValuationTools(noMatchesQuestions,noMatchesRequest);
    await expect(noMatches!.execute({query:'No such property'},exec)).resolves.toEqual({outcome:'no_matches',query:'No such property',offFileSupported:true});
    expect(noMatchesQuestions.ask).not.toHaveBeenCalled();

    const candidateResponse={candidates:[{id:'p1',address:'1 Main Street',revision:1,sourceRevision:1}]};
    const request=vi.fn(async ():Promise<any>=>candidateResponse);
    const manualQuestions={ask:vi.fn(async()=>({answers:[{id:'valuation_property',selected:['Enter property details']}]}))} as any;
    const [manual]=estateValuationTools(manualQuestions,request);
    await expect(manual!.execute({query:'Main Street'},exec)).resolves.toEqual({outcome:'manual',query:'Main Street',offFileSupported:true});

    const invalidQuestions={ask:vi.fn(async()=>({answers:[{id:'valuation_property',selected:['A model-invented property']}]}))} as any;
    const [invalid]=estateValuationTools(invalidQuestions,request);
    await expect(invalid!.execute({query:'Main Street'},exec)).resolves.toEqual({outcome:'unavailable',reason:'invalid_property_selection',query:'Main Street',retrySearch:true});
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('uses unique exact labels and refuses facts changed after the picker opened', async () => {
    const request=vi.fn(async(path:string):Promise<any>=>path.includes('?q=')?{candidates:[
      {id:'p1',address:'Same Address',revision:2,sourceRevision:2},
      {id:'p2',address:'Same Address',revision:3,sourceRevision:3},
    ]}:{source:'crm',property:{id:'p2',address:'Same Address',revision:4,sourceRevision:4,facts:{}}});
    const userQuestions={ask:vi.fn(async(input:any)=>{
      expect(input.questions[0].options.map((option:any)=>option.label)).toEqual(['Same Address — p1','Same Address — p2','Enter property details']);
      return{answers:[{id:'valuation_property',selected:['Same Address — p2']}]};
    })} as any;
    const [search]=estateValuationTools(userQuestions,request);
    await expect(search!.execute({query:'Same Address'},exec)).resolves.toEqual({outcome:'unavailable',reason:'property_changed',query:'Same Address',retrySearch:true});
    expect(request.mock.calls[1]![0]).toBe('/estate-agents/valuations/properties/p2');
  });

  it('distinguishes a missing picker from cancellation', async () => {
    const request=vi.fn(async():Promise<any>=>({candidates:[{id:'p1',address:'1 Main Street',revision:1,sourceRevision:1}]}));
    const unavailable={ask:vi.fn(async()=>{throw new UserQuestionError('No picker','NO_PROVIDER');})} as any;
    const [search]=estateValuationTools(unavailable,request);
    await expect(search!.execute({query:'Main Street'},exec)).resolves.toEqual({outcome:'unavailable',reason:'property_picker_unavailable',query:'Main Street',retrySearch:true});

    const aborted={ask:vi.fn(async()=>{throw new UserQuestionError('Stopped','ASK_ABORTED');})} as any;
    const [cancelled]=estateValuationTools(aborted,request);
    await expect(cancelled!.execute({query:'Main Street'},exec)).rejects.toMatchObject({code:'ASK_ABORTED'});
  });

  it('carries the live private conversation identity on production CRM search and detail reads', async () => {
    const fetcher=vi.fn(async(input:URL|RequestInfo,_init?:RequestInit)=>{
      const url=input instanceof URL?input:new URL(typeof input==='string'?input:input.url);
      return url.search?Response.json({candidates:[{id:'p1',address:'1 Main Street',revision:2,sourceRevision:2}]}):Response.json({source:'crm',property:{id:'p1',address:'1 Main Street',revision:2,sourceRevision:2,facts:{}}});
    });
    vi.stubGlobal('fetch',fetcher);
    const [search]=estateValuationTools({ask:vi.fn(async()=>({answers:[{id:'valuation_property',selected:['1 Main Street']}]}))} as any);
    await expect(search!.execute({query:'Main Street'},exec)).resolves.toMatchObject({outcome:'selected'});
    expect(fetcher).toHaveBeenCalledTimes(2);
    for(const call of fetcher.mock.calls){
      const options=call[1] as RequestInit;
      expect(new Headers(options.headers).get('x-office-session-id')).toBe('session-1');
    }
  });

  it('uses the production transport for writes and reports stale revisions as failures', async () => {
    const fetcher = vi.fn(async () => Response.json({ error: 'Learning changed. Read the latest revision.' }, { status: 409 }));
    vi.stubGlobal('fetch', fetcher);
    const control = estateValuationTools({ ask: vi.fn() } as any)[4]!;
    const input = { operationId: 'exclude-00001', expectedRevision: 1, action: 'exclude_report', reportId: 'report-0001' };
    await expect(control.execute({ input: { ...input, action: 'pause' } }, exec)).rejects.toThrow('invalid arguments');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(control.execute({ input }, exec)).rejects.toThrow('Read the latest revision');
    const [url, options] = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe('/estate-agents/valuations/learning/control');
    expect(options.method).toBe('POST');
    expect(options.redirect).toBe('manual');
    expect(JSON.parse(options.body as string)).toEqual(input);
  });
});
