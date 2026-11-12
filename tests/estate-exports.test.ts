import { estateContentType } from '../apps/gateway/src/estate-content-type.js';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe,expect,it } from 'vitest';
import { brandExportsMatchSpecification,campaignExportsMatchContent,validGeneratedExport } from '../apps/gateway/src/estate-exports.js';

const encoder=new TextEncoder();
const content={
  headline:'A fine home',
  description:'Well presented throughout.',
  features:['Three bedrooms','Private garden'],
  socialCaptions:['First caption','Second caption'],
  approvalEmail:'Please approve this campaign.',
};
const file=(filename:string,kind:string,contentType:string,text:string)=>({filename,kind,contentType,bytes:encoder.encode(text)});

describe('estate asset content types', () => {
  it.each([
    ['application/octet-stream', 'Font.TTF', 'font/ttf'],
    ['application/font-sfnt', 'font.otf', 'font/otf'],
    ['application/octet-stream', 'font.woff', 'font/woff'],
    ['application/octet-stream', 'font.woff2', 'font/woff2'],
    ['application/octet-stream', 'document.pdf', 'application/octet-stream'],
    ['image/png', 'font.ttf', 'image/png'],
  ])('normalises %s and %s to %s', (type, filename, expected) => {
    expect(estateContentType(type, filename)).toBe(expected);
  });
});

describe('estate generated export content binding',()=>{
  it('rejects interactive actions in renderer-labelled PDFs',async()=>{
    const pdf={filename:'property-brochure.pdf',kind:'brochure',contentType:'application/pdf'};
    const inert=await PDFDocument.create();inert.addPage([612,792]);
    expect(await validGeneratedExport(pdf,await inert.save({useObjectStreams:false}),'campaign')).toBe(true);
    const active=await PDFDocument.create();active.addPage([612,792]);
    const action=active.context.obj({S:PDFName.of('JavaScript'),JS:PDFString.of('app.alert(1)')});
    active.catalog.set(PDFName.of('OpenAction'),active.context.register(action));
    expect(await validGeneratedExport(pdf,await active.save({useObjectStreams:false}),'campaign')).toBe(false);
  });

  it('accepts the renderer canonical campaign projections',()=>{
    const files=[
      file('listing-copy.json','listing-copy','application/json',JSON.stringify(content,null,2)),
      file('social-captions.txt','social-copy','text/plain',`${content.socialCaptions.join('\n\n')}\n`),
      file('approval-email.txt','approval-email','text/plain',`${content.approvalEmail}\n`),
    ];
    expect(campaignExportsMatchContent(files,content)).toBe(true);
  });

  it('rejects valid-looking campaign exports that do not bind to the reviewed result',()=>{
    expect(campaignExportsMatchContent([
      file('listing-copy.json','listing-copy','application/json',JSON.stringify({...content,headline:'Different home'})),
    ],content)).toBe(false);
    expect(campaignExportsMatchContent([
      file('social-captions.txt','social-copy','text/plain',content.socialCaptions.join('\n\n')),
    ],content)).toBe(false);
    expect(campaignExportsMatchContent([
      file('approval-email.txt','approval-email','text/plain','Different approval text\n'),
    ],content)).toBe(false);
  });

  it('binds the brand JSON including render-time preview warnings',()=>{
    const specification={agencyName:'Agency',warnings:['Fallback font used']};
    const matching=[file('brand-specification.json','brand-specification','application/json',JSON.stringify(specification,null,2))];
    expect(brandExportsMatchSpecification(matching,specification)).toBe(true);
    expect(brandExportsMatchSpecification(matching,{...specification,warnings:[]})).toBe(false);
  });
});
