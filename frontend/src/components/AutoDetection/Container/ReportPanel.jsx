import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { detectUserLanguage, needsTranslation } from "@/utils/AutoDetectionEngine/utils/languageDetector";
import DefectListView from "./DefectListView";

export default function ReportPanel({ reports, onDownload, onDelete, embedded = false }) {
  const { t, i18n } = useTranslation();
  const [isDownloading, setIsDownloading] = useState({});
  const [isDeleting, setIsDeleting] = useState({});
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [deleteAllConfirm, setDeleteAllConfirm] = useState(false);
  const [expandedDetail, setExpandedDetail] = useState({}); // reportId -> bool（查看明细）

  // Get current language and translation status
  const currentLang = detectUserLanguage();
  const willTranslate = needsTranslation();

  const handleDownload = async (reportId) => {
    setIsDownloading((prev) => ({ ...prev, [reportId]: true }));
    try {
      const result = await onDownload(reportId);
      if (!result.success) {
        console.error("Download failed:", result.error);
      }
    } catch (error) {
      console.error("Error downloading report:", error);
    } finally {
      setIsDownloading((prev) => ({ ...prev, [reportId]: false }));
    }
  };

  const handleDelete = async (reportId) => {
    setIsDeleting((prev) => ({ ...prev, [reportId]: true }));
    try {
      const result = await onDelete(reportId);
      if (!result.success) {
        console.error("Delete failed:", result.error);
      }
      setDeleteConfirm(null);
    } catch (error) {
      console.error("Error deleting report:", error);
    } finally {
      setIsDeleting((prev) => ({ ...prev, [reportId]: false }));
    }
  };

  const formatDate = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleString();
  };

  const formatNumber = (num) => {
    return num?.toLocaleString() || "0";
  };

  const formatZipFileName = (timestamp) => {
    const date = new Date(timestamp);
    const formatted = date.toISOString()
      .replace(/[:.]/g, '-')
      .replace('T', '_')
      .substring(0, 19);
    return `report_${formatted}.zip`;
  };

  // 嵌入模式下不渲染外层卡片与标题（由父容器 UsageReportPanel 提供）
  const wrapperClass = embedded
    ? ""
    : "bg-theme-bg-secondary rounded-lg border border-theme-sidebar-border p-6";
  const header = embedded ? null : (
    <div className="flex items-center justify-between mb-6">
      <h2 className="text-xl font-semibold text-theme-text-primary">
        {t("autodetection.reports.title", "Reports")}
      </h2>
      {reports && reports.length > 0 && (
        <button
          onClick={() => setDeleteAllConfirm(true)}
          className="px-3 py-1 bg-gray-50 text-gray-800 text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border border-gray-200"
          title={t("autodetection.reports.deleteAllButton", "Delete All")}
        >
          {t("autodetection.reports.deleteAllButton", "Delete All")}
        </button>
      )}
    </div>
  );

  return (
    <div className={wrapperClass}>
      {header}

      {reports && reports.length > 0 ? (
        <div className="space-y-3">
          {reports.map((report) => {
            return (
            <div
              key={report.id}
              className="bg-theme-bg-primary border border-theme-sidebar-border rounded-lg p-4 hover:border-theme-accent-primary transition-colors"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1 min-w-0">
                  {/* Report Header - ZIP filename */}
                  <div className="mb-2">
                    <p className="text-sm font-semibold text-theme-text-primary truncate">
                      {formatZipFileName(report.createdAt || report.timestamp)}
                    </p>
                  </div>

                  {/* Date + defects count */}
                  <p className="text-xs text-theme-text-secondary">
                    {formatDate(report.createdAt || report.timestamp)}
                    {report.defectsFound != null && (
                      <span className="ml-2">
                        · {t("autodetection.reports.defectsCount", "缺陷")} {formatNumber(report.defectsFound)}
                      </span>
                    )}
                    {report.summary?.recheck && (
                      <span className="ml-2 text-cyan-600">
                        · {t("autodetection.reports.rechecked", "已复检")}
                      </span>
                    )}
                  </p>
                </div>

                {/* Action Buttons */}
                <div className="flex gap-2 flex-shrink-0">
                  {report.defects?.length > 0 && (
                    <button
                      onClick={() =>
                        setExpandedDetail((prev) => ({ ...prev, [report.id]: !prev[report.id] }))
                      }
                      disabled={isDeleting[report.id]}
                      className="px-3 py-1 bg-theme-bg-primary text-theme-text-primary text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity whitespace-nowrap border border-theme-sidebar-border"
                      title={t("autodetection.reports.viewDetails", "查看缺陷明细与复检裁决")}
                    >
                      {expandedDetail[report.id]
                        ? t("autodetection.reports.hideDetails", "收起明细")
                        : t("autodetection.reports.viewDetails", "查看明细")}
                    </button>
                  )}

                  <button
                    onClick={() => handleDownload(report.id)}
                    disabled={isDownloading[report.id] || isDeleting[report.id]}
                    className="px-3 py-1 bg-theme-accent-primary text-white text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity whitespace-nowrap"
                    title={t("autodetection.reports.downloadButton", "Download ZIP")}
                  >
                    {isDownloading[report.id]
                      ? t("autodetection.reports.downloading", "Downloading...")
                      : t("autodetection.reports.download", "Download ZIP")}
                  </button>

                  <button
                    onClick={() => setDeleteConfirm(report.id)}
                    disabled={isDeleting[report.id] || deleteConfirm === report.id}
                    className="px-3 py-1 bg-gray-50 text-gray-800 text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity whitespace-nowrap border border-gray-200"
                    title={t("autodetection.reports.deleteButton", "Delete")}
                  >
                    {isDeleting[report.id]
                      ? t("autodetection.reports.deleting", "Deleting...")
                      : t("autodetection.reports.delete", "Delete")}
                  </button>
                </div>
              </div>

              {/* 缺陷明细（含复检裁决徽标/过滤器/partial 修正展示） */}
              {expandedDetail[report.id] && report.defects?.length > 0 && (
                <DefectListView
                  defects={report.defects}
                  recheckSummary={report.summary?.recheck || null}
                />
              )}

              {/* Delete Confirmation */}
              {deleteConfirm === report.id && (
                <div className="mt-3 p-3 bg-gray-50 border border-gray-200 rounded">
                  <p className="text-sm text-gray-700 mb-2">
                    {t(
                      "autodetection.reports.deleteConfirm",
                      "Are you sure you want to delete this report?"
                    )}
                  </p>
                  <div className="flex gap-2">
                    <button
                      onClick={() => handleDelete(report.id)}
                      disabled={isDeleting[report.id]}
                      className="flex-1 px-2 py-1 bg-gray-50 text-gray-800 text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border border-gray-200"
                    >
                      {t("autodetection.reports.confirmDelete", "Confirm Delete")}
                    </button>
                    <button
                      onClick={() => setDeleteConfirm(null)}
                      disabled={isDeleting[report.id]}
                      className="flex-1 px-2 py-1 bg-theme-bg-secondary border border-theme-sidebar-border text-theme-text-primary text-sm rounded hover:bg-theme-bg-primary disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      {t("autodetection.reports.cancel", "Cancel")}
                    </button>
                  </div>
                </div>
              )}
            </div>
            );
          })}
        </div>
      ) : (
        <div className="text-center py-3">
          <div className="text-2xl mb-1 text-theme-text-secondary opacity-50">📋</div>
          <p className="text-sm text-theme-text-secondary mb-1">
            {t("autodetection.reports.empty", "No reports yet")}
          </p>
          <p className="text-xs text-theme-text-secondary">
            {t(
              "autodetection.reports.emptyHint",
              "Reports will appear here after detection completes"
            )}
          </p>
        </div>
      )}

      {/* Info Box */}
      <div className="mt-6 p-3 bg-theme-bg-primary border border-theme-sidebar-border rounded text-sm text-theme-text-secondary">
        <p className="font-semibold mb-2">
          {t("autodetection.reports.info", "Report Information")}
        </p>
        <ul className="list-disc list-inside space-y-1 text-xs">
          <li>
            {t(
              "autodetection.reports.infoStep1",
              "Each report is packaged as a ZIP file containing CSV reports and HTML summary"
            )}
          </li>
          <li>
            {t(
              "autodetection.reports.infoStep2",
              "Download ZIP packages to analyze defects and trends"
            )}
          </li>
          <li>
            {t(
              "autodetection.reports.infoStep3",
              "Delete reports to manage storage space"
            )}
          </li>
        </ul>
        
        {/* Language Status */}
        <div className="mt-3 pt-3 border-t border-theme-sidebar-border">
          <p className="text-xs">
            <span className="font-semibold">{t("autodetection.reports.currentLanguage", "Current Language")}:</span>{" "}
            <span className="text-theme-text-primary">
              {currentLang === 'zh' ? '中文 (Chinese)' : 
               currentLang === 'en' ? 'English' :
               currentLang === 'ja' ? '日本語 (Japanese)' :
               currentLang}
            </span>
          </p>
          {willTranslate && (
            <p className="text-xs mt-1 text-theme-accent-primary">
              ✓ {t("autodetection.reports.translationEnabled", "Translation enabled for downloads")}
            </p>
          )}
        </div>
      </div>

      {/* Delete All Confirmation Modal */}
      {deleteAllConfirm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-theme-bg-secondary rounded-lg border border-theme-sidebar-border max-w-sm w-full p-6">
            <h3 className="text-lg font-semibold text-theme-text-primary mb-4">
              {t("autodetection.reports.confirmDeleteAll", "Delete all reports?")}
            </h3>
            <p className="text-sm text-theme-text-secondary mb-6">
              {t("autodetection.reports.deleteAllWarning", "This action cannot be undone. All reports will be permanently deleted.")}
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => {
                  reports.forEach(report => handleDelete(report.id));
                  setDeleteAllConfirm(false);
                }}
                className="flex-1 px-4 py-2 bg-gray-50 text-gray-800 text-sm rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity border border-gray-200"
              >
                {t("autodetection.reports.confirmDelete", "Confirm Delete")}
              </button>
              <button
                onClick={() => setDeleteAllConfirm(false)}
                className="flex-1 px-4 py-2 bg-theme-bg-primary border border-theme-sidebar-border text-theme-text-primary text-sm rounded hover:bg-theme-bg-secondary transition-colors"
              >
                {t("autodetection.reports.cancel", "Cancel")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
