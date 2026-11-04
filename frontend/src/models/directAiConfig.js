import { API_BASE } from "@/utils/constants";
import { baseHeaders } from "@/utils/request";

/**
 * 代码检测（direct AI 模式）模型选择配置。
 *
 * 持久化在服务端 system_settings.direct_ai_config（全局共享一份）：
 * - GET  /api/system/direct-ai-config → { model, url, hasApiKey }（apiKey 不回明文）
 * - POST /api/system/direct-ai-config → 部分更新（admin/manager）
 *
 * model/url 为 null 表示回退 VITE 内联默认（__builtin__）。
 */
const DirectAiConfig = {
  get: async function () {
    const result = await fetch(`${API_BASE}/system/direct-ai-config`, {
      headers: baseHeaders(),
    })
      .then((res) => res.json())
      .catch((e) => ({ model: null, url: null, hasApiKey: false, error: e.message }));
    return result;
  },

  save: async function (data = {}) {
    const result = await fetch(`${API_BASE}/system/direct-ai-config`, {
      method: "POST",
      body: JSON.stringify(data),
      headers: baseHeaders(),
    })
      .then((res) => res.json())
      .catch((e) => ({ success: false, error: e.message }));
    return result;
  },
};

export default DirectAiConfig;
