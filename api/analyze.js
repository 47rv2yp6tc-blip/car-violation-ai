import { PROMPT_VERSION, buildVisionPrompt } from './prompt.js';
import { calculateTotal, lookupRule, resolveRuleCode } from './rules.js';

const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGES = 6;
const MAX_DATA_URL_LENGTH = 15 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 50_000;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

function jsonResponse(res, status, body) { res.setHeader('Cache-Control', 'no-store'); return res.status(status).json(body); }
function parseImage(value, expectedType) {
  const match = String(value || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match || !ALLOWED.has(match[1]) || (expectedType && expectedType !== match[1])) return null;
  return { mimeType:match[1], data:match[2] };
}
function clampConfidence(value) { return Math.max(0, Math.min(100, Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0)); }
function level(value) { return value >= 90 ? '高度信心' : value >= 70 ? '中等信心' : value >= 50 ? '低信心' : '不建議判定'; }
function asStrings(value, limit=10) { return Array.isArray(value) ? value.map(String).slice(0,limit) : []; }
function parseModelJson(text) {
  const cleaned=String(text||'').replace(/^```(?:json)?\s*|\s*```$/g,'').trim();
  const start=cleaned.indexOf('{'), end=cleaned.lastIndexOf('}');
  if(start<0||end<start) throw new Error('模型未回傳 JSON');
  return JSON.parse(cleaned.slice(start,end+1));
}

export function normalizeResult(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.violations)) throw new Error('模型回傳格式不符合預期');
  const violations=parsed.violations.map((item)=>{
    const confidence=clampConfidence(item?.confidence);
    const ruleCode=resolveRuleCode(typeof item?.violation_code==='string'?item.violation_code:'');
    const violationCode=ruleCode&&ruleCode!=='unknown'?ruleCode:'unknown';
    const violation=String(item?.violation||item?.violation_type||item?.type||'無法從此照片確認');
    const contradictions=asStrings(item?.contradictions);
    const missingEvidence=asStrings(item?.missing_evidence);
    const additionalInformation=[...new Set([...missingEvidence,...asStrings(item?.additionalInformation)])].slice(0,10);
    const uncertain=Boolean(item?.uncertain)||confidence<50||violation.includes('無法')||violationCode==='unknown';
    if(uncertain&&additionalInformation.length===0) additionalInformation.push(violationCode==='unknown'?'AI 無法提出可供查詢的違規類型，請人工確認。':'證據不足，請人工檢視並補充清晰照片或道路環境資訊。');
    return {
      type:violation, violation_code:violationCode, violation_type:violation, violation, confidence,
      confidence_level:level(confidence), uncertain,
      evidence:String(item?.evidence||'未提供'), evidence_location:String(item?.evidence_location||'未提供'),
      reason:String(item?.reason||'未提供'), additionalInformation, missing_evidence:missingEvidence,
      evidenceCompleteness:String(item?.evidenceCompleteness||'未提供'), contradictions,
      candidates:Array.isArray(item?.candidates)?item.candidates.slice(0,5):[], vehicleId:String(item?.vehicleId||item?.vehicle||''),
      needs_human_review:Boolean(item?.needs_human_review)||uncertain||contradictions.length>0,
      vehicle_type:typeof item?.vehicle_type==='string'?item.vehicle_type:'',
      scenario:typeof item?.subcode==='string'?item.subcode:'',
      rule:null, fine_min:null, fine_max:null, fine_status:'insufficient_official_data',
      rule_lookup_status:violationCode==='unknown'?'unsupported_violation_type':'pending',
    };
  });
  return {
    quality:{usable:Boolean(parsed?.quality?.usable),issues:asStrings(parsed?.quality?.issues),explanation:String(parsed?.quality?.explanation||'')},
    observed_facts:asStrings(parsed.observed_facts,30), violations, summary:String(parsed.summary||'未提供'),
    estimated_fine_min:null, estimated_fine_max:null,
    fine_calculation_status:'needs_official_data_or_confirmation',
  };
}

export async function attachOfficialRules(result) {
  const violations=await Promise.all(result.violations.map(async (item)=>{
    if(item.violation_code==='unknown') return item;
    try {
      const match=await lookupRule(item.violation_code,item.vehicle_type,item.scenario);
      const needsHumanReview=item.uncertain||item.needs_human_review||
        (Array.isArray(item.contradictions)&&item.contradictions.length>0);
      const fineBlocked=needsHumanReview;
      return {
        ...item, rule:match.rule,
        fine_min:fineBlocked?null:match.fineMin,
        fine_max:fineBlocked?null:match.fineMax,
        fine_status:fineBlocked?'human_review_required':match.status,
        rule_lookup_status:match.status,
        rule_message:fineBlocked?'AI 影像證據需人工確認；暫不進行罰款判定。':match.message,
        missing_rule_data:fineBlocked
          ?[...match.missing,'AI 影像證據需人工確認']
          :match.missing,
        penalty_vehicle_type:match.applicableVehicleType||null,
        penalty_condition:match.applicableCondition||null,
        penalty_source_url:match.penaltySourceUrl||null,
        penalty_effective_date:match.penaltyEffectiveDate||null,
        penalty_expiration_date:match.penaltyExpirationDate||null,
        penalty_last_verified_at:match.penaltyLastVerifiedAt||null,
      };
    } catch (error) {
      return {
        ...item, rule_lookup_status:'database_unavailable',
        rule_message:error.message==='RULES_DATABASE_NOT_CONFIGURED'
          ?'法規資料庫尚未設定。'
          :'法規資料庫暫時無法連線。',
        missing_rule_data:['法規資料庫連線'],
      };
    }
  }));
  const totals=calculateTotal(violations.filter((item)=>!item.uncertain).map((item)=>({
    status:item.fine_status, fineMin:item.fine_min, fineMax:item.fine_max,
  })));
  return {
    ...result, violations,
    estimated_fine_min:totals.min, estimated_fine_max:totals.max,
    fine_calculation_status:totals.min===null?'needs_official_data_or_confirmation':'verified_ranges_only',
  };
}

function safeErrorMessage(error) {
  if(error?.name==='AbortError') return 'AI 分析逾時，請稍後再試。';
  if(error?.message==='模型回傳格式不符合預期'||error?.message==='模型未回傳 JSON') return 'AI 回應格式無法驗證，請稍後再試。';
  return '分析服務暫時無法完成，請稍後再試。';
}

export default async function handler(req,res) {
  if(req.method!=='POST') return jsonResponse(res,405,{error:'Method not allowed'});
  try {
    const body=req.body&&typeof req.body==='object'?req.body:{};
    const list=Array.isArray(body.images)&&body.images.length?body.images:[body.image];
    const types=Array.isArray(body.mimeTypes)&&body.mimeTypes.length?body.mimeTypes:[body.mimeType];
    if(!list[0]) return jsonResponse(res,400,{error:'請先提供照片。'});
    if(!process.env.GEMINI_API_KEY) return jsonResponse(res,503,{error:'分析服務尚未設定。'});
    if(list.length>MAX_IMAGES) return jsonResponse(res,400,{error:`一次最多分析 ${MAX_IMAGES} 張照片。`});
    const parts=[];
    for(let i=0;i<list.length;i+=1){
      if(typeof list[i]!=='string'||list[i].length>MAX_DATA_URL_LENGTH) return jsonResponse(res,413,{error:'照片過大，請壓縮後再試。'});
      const image=parseImage(list[i],types[i]);
      if(!image) return jsonResponse(res,400,{error:'只支援格式正確的 JPG、PNG 或 WEBP 圖片。'});
      parts.push({inlineData:image});
    }
    const model=process.env.GEMINI_MODEL||'gemini-3.6-flash';
    const endpoint=`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const contents=[{parts:[{text:buildVisionPrompt()},...parts]}];
    const requestBody=(withJsonMime)=>({contents,generationConfig:{temperature:0.05,...(withJsonMime?{responseMimeType:'application/json'}:{})}});
    let response,raw={};
    for(let attempt=0;attempt<2;attempt+=1){
      const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),UPSTREAM_TIMEOUT_MS);
      try{response=await fetch(`${endpoint}?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(requestBody(attempt===0)),signal:controller.signal});}
      finally{clearTimeout(timeout);}
      raw=await response.json().catch(()=>({}));
      const unsupported=attempt===0&&response.status===400&&/responseMimeType|response_mime_type|generation_config/i.test(String(raw?.error?.message||''));
      if(unsupported) continue;
      if(!RETRYABLE_STATUS.has(response.status)||attempt===1) break;
      await new Promise((resolve)=>setTimeout(resolve,700));
    }
    if(!response?.ok){
      console.error('Gemini request failed',{status:response?.status,reason:raw?.error?.status});
      const upstreamStatus=response?.status||502, status=upstreamStatus===429?429:upstreamStatus>=400&&upstreamStatus<500?upstreamStatus:502;
      return jsonResponse(res,status,{error:upstreamStatus===429?'分析服務目前繁忙，請稍後再試。':'分析服務暫時無法處理，請稍後再試。'});
    }
    const text=raw?.candidates?.[0]?.content?.parts?.map((part)=>part.text||'').join('')||'';
    const result=await attachOfficialRules(normalizeResult(parseModelJson(text)));
    return jsonResponse(res,200,{...result,model,promptVersion:PROMPT_VERSION,ruleVersion:'traffic_rules',fineCalculation:{status:result.fine_calculation_status,estimatedMin:result.estimated_fine_min,estimatedMax:result.estimated_fine_max}});
  }catch(error){
    console.error('Gemini analysis error',{name:error?.name,message:error?.message});
    return jsonResponse(res,error?.name==='AbortError'?504:500,{error:safeErrorMessage(error)});
  }
}
