import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rules = require('../data/penalty-rules.json');
const rulesByCode = new Map(rules.map((rule) => [rule.id, rule]));
const normalize = (value) => String(value || '').trim().toLocaleLowerCase('zh-TW').replace(/[\s\u3000]/g, '');

function toFineValue(value) {
  if (value == null || value === '') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

// Model output can contain the canonical code or the rule's displayed Chinese name.
// Resolve only exact known names; never infer a legal rule from vague free text.
export function resolveRuleCode(code, label) {
  if (typeof code === 'string' && rulesByCode.has(code)) return code;
  const candidate = normalize(label || code);
  if (!candidate) return null;
  const match = rules.find((rule) => normalize(rule.name) === candidate);
  return match ? match.id : null;
}

export function calculateFine(code) {
  const rule = typeof code === 'string' ? rulesByCode.get(code) : null;
  if (!rule) return { rule:null, fineMin:null, fineMax:null, status:'rule_not_found' };
  const fineMin = toFineValue(rule.fineMin);
  const fineMax = toFineValue(rule.fineMax);
  const hasRange = fineMin !== null && fineMax !== null;
  return {
    rule:{
      id:rule.id, name:rule.name, description:rule.description||'', law:rule.law||'', lawText:rule.lawText||'',
      ruleVersion:rule.ruleVersion||'unversioned', lastUpdated:rule.effectiveDate||null, source:rule.source||'',
      jurisdiction:rule.jurisdiction||'', vehicleScope:rule.vehicleScope||'', subcodes:rule.subcodes||[],
      fineNote:rule.fineNote||'', fineStatus:rule.fineStatus||'needs_official_data',
      localRules:Array.isArray(rule.localRules)?rule.localRules:[], penaltyStandardUrl:rule.penaltyStandardUrl||'',
    },
    fineMin, fineMax,
    // calculated means the range can be rendered; it remains an estimate, never an official assessment.
    status:hasRange?'calculated':'needs_official_data',
  };
}

export function calculateTotal(items) {
  const priced = items.filter((item) => Number.isFinite(item.fineMin) && Number.isFinite(item.fineMax));
  return priced.length ? { min:priced.reduce((sum,item)=>sum+item.fineMin,0), max:priced.reduce((sum,item)=>sum+item.fineMax,0) } : {min:null,max:null};
}
