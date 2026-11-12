import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { brandSpecJsonSchema, brandSpecSchema } from '../runtime/estate/brand-spec.mjs';

const validateGatewayBrandSpec=new Ajv2020({allErrors:true}).compile(brandSpecJsonSchema);
const layout=(width:number,height:number,unit:'mm'|'px',orientation:'portrait'|'landscape'|'square')=>({width,height,unit,orientation,heroRatio:.5});
const layoutSet=()=>({brochure:layout(210,297,'mm','portrait'),windowCard:layout(420,297,'mm','landscape'),socialSquare:layout(1080,1080,'px','square'),socialPortrait:layout(1080,1350,'px','portrait')});
const brandSpec=()=>({
  schemaVersion:1,agencyName:'Test Agency',confidence:.8,
  colours:{muted:'#cccccc',primary:'#aabbcc',secondary:'#445566',accent:'#778899',background:'#ffffff',text:'#111111'},
  typography:{heading:{family:'Arial',fallbacks:['sans-serif'],weight:700},body:{family:'Arial',fallbacks:['sans-serif'],weight:400}},
  logos:{primaryAssetId:null,minimumWidthPx:100,clearSpaceRatio:.2,placement:'top-left'},
  spacing:{unitPx:8,pageMarginsMm:[10,10,10,10],gridColumns:12,gutterMm:5},layouts:{sales:layoutSet(),lettings:layoutSet()},
  imagery:{crop:'centre',cornerRadiusPx:0,overlayOpacity:.7},content:{tone:'Clear and factual',featureStyle:'bullets',prohibitedClaims:[]},
  footer:{showLicenceNumber:true,alignment:'left',contactLines:[]},ber:{placement:'footer',minimumWidthMm:20,background:'#abcdef'},evidence:[],warnings:[],
});

describe('estate brand runtime schema',()=>{
  it('uses the JSON contract while retaining Zod parsed-output behaviour',()=>{
    const input=brandSpec();
    const parsed=brandSpecSchema.parse(input) as any;
    expect(validateGatewayBrandSpec(input)).toBe(true);
    expect(parsed).not.toBe(input);
    expect(parsed.layouts).not.toBe(input.layouts);
    expect(Object.keys(parsed.colours)).toEqual(['primary','secondary','accent','background','text','muted']);
    expect(parsed.colours).toEqual({primary:'#AABBCC',secondary:'#445566',accent:'#778899',background:'#FFFFFF',text:'#111111',muted:'#CCCCCC'});
    expect(parsed.ber.background).toBe('#ABCDEF');
    expect(parsed.layouts.sales.brochure).toEqual({width:210,height:297,unit:'mm',orientation:'portrait',heroRatio:.5});
    (input.layouts.sales.brochure as any).template='editorial-a4';
    expect((brandSpecSchema.parse(input) as any).layouts.sales.brochure).toEqual({width:210,height:297,unit:'mm',orientation:'portrait',heroRatio:.5,template:'editorial-a4'});
  });

  it('keeps shared strictness aligned for JSON and JavaScript edge cases',()=>{
    const cases:Array<(value:any)=>void>=[
      value=>{value.agencyName='';},value=>{value.logos.unexpected=true;},
      value=>{value.layouts.sales.brochure.template='editorial-a4';value.layouts.sales.brochure.width=211;},
      value=>{value.confidence=Number.NaN;},value=>{value.content.prohibitedClaims=new Array(1);},value=>{value.colours=null;},
    ];
    for(const mutate of cases){
      const value=brandSpec();mutate(value);
      expect(validateGatewayBrandSpec(value)).toBe(false);
      const result=brandSpecSchema.safeParse(value);
      expect(result.success).toBe(false);
      if(!result.success)expect(result.error).toBeInstanceOf(z.ZodError);
    }
    const optional=brandSpec() as any;optional.logos.darkAssetId=undefined;
    expect(validateGatewayBrandSpec(optional)).toBe(true);
    const optionalParsed=brandSpecSchema.parse(optional) as any;
    expect(Object.hasOwn(optionalParsed.logos,'darkAssetId')).toBe(true);
    expect(optionalParsed.logos.darkAssetId).toBeUndefined();
    optional.logos.darkAssetId=null;
    expect((brandSpecSchema.parse(optional) as any).logos.darkAssetId).toBeNull();
    const exotic=brandSpec() as any;exotic.colours=Object.assign(Object.create(null),exotic.colours);
    expect(validateGatewayBrandSpec(exotic)).toBe(true);
    expect(Object.getPrototypeOf((brandSpecSchema.parse(exotic) as any).colours)).toBe(Object.prototype);
    const inherited=Object.create(brandSpec());
    expect(validateGatewayBrandSpec(inherited)).toBe(true);
    expect(brandSpecSchema.parse(inherited)).toMatchObject({agencyName:'Test Agency',layouts:{sales:{brochure:{width:210}}}});
    const uncoerced=brandSpec() as any;uncoerced.confidence='0.8';
    expect(brandSpecSchema.safeParse(uncoerced).success).toBe(false);
  });

  it('preserves the two intentional runtime/gateway semantic differences',()=>{
    const subunit=brandSpec() as any;subunit.layouts.sales.windowCard.width=.5;
    expect(validateGatewayBrandSpec(subunit)).toBe(false);
    expect(brandSpecSchema.safeParse(subunit).success).toBe(true);
    const unicode=brandSpec() as any;unicode.agencyName='😀'.repeat(81);
    expect(validateGatewayBrandSpec(unicode)).toBe(true);
    const result=brandSpecSchema.safeParse(unicode);
    expect(result.success).toBe(false);
    if(!result.success){expect(result.error).toBeInstanceOf(z.ZodError);expect(result.error.issues[0]?.path).toEqual(['agencyName']);}
    expect(()=>brandSpecSchema.parse(unicode)).toThrow(z.ZodError);
  });
});
