import { useEffect, useState } from "react";
import { Tooltip } from "react-tooltip";
import { Cpu, Check, CircleNotch } from "@phosphor-icons/react";
import { useTranslation } from "react-i18next";
import DirectAiConfig from "@/models/directAiConfig";
import useUser from "@/hooks/useUser";
import showToast from "@/utils/toast";

/**
 * 代码检测模型选择器（交互参考智能翻译的 TranslationModelSelector）。
 *
 * - 模型列表前端硬编码（同智能翻译做法）；选中项持久化到服务端
 *   system_settings.direct_ai_config，全局共享一份。
 * - model/url 为 null = 回退 VITE 内联默认（"默认（构建配置）"条目）。
 * - apiKey 不经前端：管理员通过 POST /api/system/direct-ai-config 存入
 *   服务端，代理转发时自动注入（见 directAiProxy.js）。
 * - 检测运行中由父组件传 disabled 禁止切换（防止同次会话前后块模型不一致）。
 */
const CODE_DETECTION_MODELS = [
  {
    id: "builtin",
    label: "默认（构建配置）",
    description: "使用镜像构建时的 VITE_DIRECT_AI_MODEL",
    model: null, // null = 回退 VITE 内联默认
  },
  {
    id: "gemma4-31b",
    label: "Gemma4-31B",
    description: "Ollama · 本实例默认模型",
    model: "gemma4-31b",
    numCtx: 16384,
  },
  {
    id: "deepseek-v4-flash-mlx",
    label: "DeepSeek V4 Flash",
    description: "172.16.50.90:8001 · MLX · OpenAI 兼容（慢模型，单块约 15-25 分钟）",
    // 注意：url 不带 /v1 尾巴，适配器会自动拼 /v1/chat/completions
    model: "DeepSeek-V4-Flash-0731-MXFP4-MLX",
    url: "http://172.16.50.90:8001",
  },
];

const TOOLTIP_ID = "code-detection-model-selector";

export default function ModelSelector({ disabled = false, onModelChanged }) {
  const { t } = useTranslation();
  const { user } = useUser();
  const [saving, setSaving] = useState(false);
  const [current, setCurrent] = useState({ model: null, url: null });

  const canManage = user?.role === "admin" || user?.role === "manager";

  // Load current config from server on mount
  useEffect(() => {
    (async () => {
      try {
        const cfg = await DirectAiConfig.get();
        if (cfg && !cfg.error) {
          setCurrent({ model: cfg.model ?? null, url: cfg.url ?? null });
        }
      } catch (e) {
        console.error("Failed to load direct AI config:", e);
      }
    })();
  }, []);

  const selected =
    CODE_DETECTION_MODELS.find(
      (m) =>
        (m.model ?? null) === current.model && (m.url ?? null) === current.url
    ) || null;

  // 列表外的模型（例如管理员直接改过 DB）：直接显示模型名，避免误导
  const selectedLabel =
    selected?.label || (current.model ? current.model : "默认（构建配置）");

  async function handleSelect(model) {
    if (saving || disabled) return;
    if (model.id !== "builtin" && selected?.id === model.id) return;
    if (model.id === "builtin" && !current.model) return;
    if (!canManage) {
      showToast(
        t("autodetection.modelSelector.noPermission", "仅管理员可切换检测模型"),
        "error"
      );
      return;
    }

    setSaving(true);
    try {
      const result = await DirectAiConfig.save({
        model: model.model ?? null,
        url: model.url ?? null,
      });
      if (result?.success) {
        setCurrent({ model: model.model ?? null, url: model.url ?? null });
        onModelChanged?.({
          model: model.model ?? null,
          url: model.url ?? null,
          numCtx: model.numCtx,
        });
        showToast(
          `${t("autodetection.modelSelector.switched", "已切换到")} ${model.label}`,
          "success"
        );
      } else {
        showToast(
          `${t("autodetection.modelSelector.switchFailed", "切换失败")}: ${
            result?.error ||
            t("autodetection.modelSelector.noPermission", "仅管理员可切换检测模型")
          }`,
          "error"
        );
      }
    } catch (e) {
      showToast(
        `${t("autodetection.modelSelector.switchFailed", "切换失败")}: ${e.message}`,
        "error"
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        type="button"
        data-tooltip-id={TOOLTIP_ID}
        data-tooltip-place="bottom-end"
        disabled={disabled || saving}
        className="flex items-center gap-x-1.5 p-1.5 rounded-lg hover:bg-theme-action-menu-item-hover text-theme-text-secondary text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Cpu className="w-4 h-4" />
        <span className="hidden md:inline">{selectedLabel}</span>
      </button>

      <Tooltip
        id={TOOLTIP_ID}
        place="bottom-end"
        delayShow={200}
        className="!bg-theme-bg-primary !border !border-theme-border !rounded-lg !shadow-lg"
        style={{ width: "320px", maxWidth: "320px" }}
        clickable
      >
        <div className="flex flex-col gap-1 p-1">
          <div className="text-xs text-theme-text-secondary font-medium px-2 py-1">
            {t("autodetection.modelSelector.title", "检测模型")}
          </div>
          {CODE_DETECTION_MODELS.map((model) => {
            const isSelected =
              (model.model ?? null) === current.model &&
              (model.url ?? null) === current.url;
            return (
              <button
                key={model.id}
                type="button"
                disabled={saving || disabled}
                onClick={() => handleSelect(model)}
                className={`flex items-center gap-3 w-full text-left px-2 py-2 rounded-lg transition-colors hover:bg-theme-action-menu-item-hover disabled:opacity-50 ${
                  isSelected ? "bg-theme-action-menu-item-hover" : ""
                }`}
              >
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-theme-text-primary font-medium">
                    {model.label}
                  </div>
                  <div className="text-[10px] text-theme-text-secondary truncate">
                    {model.description}
                  </div>
                </div>
                {saving && isSelected ? (
                  <CircleNotch className="w-4 h-4 text-theme-text-secondary animate-spin shrink-0" />
                ) : (
                  isSelected && (
                    <Check className="w-4 h-4 text-green-400 shrink-0" />
                  )
                )}
              </button>
            );
          })}
          {disabled && (
            <div className="text-[10px] text-theme-text-secondary px-2 py-1">
              {t(
                "autodetection.modelSelector.lockedWhileRunning",
                "检测进行中，无法切换模型"
              )}
            </div>
          )}
        </div>
      </Tooltip>
    </>
  );
}
