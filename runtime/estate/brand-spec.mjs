import Ajv2020 from 'ajv/dist/2020.js';
import { z } from 'zod';
import brandSpecJsonSchema from './brand-spec.schema.json' with { type: 'json' };

const Ajv = /** @type {typeof import('ajv/dist/2020.js').default} */ (/** @type {unknown} */ (Ajv2020));

/**
 * @typedef {{
 *   $ref?: string,
 *   $defs?: Record<string, SchemaNode>,
 *   properties?: Record<string, SchemaNode>,
 *   items?: SchemaNode,
 *   minLength?: number,
 *   maxLength?: number,
 *   minimum?: number,
 *   exclusiveMinimum?: number
 * }} SchemaNode
 */

// The runtime historically accepted positive sub-unit layout dimensions while
// the public/gateway contract requires at least one unit. Keep that runtime
// compatibility without duplicating the rest of the brand specification.
const runtimeJsonSchema=/** @type {SchemaNode & { $defs: Record<string, SchemaNode> }} */ (structuredClone(brandSpecJsonSchema));
for(const field of ['width','height']){
  const dimension=runtimeJsonSchema.$defs.layoutShape?.properties?.[field];
  if (!dimension) throw new Error(`Brand layout schema is missing ${field}.`);
  delete dimension.minimum;
  dimension.exclusiveMinimum=0;
}

const validateRuntimeBrandSpec=new Ajv({allErrors:true,strict:true}).compile(runtimeJsonSchema);

/** @param {string} value */
function decodePointer(value){return value.replaceAll('~1','/').replaceAll('~0','~');}
/** @param {import('ajv').ErrorObject} error @returns {(string | number)[]} */
function issuePath(error){
  const path=error.instancePath.split('/').slice(1).map(decodePointer).map(part=>/^\d+$/.test(part)?Number(part):part);
  if(error.keyword==='required'&&typeof error.params?.missingProperty==='string')path.push(error.params.missingProperty);
  return path;
}
/** @param {SchemaNode | undefined} node @returns {SchemaNode | undefined} */
function resolveSchema(node){
  if(!node?.$ref)return node;
  const parts=node.$ref.replace(/^#\//,'').split('/').map(decodePointer);
  return parts.reduce((value,part)=>value && /** @type {Record<string, SchemaNode>} */ (value)[part],/** @type {SchemaNode | undefined} */ (runtimeJsonSchema));
}
/** @param {SchemaNode | undefined} node @returns {Record<string, SchemaNode>} */
function schemaProperties(node){
  if(!node)return{};
  return{...(node.$ref?schemaProperties(resolveSchema(node)):{}),...(node.properties??{})};
}
/**
 * @param {unknown} value
 * @param {SchemaNode | undefined} node
 * @param {(string | number)[]} [path]
 * @param {{ path: (string | number)[], message: string }[]} [issues]
 */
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
    const record=/** @type {Record<string, unknown>} */ (value);
    for(const [key,propertySchema]of Object.entries(schemaProperties(node)))if(key in record)utf16LengthIssues(record[key],propertySchema,[...path,key],issues);
  }
  return issues;
}

// Zod object parsing returns a fresh, schema-ordered plain object. Rebuild the
// AJV-validated value from the JSON Schema so callers retain that behaviour,
// including the existing colour normalisation.
/** @param {unknown} value @param {SchemaNode | undefined} node @returns {unknown} */
function parsedValue(value,node){
  if(node?.$ref?.endsWith('/colour') && typeof value === 'string')return value.toUpperCase();
  const resolved=resolveSchema(node);
  const properties=schemaProperties(node);
  if(value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(properties).length){
    const source=/** @type {Record<string, unknown>} */ (value);
    /** @type {Record<string, unknown>} */
    const result={};
    for(const [key,propertySchema]of Object.entries(properties))if(key in source)result[key]=parsedValue(source[key],propertySchema);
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
