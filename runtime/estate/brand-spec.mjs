import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import brandSpecJsonSchema from './brand-spec.schema.json' with { type: 'json' };

// The runtime historically accepted positive sub-unit layout dimensions while
// the public/gateway contract requires at least one unit. Keep that runtime
// compatibility without duplicating the rest of the brand specification.
const runtimeJsonSchema=structuredClone(brandSpecJsonSchema);
for(const field of ['width','height']){
  const dimension=runtimeJsonSchema.$defs.layoutShape.properties[field];
  delete dimension.minimum;
  dimension.exclusiveMinimum=0;
}

const validateRuntimeBrandSpec=new Ajv2020({allErrors:true,strict:true}).compile(runtimeJsonSchema);

function decodePointer(value){return value.replaceAll('~1','/').replaceAll('~0','~');}
function issuePath(error){
  const path=error.instancePath.split('/').slice(1).map(decodePointer).map(part=>/^\d+$/.test(part)?Number(part):part);
  if(error.keyword==='required'&&typeof error.params?.missingProperty==='string')path.push(error.params.missingProperty);
  return path;
}
function resolveSchema(node){
  if(!node?.$ref)return node;
  const parts=node.$ref.replace(/^#\//,'').split('/').map(decodePointer);
  return parts.reduce((value,part)=>value?.[part],runtimeJsonSchema);
}
function schemaProperties(node){
  if(!node)return{};
  return{...(node.$ref?schemaProperties(resolveSchema(node)):{}),...(node.properties??{})};
}
function utf16LengthIssues(value,node,path=[],issues=[]){
  const resolved=resolveSchema(node);
  if(typeof value==='string'){
    const minimum=node?.minLength??resolved?.minLength;
    const maximum=node?.maxLength??resolved?.maxLength;
    if(minimum!==undefined&&value.length<minimum)issues.push({path,message:`String must contain at least ${minimum} character(s)`});
    if(maximum!==undefined&&value.length>maximum)issues.push({path,message:`String must contain at most ${maximum} character(s)`});
    return issues;
  }
  if(Array.isArray(value)){
    value.forEach((item,index)=>utf16LengthIssues(item,resolved?.items,[...path,index],issues));
    return issues;
  }
  if(value!==null&&typeof value==='object'){
    for(const [key,propertySchema]of Object.entries(schemaProperties(node)))if(key in value)utf16LengthIssues(value[key],propertySchema,[...path,key],issues);
  }
  return issues;
}

// Zod object parsing returns a fresh, schema-ordered plain object. Rebuild the
// AJV-validated value from the JSON Schema so callers retain that behaviour,
// including the existing colour normalisation.
function parsedValue(value,node){
  if(node?.$ref?.endsWith('/colour'))return value.toUpperCase();
  const resolved=resolveSchema(node);
  const properties=schemaProperties(node);
  if(value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(properties).length){
    const result={};
    for(const [key,propertySchema]of Object.entries(properties))if(key in value)result[key]=parsedValue(value[key],propertySchema);
    return result;
  }
  if(Array.isArray(value))return value.map(item=>parsedValue(item,resolved?.items));
  return value;
}

const brandSpecSchema=z.unknown().superRefine((value,context)=>{
  if(!validateRuntimeBrandSpec(value)){
    for(const error of validateRuntimeBrandSpec.errors??[])context.addIssue({code:z.ZodIssueCode.custom,path:issuePath(error),message:`Brand specification ${error.message??'is invalid'}`});
    return;
  }
  for(const issue of utf16LengthIssues(value,runtimeJsonSchema))context.addIssue({code:z.ZodIssueCode.custom,...issue});
}).transform(value=>parsedValue(value,runtimeJsonSchema));

export{brandSpecJsonSchema,brandSpecSchema};
