import React, { useState, useMemo } from "react";
import { useTranslation } from "react-i18next";

/**
 * 缺陷明细视图（报告区"查看明细"展开）——复检裁决展示核心组件。
 *
 * - verdict 徽标：确认（红）/ 部分成立（黄）/ 误报（灰，默认折叠）/ 证据不足（蓝）；
 * - 过滤器：全部 / 仅确认+部分成立（默认推荐视图，仅有复检数据时）/ 仅误报 / 未裁决；
 * - partial 条目展开显示 correctedRiskLevel 与 correctedDescription；
 * - 误报条目仅折叠不删除，可点开查看裁决理由。
 *
 * @param {Object} props
 * @param {Array} props.defects 报告缺陷明细（可能含 defect.recheck）
 * @param {Object|null} [props.recheckSummary] report.summary.recheck（裁决汇总）
 */
const VERDICT_META = {
  confirmed: {
    key: "autodetection.recheck.verdictConfirmed",
    label: "确认",
    badge: "bg-red-50 text-red-700 border-red-200",
    dot: "bg-red-500",
  },
  partial: {
    key: "autodetection.recheck.verdictPartial",
    label: "部分成立",
    badge: "bg-yellow-50 text-yellow-700 border-yellow-200",
    dot: "bg-yellow-500",
  },
  false_positive: {
    key: "autodetection.recheck.verdictFalsePositive",
    label: "误报",
    badge: "bg-gray-100 text-gray-500 border-gray-200",
    dot: "bg-gray-400",
  },
  insufficient_evidence: {
    key: "autodetection.recheck.verdictInsufficient",
    label: "证据不足",
    badge: "bg-blue-50 text-blue-700 border-blue-200",
    dot: "bg-blue-500",
  },
};

export default function DefectListView({ defects = [], recheckSummary = null }) {
  const { t } = useTranslation();
  const hasRecheck = useMemo(
    () => defects.some((d) => d?.recheck?.verdict),
    [defects]
  );
  const [filter, setFilter] = useState(hasRecheck ? "actionable" : "all");
  const [expanded, setExpanded] = useState({}); // defect index -> bool

  const counts = useMemo(() => {
    const c = {
      all: defects.length,
      actionable: 0,
      falsePositive: 0,
      unchecked: 0,
    };
    for (const d of defects) {
      const v = d?.recheck?.verdict;
      if (!v) c.unchecked += 1;
      else if (v === "confirmed" || v === "partial") c.actionable += 1;
      else if (v === "false_positive") c.falsePositive += 1;
    }
    return c;
  }, [defects]);

  const filtered = useMemo(() => {
    return defects
      .map((d, idx) => ({ d, idx }))
      .filter(({ d }) => {
        const v = d?.recheck?.verdict;
        switch (filter) {
          case "actionable":
            return v === "confirmed" || v === "partial";
          case "falsePositive":
            return v === "false_positive";
          case "unchecked":
            return !v;
          default:
            return true;
        }
      });
  }, [defects, filter]);

  const FILTERS = [
    { value: "all", label: t("autodetection.recheck.filterAll", "全部"), count: counts.all },
    { value: "actionable", label: t("autodetection.recheck.filterActionable", "确认+部分成立"), count: counts.actionable },
    { value: "falsePositive", label: t("autodetection.recheck.filterFalsePositive", "仅误报"), count: counts.falsePositive },
    { value: "unchecked", label: t("autodetection.recheck.filterUnchecked", "未裁决"), count: counts.unchecked },
  ];

  return (
    <div className="mt-3 border-t border-theme-sidebar-border pt-3">
      {/* 复检汇总条 */}
      {recheckSummary && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-theme-text-primary">
            {t("autodetection.recheck.summaryTitle", "复检裁决")}:
          </span>
          <span className="px-2 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
            {t("autodetection.recheck.verdictConfirmed", "确认")} {recheckSummary.confirmed ?? 0}
          </span>
          <span className="px-2 py-0.5 rounded-full bg-yellow-50 text-yellow-700 border border-yellow-200">
            {t("autodetection.recheck.verdictPartial", "部分成立")} {recheckSummary.partial ?? 0}
          </span>
          <span className="px-2 py-0.5 rounded-full bg-gray-100 text-gray-500 border border-gray-200">
            {t("autodetection.recheck.verdictFalsePositive", "误报")} {recheckSummary.falsePositive ?? 0}
          </span>
          <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">
            {t("autodetection.recheck.verdictInsufficient", "证据不足")} {recheckSummary.insufficientEvidence ?? 0}
          </span>
          {(recheckSummary.failedUnits > 0) && (
            <span className="px-2 py-0.5 rounded-full bg-orange-50 text-orange-700 border border-orange-200">
              {t("autodetection.recheck.failedUnits", "失败单元")} {recheckSummary.failedUnits}
            </span>
          )}
        </div>
      )}

      {/* 过滤器 */}
      <div className="flex flex-wrap gap-2 mb-3">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => setFilter(f.value)}
            className={`px-3 py-1 text-xs rounded-full border transition-colors ${
              filter === f.value
                ? "bg-theme-accent-primary text-white border-theme-accent-primary"
                : "bg-theme-bg-primary text-theme-text-secondary border-theme-sidebar-border hover:border-theme-accent-primary"
            }`}
          >
            {f.label} ({f.count})
          </button>
        ))}
      </div>

      {/* 缺陷列表 */}
      {filtered.length === 0 ? (
        <p className="text-sm text-theme-text-secondary py-2">
          {t("autodetection.recheck.emptyFilter", "当前过滤条件下没有缺陷条目")}
        </p>
      ) : (
        <div className="space-y-2 max-h-96 overflow-y-auto">
          {filtered.map(({ d, idx }) => {
            const v = d?.recheck?.verdict;
            const meta = v ? VERDICT_META[v] : null;
            const isOpen = !!expanded[idx];
            const isFalsePositive = v === "false_positive";
            const isPartial = v === "partial";
            return (
              <div
                key={idx}
                className={`border rounded-lg p-3 transition-opacity ${
                  isFalsePositive && !isOpen
                    ? "border-gray-200 opacity-50"
                    : "border-theme-sidebar-border"
                } bg-theme-bg-primary`}
              >
                {/* 头部：徽标 + 定位信息 */}
                <div
                  className="flex items-start justify-between gap-2 cursor-pointer"
                  onClick={() => setExpanded((prev) => ({ ...prev, [idx]: !prev[idx] }))}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      {meta ? (
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${meta.badge}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`}></span>
                          {t(meta.key, meta.label)}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-xs font-medium border bg-gray-50 text-gray-400 border-gray-200">
                          {t("autodetection.recheck.unchecked", "未裁决")}
                        </span>
                      )}
                      <span className="text-xs font-mono text-theme-text-secondary">
                        {d.category || d.type || ""} · {d.lines || (d.line ? `L${d.line}` : "")}
                      </span>
                      <span
                        className={`text-xs font-semibold ${
                          isPartial && d.recheck?.correctedRiskLevel
                            ? "text-yellow-600"
                            : "text-theme-text-primary"
                        }`}
                      >
                        {isPartial && d.recheck?.correctedRiskLevel
                          ? `${d.recheck.correctedRiskLevel} (↓ ${d.riskLevel || "?"})`
                          : d.riskLevel || ""}
                      </span>
                    </div>
                    <p className="text-xs text-theme-text-secondary truncate mt-1 font-mono">
                      {d.file || ""} {d.function || d.functionSymbol ? `· ${d.function || d.functionSymbol}` : ""}
                    </p>
                  </div>
                  <span className="text-xs text-theme-text-secondary flex-shrink-0">
                    {isOpen ? "▲" : "▼"}
                  </span>
                </div>

                {/* 展开内容 */}
                {isOpen && (
                  <div className="mt-2 space-y-2 text-xs">
                    {/* 缺陷描述（partial 显示修正值对照） */}
                    <div>
                      <p className="font-semibold text-theme-text-primary mb-1">
                        {t("autodetection.recheck.defectDescription", "缺陷描述")}
                        {isPartial && d.recheck?.correctedDescription
                          ? `（${t("autodetection.recheck.corrected", "已修正")}）`
                          : ""}
                      </p>
                      <p className="text-theme-text-secondary whitespace-pre-wrap">
                        {isPartial && d.recheck?.correctedDescription
                          ? d.recheck.correctedDescription
                          : d.risk || d.description || ""}
                      </p>
                      {isPartial && d.recheck?.correctedDescription && (
                        <p className="mt-1 text-gray-400 whitespace-pre-wrap line-through">
                          {t("autodetection.recheck.original", "原始")}: {d.risk || d.description || ""}
                        </p>
                      )}
                    </div>

                    {/* 代码片段 */}
                    {d.snippet && (
                      <div>
                        <p className="font-semibold text-theme-text-primary mb-1">
                          {t("autodetection.recheck.snippet", "代码片段")}
                        </p>
                        <pre className="bg-theme-bg-secondary border border-theme-sidebar-border rounded p-2 overflow-x-auto text-xs font-mono whitespace-pre-wrap">
                          {d.snippet}
                        </pre>
                      </div>
                    )}

                    {/* 修复建议 */}
                    {d.suggestedFix && d.suggestedFix !== "N/A" && (
                      <div>
                        <p className="font-semibold text-theme-text-primary mb-1">
                          {t("autodetection.recheck.suggestedFix", "修复建议")}
                        </p>
                        <p className="text-theme-text-secondary whitespace-pre-wrap">{d.suggestedFix}</p>
                      </div>
                    )}

                    {/* 复检裁决理由 */}
                    {d.recheck?.reason && (
                      <div className="p-2 rounded border border-cyan-200 bg-cyan-50">
                        <p className="font-semibold text-cyan-800 mb-1">
                          {t("autodetection.recheck.recheckReason", "复检裁决理由")}
                          {d.recheck.model ? ` · ${d.recheck.model}` : ""}
                        </p>
                        <p className="text-cyan-900 whitespace-pre-wrap">{d.recheck.reason}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
