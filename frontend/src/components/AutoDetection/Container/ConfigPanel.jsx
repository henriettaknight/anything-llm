import React, { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import AutoDetectionAPI from "@/models/autodetection";
import outputWriterService from "@/utils/AutoDetectionEngine/services/outputWriterService";

export default function ConfigPanel({ config, onSave, isSaving, onOutputConfigChange }) {
  const { t } = useTranslation();
  const [formData, setFormData] = useState({
    directory: config?.directory || "",
    detectionTime: config?.detectionTime || "",
    projectType: config?.projectType || "", // 空字符串表示未选择
    projectConventions: config?.projectConventions || "", // 项目约定（误报治理第 2 层）
    enableAutoRecheck: config?.enableAutoRecheck !== false, // 自动复检默认开启
  });
  const [errors, setErrors] = useState({});
  const [successMessage, setSuccessMessage] = useState("");
  const [directoryHandle, setDirectoryHandle] = useState(null);
  const [isSelectingDirectory, setIsSelectingDirectory] = useState(false);
  const [outputDirMode, setOutputDirMode] = useState(config?.outputDirMode || "custom");
  const [customOutputHandle, setCustomOutputHandle] = useState(config?.customOutputDirHandle || null);
  const [customOutputName, setCustomOutputName] = useState("");
  const [browserSupport, setBrowserSupport] = useState({
    fileSystemAPI: false,
    indexedDB: false,
  });

  // Check browser support on mount
  useEffect(() => {
    checkBrowserSupport();
    restoreDirectoryHandle();
  }, []);

  // 挂载时恢复已持久化的自定义输出目录句柄
  useEffect(() => {
    (async () => {
      try {
        const handle = await outputWriterService.restoreCustomOutputHandle();
        if (handle) {
          setCustomOutputHandle(handle);
          setCustomOutputName(handle.name || "");
          setOutputDirMode("custom");
          onOutputConfigChange?.({ outputDirMode: "custom", customOutputDirHandle: handle });
        }
      } catch (e) {
        // 忽略：恢复失败不影响默认行为
      }
    })();
  }, []);

  // Update form when config prop changes
  useEffect(() => {
    if (config) {
      setFormData({
        directory: config.directory || "",
        detectionTime: config.detectionTime || "",
        projectType: config.projectType || "",
        projectConventions: config.projectConventions || "",
        enableAutoRecheck: config.enableAutoRecheck !== false,
      });
    }
  }, [config]);

  const checkBrowserSupport = () => {
    const hasFileSystemAPI =
      typeof window !== "undefined" &&
      typeof window.showDirectoryPicker === "function";
    const hasIndexedDB = typeof window !== "undefined" && window.indexedDB;

    setBrowserSupport({
      fileSystemAPI: hasFileSystemAPI,
      indexedDB: hasIndexedDB,
    });
  };

  const restoreDirectoryHandle = async () => {
    try {
      const handle = await AutoDetectionAPI.restoreDirectoryHandle();
      if (handle) {
        setDirectoryHandle(handle);
        // Verify the handle is still valid
        const permission = await handle.queryPermission({ mode: "read" });
        if (permission === "granted") {
          setFormData((prev) => ({
            ...prev,
            directory: handle.name,
          }));
        }
      }
    } catch (error) {
      console.error("Error restoring directory handle:", error);
    }
  };

  const handleOutputModeChange = (mode) => {
    setOutputDirMode(mode);
    onOutputConfigChange?.({ outputDirMode: mode, customOutputDirHandle: mode === "custom" ? customOutputHandle : null });
  };

  const handleSelectCustomOutput = async () => {
    try {
      const handle = await window.showDirectoryPicker();
      const perm = await handle.queryPermission({ mode: "readwrite" });
      if (perm !== "granted") {
        const p = await handle.requestPermission({ mode: "readwrite" });
        if (p !== "granted") throw new Error("Permission denied");
      }
      await outputWriterService.persistCustomOutputHandle(handle);
      setCustomOutputHandle(handle);
      setCustomOutputName(handle.name || "");
      setOutputDirMode("custom");
      onOutputConfigChange?.({ outputDirMode: "custom", customOutputDirHandle: handle });
    } catch (error) {
      if (error.name === "AbortError") return;
      console.error("选择自定义输出目录失败:", error);
      setErrors((prev) => ({ ...prev, customOutput: error.message || "选择自定义输出目录失败" }));
    }
  };

  const handleClearCustomOutput = async () => {
    setCustomOutputHandle(null);
    setCustomOutputName("");
    setOutputDirMode("custom");
    try {
      await outputWriterService.clearCustomOutputHandle();
    } catch (e) {
      // 忽略
    }
    onOutputConfigChange?.({ outputDirMode: "custom", customOutputDirHandle: null });
  };

  const handleSelectDirectory = async () => {
    // 移除浏览器检查，直接尝试使用 File System API
    try {
      setIsSelectingDirectory(true);
      const handle = await window.showDirectoryPicker();

      // Verify we have read permission
      const permission = await handle.queryPermission({ mode: "read" });
      if (permission !== "granted") {
        const newPermission = await handle.requestPermission({ mode: "read" });
        if (newPermission !== "granted") {
          throw new Error("Permission denied");
        }
      }

      // Save the handle to IndexedDB
      await AutoDetectionAPI.saveDirectoryHandle(handle);
      setDirectoryHandle(handle);
      setFormData((prev) => ({
        ...prev,
        directory: handle.name,
      }));
      setErrors((prev) => ({ ...prev, directory: "" }));
    } catch (error) {
      if (error.name === "AbortError") {
        // User cancelled the dialog
        return;
      }
      console.error("Error selecting directory:", error);
      
      // 显示更详细的错误信息
      let errorMessage = "Failed to select directory";
      if (error.name === "NotSupportedError") {
        errorMessage = "File System API is not supported in this browser or context";
      } else if (error.name === "SecurityError") {
        errorMessage = "Security error: File System API requires HTTPS or localhost";
      } else if (error.message) {
        errorMessage = `Failed to select directory: ${error.message}`;
      }
      
      setErrors({
        directory: errorMessage,
      });
    } finally {
      setIsSelectingDirectory(false);
    }
  };

  const validateTimeFormat = (time) => {
    if (!time) return false;
    const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/;
    return timeRegex.test(time);
  };

  const handleTimeChange = (e) => {
    const value = e.target.value;
    setFormData((prev) => ({
      ...prev,
      detectionTime: value,
    }));

    // Clear error when user starts typing
    if (errors.detectionTime) {
      setErrors((prev) => ({ ...prev, detectionTime: "" }));
    }
  };

  const validateForm = () => {
    const newErrors = {};

    if (!formData.directory) {
      newErrors.directory = t(
        "autodetection.config.error.directoryRequired",
        "Please select a directory"
      );
    }

    if (!formData.projectType) {
      newErrors.projectType = t(
        "autodetection.config.error.projectTypeRequired",
        "Please select a project type"
      );
    }

    if (!formData.detectionTime) {
      newErrors.detectionTime = t(
        "autodetection.config.error.timeRequired",
        "Please enter a detection time"
      );
    } else if (!validateTimeFormat(formData.detectionTime)) {
      newErrors.detectionTime = t(
        "autodetection.config.error.invalidTimeFormat",
        "Time must be in HH:mm format (e.g., 14:30)"
      );
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSave = async () => {
    if (!validateForm()) {
      console.log("Form validation failed");
      return;
    }

    console.log("Form validation passed, saving...");
    const result = await onSave({
      directory: formData.directory,
      detectionTime: formData.detectionTime,
      projectType: formData.projectType,
      projectConventions: formData.projectConventions || "",
      enableAutoRecheck: formData.enableAutoRecheck !== false,
      enabled: true,
      fileTypes: ['ts', 'ts_famegame'].includes(formData.projectType)
        ? ['.ts', '.tsx', '.js', '.jsx']
        : ['.h', '.cpp', '.c', '.hpp', '.cc'], // TS 项目检测 TS/TSX，其余检测 C++ 文件
      excludePatterns: [
        '**/node_modules/**',
        '**/build/**',
        '**/dist/**',
        '**/.git/**',
        '**/temp/**',
        '**/tmp/**',
        ...(formData.projectType === 'ue_blueprint' ? [
          '**/Developers/**',
          '**/Collections/**',
          '**/__ExternalActors__/**',
          '**/__ExternalObjects__/**'
        ] : [])
      ],
      batchSize: 10,
      retryAttempts: 3,
      notificationEnabled: true,
    });

    console.log("Save result:", result);
    if (!result.success) {
      setErrors({
        submit: result.error || t(
          "autodetection.config.error.saveFailed",
          "Failed to save configuration"
        ),
      });
      setSuccessMessage("");
    } else {
      // Clear errors on success
      setErrors({});
      setSuccessMessage(t("autodetection.config.saveSuccess", "Configuration saved successfully!"));
      // Clear success message after 3 seconds
      setTimeout(() => setSuccessMessage(""), 3000);
    }
  };

  const handleClearDirectory = () => {
    setFormData((prev) => ({
      ...prev,
      directory: "",
    }));
    setDirectoryHandle(null);
    setErrors((prev) => ({ ...prev, directory: "" }));
  };

  return (
    <div className="bg-theme-bg-secondary rounded-lg border border-theme-sidebar-border p-6 flex flex-col" style={{ minHeight: '500px' }}>
      <h2 className="text-xl font-semibold text-theme-text-primary mb-6">
        {t("autodetection.config.title", "Configuration")}
      </h2>

      {/* Browser Support Warning - 移除警告 */}
      {false && (
        <div className="mb-4 p-3 bg-yellow-50 border border-yellow-200 rounded text-yellow-800 text-sm">
          <p className="font-semibold mb-1">
            {t("autodetection.config.warning.browserSupport", "Browser Compatibility")}
          </p>
          <p>
            {t(
              "autodetection.config.warning.fileSystemNotSupported",
              "Your browser does not support the File System API. Please use Chrome, Edge, or Opera 86+"
            )}
          </p>
        </div>
      )}

      <div className="space-y-4">
        {/* Directory Selection */}
        <div>
          <label className="block text-sm font-medium text-theme-text-primary mb-2">
            {t("autodetection.config.directory", "Target Directory")}
          </label>
          <div className="flex gap-2">
            <div className="flex-1">
              <input
                type="text"
                value={formData.directory}
                readOnly
                placeholder={t(
                  "autodetection.config.directoryPlaceholder",
                  "No directory selected"
                )}
                className="w-full px-3 py-2 bg-theme-bg-primary border border-theme-sidebar-border rounded text-theme-text-primary placeholder-theme-text-secondary focus:outline-none focus:ring-2 focus:ring-theme-accent-primary"
              />
            </div>
            <button
              onClick={handleSelectDirectory}
              disabled={isSelectingDirectory || isSaving}
              className="px-4 py-2 bg-gray-50 text-gray-800 rounded font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border-2 border-gray-200"
            >
              {isSelectingDirectory
                ? t("autodetection.config.selecting", "Selecting...")
                : t("autodetection.config.selectButton", "Select")}
            </button>
            {formData.directory && (
              <button
                onClick={handleClearDirectory}
                disabled={isSaving}
                className="px-3 py-2 bg-theme-bg-primary text-theme-text-secondary rounded hover:bg-theme-bg-secondary disabled:opacity-50 disabled:cursor-not-allowed transition-colors border-2 border-theme-sidebar-border"
                title={t("autodetection.config.clearButton", "Clear")}
              >
                ✕
              </button>
            )}
          </div>
          {errors.directory && (
            <p className="mt-1 text-sm text-red-600">{errors.directory}</p>
          )}
        </div>

        {/* 输出位置（检测报告写入位置，位于输入目录选择器下方） */}
        <div>
          <label className="block text-sm font-medium text-theme-text-primary mb-2">
            {t("autodetection.config.outputLocation", "输出位置")}
          </label>
          <div className="space-y-2">
            {[
              {
                value: "custom",
                label: t(
                  "autodetection.config.output.custom",
                  "自定义目录(不选择则默认输出到输入目录内,即与待检测源码同目录)"
                ),
              },
            ].map((opt) => (
              <label
                key={opt.value}
                className="flex items-center gap-2 text-sm text-theme-text-primary cursor-pointer"
              >
                <input
                  type="radio"
                  name="outputDirMode"
                  value={opt.value}
                  checked={outputDirMode === opt.value}
                  onChange={() => handleOutputModeChange(opt.value)}
                  disabled={isSaving}
                  className="accent-theme-accent-primary"
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>

          {outputDirMode === "custom" && (
            <div className="mt-2 flex gap-2 items-center">
              <div className="flex-1">
                <input
                  type="text"
                  value={customOutputName}
                  readOnly
                  placeholder={t(
                    "autodetection.config.output.customPlaceholder",
                    "未选择自定义目录"
                  )}
                  className="w-full px-3 py-2 bg-theme-bg-primary border border-theme-sidebar-border rounded text-theme-text-primary placeholder-theme-text-secondary focus:outline-none focus:ring-2 focus:ring-theme-accent-primary"
                />
              </div>
              <button
                onClick={handleSelectCustomOutput}
                disabled={isSaving}
                className="px-4 py-2 bg-gray-50 text-gray-800 rounded font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border-2 border-gray-200"
              >
                {t("autodetection.config.output.selectButton", "选择目录")}
              </button>
              {customOutputHandle && (
                <button
                  onClick={handleClearCustomOutput}
                  disabled={isSaving}
                  className="px-3 py-2 bg-theme-bg-primary text-theme-text-secondary rounded hover:bg-theme-bg-secondary transition-colors border-2 border-theme-sidebar-border"
                  title={t("autodetection.config.output.clearButton", "清除")}
                >
                  ✕
                </button>
              )}
            </div>
          )}

          <p className="mt-1 text-xs text-theme-text-secondary">
            {t(
              "autodetection.config.output.hint",
              "不选择则默认输出到输入目录内（与待检测源码同目录）"
            )}
          </p>
          {errors.customOutput && (
            <p className="mt-1 text-sm text-red-600">{errors.customOutput}</p>
          )}
        </div>

        {/* Project Type Selection */}
        <div>
          <label className="block text-sm font-medium text-theme-text-primary mb-2">
            {t("autodetection.config.projectType", "Project Type")}
            <span className="text-red-500 ml-1">*</span>
          </label>
          <select
            value={formData.projectType}
            onChange={(e) => {
              setFormData(prev => ({ ...prev, projectType: e.target.value }));
              if (errors.projectType) {
                setErrors(prev => ({ ...prev, projectType: "" }));
              }
            }}
            disabled={isSaving}
            className="w-full px-3 py-2 bg-theme-bg-primary border border-theme-sidebar-border rounded text-theme-text-primary focus:outline-none focus:ring-2 focus:ring-theme-accent-primary disabled:opacity-50"
          >
            <option value="">
              {t("autodetection.config.projectTypePlaceholder", "-- Please select project type --")}
            </option>
            <option value="ue_cpp">
              {t("autodetection.config.projectType.ueCpp", "UE5 C++ Project")}
            </option>
            <option value="ue4_cpp">
              {t("autodetection.config.projectType.ue4Cpp", "UE4 C++ Project")}
            </option>
            <option value="ue_blueprint">
              {t("autodetection.config.projectType.ueBlueprint", "UE5 Blueprint Project")}
            </option>
            <option value="cpp">
              {t("autodetection.config.projectType.cpp", "标准 C++ 项目 (Standard C++)")}
            </option>
            <option value="ts">
              {t("autodetection.config.projectType.ts", "TypeScript 项目（通用）")}
            </option>
            <option value="ts_famegame">
              {t("autodetection.config.projectType.ts_famegame", "TypeScript — FameGameEditor")}
            </option>
          </select>
          {errors.projectType && (
            <p className="mt-1 text-sm text-red-600">{errors.projectType}</p>
          )}
          <p className="mt-1 text-xs text-theme-text-secondary">
            {t(
              "autodetection.config.projectTypeHint",
              "Select the type of project to use the appropriate detection rules"
            )}
          </p>
        </div>

        {/* Project Conventions (误报治理第 2 层) */}
        <div>
          <label className="block text-sm font-medium text-theme-text-primary mb-2">
            {t("autodetection.config.projectConventions", "项目约定（抑制误报）")}
          </label>
          <textarea
            value={formData.projectConventions || ""}
            onChange={(e) =>
              setFormData((prev) => ({ ...prev, projectConventions: e.target.value }))
            }
            disabled={isSaving}
            rows={4}
            placeholder={t(
              "autodetection.config.projectConventionsPlaceholder",
              "每行一条，例如：\nGetWorld() 在 Tick/BeginPlay 语境恒非空\n地形及地形子 Component 由引擎保证\nXxxFunc 的所有调用方均已判空 YyyParam"
            )}
            className="w-full px-3 py-2 bg-theme-bg-primary border border-theme-sidebar-border rounded text-theme-text-primary focus:outline-none focus:ring-2 focus:ring-theme-accent-primary disabled:opacity-50 font-mono text-sm"
          />
          <p className="mt-1 text-xs text-theme-text-secondary">
            {t(
              "autodetection.config.projectConventionsHint",
              "项目方声明的非空/安全约定（nonnullConventions / castSafety / callerGuarantees），将注入检测 prompt 以抑制对应误报"
            )}
          </p>
        </div>

        {/* Auto Recheck Toggle (AI 裁决 AI：检测完成后自动跟一轮复检) */}
        <div>
          <label className="flex items-center gap-2 text-sm font-medium text-theme-text-primary cursor-pointer">
            <input
              type="checkbox"
              checked={formData.enableAutoRecheck}
              onChange={(e) =>
                setFormData((prev) => ({ ...prev, enableAutoRecheck: e.target.checked }))
              }
              disabled={isSaving}
              className="accent-theme-accent-primary w-4 h-4"
            />
            <span>
              {t("autodetection.config.enableAutoRecheck", "检测完成后自动复检（AI 裁决 AI）")}
            </span>
          </label>
          <p className="mt-1 text-xs text-theme-text-secondary">
            {t(
              "autodetection.config.enableAutoRecheckHint",
              "复检由同一模型扮演复核者，对初检缺陷逐条裁决（确认/部分成立/误报/证据不足），结果回填报告并生成独立复检报告"
            )}
          </p>
        </div>

        {/* Time Input */}
        <div>
          <label className="block text-sm font-medium text-theme-text-primary mb-2">
            {t("autodetection.config.detectionTime", "Detection Time")}
          </label>
          <div className="flex items-center gap-2">
            <input
              type="time"
              value={formData.detectionTime}
              onChange={handleTimeChange}
              disabled={isSaving}
              className="flex-1 px-3 py-2 bg-theme-bg-primary border border-theme-sidebar-border rounded text-theme-text-primary focus:outline-none focus:ring-2 focus:ring-theme-accent-primary disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <span className="text-sm text-theme-text-secondary">
              {t("autodetection.config.timeFormat", "HH:mm")}
            </span>
          </div>
          {errors.detectionTime && (
            <p className="mt-1 text-sm text-red-600">{errors.detectionTime}</p>
          )}
          <p className="mt-1 text-xs text-theme-text-secondary">
            {t(
              "autodetection.config.timeHint",
              "Detection will run daily at this time"
            )}
          </p>
        </div>

        {/* Submit Error */}
        {errors.submit && (
          <div className="p-3 bg-red-50 border border-red-200 rounded text-red-800 text-sm">
            {errors.submit}
          </div>
        )}

        {/* Success Message */}
        {successMessage && (
          <div className="p-3 bg-green-50 border border-green-200 rounded text-green-800 text-sm">
            {successMessage}
          </div>
        )}

        {/* Save Button */}
        <button
          onClick={handleSave}
          disabled={isSaving}
          className="w-full px-4 py-2 bg-gray-50 text-gray-800 rounded font-medium hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border-2 border-gray-200"
        >
          {isSaving
            ? t("autodetection.config.saving", "Saving...")
            : t("autodetection.config.saveButton", "Save Configuration")}
        </button>
      </div>
    </div>
  );
}
