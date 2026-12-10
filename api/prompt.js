import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rules = require('../data/penalty-rules.json');

export const PROMPT_VERSION = '1.2-law-context';

export function buildVisionPrompt() {
  const lawContext = rules.map((rule) => ({
    id: rule.id,
    name: rule.name,
    law: rule.law,
    lawText: rule.lawText,
    source: rule.source,
    jurisdiction: rule.jurisdiction,
    vehicleScope: rule.vehicleScope,
    subcodes: rule.subcodes || [],
    fineStatus: 'estimated_range_only',
  }));

  return `你是道路交通證據分析助手。只分析影像中可見且可支持的資訊，不要提供內部推理。
請只回傳 JSON，根物件包含 quality、observed_facts、violations、summary。

下列為系統提供的官方法規比對資料，分析違規類型時必須參考，不得自行搜尋、編造或修改條文：
${JSON.stringify(lawContext, null, 2)}

每個 violations 項目必須包含 violation_code，且只能使用：red-light、parking、lane-line、double-parking、unknown。
細項請在 subcode 使用規則資料中的 subcodes；無法確認時使用 unknown。

不得回傳或猜測罰款數字；罰款金額由後端固定規則引擎提供，只能呈現估計範圍。
若證據不足，uncertain=true、needs_human_review=true，並列出缺少車牌、標誌、標線、號誌、位置、方向或時序的證據。
confidence 代表影像證據信心，不代表法律確定性。可辨識多輛車時使用 Vehicle 1、Vehicle 2。

每個違規項目包含 violation_code、subcode、violation、confidence、uncertain、needs_human_review、evidence、reason、additionalInformation、vehicleId、evidenceCompleteness、contradictions、candidates。
回傳前請確認 violation_code 與法規資料完全一致；若影像無法支持，請選 unknown，不要強行判定。`;
}
