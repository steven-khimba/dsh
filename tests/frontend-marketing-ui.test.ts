import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { chromium, type Browser, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let browser: Browser;
let origin = '';
let closeServer: (() => Promise<void>) | undefined;
let source = '';
let styles = '';

type HarnessMode = 'marketing' | 'marketing-blocked' | 'marketing-brand-blocked' | 'marketing-booleans' | 'create' | 'create-conflict' | 'create-recovery' | 'create-recovery-conflict' | 'create-uncertain' | 'marketing-job' | 'marketing-pending' | 'marketing-conflict' | 'marketing-conflict-same' | 'marketing-adoption-race' | 'marketing-video' | 'marketing-video-disabled' | 'guided-campaign' | 'brand-job' | 'brand-review';
const capture = async (page: Page, name: string): Promise<void> => {
  if (process.env['DSH_CAPTURE_MARKETING'] !== '1') return;
  await mkdir('/tmp/dsh-marketing-redesign', { recursive: true });
  await page.screenshot({ path: `/tmp/dsh-marketing-redesign/${name}.png`, fullPage: true });
};
async function pageWithHarness(mode: HarnessMode): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.addScriptTag({ content: source });
  await page.evaluate(selected => {
    const harness = (window as unknown as { MarketingHarness: { mount(mode: string): void } }).MarketingHarness;
    harness.mount(selected);
  }, mode);
  return page;
}

beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'marketing-browser-harness.tsx',
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { AgencyBrandPage, GuidedPropertiesPage, MarketingPage, CreatePropertyPage } from './apps/frontend/src/features/marketing/index.ts';
        import './apps/frontend/src/features/marketing/marketing.css';
        const property = { id:'property-1', address:'1 Main Street', marketingType:'sale', status:'draft', factsStatus:'confirmed', facts:{}, factSuggestions:[], factConflicts:[], revision:4 };
        const content = { headline:'A fine home', description:'Original copy', features:['Garden'], socialCaptions:['For sale'], approvalEmail:'Please review.' };
        const assets = [
          { id:'photo-1', kind:'photo', filename:'front.jpg', contentType:'image/jpeg', bytes:100 },
          { id:'photo-2', kind:'photo', filename:'garden.jpg', contentType:'image/jpeg', bytes:100 },
        ];
        const campaign = { id:'campaign-1', propertyId:'property-1', brandVersionId:'brand-1', version:2, revision:4, propertyRevision:4, status:'ready', content, issues:[], photoOrder:['photo-1','photo-2'], crops:{'photo-1':'top'}, assetIds:['photo-1','photo-2'], stale:false, approvalEligible:true, files:[{ id:'campaign-preview-1', kind:'preview', filename:'window-card-preview.png', contentType:'image/png', bytes:2048, previewUrl:'/api/estate-agents/campaigns/campaign-1/preview/campaign-preview-1' }] };
        const detail = { property, assets, campaigns:[campaign], campaignPage:{hasMore:false,nextCursor:null}, jobs:[], history:[] };
        const profile = { authenticated:true, user:{id:'user-1',email:'user@example.test'}, organisationId:'org-1', organisations:[{id:'org-1',name:'Agency',role:'owner'}], agencyExperience:true, estateAgents:{enabled:true,voiceEnabled:false}, crmScope:'full' };
        const createKeys = [], createBodies = [], draftWrites = [], retryPaths = [], campaignUpdateRequests = [], factConfirmations = [], attachmentTargets = [], voiceTargets = [], navigations = [], brandActivationRequests = [];
        let activeMode = '', propertyReads = 0, brandReads = 0, videoReads = 0, videoOptionsReads = 0, videoJobReads = 0, videoCreated = false, videoApproved = false,
        videoCreateBodies = [], videoApproveRequests = [], videoCampaignId = 'campaign-video', videoJobId = 'video-job-1', staleLoadAborts = 0, releaseStaleProperty, lastSavedCampaign, lastSavedJob, recoveryDraft, recoveryMaterialAttached = false, recoveryVoiceBinds = 0, recoveryDraftDeletes = 0, draftMaterialDeletes = 0, voiceDraftDeletes = 0, uncertainReloaded = false, propertyWasCreated = false, recoveryConflictTriggered = false, mountedRoot;
        const recoveryAsset = { id:'asset-recovery', kind:'particulars', filename:'recovery.pdf', contentType:'application/pdf', bytes:128 };
        const recoveryVoice = { id:'00000000-0000-4000-8000-000000000099', filename:'recovery.webm', contentType:'audio/webm', updatedAt:1, expectedChunks:1, uploadedChunks:1, complete:true };
        const runningJob = { id:'job-1', type:'campaign_render', targetId:'campaign-1', status:'running' };
        const failedJob = { ...runningJob, status:'failed', error:'Generation stopped.' };
        const pendingCampaign = { ...campaign, revision:3, status:'generating', content:{ headline:'', description:'', features:[], socialCaptions:[], approvalEmail:'' }, photoOrder:[], crops:{}, approvalEligible:false };
        const generatedCampaign = { ...campaign, revision:4, content:{ ...content, headline:'Generated home' } };
        const colleagueCampaign = { ...campaign, id:'campaign-2', version:3, revision:2, content:{ ...content, headline:'Saved by a colleague' } };
        const colleagueSameCampaign = { ...campaign, revision:5, content:{ ...content, headline:'Saved on the same campaign' } };
        const extractionJob = { id:'extract-1', type:'property_extraction', targetId:'property-1', status:'running' };
        const brandVersion = { id:'brand-1', version:1, revision:1, status:'draft', sourceAssetIds:[], humanSpecification:'Brand', specification:{name:'Brand'}, observations:[], conflicts:[], missingAssets:[], previews:[{ id:'brand-preview-1', filename:'window-card.png', previewUrl:'/api/estate-agents/brand/brand-1/preview/brand-preview-1' }] };
        const office = {
          async request(path, init = {}) {
            const method = init.method || 'GET';
            if (path === '/api/estate-agents/social-video/options') {
              videoOptionsReads += 1;
              if (activeMode === 'marketing-video-disabled') return { enabled:false };
              return { enabled:true, durations:[30,60], defaultDurations:[30,60], music:[{ id:'calm-01', name:'Calm Fixture', mood:'calm', durationSeconds:95 }], voices:[{ id:'21m00Tcm4TlvDq8ikWAM', name:'Rachel', accent:'American' }], narrationConfigured:true, limits:{ dailyGenerations:10 } };
            }
            if (path.startsWith('/api/estate-agents/social-video/music/')) {
              return { sample:true };
            }
            if (path.startsWith('/api/estate-agents/properties/property-1?campaignFamily=social_video')) {
              videoReads += 1;
              const videoAssets = [...assets, { id:'photo-3', kind:'photo', filename:'kitchen.jpg', contentType:'image/jpeg', bytes:100 }];
              if (!videoCreated) return { property, assets:videoAssets, campaigns:[], campaignPage:{ hasMore:false, nextCursor:null }, jobs:[], history:[] };
              const progressTicks = (videoReads - 1) * 2 + videoJobReads;
              const stage = ['preparing','planning','narration','rendering','uploading','validating'][Math.min(5, progressTicks)];
              const running = { id:videoJobId, type:'campaign_render', targetId:videoCampaignId, status:'running', progress:{ stage, duration:30 } };
              const finished = { id:videoJobId, type:'campaign_render', targetId:videoCampaignId, status:'succeeded', progress:{ stage:'ready', duration:null } };
              const done = progressTicks >= 6;
              const videoCampaign = {
                id:videoCampaignId, propertyId:'property-1', brandVersionId:'brand-1', version:1, revision:1, propertyRevision:4, family:'social_video',
                status: done ? (videoApproved ? 'approved' : 'ready') : 'generating',
                content:{ kind:'social_video', schemaVersion:1, templateVersion:1, durations:[30,60], music:{ id:'calm-01', catalogueVersion:1 }, narration:{ enabled:true, voiceId:'21m00Tcm4TlvDq8ikWAM' },
                  videos:{
                    '30':{ scenes:[{ assetId:'photo-1', framing:'fill', focus:{ x:0.5, y:0.4 }, caption:{ lines:['Bright hall'] } },{ assetId:'photo-2', framing:'fit', focus:{ x:0.5, y:0.5 }, caption:{ lines:['Living room'] } },{ assetId:'photo-3', framing:'fill', focus:{ x:0.5, y:0.5 }, caption:{ lines:['Kitchen'] } }], script:[{ text:'A fine home.', factKeys:[] }] },
                    '60':{ scenes:[{ assetId:'photo-1', framing:'fit', focus:{ x:0.4, y:0.5 }, caption:{ lines:['Welcoming entrance'] } },{ assetId:'photo-2', framing:'fill', focus:{ x:0.6, y:0.5 }, caption:{ lines:['Relaxed living'] } },{ assetId:'photo-3', framing:'fit', focus:{ x:0.5, y:0.5 }, caption:{ lines:['Modern kitchen'] } }], script:[{ text:'Take a closer look at this fine home.', factKeys:[] }] },
                  }, previousCampaignId:null },
                issues:[], photoOrder:[], crops:{}, assetIds:['photo-1','photo-2','photo-3'], stale:false, approvalEligible:done && !videoApproved,
                files: done ? [
                  { id:'file-video', kind:'video', filename:'social-video-30.mp4', contentType:'video/mp4', bytes:4096, previewUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/preview/file-video', downloadUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/download/file-video' },
                  { id:'file-cover', kind:'video-cover', filename:'social-video-30-cover.jpg', contentType:'image/jpeg', bytes:2048, previewUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/preview/file-cover' },
                  { id:'file-video-60', kind:'video', filename:'social-video-60.mp4', contentType:'video/mp4', bytes:8192, previewUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/preview/file-video-60', downloadUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/download/file-video-60' },
                  { id:'file-cover-60', kind:'video-cover', filename:'social-video-60-cover.jpg', contentType:'image/jpeg', bytes:2048, previewUrl:'/api/estate-agents/campaigns/' + videoCampaignId + '/preview/file-cover-60' },
                ] : [],
              };
              return { property, assets:videoAssets, campaigns:[videoCampaign], campaignPage:{ hasMore:false, nextCursor:null }, jobs:[done ? finished : running], history:[] };
            }
            if (path === '/api/estate-agents/properties/property-1/social-videos' && method === 'POST') {
              videoCreateBodies.push(JSON.parse(String(init.body)));
              videoCreated = true; videoJobReads = 0;
              return { campaign:{ id:videoCampaignId, propertyId:'property-1', brandVersionId:'brand-1', version:1, revision:1, propertyRevision:4, family:'social_video', status:'generating', content:{ kind:'social_video', schemaVersion:1, templateVersion:1, durations:JSON.parse(String(init.body)).durations, music:{ id:'calm-01', catalogueVersion:1 }, narration:{ enabled:true, voiceId:'21m00Tcm4TlvDq8ikWAM' }, videos:{}, previousCampaignId:null }, issues:[], photoOrder:[], crops:{}, assetIds:[], stale:false, approvalEligible:false, files:[] }, job:{ id:videoJobId, type:'campaign_render', targetId:videoCampaignId, status:'queued', progress:{ stage:'queued', duration:null } } };
            }
            if (path === '/api/estate-agents/jobs/' + videoJobId) { videoJobReads += 1; return { job:{ id:videoJobId, type:'campaign_render', targetId:videoCampaignId, status:videoJobReads >= 6 ? 'succeeded' : 'running', progress:{ stage:videoJobReads >= 6 ? 'ready' : ['preparing','planning','narration','rendering','uploading','validating'][Math.min(5, videoJobReads)], duration:30 } } }; }
            if (path === '/api/estate-agents/campaigns/' + videoCampaignId + '/approve' && method === 'POST') { videoApproveRequests.push(JSON.parse(String(init.body))); videoApproved = true; return { campaign:{ id:videoCampaignId, status:'approved', revision:2, family:'social_video', approvalEligible:false } }; }
            if (path === '/api/estate-agents/properties/property-1') {
              propertyReads += 1;
              if (activeMode === 'marketing-blocked') return { ...detail, property:{ ...property, factsStatus:'proposed' }, campaigns:[] };
              if (activeMode === 'marketing-video') return { ...detail, assets:[...assets, { id:'photo-3', kind:'photo', filename:'kitchen.jpg', contentType:'image/jpeg', bytes:100 }] };
              if (activeMode === 'marketing-booleans') return { ...detail, property:{ ...property, facts:{ berExempt:{ value:' TRUE ', status:'proposed' } } } };
              if (activeMode === 'marketing-adoption-race') {
                if (propertyReads === 1) return { ...detail, jobs:[extractionJob] };
                if (propertyReads === 2) return new Promise((resolve, reject) => {
                  const abort = () => { staleLoadAborts += 1; releaseStaleProperty = undefined; reject(new DOMException('Aborted', 'AbortError')); };
                  if (init.signal?.aborted) abort();
                  else {
                    init.signal?.addEventListener('abort', abort, { once:true });
                    releaseStaleProperty = () => { init.signal?.removeEventListener('abort', abort); resolve(detail); };
                  }
                });
                return { ...detail, campaigns:lastSavedCampaign ? [lastSavedCampaign] : detail.campaigns, jobs:lastSavedJob ? [{ ...lastSavedJob, status:'failed', error:'Test render stopped.' }] : [] };
              }
              if (activeMode === 'marketing-pending') {
                if (propertyReads === 1) return { ...detail, campaigns:[pendingCampaign], jobs:[runningJob] };
                if (propertyReads === 2) return { ...detail, campaigns:[generatedCampaign], jobs:[extractionJob] };
                return { ...detail, campaigns:[generatedCampaign], jobs:[{ ...extractionJob, status:'failed' }] };
              }
              if (activeMode === 'marketing-conflict') return propertyReads === 1
                ? { ...detail, jobs:[extractionJob] }
                : { ...detail, campaigns:[colleagueCampaign], jobs:[{ ...extractionJob, status:'failed' }] };
              if (activeMode === 'marketing-conflict-same') return propertyReads === 1
                ? { ...detail, jobs:[extractionJob] }
                : { ...detail, campaigns:[colleagueSameCampaign], jobs:[{ ...extractionJob, status:'failed' }] };
              return activeMode === 'marketing-job' ? { ...detail, jobs:propertyReads === 1 ? [runningJob] : [failedJob] } : detail;
            }
            if (path.startsWith('/api/estate-agents/properties?')) return { properties:[{ ...property, workflow:{ stage:'campaign', action:'Review marketing', state:'review' } }], next:null };
            if (path === '/api/estate-agents/status') return { activeBrandId:activeMode === 'marketing-blocked' || activeMode === 'marketing-brand-blocked' ? null : 'brand-1' };
            if (path === '/api/estate-agents/brand') {
              brandReads += 1;
              return { versions:[brandVersion], assets:[], jobs:activeMode === 'brand-job' && brandReads === 1 ? [{ id:'brand-job-1', status:'running' }] : activeMode === 'brand-job' && brandReads === 2 ? [{ id:'brand-job-1', status:'failed', error:'Analysis stopped.' }] : [], activeBrandId:null };
            }
            if (path === '/api/estate-agents/brand/brand-1/activate' && method === 'POST') { brandActivationRequests.push(JSON.parse(String(init.body))); return { activeBrandId:'brand-1' }; }
            if (path.endsWith('/retry') && method === 'POST') {
              retryPaths.push(path);
              return { job:{ id:path.includes('brand-job') ? 'brand-job-2' : 'job-2', status:'queued' } };
            }
            if (path === '/api/estate-agents/properties/property-1/facts/confirm' && method === 'POST') {
              const body = JSON.parse(String(init.body));
              factConfirmations.push(body.facts);
              return { property:{ ...property, facts:body.facts, factsStatus:'confirmed', revision:property.revision + 1 } };
            }
            if (path.startsWith('/api/estate-agents/campaigns/') && method === 'PATCH') {
              const body = JSON.parse(String(init.body));
              campaignUpdateRequests.push({ path, revision:body.revision });
              const saved = { ...colleagueCampaign, id:'campaign-3', version:4, revision:1, status:'generating', content:body.content, photoOrder:body.photoOrder, crops:body.crops, assetIds:body.assetIds, approvalEligible:false };
              const job = { id:'campaign-update-job', type:'campaign_render', targetId:saved.id, status:'queued' };
              lastSavedCampaign = saved; lastSavedJob = job;
              return { campaign:saved, job };
            }
            if (path === '/api/estate-agents/draft-material/assets') {
              if (activeMode === 'create-uncertain' && uncertainReloaded) await new Promise(resolve => setTimeout(resolve, 200));
              return { assets:activeMode.startsWith('create-recovery') && !recoveryMaterialAttached || activeMode === 'create-uncertain' && uncertainReloaded ? [recoveryAsset] : [] };
            }
            if (path === '/api/estate-agents/voice-drafts') {
              if (activeMode === 'create-uncertain' && uncertainReloaded) await new Promise(resolve => setTimeout(resolve, 200));
              return { drafts:activeMode.startsWith('create-recovery') && recoveryVoiceBinds < 2 || activeMode === 'create-uncertain' && uncertainReloaded ? [recoveryVoice] : [] };
            }
            if (path === '/api/estate-agents/draft-material/assets/' + recoveryAsset.id && method === 'DELETE') { draftMaterialDeletes += 1; return { ok:true }; }
            if (path === '/api/estate-agents/voice-drafts/' + recoveryVoice.id && method === 'DELETE') { voiceDraftDeletes += 1; return { ok:true }; }
            if (path === '/api/estate-agents/properties/property-created/draft-material' && method === 'POST') {
              attachmentTargets.push(JSON.parse(String(init.body)));
              recoveryMaterialAttached = true;
              return { assets:[recoveryAsset] };
            }
            if (path === '/api/estate-agents/voice-drafts/' + recoveryVoice.id + '/bind' && method === 'POST') {
              voiceTargets.push(JSON.parse(String(init.body)));
              recoveryVoiceBinds += 1;
              if (activeMode === 'create-recovery' && recoveryVoiceBinds === 1) throw new Error('Voice binding interrupted.');
              return { draft:{ ...recoveryVoice, propertyId:'property-created' } };
            }
            if (path === '/api/drafts/property-create') {
              if (method === 'GET') {
                if (activeMode.startsWith('create-recovery') || activeMode === 'create-uncertain') {
                  if (!recoveryDraft) throw Object.assign(new Error('missing'), { status:404 });
                  return { draft:recoveryDraft };
                }
                if (activeMode === 'create-conflict') {
                  await new Promise(resolve => setTimeout(resolve, 350));
                  return { draft:{ data:{address:'Remote House',category:'land',listingType:'sale'}, baseRevision:null, revision:'remote-1' } };
                }
                throw Object.assign(new Error('missing'), { status:404 });
              }
              if (method === 'DELETE') { if (activeMode.startsWith('create-recovery') || activeMode === 'create-uncertain') { recoveryDraft = undefined; recoveryDraftDeletes += 1; } return { ok:true }; }
              const body = JSON.parse(String(init.body));
              draftWrites.push(body);
              if (activeMode === 'create-recovery-conflict' && propertyWasCreated && !recoveryConflictTriggered) {
                recoveryConflictTriggered = true;
                throw { code:'draft_conflict', current:{ data:{ address:'Colleague House', category:'land', listingType:'sale' }, baseRevision:null, revision:'colleague-2' } };
              }
              if (activeMode.startsWith('create-recovery') || activeMode === 'create-uncertain') recoveryDraft = { data:body.data, baseRevision:body.baseRevision, revision:body.writeId };
              return { draft:{ data:body.data, baseRevision:body.baseRevision, revision:body.writeId } };
            }
            if (path === '/api/estate-agents/properties' && method === 'POST') {
              createKeys.push(new Headers(init.headers).get('x-idempotency-key'));
              createBodies.push(JSON.parse(String(init.body)));
              if (activeMode.startsWith('create-recovery')) { propertyWasCreated = true; return { property:{ ...property, id:'property-created', address:JSON.parse(String(init.body)).address } }; }
              throw new Error('Connection lost after submission.');
            }
            throw new Error('Unexpected request: ' + method + ' ' + path);
          },
          cancelPending(){}, dispose(){},
        };
        const props = { client:office, profile, hash:'#properties/org-1/property-1/marketing', onNavigate(hash){ navigations.push(hash); }, async onLaunch(){}, async onProfileChange(){}, async onLinkChat(){} };
        let navigateJourney = () => {};
        function GuidedJourney() {
          const [hash, setHash] = React.useState('#properties');
          navigateJourney = setHash;
          const journeyProps = { ...props, hash, onNavigate(nextHash){ navigations.push(nextHash); setHash(nextHash); } };
          return hash === '#properties' ? <GuidedPropertiesPage {...journeyProps}/> : <MarketingPage {...journeyProps}/>;
        }
        window.MarketingHarness = {
          createKeys,
          createBodies,
          draftWrites,
          retryPaths,
          campaignUpdateRequests,
          factConfirmations,
          attachmentTargets,
          voiceTargets,
          navigations,
          brandActivationRequests,
          recovery: () => ({ recoveryDraft, recoveryMaterialAttached, recoveryVoiceBinds, recoveryDraftDeletes, draftMaterialDeletes, voiceDraftDeletes }),
          counts: () => ({ propertyReads, brandReads, staleLoadAborts, videoReads, videoOptionsReads, videoJobReads }),
          video: () => ({ videoCreated, videoApproved, videoCreateBodies, videoApproveRequests }),
          releaseStale: () => { releaseStaleProperty?.(); },
          navigate: hash => { navigateJourney(hash); },
          mount(mode) {
            activeMode = mode;
            profile.estateAgents.voiceEnabled = mode.startsWith('create-recovery') || mode === 'create-uncertain';
            if (mode.startsWith('create-recovery') && !recoveryDraft && recoveryDraftDeletes === 0) recoveryDraft = { data:{ address:'Recovery House', category:'residential', listingType:'sale' }, baseRevision:null, revision:'recovery-1' };
            mountedRoot?.unmount();
            mountedRoot = createRoot(document.getElementById('root'));
            mountedRoot.render(mode.startsWith('brand-') ? <AgencyBrandPage {...props}/> : mode === 'guided-campaign' ? <GuidedJourney/> : mode === 'marketing-booleans' ? <MarketingPage {...props} hash="#properties/org-1/property-1/overview"/> : mode.startsWith('marketing') ? <MarketingPage {...props}/> : <CreatePropertyPage {...props} hash="#properties/new"/>);
          },
          remount() { if (activeMode === 'create-uncertain') uncertainReloaded = true; this.mount(activeMode); },
        };
      `,
    },
    bundle: true,
    format: 'iife',
    globalName: 'MarketingHarnessBundle',
    platform: 'browser',
    target: 'es2022',
    outdir: 'out',
    write: false,
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  source = bundle.outputFiles.find(file => file.path.endsWith('.js'))?.text ?? '';
  styles = bundle.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '';
  if (!source) throw new Error('The marketing browser harness did not produce JavaScript.');
  const server = createServer((request, response) => {
    if (request.url?.includes('/preview/') || request.url?.startsWith('/fixtures/')) {
      response.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1120" viewBox="0 0 900 1120"><rect width="900" height="1120" fill="#f6f1e8"/><rect x="55" y="55" width="790" height="515" rx="8" fill="#d8e2df"/><path d="M55 475 280 260l145 135 120-105 300 250v30H55Z" fill="#789184"/><text x="70" y="680" fill="#172027" font-family="system-ui,sans-serif" font-size="32" font-weight="700">1 Main Street</text><text x="70" y="730" fill="#65706b" font-family="system-ui,sans-serif" font-size="20">A considered home in the heart of Dublin</text><line x1="70" y1="795" x2="830" y2="795" stroke="#b6b2a8"/><text x="70" y="865" fill="#172027" font-family="system-ui,sans-serif" font-size="44" font-weight="700">For sale · €500,000</text><text x="70" y="1010" fill="#176fc1" font-family="system-ui,sans-serif" font-size="24" font-weight="700">PROOF AGENCY</text></svg>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><head><style>:root{--ink:#172027;--muted:#667079;--blue:#176fc1;--line:#d9dee2;--surface:#fff;--paper:#f6f7f7;--accent-label:#fff}*{box-sizing:border-box}body{margin:0;padding:32px;color:var(--ink);background:var(--paper);font:16px/1.4 system-ui,sans-serif}#root{max-width:1280px;margin:auto}${styles}</style></head><body><div id="root"></div></body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('The marketing test server did not bind a port.');
  origin = `http://127.0.0.1:${String(address.port)}`;
  closeServer = async () => { const closed = once(server, 'close'); server.close(); await closed; };
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await closeServer?.();
});

describe('frontend marketing browser interactions', () => {
  it('opens the campaign panel from a guided Review marketing card and follows later saved-stage changes', async () => {
    const page = await pageWithHarness('guided-campaign');
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('link').filter({ hasText: 'Review marketing' }).click();
      const sources = page.getByRole('button', { name: '1. Sources' });
      const facts = page.getByRole('button', { name: '2. Fact review' });
      const campaignTab = page.getByRole('button', { name: '3. Campaign' });
      await expect.poll(() => campaignTab.getAttribute('aria-current')).toBe('page');
      await expect.poll(() => page.getByLabel('Headline').inputValue()).toBe('A fine home');
      await expect.poll(() => page.locator('.mk-campaign-preview img').count()).toBe(1);
      await capture(page, 'campaign-1440');

      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/documents'); });
      await expect.poll(() => sources.getAttribute('aria-current')).toBe('page');
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/overview'); });
      await expect.poll(() => facts.getAttribute('aria-current')).toBe('page');
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/marketing'); });
      await expect.poll(() => campaignTab.getAttribute('aria-current')).toBe('page');
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/marketing/sources'); });
      await expect.poll(() => sources.getAttribute('aria-current')).toBe('page');
      await expect.poll(() => page.getByRole('heading', { name: 'Photos and documents' }).isVisible()).toBe(true);
      await campaignTab.click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness.navigations.at(-1))).toBe('#properties/org-1/property-1/marketing/campaign');
      await expect.poll(() => campaignTab.getAttribute('aria-current')).toBe('page');
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/instructions/instruction-1/documents'); });
      await expect.poll(() => sources.getAttribute('aria-current')).toBe('page');
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/instructions/instruction-1/marketing'); });
      await expect.poll(() => campaignTab.getAttribute('aria-current')).toBe('page');
    } finally { await page.context().close(); }
  });

  it('uses the compact workflow selector on a phone and keeps the canonical tab route', async () => {
    const page = await pageWithHarness('guided-campaign');
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { navigate(hash: string): void } }).MarketingHarness.navigate('#properties/org-1/property-1/marketing/sources'); });
      const selector = page.getByLabel('Marketing section');
      await expect.poll(() => selector.isVisible()).toBe(true);
      await selector.selectOption('video');
      await expect.poll(() => page.evaluate(() => (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness.navigations.at(-1))).toBe('#properties/org-1/property-1/marketing/video');
      await expect.poll(() => selector.inputValue()).toBe('video');
      await selector.selectOption('campaign');
      await expect.poll(() => page.getByLabel('Headline').isVisible()).toBe(true);
      await expect.poll(() => page.locator('.mk-campaign-preview img').count()).toBe(1);
      expect(await page.locator('.mk-campaign-editor-panel, .mk-campaign-sidebar').evaluateAll(elements => elements.map(element => element.classList.contains('mk-campaign-editor-panel') ? 'editor' : 'sidebar'))).toEqual(['editor', 'sidebar']);
      await capture(page, 'campaign-390');
    } finally { await page.context().close(); }
  });

  it('turns a campaign prerequisite into a direct review action', async () => {
    const page = await pageWithHarness('marketing-blocked');
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      const guidance = page.getByRole('complementary', { name: 'Next step' });
      const action = guidance.getByRole('button', { name: 'Review property details' });
      await expect.poll(() => action.isVisible()).toBe(true);
      await capture(page, 'campaign-blocked-1440');

      await page.getByRole('button', { name: '4. Social video' }).click();
      await expect.poll(() => guidance.getByText('Confirm the property details before creating a social video.').isVisible()).toBe(true);
      await expect.poll(() => action.isVisible()).toBe(true);
      await expect.poll(() => page.getByText('Confirmed facts are required').count()).toBe(0);

      await action.click();
      await expect.poll(() => page.getByRole('button', { name: '2. Fact review' }).getAttribute('aria-current')).toBe('page');
      await expect.poll(() => page.evaluate(() => (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness.navigations.at(-1))).toBe('#properties/org-1/property-1/marketing/facts');
      await expect.poll(() => page.getByRole('heading', { name: 'Check property details' }).isVisible()).toBe(true);
    } finally { await page.context().close(); }
  });

  it('links a missing social-video brand to the agency brand review', async () => {
    const page = await pageWithHarness('marketing-brand-blocked');
    try {
      await page.getByRole('button', { name: '4. Social video' }).click();
      const guidance = page.getByRole('complementary', { name: 'Next step' });
      await expect.poll(() => guidance.getByText('Activate the agency brand before creating a social video.').isVisible()).toBe(true);
      const action = guidance.getByRole('button', { name: 'Review agency brand' });
      await expect.poll(() => action.isVisible()).toBe(true);
      await expect.poll(() => page.getByText('An active agency brand is required').count()).toBe(0);

      await action.click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness.navigations.at(-1))).toBe('#agency-brand');
    } finally { await page.context().close(); }
  });

  it('renders and confirms boolean facts as true, false and explicitly unspecified', async () => {
    const page = await pageWithHarness('marketing-booleans');
    try {
      const select = page.getByRole('combobox', { name: 'BER exempt', exact: true });
      const fact = page.locator('.mk-fact').filter({ has: select });
      const reviewed = fact.getByRole('checkbox', { name: 'Reviewed' });
      const confirm = page.getByRole('button', { name: 'Confirm reviewed facts' });
      expect(await select.inputValue()).toBe('true');
      expect(await select.locator('option:checked').textContent()).toBe('Yes');

      await reviewed.check();
      await confirm.click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { factConfirmations: unknown[] } }).MarketingHarness.factConfirmations.length)).toBe(1);

      await select.selectOption('false');
      await reviewed.check();
      await confirm.click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { factConfirmations: unknown[] } }).MarketingHarness.factConfirmations.length)).toBe(2);

      await select.selectOption('');
      expect(await reviewed.isDisabled()).toBe(true);
      await confirm.click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { factConfirmations: unknown[] } }).MarketingHarness.factConfirmations)).toEqual([
        { berExempt: { value: true, status: 'confirmed' } },
        { berExempt: { value: false, status: 'confirmed' } },
        {},
      ]);
    } finally { await page.context().close(); }
  });

  it('disables approval whenever copy, crop or photograph order differs from the saved version', async () => {
    const page = await pageWithHarness('marketing');
    try {
      await page.getByRole('button', { name: '3. Campaign' }).click();
      const approve = page.getByRole('button', { name: 'Approve marketing pack' });
      await expect.poll(() => approve.isEnabled()).toBe(true);

      const headline = page.getByLabel('Headline');
      await headline.fill('Changed headline');
      await expect.poll(() => approve.isDisabled()).toBe(true);
      await headline.fill('A fine home');
      await expect.poll(() => approve.isEnabled()).toBe(true);

      const crop = page.getByLabel('Crop focus for garden.jpg');
      await crop.selectOption('left');
      await expect.poll(() => approve.isDisabled()).toBe(true);
      await crop.selectOption('centre');
      await expect.poll(() => approve.isEnabled()).toBe(true);

      await page.getByRole('button', { name: 'Move front.jpg down' }).click();
      await expect.poll(() => approve.isDisabled()).toBe(true);
      await page.getByRole('button', { name: 'Move front.jpg up' }).click();
      await expect.poll(() => approve.isEnabled()).toBe(true);

      await approve.click();
      const approvalDialog = page.getByRole('alertdialog', { name: 'Approve version 2?' });
      await expect.poll(() => approvalDialog.isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      await expect.poll(() => approvalDialog.isHidden()).toBe(true);

      await page.getByRole('button', { name: '1. Sources' }).click();
      await page.getByRole('listitem').filter({ hasText: 'front.jpg' }).getByRole('button', { name: 'Delete' }).click();
      const deleteDialog = page.getByRole('alertdialog', { name: 'Delete front.jpg?' });
      await expect.poll(() => deleteDialog.isVisible()).toBe(true);
      await deleteDialog.getByRole('button', { name: 'Keep source' }).click();
      await expect.poll(() => deleteDialog.isHidden()).toBe(true);
    } finally { await page.close(); }
  });

  it('reuses an uncertain create operation key and rotates it only after the submitted payload changes', async () => {
    const page = await pageWithHarness('create');
    try {
      const address = page.getByLabel('Property address');
      await address.fill('1 Main Street');
      const submit = page.getByRole('button', { name: 'Create property' });
      await submit.click();
      await expect.poll(async () => page.getByRole('alert').textContent()).toContain('Connection lost after submission.');
      await submit.click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys.length)).toBe(2);
      await address.fill('2 Main Street');
      await submit.click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys.length)).toBe(3);
      const keys = await page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).not.toBe(keys[1]);
    } finally { await page.close(); }
  });

  it('guards duplicate submits and preserves the saved operation while changed sources load after reload', async () => {
    const page = await pageWithHarness('create-uncertain');
    try {
      const address = page.getByLabel('Property address');
      await expect.poll(() => address.isEnabled()).toBe(true);
      await address.fill('Uncertain House');
      await page.locator('form').evaluate((form: HTMLFormElement) => { form.requestSubmit(); form.requestSubmit(); });
      await expect.poll(async () => page.getByRole('alert').textContent()).toContain('Connection lost after submission.');
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys.length)).toBe(1);

      await page.evaluate(() => { (window as unknown as { MarketingHarness: { remount(): void } }).MarketingHarness.remount(); });
      await expect.poll(() => page.getByLabel('Property address').inputValue()).toBe('Uncertain House');
      expect(await page.getByRole('button', { name: 'Create property' }).isDisabled()).toBe(true);
      await expect.poll(() => page.getByText('recovery.pdf', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Create property' }).click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys.length)).toBe(2);

      const result = await page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: {
          createKeys: string[];
          createBodies: Array<Record<string, unknown>>;
          recovery(): { recoveryDraft?: { data: Record<string, unknown> } };
        } }).MarketingHarness;
        return { keys:harness.createKeys, bodies:harness.createBodies, recovery:harness.recovery() };
      });
      expect(result.keys[1]).toBe(result.keys[0]);
      expect(result.bodies).toEqual([
        { address:'Uncertain House', category:'residential', marketingType:'sale', isAuction:false },
        { address:'Uncertain House', category:'residential', marketingType:'sale', isAuction:false },
      ]);
      expect(result.recovery.recoveryDraft?.data).toMatchObject({ createOperationAssetIds:[] });
      expect(result.recovery.recoveryDraft?.data).not.toHaveProperty('createOperationVoiceDraftId');
    } finally { await page.close(); }
  });

  it('recovers the same created property after a partial material bind and reload', async () => {
    const page = await pageWithHarness('create-recovery');
    try {
      await expect.poll(() => page.getByLabel('Property address').inputValue()).toBe('Recovery House');
      await expect.poll(() => page.getByText('recovery.pdf', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Create property' }).click();
      await expect.poll(async () => page.getByRole('alert').textContent()).toContain('Voice binding interrupted.');

      const first = await page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: {
          createKeys: string[];
          attachmentTargets: Array<{ assetIds: string[] }>;
          voiceTargets: Array<{ propertyId: string }>;
          recovery(): { recoveryDraft?: { data: Record<string, unknown> }; recoveryDraftDeletes: number };
        } }).MarketingHarness;
        return {
          keys: harness.createKeys,
          attachments: harness.attachmentTargets,
          voices: harness.voiceTargets,
          recovery: harness.recovery(),
        };
      });
      expect(first.keys).toHaveLength(1);
      expect(first.attachments).toEqual([{ assetIds: ['asset-recovery'] }]);
      expect(first.voices).toEqual([{ propertyId: 'property-created' }]);
      expect(first.recovery.recoveryDraft?.data).toMatchObject({
        createOperationPropertyId: 'property-created',
        createOperationAssetIds: ['asset-recovery'],
        createOperationVoiceDraftId: '00000000-0000-4000-8000-000000000099',
      });
      expect(first.recovery.recoveryDraftDeletes).toBe(0);
      await expect.poll(() => page.getByLabel('Property address').isDisabled()).toBe(true);

      await page.evaluate(() => {
        (window as unknown as { MarketingHarness: { remount(): void } }).MarketingHarness.remount();
      });
      await expect.poll(() => page.getByRole('button', { name: 'Finish property setup' }).count()).toBe(1);
      await expect.poll(() => page.getByLabel('Property address').isDisabled()).toBe(true);
      await page.getByRole('button', { name: 'Finish property setup' }).click();
      await expect.poll(async () => page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness;
        return harness.navigations.at(-1);
      })).toBe('#properties/org-1/property-created/overview');

      const final = await page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: {
          createKeys: string[];
          attachmentTargets: Array<{ assetIds: string[] }>;
          voiceTargets: Array<{ propertyId: string }>;
          recovery(): { recoveryDraft?: unknown; recoveryDraftDeletes: number };
        } }).MarketingHarness;
        return {
          keys: harness.createKeys,
          attachments: harness.attachmentTargets,
          voices: harness.voiceTargets,
          recovery: harness.recovery(),
        };
      });
      expect(final.keys).toHaveLength(1);
      expect(final.attachments).toEqual([
        { assetIds: ['asset-recovery'] },
        { assetIds: ['asset-recovery'] },
      ]);
      expect(final.voices).toEqual([
        { propertyId: 'property-created' },
        { propertyId: 'property-created' },
      ]);
      expect(final.recovery.recoveryDraft).toBeUndefined();
      expect(final.recovery.recoveryDraftDeletes).toBe(1);
    } finally { await page.close(); }
  });

  it('can discard only the still-private recovery sources and continue to the existing property', async () => {
    const page = await pageWithHarness('create-recovery');
    try {
      await expect.poll(() => page.getByText('recovery.pdf', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Create property' }).click();
      await expect.poll(async () => page.getByRole('alert').textContent()).toContain('Voice binding interrupted.');
      await page.getByRole('button', { name: 'Discard remaining private sources' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Discard remaining private sources?' });
      await dialog.getByRole('button', { name: 'Discard sources and continue' }).click();
      await expect.poll(async () => page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness;
        return harness.navigations.at(-1);
      })).toBe('#properties/org-1/property-created/overview');
      const result = await page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: {
          createKeys: string[];
          recovery(): { recoveryDraft?: unknown; recoveryDraftDeletes: number; draftMaterialDeletes: number; voiceDraftDeletes: number };
        } }).MarketingHarness;
        return { createCount:harness.createKeys.length, ...harness.recovery() };
      });
      expect(result).toMatchObject({ createCount:1, recoveryDraftDeletes:1, draftMaterialDeletes:0, voiceDraftDeletes:1 });
      expect(result.recoveryDraft).toBeUndefined();
    } finally { await page.close(); }
  });

  it('cannot abandon a created property when its recovery-envelope write conflicts', async () => {
    const page = await pageWithHarness('create-recovery-conflict');
    try {
      await expect.poll(() => page.getByText('recovery.pdf', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Create property' }).click();
      await expect.poll(() => page.getByText('This form changed on another device.').count()).toBe(1);
      expect(await page.getByRole('button', { name: 'Use saved version' }).count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Discard remaining private sources' }).isDisabled()).toBe(true);
      expect(await page.getByLabel('Property address').isDisabled()).toBe(true);
      await page.getByRole('button', { name: 'Keep this device' }).click();
      await page.getByRole('button', { name: 'Finish property setup' }).click();
      await expect.poll(async () => page.evaluate(() => {
        const harness = (window as unknown as { MarketingHarness: { navigations: string[] } }).MarketingHarness;
        return harness.navigations.at(-1);
      })).toBe('#properties/org-1/property-created/overview');
      expect(await page.evaluate(() => (window as unknown as { MarketingHarness: { createKeys: string[] } }).MarketingHarness.createKeys.length)).toBe(1);
    } finally { await page.close(); }
  });

  it('waits for the initial property-create draft restore before accepting edits', async () => {
    const page = await pageWithHarness('create-conflict');
    try {
      const address = page.getByLabel('Property address');
      expect(await address.isDisabled()).toBe(true);
      await expect.poll(() => address.inputValue()).toBe('Remote House');
      await expect.poll(() => address.isEnabled()).toBe(true);
      await address.fill('Local House');
      expect(await address.inputValue()).toBe('Local House');
      await expect.poll(async () => page.evaluate(() => {
        const writes = (window as unknown as { MarketingHarness: { draftWrites: Array<{ revision: string | null }> } }).MarketingHarness.draftWrites;
        return writes.some(write => write.revision === 'remote-1');
      }), { timeout: 3_000 }).toBe(true);
    } finally { await page.context().close(); }
  });

  it('polls active marketing and brand jobs and exposes the existing retry operation', async () => {
    const marketing = await pageWithHarness('marketing-job');
    try {
      await marketing.getByRole('button', { name: '3. Campaign' }).click();
      const retry = marketing.getByRole('button', { name: 'Retry Campaign generation' });
      await expect.poll(() => retry.count(), { timeout: 4_000 }).toBe(1);
      await retry.click();
      await expect.poll(async () => marketing.evaluate(() => (window as unknown as { MarketingHarness: { retryPaths: string[] } }).MarketingHarness.retryPaths.includes('/api/estate-agents/jobs/job-1/retry'))).toBe(true);
      const reads = await marketing.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { propertyReads: number } } }).MarketingHarness.counts().propertyReads);
      expect(reads).toBeGreaterThanOrEqual(2);
    } finally { await marketing.context().close(); }

    const brand = await pageWithHarness('brand-job');
    try {
      const retry = brand.getByRole('button', { name: 'Retry brand analysis' });
      await expect.poll(() => retry.count(), { timeout: 4_000 }).toBe(1);
      await retry.click();
      await expect.poll(async () => brand.evaluate(() => (window as unknown as { MarketingHarness: { retryPaths: string[] } }).MarketingHarness.retryPaths.includes('/api/estate-agents/jobs/brand-job-1/retry'))).toBe(true);
      const reads = await brand.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { brandReads: number } } }).MarketingHarness.counts().brandReads);
      expect(reads).toBeGreaterThanOrEqual(2);
    } finally { await brand.context().close(); }
  }, 12_000);

  it('puts brand previews before source management, keeps raw JSON advanced and confirms activation', async () => {
    const page = await pageWithHarness('brand-review');
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      const preview = page.getByRole('img', { name: 'window-card.png sample output' });
      await expect.poll(() => preview.count()).toBe(1);
      await capture(page, 'agency-brand-1440');
      await page.setViewportSize({ width: 390, height: 844 });
      await capture(page, 'agency-brand-390');
      const specification = page.getByRole('heading', { name: 'Brand specification v1' });
      expect(await page.locator('.mk-brand-version, .mk-brand-review > aside').evaluateAll(elements => elements.map(element => element.classList.contains('mk-brand-version') ? 'preview' : 'history'))).toEqual(['preview', 'history']);
      const sources = page.getByRole('heading', { name: 'Brand sources' });
      const positions = await Promise.all([specification.boundingBox(), sources.boundingBox()]);
      expect(positions[0]?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(positions[1]?.y ?? 0);
      const advanced = page.getByText('Advanced: edit specification and regenerate samples', { exact: true });
      await expect.poll(() => advanced.count()).toBe(1);
      expect(await page.getByLabel('Structured specification (JSON)').isHidden()).toBe(true);
      await advanced.click();
      await expect.poll(() => page.getByLabel('Structured specification (JSON)').isVisible()).toBe(true);
      await page.getByRole('button', { name: 'Activate specification' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Activate brand version 1?' });
      await expect.poll(() => dialog.isVisible()).toBe(true);
      await dialog.getByRole('button', { name: 'Activate specification' }).click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { brandActivationRequests: unknown[] } }).MarketingHarness.brandActivationRequests.length)).toBe(1);
      const request = await page.evaluate(() => (window as unknown as { MarketingHarness: { brandActivationRequests: unknown[] } }).MarketingHarness.brandActivationRequests[0]);
      expect(request).toEqual({ revision: 1 });
    } finally { await page.context().close(); }
  });

  it('re-seeds the editor when a pending campaign becomes a generated saved revision', async () => {
    const page = await pageWithHarness('marketing-pending');
    try {
      await page.getByRole('button', { name: '3. Campaign' }).click();
      const headline = page.getByLabel('Headline');
      expect(await headline.inputValue()).toBe('');
      expect(await headline.isDisabled()).toBe(true);
      expect(await page.getByRole('button', { name: 'Save changes and update previews' }).isDisabled()).toBe(true);
      await expect.poll(() => headline.inputValue(), { timeout: 4_000 }).toBe('Generated home');
      await expect.poll(() => headline.isEnabled()).toBe(true);
      await expect.poll(() => page.getByRole('button', { name: 'Approve marketing pack' }).isEnabled()).toBe(true);
      await headline.fill('A genuine local edit');
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { propertyReads: number } } }).MarketingHarness.counts().propertyReads), { timeout: 4_000 }).toBeGreaterThanOrEqual(3);
      expect(await headline.inputValue()).toBe('A genuine local edit');
      expect(await page.getByRole('button', { name: 'Approve marketing pack' }).isDisabled()).toBe(true);
    } finally { await page.context().close(); }
  }, 8_000);

  it('preserves unsaved edits and requires an explicit choice when a newer campaign revision arrives', async () => {
    const keepPage = await pageWithHarness('marketing-conflict');
    try {
      await keepPage.getByRole('button', { name: '3. Campaign' }).click();
      const headline = keepPage.getByLabel('Headline');
      await headline.fill('My unsaved headline');
      await expect.poll(() => keepPage.getByText('Marketing version 3 changed while you were editing.').count(), { timeout: 4_000 }).toBe(1);
      expect(await headline.inputValue()).toBe('My unsaved headline');
      expect(await keepPage.getByRole('button', { name: 'Save changes and update previews' }).isDisabled()).toBe(true);
      expect(await keepPage.getByRole('button', { name: 'Approve marketing pack' }).isDisabled()).toBe(true);
      await keepPage.getByRole('button', { name: 'Keep my edits' }).click();
      expect(await headline.inputValue()).toBe('My unsaved headline');
      await expect.poll(() => keepPage.getByRole('button', { name: 'Save changes and update previews' }).isEnabled()).toBe(true);
      expect(await keepPage.getByRole('button', { name: 'Approve marketing pack' }).isDisabled()).toBe(true);
      await keepPage.getByRole('button', { name: 'Save changes and update previews' }).click();
      await expect.poll(async () => keepPage.evaluate(() => (window as unknown as { MarketingHarness: { campaignUpdateRequests: Array<{ path: string; revision: number }> } }).MarketingHarness.campaignUpdateRequests)).toEqual([{ path: '/api/estate-agents/campaigns/campaign-2', revision: 2 }]);
      expect(await headline.inputValue()).toBe('My unsaved headline');
      expect(await keepPage.getByText('changed while you were editing.').count()).toBe(0);
    } finally { await keepPage.context().close(); }

    const savedPage = await pageWithHarness('marketing-conflict');
    try {
      await savedPage.getByRole('button', { name: '3. Campaign' }).click();
      const headline = savedPage.getByLabel('Headline');
      await headline.fill('Another unsaved headline');
      await expect.poll(() => savedPage.getByRole('button', { name: 'Use saved version' }).count(), { timeout: 4_000 }).toBe(1);
      await savedPage.getByRole('button', { name: 'Use saved version' }).click();
      expect(await headline.inputValue()).toBe('Saved by a colleague');
      await expect.poll(() => savedPage.getByRole('button', { name: 'Approve marketing pack' }).isEnabled()).toBe(true);
    } finally { await savedPage.context().close(); }
  }, 10_000);

  it('also preserves unsaved edits when the same campaign id advances revision', async () => {
    const page = await pageWithHarness('marketing-conflict-same');
    try {
      await page.getByRole('button', { name: '3. Campaign' }).click();
      const headline = page.getByLabel('Headline');
      await headline.fill('Local edit on the original campaign');
      await expect.poll(() => page.getByText('Marketing version 2 changed while you were editing.').count(), { timeout: 4_000 }).toBe(1);
      expect(await headline.inputValue()).toBe('Local edit on the original campaign');
      expect(await page.getByRole('button', { name: 'Save changes and update previews' }).isDisabled()).toBe(true);
      await page.getByRole('button', { name: 'Use saved version' }).click();
      expect(await headline.inputValue()).toBe('Saved on the same campaign');
    } finally { await page.context().close(); }
  });

  it('cannot let a deferred pre-save load overwrite an authoritatively adopted campaign', async () => {
    const page = await pageWithHarness('marketing-adoption-race');
    try {
      await page.getByRole('button', { name: '3. Campaign' }).click();
      const headline = page.getByLabel('Headline');
      await headline.fill('Local edit survives the stale load');
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { propertyReads: number } } }).MarketingHarness.counts().propertyReads), { timeout: 4_000 }).toBe(2);
      await page.getByRole('button', { name: 'Save changes and update previews' }).click();
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { campaignUpdateRequests: unknown[] } }).MarketingHarness.campaignUpdateRequests.length)).toBe(1);
      await page.evaluate(() => { (window as unknown as { MarketingHarness: { releaseStale(): void } }).MarketingHarness.releaseStale(); });
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { staleLoadAborts: number } } }).MarketingHarness.counts().staleLoadAborts)).toBe(1);
      expect(await headline.inputValue()).toBe('Local edit survives the stale load');
      expect(await page.getByText('changed while you were editing.').count()).toBe(0);
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { propertyReads: number } } }).MarketingHarness.counts().propertyReads), { timeout: 4_000 }).toBeGreaterThanOrEqual(3);
    } finally { await page.context().close(); }
  }, 8_000);

  it('adopts completed social-video plans without a remount and keeps duration-specific scene edits separate', async () => {
    const page = await pageWithHarness('marketing-video');
    try {
      await page.getByRole('button', { name: '4. Social video' }).click();
      await expect.poll(() => page.getByRole('heading', { name: 'Social video' }).count()).toBe(1);
      const generate = page.getByRole('button', { name: 'Generate social video' });
      await expect.poll(() => generate.isEnabled(), { timeout: 4_000 }).toBe(true);
      await generate.click();
      await expect.poll(() => page.getByText(/Preparing photographs|Planning the video|Recording narration|Rendering|Uploading outputs|Validating/).count(), { timeout: 5_000 }).toBeGreaterThan(0);
      const approve = page.getByRole('button', { name: 'Approve social video' });
      await expect.poll(() => approve.count(), { timeout: 18_000 }).toBe(1);
      await expect.poll(() => approve.isEnabled(), { timeout: 14_000 }).toBe(true);
      await expect.poll(() => page.locator('.mk-video-result video').count(), { timeout: 4_000 }).toBe(1);
      await expect.poll(() => page.locator('.mk-video-variants button').count(), { timeout: 4_000 }).toBe(2);
      await page.getByRole('button', { name: 'Edit and regenerate' }).click();
      const durationEditors = page.locator('.mk-video-editor-duration');
      await expect.poll(() => durationEditors.count()).toBe(2);
      const shortCaption = durationEditors.nth(0).getByLabel('Caption').first();
      const longCaption = durationEditors.nth(1).getByLabel('Caption').first();
      expect(await shortCaption.inputValue()).toBe('Bright hall');
      expect(await durationEditors.nth(0).getByLabel('Framing').first().inputValue()).toBe('fill');
      expect(await longCaption.inputValue()).toBe('Welcoming entrance');
      expect(await durationEditors.nth(1).getByLabel('Framing').first().inputValue()).toBe('fit');
      await shortCaption.fill('Edited short caption');
      expect(await longCaption.inputValue()).toBe('Welcoming entrance');
      expect(await approve.isDisabled()).toBe(true);
      await shortCaption.fill('Bright hall');
      await expect.poll(() => approve.isEnabled()).toBe(true);
      await approve.click();
      await page.getByRole('button', { name: 'Approve videos' }).click();
      await expect.poll(() => page.getByRole('link', { name: 'social-video-30.mp4' }).count()).toBe(1);
      const created = await page.evaluate(() => (window as unknown as { MarketingHarness: { video(): { videoCreateBodies: unknown[]; videoApproved: boolean } } }).MarketingHarness.video());
      expect(created.videoApproved).toBe(true);
      expect(created.videoCreateBodies[0]).toMatchObject({ revision: 4, durations: [30, 60], musicId: 'calm-01', narration: { enabled: true, voiceId: '21m00Tcm4TlvDq8ikWAM' } });
    } finally { await page.context().close(); }
  }, 45_000);

  it('settles after one disabled social-video options read', async () => {
    const page = await pageWithHarness('marketing-video-disabled');
    try {
      await page.getByRole('button', { name: '4. Social video' }).click();
      await expect.poll(() => page.getByText('not enabled for this agency yet').count()).toBe(1);
      await expect.poll(async () => page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { videoReads: number; videoOptionsReads: number } } }).MarketingHarness.counts())).toMatchObject({ videoReads: 1, videoOptionsReads: 1 });
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => (window as unknown as { MarketingHarness: { counts(): { videoReads: number; videoOptionsReads: number } } }).MarketingHarness.counts())).toMatchObject({ videoReads: 1, videoOptionsReads: 1 });
    } finally { await page.context().close(); }
  });
});
