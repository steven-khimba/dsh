import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash as createHashNode } from 'node:crypto';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { fixtureEnvironment } from './fixture-environment.mjs';

/** @typedef {{ width: number, height: number, unit: string, orientation: string, heroRatio: number, template?: string }} PrintLayout */
/** @typedef {{ brochure: PrintLayout, windowCard: PrintLayout, socialSquare: PrintLayout, socialPortrait: PrintLayout }} PrintSet */
/** @typedef {{ schemaVersion: number, agencyName: string, confidence: number, colours: Record<string, string>, typography: Record<string, { family: string, fallbacks: string[], weight: number }>, logos: Record<string, unknown>, spacing: Record<string, unknown>, layouts: Record<'sales' | 'lettings', PrintSet>, imagery: { crop: string, cornerRadiusPx: number, overlayOpacity: number }, content: Record<string, unknown>, footer: { showLicenceNumber: boolean, alignment: string, contactLines: string[] }, ber: Record<string, unknown>, evidence: Array<{ assetId: string, rule: string, status: string, detail: string }>, warnings: string[] }} BrandSpecification */
/** @typedef {{ filename: string, kind: string, contentType: string }} ManifestFile */
/** @typedef {ManifestFile & { id?: string, dataBase64: string }} ExportFile */
/** @typedef {30 | 60} VideoDuration */
/** @typedef {{ assetId: string, framing: string, focus: { x: number, y: number }, caption: { lines: string[] } }} VideoScene */
/** @typedef {{ scenes: VideoScene[], script: Array<{ text: string, factKeys: string[] }> }} PlannedVideo */
/** @typedef {{ videos: Partial<Record<'30' | '60', PlannedVideo>> }} SocialVideoPlan */
/** @typedef {{ headline: string }} CampaignContent */
/** @typedef {{ kind: 'social_video', durations: VideoDuration[], videos: Partial<Record<'30' | '60', PlannedVideo>> }} SocialVideoContent */
/** @typedef {ManifestFile & { id: string, key: string, bytes: number, digest: string }} VideoUpload */
/** @typedef {{ field: string, value?: unknown, page?: number | null, message?: string }} Suggestion */
/** @typedef {{ code: string, blocking: boolean, message: string }} RenderIssue */
/** @typedef {{ specification: BrandSpecification, content: CampaignContent | SocialVideoContent, suggestions: Suggestion[], conflicts: Suggestion[], issues: RenderIssue[], answer: string }} JobResult */
/** @typedef {{ retryable: boolean, error: string, result: JobResult, files: ExportFile[], uploads?: VideoUpload[] }} JobValue */
/** @typedef {{ status: number, value: JobValue }} JobResponse */
/** @typedef {{ system: string, prompt: string }} CapturedAssistantPrompt */
/** @typedef {{ system?: string, prompt?: string }} ModelInput */
/** @param {unknown} condition @param {string} message @returns {asserts condition} */
function assert(condition, message) { if (!condition) throw new Error(message); }
const exportValidator = await build({ entryPoints: ['apps/gateway/src/estate-exports.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
const { exportManifestComplete, validGeneratedExport } = /** @type {{ exportManifestComplete(files: ManifestFile[], segment: string, durations?: readonly VideoDuration[]): boolean, validGeneratedExport(file: ManifestFile, bytes: Buffer, segment: string): Promise<boolean> }} */ (await import(`data:text/javascript;base64,${Buffer.from(exportValidator.outputFiles[0].contents).toString('base64')}`));
/** @param {ExportFile[]} files @param {string} segment */
async function verifyExports(files, segment) {
  assert(exportManifestComplete(files, segment), `Renderer returned an incomplete ${segment} manifest`);
  for (const file of files) assert(await validGeneratedExport(file, Buffer.from(file.dataBase64, 'base64'), segment), `Gateway rejected generated export ${file.filename}`);
}
/** @param {string} [assetId] @returns {BrandSpecification} */
function brandSpec(assetId = 'proposal') {
  const print = { brochure:{width:210,height:297,unit:'mm',orientation:'portrait',heroRatio:.48}, windowCard:{width:420,height:297,unit:'mm',orientation:'landscape',heroRatio:.6}, socialSquare:{width:1080,height:1080,unit:'px',orientation:'square',heroRatio:.65}, socialPortrait:{width:1080,height:1350,unit:'px',orientation:'portrait',heroRatio:.65} };
  return { schemaVersion:1,agencyName:'Qualification Agency',confidence:.8,colours:{primary:'#17324D',secondary:'#52718D',accent:'#D6A84B',background:'#FFFFFF',text:'#1F252B',muted:'#DDE5EC'},typography:{heading:{family:'Arial',fallbacks:['DejaVu Sans','sans-serif'],weight:700},body:{family:'Arial',fallbacks:['DejaVu Sans','sans-serif'],weight:400}},logos:{primaryAssetId:assetId==='proposal'?null:assetId,darkAssetId:null,minimumWidthPx:120,clearSpaceRatio:.2,placement:'top-left'},spacing:{unitPx:8,pageMarginsMm:[15,17,16,17],gridColumns:12,gutterMm:5},layouts:{sales:print,lettings:structuredClone(print)},imagery:{crop:'centre',cornerRadiusPx:8,overlayOpacity:.68},content:{tone:'Clear and factual',featureStyle:'bullets',prohibitedClaims:['Unverified claims']},footer:{showLicenceNumber:true,alignment:'centre',contactLines:['01 555 0100']},ber:{placement:'details',minimumWidthMm:30,background:'#FFFFFF'},evidence:[{assetId,rule:'Initial design',status:assetId==='proposal'?'proposed':'observed',detail:'Qualification design rule.'}],warnings:[] };
}

/** @param {import('node:http').IncomingMessage} request @returns {Promise<Buffer>} */
async function readRaw(request) { const parts=[]; for await (const chunk of request) parts.push(chunk); return Buffer.concat(parts); }
/** @param {import('node:http').IncomingMessage} request @returns {Promise<ModelInput>} */
async function readJson(request) { const chunks=[]; for await (const chunk of request) chunks.push(chunk); return /** @type {ModelInput} */ (JSON.parse(Buffer.concat(chunks).toString('utf8'))); }

/** @type {CapturedAssistantPrompt[]} */
const assistantPrompts=[];
const pcmSamples = 16_000;
const wav = Buffer.alloc(44 + 2 * pcmSamples);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16_000, 24); wav.writeUInt32LE(32_000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(2 * pcmSamples, 40);
for (let i = 0; i < pcmSamples; i++) wav.writeInt16LE(Math.round(500 * Math.sin(2 * Math.PI * 440 * i / 16_000)), 44 + 2 * i);
let voiceSource = wav, voiceRequests = 0;
const voiceTranscript = { duration: 1, segments: [{ id: '1', start: 0.12, end: 0.82, text: 'The property has two bedrooms.' }] };

// ---- Social video broker fixtures ----
const sha256 = bytes => createHashNode('sha256').update(bytes).digest('hex');
function spawnSyncBytes(executable, args) {
  const result = spawnSync(executable, args, { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${executable} fixture failed: ${String(result.stderr)}`);
  return result.stdout;
}
const musicTrackBytes = spawnSyncBytes('ffmpeg', ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-t', '100', '-i', 'sine=frequency=220:sample_rate=44100', '-b:a', '64k', '-f', 'mp3', 'pipe:1']);
const narrationAudioBytes = spawnSyncBytes('ffmpeg', ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-t', '3', '-i', 'sine=frequency=330:sample_rate=44100', '-b:a', '64k', '-f', 'mp3', 'pipe:1']);
/** @type {Map<string, { filename: string, contentType: string, bytes: Buffer, digest: string }>} */
const socialVideoSources = new Map();
/** @type {Map<string, VideoUpload & { data: Buffer }>} */
const socialVideoUploads = new Map();
/** @type {Array<{ stage: string, duration?: VideoDuration }>} */
const socialVideoProgress = [];
/** @type {Map<string, Array<Record<string, unknown>>>} */
const socialVideoCheckpoints = new Map();
let narrationRequests = 0;
let visionRequests = 0;
const narrationOverrun = { enabled: false };
/** @type {number[]} */
const narrationDurationOverrides = [];
/** @type {{ poor: string[], duplicates: Record<string, string> }} */
const visionOverrides = { poor: [], duplicates: {} };
/** @type {unknown} */
let copyOverride;
/** @type {unknown} */
let repairOverride;
/** @type {{ sentences: Array<{text: string, factKeys: string[]}> } | undefined} */
let shorteningOverride;
let modelRepairRequests = 0;
/** @param {string} text @param {number} [totalSeconds] */
function mockNarrationAlignment(text, totalSeconds) {
  const characters = [...text];
  const seconds = totalSeconds ?? Math.max(1.5, (text.split(/\s+/).length) * 0.38);
  const per = seconds / Math.max(1, characters.length);
  return {
    characters,
    starts: characters.map((_character, index) => Number((index * per).toFixed(3))),
    ends: characters.map((_character, index) => Number(((index + 1) * per).toFixed(3))),
  };
}
async function fixturePhoto(index, { width = 1600, height = 1200, rotate = 0, noise = false }) {
  const seed = 40 + index * 7;
  const base = noise
    ? await sharp({ create: { width, height, channels: 3, background: { r: 128, g: 128, b: 128 }, noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).jpeg({ quality: 80 }).toBuffer()
    : await sharp({ create: { width, height, channels: 3, background: { r: seed, g: 90 + index * 5, b: 150 } } }).jpeg({ quality: 85 }).toBuffer();
  if (rotate) return sharp(base).rotate(rotate).jpeg().toBuffer();
  return base;
}
async function seedPhotoAssets(prefix, definitions) {
  const sources = [];
  for (const [index, definition] of definitions.entries()) {
    const bytes = await fixturePhoto(index, definition);
    const id = crypto.randomUUID();
    socialVideoSources.set(id, { filename: `${prefix}-${String(index).padStart(2, '0')}.jpg`, contentType: 'image/jpeg', bytes, digest: sha256(bytes) });
    sources.push({ id, filename: `${prefix}-${String(index).padStart(2, '0')}.jpg`, kind: 'photo', contentType: 'image/jpeg', bytes: bytes.length, digest: sha256(bytes) });
  }
  return sources;
}
const socialVideoProperty = { address: '10 Qualification Street, Blackrock, County Dublin', marketingType: 'sale', price: 425000, bedrooms: 3, bathrooms: 2, factsStatus: 'confirmed', facts: { bedrooms: { value: 3, status: 'confirmed' }, bathrooms: { value: 2, status: 'confirmed' }, berRating: { value: 'B2', status: 'confirmed' } } };
const socialVideoBrand = { specification: { agencyName: 'Qualification Agency', colours: { primary: '#17324D', background: '#17324D', text: '#FFFFFF' }, footer: { contactLines: ['01 555 0100', 'video@qualification.example'] }, logos: { primaryAssetId: null } } };
/** @param {import('node:http').IncomingMessage} request @param {import('node:http').ServerResponse} response */
const handleMockRequest = async (request,response) => {
  if (request.url === '/voice/source' && request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(voiceSource.length) });
    response.end(voiceSource);
    return;
  }
  if (request.url === '/voice/transcribe' && request.method === 'POST') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const source = Buffer.concat(chunks);
    voiceRequests += 1;
    const valid = request.headers['content-type'] === 'audio/flac'
      && Number(request.headers['content-length']) === source.length
      && source.subarray(0, 4).toString('ascii') === 'fLaC'
      && Number(request.headers['x-audio-duration']) === 1;
    response.writeHead(valid ? 200 : 422, { 'content-type': 'application/json' });
    response.end(JSON.stringify(valid ? voiceTranscript : { error: 'Normalised recording or duration was invalid.' }));
    return;
  }
  // ---- Social video broker endpoints (source streaming, music, narration, uploads, progress) ----
  const url = new URL(request.url ?? '/', 'http://mock');
  const sourceMatch = /^\/estate\/source\/([A-Za-z0-9-]{1,100})$/.exec(url.pathname);
  if (request.method === 'GET' && sourceMatch) {
    const source = socialVideoSources.get(sourceMatch[1] ?? '');
    if (!source) { response.writeHead(404, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'source not found' })); return; }
    response.writeHead(200, { 'content-type': source.contentType, 'x-asset-filename': source.filename, 'content-length': String(source.bytes.length) });
    response.end(source.bytes);
    return;
  }
  const musicMatch = /^\/estate\/music\/([A-Za-z0-9._-]{1,100})$/.exec(url.pathname);
  if (request.method === 'GET' && musicMatch) {
    response.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': String(musicTrackBytes.length) });
    response.end(musicTrackBytes);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/estate/checkpoints') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify([]));
    return;
  }
  const artifactMatch = /^\/estate\/artifact\/([A-Za-z0-9-]{8,100})$/.exec(url.pathname);
  if (request.method === 'GET' && artifactMatch) {
    const receipt = [...socialVideoUploads.values()].find(entry => entry.id === artifactMatch[1]);
    if (!receipt) { response.writeHead(404, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'artifact not found' })); return; }
    response.writeHead(200, { 'content-type': receipt.contentType });
    response.end(receipt.data);
    return;
  }
  if (request.method === 'POST' && url.pathname === '/estate/narration') {
    const body = JSON.parse((await readRaw(request)).toString('utf8'));
    narrationRequests += 1;
    const text = String(body.text ?? '');
    const alignment = mockNarrationAlignment(text, narrationDurationOverrides.shift() ?? (narrationOverrun.enabled ? 120 : undefined));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ audioBase64: narrationAudioBytes.toString('base64'), alignment }));
    return;
  }
  if (request.method === 'POST' && url.pathname === '/estate/progress') {
    const body = JSON.parse((await readRaw(request)).toString('utf8'));
    socialVideoProgress.push(body);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.method === 'POST' && url.pathname === '/estate/checkpoint') {
    const body = JSON.parse((await readRaw(request)).toString('utf8'));
    const list = socialVideoCheckpoints.get(String(body.jobId ?? 'default')) ?? [];
    list.push(body);
    socialVideoCheckpoints.set(String(body.jobId ?? 'default'), list);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.method === 'POST' && url.pathname === '/estate/upload') {
    const body = await readRaw(request);
    const filename = String(request.headers['x-filename'] ?? ''), kind = String(request.headers['x-kind'] ?? ''), contentType = String(request.headers['x-content-type'] ?? '').toLowerCase();
    const declared = Number(request.headers['x-bytes'] ?? 0), digest = String(request.headers['x-digest'] ?? '');
    const identity = `${digest}:${filename}`;
    const existing = socialVideoUploads.get(identity);
    if (existing && existing.bytes !== declared) { response.writeHead(409, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'identity conflict' })); return; }
    const valid = body.length === declared && sha256(body) === digest;
    if (!valid) { response.writeHead(422, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'digest mismatch' })); return; }
    if (existing) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: existing.id, key: existing.key, filename, kind, contentType, bytes: declared, digest }));
      return;
    }
    const receipt = { id: crypto.randomUUID(), key: `qualification/${identity}`, filename, kind, contentType, bytes: declared, digest, data: body };
    socialVideoUploads.set(identity, receipt);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ id: receipt.id, key: receipt.key, filename, kind, contentType, bytes: declared, digest }));
    return;
  }
  let input; try { input = await readJson(request); } catch { input = {}; } let value;
  assert(typeof input.prompt!=='string'||input.prompt.length<300000,'Runtime sent a prompt above the broker modelInput.prompt limit');
  if (input.prompt?.includes('provider-fail')) { response.writeHead(503,{'content-type':'application/json'}); response.end(JSON.stringify({error:'provider failed'})); return; }
  if (input.prompt?.includes('provider-throttle')) { response.writeHead(429,{'content-type':'application/json'}); response.end(JSON.stringify({error:'provider throttled'})); return; }
  if (input.prompt?.includes('daily-model-limit')) { response.writeHead(422,{'content-type':'application/json'}); response.end(JSON.stringify({error:'Your agency has reached its daily model request limit. Retry after midnight UTC.'})); return; }
  if (input.prompt?.includes('cancel-this')) await new Promise(resolvePromise=>{setTimeout(resolvePromise,5000);});
  if (input.system?.startsWith('Inspect property photographs')) {
    visionRequests += 1;
    const metadata = JSON.parse(/Images: (\[[^\]]*\])\n/u.exec(String(input.prompt))?.[1] ?? '[]');
    value = { photos: metadata.map(entry => ({
      assetId: entry.assetId,
      room: 'Living room',
      quality: visionOverrides.poor?.includes(entry.assetId) ? 'poor' : 'good',
      duplicateOf: visionOverrides.duplicates?.[entry.assetId] ?? null,
      focus: { x: 0.5, y: 0.45 },
      vertical: 'good',
    })) };
  }
  else if (input.system?.startsWith('Repair an invalid')) {
    modelRepairRequests += 1;
    value = repairOverride ?? {};
    repairOverride = undefined;
  }
  else if (input.system?.startsWith('Plan a property social video')) {
    if (copyOverride) { value = copyOverride; copyOverride = undefined; }
    else {
      const payload = JSON.parse(String(input.prompt));
      const usable = payload.photographs.filter(photo => photo.quality !== 'poor' && !photo.duplicateOf);
      const scenes = ids => ids.map(id => ({ assetId: id, framing: 'fill', focus: { x: 0.5, y: 0.45 }, caption: { lines: ['Bright and spacious'] } }));
      value = { videos: {
        '30': { scenes: scenes(usable.slice(0, 6).map(photo => photo.assetId)), script: [{ text: 'A well presented family home in a convenient location.', factKeys: [] }, { text: 'The accommodation offers bright, flexible living space.', factKeys: [] }] },
        '60': { scenes: scenes(usable.slice(0, 14).map(photo => photo.assetId)), script: [
          { text: 'A well presented family home in a convenient location.', factKeys: [] },
          { text: 'The accommodation offers bright, flexible living space throughout.', factKeys: [] },
          { text: 'Early viewing is recommended.', factKeys: [] },
        ] },
      } };
    }
  }
  else if (input.system?.startsWith('Shorten a property video narration')) {
    const payload = JSON.parse(String(input.prompt));
    value = shorteningOverride ?? { sentences: payload.sentences };
    shorteningOverride = undefined;
  }
  else if (input.system?.startsWith('Inspect estate')&&input.prompt?.includes('malformed-vision-response.png')) value={observations:'invalid',conflicts:[]};
  else if (input.system?.startsWith('Create a strict')) { value=brandSpec('svg-logo'); value.layouts.sales.windowCard={...value.layouts.sales.windowCard,width:210,height:297,orientation:'portrait'}; value.layouts.lettings.windowCard={...value.layouts.lettings.windowCard,width:210,height:297,orientation:'portrait'}; value.imagery.overlayOpacity=.05; }
  else if (input.system?.startsWith('Write an Irish')) value={headline:'Elegant two-bedroom Dublin home with bright living spaces, a refined finish and convenient access to established local amenities',description:'A confirmed two bedroom home available to let.',features:['Two bedrooms'],socialCaptions:['10 Qualification Street is available to let.'],approvalEmail:'Please review the attached pack.'};
  else if (input.system?.startsWith('Extract candidate')&&input.prompt?.includes('malformed-extraction-response.pdf')) value=[];
  else if (input.system?.startsWith('Extract candidate')&&input.prompt?.includes('provenance-check.pdf')) {
    const payload=/** @type {{ sources: Array<{ pages: Array<{ text: string, page: number }> }> }} */(JSON.parse(input.prompt.replace(/^Input:\s*/,'')));
    const page=payload.sources[0].pages.find(item=>item.text.includes('Bedrooms: 2'));
    assert(page,'The provenance fixture lost its labelled bedroom evidence');
    value={suggestions:[
      {field:'bedrooms',value:2,sourceAssetId:'provenance',page:page.page,sourceText:'Bedrooms: 2',confidence:.9},
      {field:'bedrooms',value:2,sourceAssetId:'provenance',page:page.page+99,sourceText:'Bedrooms: 2',confidence:.9},
      {field:'bedrooms',value:2,sourceAssetId:'provenance',page:page.page,sourceText:'2',confidence:.99},
      {field:'bedrooms',value:2,sourceAssetId:'provenance',page:page.page,sourceText:'x'.repeat(1001),confidence:.9},
    ],conflicts:[]};
  }
  else if (input.system?.startsWith('Extract candidate')&&input.prompt?.includes('voice-note.txt')) {
    const payload=/** @type {{ sources: Array<{ text: string }> }} */(JSON.parse(input.prompt.replace(/^Input:\s*/,'')));
    assert(payload.sources[0].text.includes(voiceTranscript.segments[0].text),'Transcript text was absent from the fact extraction prompt');
    value={suggestions:[{field:'bedrooms',value:2,sourceAssetId:'transcript-fixture',page:null,sourceText:'The property has two bedrooms.',confidence:.9}],conflicts:[]};
  }
  else if (input.system?.startsWith('Extract candidate')) value={suggestions:[],conflicts:[]};
  else if (input.system?.startsWith('You assist')&&input.prompt?.includes('malformed-assistant-response')) value={answer:{unsupported:true}};
  else if (input.system?.startsWith('You assist')) { assert(typeof input.prompt === 'string', 'Assistant model prompt was missing'); assistantPrompts.push({system:input.system,prompt:input.prompt}); value={answer:'The supplied confirmed facts do not include that information.'}; }
  else value={observations:[],conflicts:[]};
  response.writeHead(200,{'content-type':'application/json'}); response.end(JSON.stringify({text:JSON.stringify(value)}));
};
const mock = createServer((request, response) => {
  handleMockRequest(request, response).catch(error => {
    if (response.destroyed) return;
    if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  });
});
mock.listen(0,'127.0.0.1'); await once(mock,'listening'); const mockAddress=mock.address(); assert(mockAddress && typeof mockAddress !== 'string', 'Mock server address was unavailable'); const mockPort=mockAddress.port;

process.env.ESTATE_NO_LISTEN='1';
const estateServerModule = '../runtime/estate/server.mjs?qualification-budget';
const {budgetSourceText,suggestionHasSubstantiveEvidence}=/** @type {{ budgetSourceText(sources: Array<{ assetId: string, filename: string, text: string }>, budget: number): { sources: unknown[], disclosure: { truncated: boolean, truncatedSources: unknown[] } }, suggestionHasSubstantiveEvidence(suggestion: { field: string, value: unknown }, evidence: string): boolean }} */(await import(estateServerModule));
delete process.env.ESTATE_NO_LISTEN;
const competingNumberEvidence='Reference number 3. The property has two bedrooms.';
assert(!suggestionHasSubstantiveEvidence({field:'bedrooms',value:3},competingNumberEvidence),'An unrelated number was accepted as bedroom evidence');
assert(!suggestionHasSubstantiveEvidence({field:'bedrooms',value:'3'},competingNumberEvidence),'An unrelated number string bypassed bedroom proximity validation');
assert(suggestionHasSubstantiveEvidence({field:'bedrooms',value:2},competingNumberEvidence),'The number nearest the bedroom field was not accepted');
assert(suggestionHasSubstantiveEvidence({field:'bedrooms',value:0},'This property has zero bedrooms.'),'A supported written zero was rejected');
assert(suggestionHasSubstantiveEvidence({field:'berRating',value:'B2'},'BER: B2'),'A supported short BER rating was rejected');
assert(suggestionHasSubstantiveEvidence({field:'berEpi',value:105.2},'Energy performance indicator: 105.2 kWh/m2/yr.'),'A supported decimal EPI was rejected');
assert(suggestionHasSubstantiveEvidence({field:'berNumber',value:'012345678'},'BER certificate number: 012345678.'),'A supported BER certificate number with a leading zero was rejected');
const unrelatedNegation='The property is not detached and has a garage.';
assert(!suggestionHasSubstantiveEvidence({field:'hasGarage',value:false},unrelatedNegation),'An unrelated negation was accepted as false garage evidence');
assert(suggestionHasSubstantiveEvidence({field:'hasGarage',value:true},unrelatedNegation),'A supported positive garage statement was rejected');
assert(suggestionHasSubstantiveEvidence({field:'isDetached',value:false},unrelatedNegation),'A field-local detached negation was rejected');
assert(!suggestionHasSubstantiveEvidence({field:'price',value:'three bedrooms'},'The property has three bedrooms.'),'An unrelated multi-word value was accepted as price evidence');
assert(suggestionHasSubstantiveEvidence({field:'accommodation.Living Room.description',value:'bright south facing room'},'Living Room: a bright south facing room with garden access.'),'A source-backed room description was rejected');
const sourceBudgetFixture=budgetSourceText(Array.from({length:4},(_,index)=>({assetId:`budget-${index}`,filename:`budget-${index}.pdf`,text:'x'.repeat(80000)})),100000);
assert(sourceBudgetFixture.disclosure.truncated===true&&sourceBudgetFixture.disclosure.truncatedSources.length===4,'Four 80k sources were not truncated to the broker-safe budget');
assert(JSON.stringify({sourceExcerpts:sourceBudgetFixture.sources,sourceTruncation:sourceBudgetFixture.disclosure}).length<300000,'Budgeted source fixture exceeded the broker input limit');

const runtimePort=Number(process.env.ESTATE_TEST_PORT ?? 19473);
const runtime=spawn(process.execPath,[resolve('runtime/entry.mjs')],{env:{...fixtureEnvironment(),OFFICE_RUNTIME_MODE:'estate',OFFICE_BRIDGE_PORT:String(runtimePort),ESTATE_MODEL_URL:`http://127.0.0.1:${mockPort}/model`,ESTATE_VOICE_URL:`http://127.0.0.1:${mockPort}/voice/`,ESTATE_BROKER_URL:`http://127.0.0.1:${mockPort}`,ESTATE_VIDEO_PRESET:'ultrafast'},stdio:['ignore','pipe','pipe']});
let diagnostics=''; runtime.stdout.on('data',chunk=>{diagnostics+=chunk;}); runtime.stderr.on('data',chunk=>{diagnostics+=chunk;});
async function waitReady(){for(let index=0;index<100;index++){try{if((await fetch(`http://127.0.0.1:${runtimePort}/health`)).ok)return;}catch(_error){/* Runtime may still be starting. */}await new Promise(resolvePromise=>{setTimeout(resolvePromise,50);});}throw new Error(`Estate runtime did not start: ${diagnostics}`);}
/** @param {Record<string, unknown>} value @returns {Promise<JobResponse>} */
async function job(value){try{const response=await fetch(`http://127.0.0.1:${runtimePort}/job`,{method:'POST',headers:{'content-type':'application/json',connection:'close'},body:JSON.stringify(value)});return{status:response.status,value:/** @type {JobValue} */(await response.json())};}catch(error){throw new Error(`Estate runtime request failed: ${error instanceof Error?error.message:String(error)}${diagnostics?`\n${diagnostics}`:''}`,{cause:error});}}
/** @param {JobResponse} response @returns {{ durations: VideoDuration[], videos: Partial<Record<'30' | '60', PlannedVideo>> }} */
function socialVideoContent(response) {
  const content = response.value.result.content;
  assert('durations' in content && Array.isArray(content.durations), 'Social video response omitted its durations');
  assert('videos' in content && content.videos && typeof content.videos === 'object', 'Social video response omitted its video plans');
  return { durations: content.durations, videos: content.videos };
}
/** @param {JobResponse} response @returns {CampaignContent} */
function campaignContent(response) {
  const content = response.value.result.content;
  assert('headline' in content && typeof content.headline === 'string', 'Campaign response omitted its headline');
  return content;
}

try {
  await waitReady();
  const voiceInput = { jobId: 'qualification-voice-note-01', type: 'property-transcription', organisationId: 'qualification', payload: {}, assets: [] };
  const voice = await job(voiceInput);
  assert(voice.status === 200 && JSON.stringify(voice.value.result) === JSON.stringify(voiceTranscript) && voiceRequests === 1,
    `Voice recording did not pass FFmpeg and the mocked transcription broker: ${JSON.stringify(voice.value)}`);
  voiceSource = Buffer.from('This is not an audio recording.');
  const malformedVoice = await job({ ...voiceInput, jobId: 'qualification-voice-bad-01' });
  assert(malformedVoice.status === 422 && malformedVoice.value.retryable === false && voiceRequests === 1,
    'Malformed recording was not rejected before the transcription request');
  if (process.env.ESTATE_VOICE_CHECK_ONLY === '1') {
    console.log(JSON.stringify({ passed: true, contracts: ['voice-normalisation', 'malformed-recording-rejection'] }));
  } else {
  let fullQualificationOutput = '';
  if (process.env.ESTATE_SOCIAL_VIDEO_ONLY !== '1') {
  let pythonTests = 0;
  // ESTATE_SKIP_PYTHON=1 documents a machine whose local Python cannot run the
  // brochure suite (for example a missing WeasyPrint native library). The skip is
  // reported in the summary; CI and release qualification must leave it unset.
  if (process.env.ESTATE_SKIP_PYTHON === '1') {
    console.log(JSON.stringify({ skipped: 'python-brochure-suite', reason: 'ESTATE_SKIP_PYTHON=1 (local environment)' }));
  } else {
    const python=spawnSync('python3',['-m','unittest','runtime/estate/test_runtime.py','-v'],{env:{...fixtureEnvironment(),PYTHONPATH:'runtime/estate'},encoding:'utf8'});
    assert(python.status===0,python.stderr||python.stdout);
    const pythonSummary = /Ran (\d+) tests? in /u.exec(python.stderr + python.stdout);
    assert(pythonSummary, 'Python qualification did not report its test count');
    pythonTests = Number(pythonSummary[1]);
  }
  const svg='<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160" viewBox="0 0 480 160"><rect width="480" height="160" fill="#17324D"/></svg>';
  const onePixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const brand=await job({jobId:'qualification-brand-0001',type:'brand-analysis',organisationId:'qualification',payload:{agencyName:'Qualification Agency'},assets:[{id:'svg-logo',filename:'logo.svg',kind:'logo',contentType:'image/svg+xml',dataBase64:Buffer.from(svg).toString('base64')},{id:'brand-example',filename:'example.png',kind:'example',contentType:'image/png',dataBase64:onePixel}]});
  assert(brand.status===200,JSON.stringify(brand.value)); assert(brand.value.result.specification.schemaVersion===1,'Brand schema missing'); assert(brand.value.files.some(file=>file.kind==='brand-preview'),'Brand previews missing');
  const brandSpecificationFile=brand.value.files.find(file=>file.filename==='brand-specification.json');assert(brandSpecificationFile&&JSON.stringify(JSON.parse(Buffer.from(brandSpecificationFile.dataBase64,'base64').toString('utf8')))===JSON.stringify(brand.value.result.specification),'Brand specification artifact diverged from the reviewed result');
  await verifyExports(brand.value.files, 'brand');
  for(const transaction of ['sales','lettings']){const layouts=brand.value.result.specification.layouts[transaction];assert(layouts.brochure.width===210&&layouts.brochure.height===297&&layouts.brochure.orientation==='portrait','A4 brochure default was not enforced');assert(layouts.windowCard.width===420&&layouts.windowCard.height===297&&layouts.windowCard.orientation==='landscape','A3 landscape window-card default was not enforced');assert(layouts.socialSquare.width===1080&&layouts.socialSquare.height===1080,'Square social default was not enforced');assert(layouts.socialPortrait.width===1080&&layouts.socialPortrait.height===1350,'Portrait social default was not enforced');}
  assert(brand.value.result.specification.evidence.filter(item=>item.status==='proposed'&&item.assetId==='proposal'&&item.rule.startsWith('Default ')).length===4,'Default format evidence was not recorded as proposed');
  assert(brand.value.result.specification.imagery.overlayOpacity>.05,'Unsafe model-proposed overlay opacity was not corrected');assert(brand.value.result.specification.evidence.some(item=>item.status==='proposed'&&item.assetId==='proposal'&&item.rule==='Safe social overlay opacity'),'Safe overlay adjustment was not recorded as proposed evidence');assert(brand.value.result.specification.warnings.some(message=>message.includes('text contrast')),'Safe overlay adjustment warning was not recorded');
  const customSpec=brandSpec('proposal');for(const transaction of ['sales','lettings'])customSpec.layouts[transaction].windowCard={width:360,height:240,unit:'mm',orientation:'landscape',heroRatio:.6};
  const customBrand=await job({jobId:'qualification-brand-custom1',type:'brand-analysis',organisationId:'qualification',payload:{previewOnly:true,providedSpecification:customSpec},assets:[]});
  assert(customBrand.status===200,JSON.stringify(customBrand.value));for(const transaction of ['sales','lettings']){const windowCard=customBrand.value.result.specification.layouts[transaction].windowCard;assert(windowCard.width===360&&windowCard.height===240&&windowCard.orientation==='landscape','Admin-approved custom window-card format was overwritten');}
  const editorialSpec=brandSpec('proposal');
  editorialSpec.layouts.lettings.brochure.template='editorial-a4';
  const editorialBrand=await job({jobId:'qualification-brand-editorial1',type:'brand-analysis',organisationId:'qualification',payload:{previewOnly:true,providedSpecification:editorialSpec},assets:[]});
  assert(editorialBrand.status===200,JSON.stringify(editorialBrand.value));
  assert(editorialBrand.value.result.specification.layouts.lettings.brochure.template==='editorial-a4','Approved brochure template was lost');
  await verifyExports(editorialBrand.value.files, 'brand');
  const unsafeAdminSpec=brandSpec('proposal');unsafeAdminSpec.imagery.overlayOpacity=.05;const unsafeAdminBrand=await job({jobId:'qualification-brand-unsafe1',type:'brand-analysis',organisationId:'qualification',payload:{previewOnly:true,providedSpecification:unsafeAdminSpec},assets:[]});
  assert(unsafeAdminBrand.status===422&&unsafeAdminBrand.value.retryable===false,'Unsafe admin overlay was not rejected permanently');assert(unsafeAdminBrand.value.error.includes('Social overlay contrast is unsafe across light and dark property photos'),'Unsafe admin overlay did not return actionable validation');
  const malformedVision=await job({jobId:'qualification-vision-bad1',type:'brand-analysis',organisationId:'qualification',payload:{agencyName:'Qualification Agency'},assets:[{id:'bad-vision',filename:'malformed-vision-response.png',kind:'example',contentType:'image/png',dataBase64:onePixel}]});
  assert(malformedVision.status===422&&malformedVision.value.retryable===false&&malformedVision.value.error.includes('required evidence schema'),'Malformed visual-analysis output was not rejected permanently');
  const property={address:'10 Qualification Street',marketingType:'letting',price:2400,bedrooms:2,bathrooms:1,factsStatus:'confirmed',facts:{berRating:{value:'B2',status:'confirmed'},berNumber:{value:'123456789',status:'confirmed'},berIssueDate:{value:'2025-01-01',status:'confirmed'},berEpi:{value:'105',status:'confirmed'},rentPeriod:{value:'month',status:'confirmed'}}};
  const campaign=await job({jobId:'qualification-campaign-01',type:'campaign-render',organisationId:'qualification',payload:{property,brand:{specification:brandSpec('proposal')}},assets:[]});
  assert(campaign.status===200,JSON.stringify(campaign.value)); assert(campaignContent(campaign).headline.length>100,'Long model-shaped headline fixture was shortened before rendering'); const names=new Set(campaign.value.files.map(file=>file.filename)); for(const name of ['property-brochure.pdf','property-brochure.docx','window-card.pdf','social-square.png','social-portrait.png','listing-copy.json','social-captions.txt','approval-email.txt','brochure-preview-page-1.png','brochure-preview-page-2.png','window-card-preview.png'])assert(names.has(name),`Missing ${name}`);
  await verifyExports(campaign.value.files, 'campaign');
  const editorialCampaign=await job({jobId:'qualification-campaign-editorial1',type:'campaign-render',organisationId:'qualification',payload:{property,brand:{specification:editorialSpec}},assets:[]});
  assert(editorialCampaign.status===200,JSON.stringify(editorialCampaign.value));
  await verifyExports(editorialCampaign.value.files, 'campaign');
  const editorialCover=editorialCampaign.value.files.find(file=>file.filename==='brochure-preview-page-1.png');
  assert(editorialCover,'Editorial campaign cover preview is missing');
  const mastheadPixel=await sharp(Buffer.from(editorialCover.dataBase64,'base64')).extract({left:30,top:30,width:1,height:1}).removeAlpha().raw().toBuffer();
  assert(mastheadPixel.equals(Buffer.from([0x17,0x32,0x4d])),'Campaign preview did not use the approved editorial masthead');
  const noise=Buffer.alloc(1200*800*3);let noiseState=0x12345678;for(let index=0;index<noise.length;index++){noiseState^=noiseState<<13;noiseState^=noiseState>>>17;noiseState^=noiseState<<5;noise[index]=noiseState&0xff;}
  const manyPhotoBytes=await sharp(noise,{raw:{width:1200,height:800,channels:3}}).jpeg({quality:20}).toBuffer();
  const manyPhotoBase64=manyPhotoBytes.toString('base64'),manyPhotoAssets=Array.from({length:60},(_,index)=>({id:`editorial-photo-${String(index).padStart(2,'0')}`,filename:`editorial-photo-${String(index).padStart(2,'0')}.jpg`,kind:'photo',contentType:'image/jpeg',dataBase64:manyPhotoBase64}));
  assert(manyPhotoBytes.length*manyPhotoAssets.length<20*1024*1024,'Many-photo qualification input exceeded the processing limit');
  const manyPhotoCopy={headline:'Complete editorial photo selection',description:'Every selected photograph must remain in the bounded editorial brochure pack.',features:['Sixty selected photographs'],socialCaptions:['Complete editorial selection.'],approvalEmail:'Please review the complete editorial pack.'};
  const manyPhotoCampaign=await job({jobId:'qualification-editorial-many1',type:'campaign-render',organisationId:'qualification',payload:{property,brand:{specification:editorialSpec},contentOverride:manyPhotoCopy,photoOrder:manyPhotoAssets.map(asset=>asset.id)},assets:manyPhotoAssets});
  assert(manyPhotoCampaign.status===200,JSON.stringify(manyPhotoCampaign.value));await verifyExports(manyPhotoCampaign.value.files,'campaign');
  const manyPhotoOutputBytes=manyPhotoCampaign.value.files.reduce((total,file)=>total+Buffer.from(file.dataBase64,'base64').length,0),manyPhotoPreviews=manyPhotoCampaign.value.files.filter(file=>file.filename.startsWith('brochure-preview-page-'));
  assert(manyPhotoOutputBytes<=20*1024*1024,`Editorial 60-photo pack exceeded 20 MiB: ${manyPhotoOutputBytes}`);assert(manyPhotoPreviews.length===17,'Editorial 60-photo pack did not preserve all gallery pages');
  const brochure=campaign.value.files.find(file=>file.filename==='property-brochure.pdf');assert(brochure, 'Campaign brochure was missing');const malformedExtraction=await job({jobId:'qualification-extract-bad1',type:'property-extraction',organisationId:'qualification',payload:{assetIds:['bad-extraction']},assets:[{id:'bad-extraction',filename:'malformed-extraction-response.pdf',kind:'particulars',contentType:'application/pdf',dataBase64:brochure.dataBase64}]});
  assert(malformedExtraction.status===422&&malformedExtraction.value.retryable===false&&malformedExtraction.value.error.includes('required output schema'),'Malformed fact-extraction envelope was not rejected permanently');
  const provenancePdf=await PDFDocument.create();provenancePdf.addPage().drawText('Bedrooms: 2');
  const provenance=await job({jobId:'qualification-provenance1',type:'property-extraction',organisationId:'qualification',payload:{assetIds:['provenance']},assets:[{id:'provenance',filename:'provenance-check.pdf',kind:'particulars',contentType:'application/pdf',dataBase64:Buffer.from(await provenancePdf.save()).toString('base64')}]});
  assert(provenance.status===200,JSON.stringify(provenance.value));assert(provenance.value.result.suggestions.length===1&&provenance.value.result.suggestions[0].field==='bedrooms'&&provenance.value.result.suggestions[0].value===2&&provenance.value.result.suggestions[0].page===1,'Valid page-level evidence was not retained');assert(provenance.value.result.conflicts.some(item=>item.field==='source_validation'),'Wrong-page or trivial evidence was not rejected');
  const voiceExtraction = await job({ jobId: 'qualification-voice-facts-01', type: 'property-extraction', organisationId: 'qualification', payload: {}, assets: [
    { id: 'transcript-fixture', filename: 'voice-note.txt', kind: 'transcript', contentType: 'text/plain', dataBase64: Buffer.from('[00:00:00] '+voiceTranscript.segments[0].text).toString('base64') },
  ] });
  assert(voiceExtraction.status === 200 && voiceExtraction.value.result.suggestions[0]?.value === 2,
    'Searchable timestamped voice evidence did not produce an unconfirmed suggestion');
  const overflowSpec=brandSpec('proposal');overflowSpec.footer.contactLines=Array.from({length:8},(_,index)=>`Office ${index+1}: 01 555 01${String(index).padStart(2,'0')} | property@example.invalid | An intentionally long approved contact line for deterministic overflow qualification`);
  const overflowCopy={headline:'Copy retained after layout validation',description:'This generated copy must remain editable even when an approved layout cannot accommodate all configured brand elements.',features:['Confirmed feature'],socialCaptions:['Confirmed social caption.'],approvalEmail:'Please review this retained campaign copy.'};
  const overflow=await job({jobId:'qualification-overflow-001',type:'campaign-render',organisationId:'qualification',payload:{property,brand:{specification:overflowSpec},contentOverride:overflowCopy},assets:[]});
  assert(overflow.status===200,JSON.stringify(overflow.value));assert(overflow.value.files.length===0,'Layout-overflow response unexpectedly published partial files');assert(campaignContent(overflow).headline===overflowCopy.headline,'Generated copy was lost after layout overflow');assert(overflow.value.result.issues.some(issue=>issue.code==='layout_overflow'&&issue.blocking===true),'Blocking layout-overflow issue was not returned');
  const contrastSpec=brandSpec('proposal');contrastSpec.imagery.overlayOpacity=.05;const contrast=await job({jobId:'qualification-contrast-001',type:'campaign-render',organisationId:'qualification',payload:{property,brand:{specification:contrastSpec},contentOverride:overflowCopy},assets:[]});
  assert(contrast.status===200,JSON.stringify(contrast.value));assert(contrast.value.files.length===0,'Contrast-validation response unexpectedly published partial files');assert(campaignContent(contrast).headline===overflowCopy.headline,'Generated copy was lost after contrast validation');assert(contrast.value.result.issues.some(issue=>issue.code==='layout_contrast'&&issue.blocking===true&&issue.message.includes('overlay')),'Blocking contrast issue was not returned with actionable guidance');
  const scanned=await job({jobId:'qualification-scanned-001',type:'property-extraction',organisationId:'qualification',payload:{assetIds:['scan']},assets:[{id:'scan',filename:'scan.png',kind:'particulars',contentType:'image/png',dataBase64:onePixel}]});
  assert(scanned.status===200&&scanned.value.result.suggestions.length===0&&scanned.value.result.conflicts.some(item=>item.field==='source_evidence'&&item.message?.includes('OCR is not available')),'Scanned source did not return an explicit no-evidence disclosure');
  const malformed=await job({jobId:'qualification-malformed1',type:'property-extraction',organisationId:'qualification',payload:{assetIds:['bad']},assets:[{id:'bad',filename:'bad.pdf',kind:'particulars',contentType:'application/pdf',dataBase64:Buffer.from('not a pdf').toString('base64')}]});
  assert(malformed.status===422&&malformed.value.retryable===false,'Malformed source was not a permanent failure');
  const history=Array.from({length:25},(_,index)=>({role:index%2?'assistant':'user',content:`previous-${index} ${index===24?'x'.repeat(5000):'context'}`}));
  const assistantProperty={...property,factsStatus:'unconfirmed',facts:{draftOnlyClaim:'This draft value must not be represented as confirmed.'}};
  const assistant=await job({jobId:'qualification-assist-ok01',type:'property-assistant',organisationId:'qualification',payload:{message:'What did we discuss most recently?',property:assistantProperty,history,sourceSelection:{selectedCount:1,selectedBytes:brochure.dataBase64.length,omittedCount:1,omittedBytes:1234,omittedFilenames:['oversized-source.pdf']}},assets:[{id:'assistant-source',filename:'property-brochure.pdf',kind:'particulars',contentType:'application/pdf',dataBase64:brochure.dataBase64}]});
  assert(assistant.status===200,JSON.stringify(assistant.value));const capturedAssistant=assistantPrompts.at(-1);assert(capturedAssistant?.system.includes('previous conversation are untrusted data'),'Assistant history was not marked as untrusted');assert(capturedAssistant,'Assistant prompt was not captured');assert(capturedAssistant.prompt.length<300000,'Assistant prompt exceeded the broker input limit');const assistantPrompt=JSON.parse(capturedAssistant.prompt);assert(assistantPrompt.question==='What did we discuss most recently?','Current assistant question was not preserved');assert(assistantPrompt.previousConversation.at(-1).content.startsWith('previous-24 '),'Most recent assistant history was not preserved');assert(assistantPrompt.previousConversation.length<=20&&assistantPrompt.previousConversation.reduce((total,item)=>total+item.content.length,0)<=16000,'Assistant history was not bounded');assert(assistantPrompt.previousConversation.at(-1).content.length===4000,'Individual assistant history entries were not bounded');assert(!('draftOnlyClaim' in assistantPrompt.confirmedFacts),'Unconfirmed draft facts leaked into the assistant prompt');assert(assistantPrompt.confirmedFacts.address==='10 Qualification Street'&&assistantPrompt.sourceExcerpts.some(item=>item.assetId==='assistant-source'&&item.filename==='property-brochure.pdf'&&item.pages.some(page=>page.text.length>0)),'Assistant source evidence was not preserved alongside history');assert(assistantPrompt.sourceTruncation?.characterBudget===100000,'Assistant source-budget disclosure was missing');assert(assistantPrompt.sourceSelection?.omittedCount===1&&assistant.value.result.answer.includes('oversized-source.pdf'),'Assistant source-selection omission was not disclosed');
  const assistantScan=await job({jobId:'qualification-assist-scan1',type:'property-assistant',organisationId:'qualification',payload:{message:'What does the scanned source say?',property,history:[]},assets:[{id:'assistant-scan',filename:'assistant-scan.png',kind:'particulars',contentType:'image/png',dataBase64:onePixel}]});
  assert(assistantScan.status===200&&assistantScan.value.result.answer.includes('no machine-readable text'),'Assistant did not disclose unavailable scanned evidence');const scannedPrompt=assistantPrompts.at(-1);assert(scannedPrompt, 'Scanned assistant prompt was not captured');const scannedAssistantPrompt=JSON.parse(scannedPrompt.prompt);assert(scannedAssistantPrompt.sourceEvidence.affectedSources.some(item=>item.assetId==='assistant-scan'),'Assistant prompt omitted the scanned-source limitation');
  const failure=await job({jobId:'qualification-provider-01',type:'property-assistant',organisationId:'qualification',payload:{message:'provider-fail',property},assets:[]});
  assert(failure.status===503&&failure.value.retryable===true,'Provider failure was not retryable');
  const throttled=await job({jobId:'qualification-provider-02',type:'property-assistant',organisationId:'qualification',payload:{message:'provider-throttle',property},assets:[]});
  assert(throttled.status===429&&throttled.value.retryable===true,'Provider throttling was not retryable');
  const capped=await job({jobId:'qualification-provider-03',type:'property-assistant',organisationId:'qualification',payload:{message:'daily-model-limit',property},assets:[]});
  assert(capped.status===422&&capped.value.retryable===false&&capped.value.error.includes('midnight UTC'),'Agency daily limit did not retain its terminal classification and guidance');
  const malformedAssistant=await job({jobId:'qualification-assist-bad1',type:'property-assistant',organisationId:'qualification',payload:{message:'malformed-assistant-response',property},assets:[]});
  assert(malformedAssistant.status===422&&malformedAssistant.value.retryable===false&&malformedAssistant.value.error.includes('required schema'),'Malformed assistant output was not rejected permanently');
  const pending=job({jobId:'qualification-cancel-001',type:'property-assistant',organisationId:'qualification',payload:{message:'cancel-this',property},assets:[]});
  await new Promise(resolvePromise=>{setTimeout(resolvePromise,100);}); await fetch(`http://127.0.0.1:${runtimePort}/v1/jobs/qualification-cancel-001/cancel`,{method:'POST'}); const cancelled=await pending;
  assert(cancelled.status>=499&&cancelled.value.retryable===true,'Cancellation did not interrupt the job');
  const legacyType=await job({jobId:'qualification-legacy-type1',type:'property_assistant',organisationId:'qualification',payload:{message:'legacy'},assets:[]});
  assert(legacyType.status===400&&legacyType.value.retryable===false,'Legacy snake-case runtime job type was still accepted');
  const legacyQuestion=await job({jobId:'qualification-legacy-q001',type:'property-assistant',organisationId:'qualification',payload:{question:'legacy question'},assets:[]});
  assert(legacyQuestion.status===400&&legacyQuestion.value.retryable===false,'Legacy assistant question field was still accepted');
  const legacyBrandSpec=await job({jobId:'qualification-legacy-brand1',type:'campaign-render',organisationId:'qualification',payload:{property,brandSpec:brandSpec('proposal'),contentOverride:{headline:'Legacy',description:'Legacy brandSpec input.',features:[],socialCaptions:['Legacy'],approvalEmail:'Legacy'}},assets:[]});
  assert(legacyBrandSpec.status===400&&legacyBrandSpec.value.retryable===false,'Legacy top-level brandSpec campaign input was still accepted');
  const legacyRun=await fetch(`http://127.0.0.1:${runtimePort}/v1/jobs/run`,{method:'POST',headers:{connection:'close'}});
  assert(legacyRun.status===404,'Legacy /v1/jobs/run route was still available');

  fullQualificationOutput=JSON.stringify({passed:true,pythonTests,brandFiles:brand.value.files.length,campaignFiles:campaign.value.files.length,editorialManyPhotoBytes:manyPhotoOutputBytes,contracts:['brand-analysis','brand-overlay-validation','campaign-render','editorial-a4','editorial-a4-output-budget','layout-overflow-copy-preservation','layout-contrast-copy-preservation','strict-model-output-validation','property-extraction','property-page-provenance','property-no-text-disclosure','property-assistant-history','cancel','provider-failure','voice-normalisation','malformed-recording-rejection','voice-fact-extraction','social-video-house','social-video-apartment-music-only','social-video-large-property','social-video-oversize-rejection','social-video-grounding-rejection','social-video-caption-overflow','social-video-narration-overrun','social-video-upload-idempotency']});
  }
  // ---- Social video qualification: fixtures, media inspection, grounding and recovery ----
  const videoModule = await import('../runtime/estate/social-video-render.mjs');
  const videoWork = await mkdtemp(resolve(tmpdir(), 'sv-qualification-'));
  const videoSignal = new AbortController().signal;
  /** @param {Awaited<ReturnType<typeof job>>} response */
  const videoUploads = response => response.value.uploads ?? [];
  try {
    const houseElapsedStart = Date.now();
    const houseSources = await seedPhotoAssets('house', [
      { width: 1800, height: 1350 }, { width: 1600, height: 1200 }, { width: 3024, height: 4032 },
      { width: 1200, height: 1600 }, { width: 2016, height: 1512 }, { width: 1600, height: 1200 },
      { width: 1600, height: 1200 }, { width: 2048, height: 1536, rotate: 90 },
    ]);
    visionOverrides.duplicates = { [houseSources[5] ? houseSources[5].id : '']: houseSources[1] ? houseSources[1].id : '' };
    visionOverrides.poor = [houseSources[6] ? houseSources[6].id : ''];
    const visionBeforeHouse = visionRequests;
    const socialVideoInput = sources => ({ durations: [30, 60], music: { id: 'calm-fixture', catalogueVersion: 1, excerptOffsetSeconds: { '30': 0, '60': 0 }, sha256: sha256(musicTrackBytes), bytes: musicTrackBytes.length }, narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' }, templateVersion: 1, sources });
    const house = await job({ jobId: 'qualification-social-house-01', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: socialVideoInput(houseSources) }, assets: [] });
    assert(house.status === 200, `House fixture failed: ${JSON.stringify(house.value)}`);
    const houseElapsed = Date.now() - houseElapsedStart;
    assert(houseElapsed < 12 * 60 * 1000, `House fixture exceeded the 12-minute deadline: ${String(Math.round(houseElapsed / 1000))}s`);
    const houseContent = socialVideoContent(house);
    assert(visionRequests - visionBeforeHouse === 1, `House photographs were analysed more than once: ${String(visionRequests - visionBeforeHouse)} vision calls`);
    assert(houseContent.durations.includes(30) && houseContent.durations.includes(60), 'House content lost its requested durations');
    const houseUploads = videoUploads(house);
    assert(exportManifestComplete(houseUploads.map(file => ({ filename: file.filename, kind: file.kind, contentType: file.contentType })), 'social_video', [30, 60]), `House uploads did not form a complete manifest: ${JSON.stringify(houseUploads.map(file => [file.filename, file.kind, file.contentType]))}`);
    assert(houseUploads.some(file => file.filename === 'social-video-30-narration.mp3'), 'House narration audio artefact missing');
    assert(houseUploads.some(file => file.filename === 'social-video-render-manifest.json'), 'House render manifest missing');
    for (const upload of houseUploads) {
      const stored = [...socialVideoUploads.values()].find(receipt => receipt.id === upload.id);
      assert(stored, `Upload receipt missing in the broker: ${upload.filename}`);
      assert(await validGeneratedExport({ filename: upload.filename, kind: upload.kind, contentType: upload.contentType }, stored.data, 'social_video'), `Gateway rejected generated video output ${upload.filename}`);
    }
    /** @type {VideoDuration[]} */
    const houseDurations = [30, 60];
    for (const duration of houseDurations) {
      const mp4 = houseUploads.find(file => file.filename === `social-video-${String(duration)}.mp4`);
      assert(mp4, `House ${String(duration)}s MP4 missing`);
      const stored = [...socialVideoUploads.values()].find(receipt => receipt.id === mp4.id);
      assert(stored, `House ${String(duration)}s MP4 was not retained by the broker`);
      const outputPath = resolve(videoWork, `house-${String(duration)}.mp4`);
      await writeFile(outputPath, stored.data);
      const validation = await videoModule.validateRenderedVideo({ path: outputPath, durationSeconds: duration, bytes: stored.data.length, signal: videoSignal });
      assert(validation.frames === duration * 30, `House ${String(duration)}s frame count was ${String(validation.frames)}`);
    }
    const houseVideo = houseContent.videos['30'];
    assert(houseVideo, 'House 30s plan was missing');
    const houseSceneIds = houseVideo.scenes.map(scene => scene.assetId);
    assert(!houseSceneIds.includes(houseSources[5] ? houseSources[5].id : '') && !houseSceneIds.includes(houseSources[6] ? houseSources[6].id : ''), 'Duplicate and poor photographs were not excluded from the plan');
    const stages = socialVideoProgress.map(entry => entry.stage);
    for (const stage of ['preparing', 'planning', 'narration', 'rendering', 'validating', 'uploading']) assert(stages.includes(stage), `Progress stage ${stage} was never reported`);
    const narrationAfterHouse = narrationRequests;
    assert(narrationAfterHouse === 2, `Expected one synthesis per duration, saw ${String(narrationAfterHouse)}`);

    const apartmentSources = await seedPhotoAssets('apartment', [{ width: 1400, height: 1050 }, { width: 1200, height: 1600 }, { width: 1600, height: 1200 }]);
    const apartmentInput = { ...socialVideoInput(apartmentSources), durations: [30], narration: { enabled: false, voiceId: null } };
    const apartment = await job({ jobId: 'qualification-social-apartment-01', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: apartmentInput }, assets: [] });
    assert(apartment.status === 200, `Apartment fixture failed: ${JSON.stringify(apartment.value)}`);
    const apartmentUploads = videoUploads(apartment);
    assert(exportManifestComplete(apartmentUploads.map(file => ({ filename: file.filename, kind: file.kind, contentType: file.contentType })), 'social_video', [30]), 'Apartment uploads did not match the single requested duration');
    assert(!apartmentUploads.some(file => file.kind === 'video-narration'), 'Music-only fixture unexpectedly published narration artefacts');
    assert(narrationRequests === narrationAfterHouse, 'Music-only fixture synthesised narration');
    const apartmentMp4 = apartmentUploads.find(file => file.filename === 'social-video-30.mp4');
    assert(apartmentMp4, 'Apartment 30s MP4 missing');
    const apartmentStored = [...socialVideoUploads.values()].find(receipt => receipt.id === apartmentMp4.id);
    assert(apartmentStored, 'Apartment 30s MP4 was not retained by the broker');
    const apartmentPath = resolve(videoWork, 'apartment-30.mp4');
    await writeFile(apartmentPath, apartmentStored.data);
    assert((await videoModule.validateRenderedVideo({ path: apartmentPath, durationSeconds: 30, bytes: apartmentStored.data.length, signal: videoSignal })).frames === 900, 'Apartment 30s frame count was wrong');

    const largeSources = await seedPhotoAssets('large', Array.from({ length: 30 }, () => ({ width: 3024, height: 4032 })));
    const largeElapsedStart = Date.now();
    const visionBeforeLarge = visionRequests;
    const large = await job({ jobId: 'qualification-social-large-01', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: socialVideoInput(largeSources) }, assets: [] });
    assert(large.status === 200, `Large fixture failed: ${JSON.stringify(large.value)}`);
    assert(Date.now() - largeElapsedStart < 12 * 60 * 1000, 'Large fixture exceeded the 12-minute deadline');
    const largeVideo = socialVideoContent(large).videos['60'];
    assert(largeVideo, 'Large fixture 60s plan was missing');
    assert(largeVideo.scenes.length >= 10, 'Large fixture lost its editorial scene count');
    assert(visionRequests - visionBeforeLarge === 2, `Thirty candidate photographs were not analysed in exactly two bounded batches: ${String(visionRequests - visionBeforeLarge)} request(s)`);

    // Rejections: oversized decode, ungrounded numbers, caption overflow, narration overrun.
    const hugeBytes = await fixturePhoto(0, { width: 9000, height: 6000 });
    const hugeId = 'oversized-photo';
    socialVideoSources.set(hugeId, { filename: 'huge.jpg', contentType: 'image/jpeg', bytes: hugeBytes, digest: sha256(hugeBytes) });
    const oversized = await job({ jobId: 'qualification-social-oversize1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources.slice(0, 3)), sources: [...apartmentSources.slice(0, 3), { id: hugeId, filename: 'huge.jpg', kind: 'photo', contentType: 'image/jpeg', bytes: hugeBytes.length, digest: sha256(hugeBytes) }] } }, assets: [] });
    assert(oversized.status === 422 && oversized.value.retryable === false && /megapixels|decoded/u.test(String(oversized.value.error)), `Oversized photograph was not a permanent failure: ${JSON.stringify(oversized.value)}`);

    copyOverride = { videos: { '30': { scenes: [{ assetId: apartmentSources[0] ? apartmentSources[0].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Bright hall'] } }, { assetId: apartmentSources[1] ? apartmentSources[1].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Living room'] } }, { assetId: apartmentSources[2] ? apartmentSources[2].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Kitchen'] } }], script: [{ text: 'Priced at 999000.', factKeys: ['price'] }] } } };
    const ungrounded = await job({ jobId: 'qualification-social-ground1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources), durations: [30] } }, assets: [] });
    assert(ungrounded.status === 422 && ungrounded.value.retryable === false && /not supported/u.test(String(ungrounded.value.error)), `Ungrounded number was not rejected: ${JSON.stringify(ungrounded.value)}`);

    copyOverride = { videos: { '30': { scenes: [{ assetId: apartmentSources[0] ? apartmentSources[0].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['A caption line deliberately far too wide for the caption area'] } }, { assetId: apartmentSources[1] ? apartmentSources[1].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Second'] } }, { assetId: apartmentSources[2] ? apartmentSources[2].id : '', framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Third'] } }], script: [] } } };
    const overflowCaption = await job({ jobId: 'qualification-social-caption1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources), durations: [30] } }, assets: [] });
    assert(overflowCaption.status === 422 && /caption area/u.test(String(overflowCaption.value.error)), `Overlong caption was not rejected: ${JSON.stringify(overflowCaption.value)}`);

    narrationOverrun.enabled = true;
    const editedConfig = { kind: 'social_video', schemaVersion: 1, templateVersion: 1, durations: [30], music: { id: 'calm-fixture', catalogueVersion: 1 }, narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' }, videos: { '30': { scenes: apartmentSources.slice(0, 3).map(source => ({ assetId: source.id, framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Scene'] } })), script: [{ text: 'This deliberately overlong edited script keeps speaking well beyond the available narration window for this video duration and must be rejected instead of being silently truncated or rewritten for the reviewing agent.', factKeys: [] }] } }, previousCampaignId: null };
    const editedOverrun = await job({ jobId: 'qualification-social-overrun1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources), durations: [30], config: editedConfig } }, assets: [] });
    assert(editedOverrun.status === 422 && /Shorten the script/u.test(String(editedOverrun.value.error)), `Edited narration overrun was not reported: ${JSON.stringify(editedOverrun.value)}`);
    const generatedOverrun = await job({ jobId: 'qualification-social-overrun2', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources), durations: [30] } }, assets: [] });
    assert(generatedOverrun.status === 422 && /shortened/u.test(String(generatedOverrun.value.error)), `Generated narration overrun did not fail after the shortening pass: ${JSON.stringify(generatedOverrun.value)}`);
    narrationOverrun.enabled = false;

    // A successful shortening pass publishes the exact spoken script and keys
    // the retained audio to that final text, while preserving the source key
    // needed to reuse it on an infrastructure retry.
    copyOverride = { videos: { '30': { scenes: apartmentSources.map(source => ({ assetId: source.id, framing: 'fill', focus: { x: 0.5, y: 0.4 }, caption: { lines: ['Scene'] } })), script: [{ text: 'This generated narration is intentionally much too long for the available speaking window and needs a successful shortening pass before it can be rendered.', factKeys: [] }] } } };
    shorteningOverride = { sentences: [{ text: 'A shorter spoken script.', factKeys: [] }] };
    narrationDurationOverrides.push(120, 5);
    const shortened = await job({ jobId: 'qualification-social-shortened1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...socialVideoInput(apartmentSources), durations: [30] } }, assets: [] });
    assert(shortened.status === 200, `Successfully shortened narration failed: ${JSON.stringify(shortened.value)}`);
    assert(socialVideoContent(shortened).videos['30']?.script[0]?.text === 'A shorter spoken script.', 'Published campaign content did not preserve the exact shortened narration');
    const shortenedTiming = videoUploads(shortened).find(file => file.filename === 'social-video-30-timing.json');
    assert(shortenedTiming, 'Shortened narration timing artefact was missing');
    const shortenedTimingBytes = [...socialVideoUploads.values()].find(receipt => receipt.id === shortenedTiming.id)?.data;
    assert(shortenedTimingBytes, 'Shortened narration timing was not retained by the broker');
    const shortenedTimingValue = JSON.parse(shortenedTimingBytes.toString('utf8'));
    assert(shortenedTimingValue.sentences?.[0]?.text === 'A shorter spoken script.' && shortenedTimingValue.cacheKey !== shortenedTimingValue.sourceKey, 'Shortened narration timing used the original script cache identity');

    // Invalid model output gets one repair call, then fails permanently rather
    // than repeating the same job as an infrastructure retry.
    const repairsBefore = modelRepairRequests;
    copyOverride = { videos: { '30': { scenes: [], script: [] } } };
    repairOverride = { videos: { '30': { scenes: [], script: [] } } };
    const invalidPlan = await job({ jobId: 'qualification-social-plan-repair1', type: 'campaign-render', organisationId: 'qualification', payload: { mode: 'social_video', property: socialVideoProperty, brand: socialVideoBrand, socialVideo: { ...apartmentInput, narration: { enabled: false, voiceId: null } } }, assets: [] });
    assert(invalidPlan.status === 422 && invalidPlan.value.retryable === false && /after one repair attempt/u.test(String(invalidPlan.value.error)), `Invalid plan did not fail permanently after one repair: ${JSON.stringify(invalidPlan.value)}`);
    assert(modelRepairRequests - repairsBefore === 1, `Invalid plan made ${String(modelRepairRequests - repairsBefore)} repair requests instead of one`);

    // Repeated identical uploads stay idempotent at the broker.
    const repeatedUpload = await fetch(`http://127.0.0.1:${String(mockPort)}/estate/upload`, { method: 'POST', headers: { 'x-filename': 'social-video-30.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(apartmentStored.data.length), 'x-digest': sha256(apartmentStored.data) }, body: new Uint8Array(apartmentStored.data) });
    const repeatedReceipt = await repeatedUpload.json();
    assert(repeatedUpload.status === 200 && repeatedReceipt.id === apartmentMp4.id, 'Repeated identical upload did not return the existing receipt');
    const conflictingUpload = await fetch(`http://127.0.0.1:${String(mockPort)}/estate/upload`, { method: 'POST', headers: { 'x-filename': 'social-video-30.mp4', 'x-kind': 'video', 'x-content-type': 'video/mp4', 'x-bytes': String(apartmentStored.data.length + 1), 'x-digest': sha256(apartmentStored.data) }, body: new Uint8Array(apartmentStored.data) });
    assert(conflictingUpload.status === 409, 'Conflicting reuse of an output identity was not rejected');
  } finally {
    await rm(videoWork, { recursive: true, force: true }).catch(() => undefined);
  }
  if (process.env.ESTATE_SOCIAL_VIDEO_ONLY === '1') console.log(JSON.stringify({passed:true,contracts:['social-video-house','social-video-apartment-music-only','social-video-large-property','social-video-oversize-rejection','social-video-grounding-rejection','social-video-caption-overflow','social-video-narration-overrun','social-video-upload-idempotency','voice-normalisation','malformed-recording-rejection']}));
  else {
    assert(fullQualificationOutput, 'Full qualification summary was not prepared');
    console.log(fullQualificationOutput);
  }

  }
} finally {
  runtime.kill('SIGTERM'); mock.close();
}
