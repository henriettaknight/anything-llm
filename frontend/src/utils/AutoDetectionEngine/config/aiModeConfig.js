/**
 * AI Mode Configuration
 * Manages switching between direct AI mode and LLM mode
 *
 * Direct mode: Only enabled in development environment with explicit configuration
 * LLM mode: Default mode, used in production and when direct mode is not configured
 */

export const AI_MODES = {
  DIRECT: 'direct',
  LLM: 'llm'
};

/**
 * 运行时覆盖配置（代码检测模型选择功能）。
 *
 * VITE_DIRECT_AI_* 是构建时内联的，运行时不可变；模型选择功能把用户在界面上
 * 选择的模型（持久化在服务端 system_settings.direct_ai_config）写入本模块，
 * getAIConfig() 合并后即实现"不重建镜像切换模型"。
 *
 * 结构：{ model: string|null, url?: string|null, numCtx?: number }
 * null / 未设置 = 回退 VITE 内联默认值。
 */
let runtimeOverride = null;

/**
 * 设置运行时覆盖（页面加载时从服务端 GET 后注入；切换模型时更新）
 * @param {{ model: string|null, url?: string|null, numCtx?: number }|null} override
 */
export function setRuntimeAIConfigOverride(override) {
  runtimeOverride = override;
}

/**
 * 读取当前运行时覆盖（调试/展示用）
 */
export function getRuntimeAIConfigOverride() {
  return runtimeOverride;
}

/**
 * Get the current AI mode
 * 
 * Checks:
 * 1. If VITE_AI_MODE=direct is set, use direct mode
 * 2. Otherwise defaults to LLM mode
 * 
 * @returns {string} AI mode ('direct' or 'llm')
 */
export const getAIMode = () => {
  const requestedMode = import.meta.env.VITE_AI_MODE;
  
  // Enable direct mode if explicitly configured (works in both dev and prod)
  if (requestedMode === AI_MODES.DIRECT) {
    console.log('✓ Using direct AI mode');
    return AI_MODES.DIRECT;
  }
  
  // Default to LLM mode
  return AI_MODES.LLM;
};

/**
 * Get AI configuration based on current mode
 * 
 * @returns {Object} AI configuration object
 */
export const getAIConfig = () => {
  const mode = getAIMode();
  
  if (mode === AI_MODES.DIRECT) {
    return {
      mode: 'direct',
      url: runtimeOverride?.url || import.meta.env.VITE_DIRECT_AI_URL || 'http://ollama:11434',
      model: runtimeOverride?.model || import.meta.env.VITE_DIRECT_AI_MODEL || 'gemma4-31b',
      apiKey: import.meta.env.VITE_DIRECT_AI_API_KEY || null,
      temperature: 0,  // 确定性输出，确保检测结果的一致性（与SnailAI保持一致）
      // 上下文窗口建议：gemma4-31b 等大模型在显存受限（16K）环境下必须控制，
      // 过大会被 ollama 静默降级截断输入导致空报告（2026-09-30 事故）。
      numCtx: runtimeOverride?.numCtx || 16384
    };
  } else {
    return {
      mode: 'llm',
      workspace: import.meta.env.VITE_LLM_WORKSPACE || 'auto-detection',
      apiKey: null,
      temperature: 0  // 确定性输出，确保检测结果的一致性（与SnailAI保持一致）
    };
  }
};

/**
 * Check if direct mode is available
 * 
 * @returns {boolean} True if direct mode can be used
 */
export const isDirectModeAvailable = () => {
  return true; // Direct mode available in all environments
};

/**
 * Get AI mode info for logging/debugging
 * 
 * @returns {Object} Mode information
 */
export const getAIModeInfo = () => {
  const mode = getAIMode();
  const config = getAIConfig();
  
  return {
    mode,
    isDevelopment: import.meta.env.DEV,
    isProduction: import.meta.env.PROD,
    config,
    timestamp: new Date().toISOString()
  };
};
