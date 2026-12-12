import React, { FC, useEffect, useState } from "react";
import {
    Alert,
    Box,
    Button,
    Checkbox,
    Divider,
    FormControl,
    FormControlLabel,
    InputLabel,
    LinearProgress,
    MenuItem,
    Paper,
    Select,
    Stack,
    TextField,
    Typography,
} from "@mui/material";
import { call } from "@/common/util/messenger/client";
import type { CourseSection } from "@/common/api/moodle/core_course";
import type { GetAssignmentsResponse } from "@/common/api/moodle/mod_assign";
import type { MoodleCourse } from "@/common/course/provider/moodle";
import type {
    AjaxCourseContentsDiagResult,
    AjaxCourseFormatStateDiagResult,
    HtmlCourseFallbackDiagResult,
    TokenVsAjaxComparisonResult,
} from "@/material-sync/ajax-diagnostics";
import {
    MATERIAL_SYNC_STATE_KEY,
    type DownloadAuthMode,
    type DownloadConflictAction,
    type MaterialSyncSettings,
    type PathTemplate,
    type SyncJobState,
} from "@/material-sync/types";

type SampleFileCandidate = {
    source: "course_content" | "assign_intro";
    filename: string;
    fileurl: string;
    filesize: number;
};

/**
 * core_course_get_contents の応答から診断用のサンプルファイル候補を抽出する。
 *
 * @param sections - コースセクション一覧
 * @returns サンプルファイル候補配列
 */
function extractSampleFilesFromContents(sections: CourseSection[]): SampleFileCandidate[] {
    const files: SampleFileCandidate[] = [];
    for (const section of sections) {
        for (const mod of section.modules ?? []) {
            if (mod.modname !== "resource" && mod.modname !== "folder") continue;
            for (const c of mod.contents ?? []) {
                if (c.type === "file" && c.fileurl && c.filename) {
                    files.push({
                        source: "course_content",
                        filename: c.filename,
                        fileurl: c.fileurl,
                        filesize: c.filesize,
                    });
                }
            }
        }
    }
    return files;
}

/**
 * mod_assign_get_assignments の応答から課題添付のサンプル候補を抽出する。
 *
 * @param response - 課題一覧レスポンス
 * @returns サンプルファイル候補配列
 */
function extractSampleFilesFromAssignments(response: GetAssignmentsResponse): SampleFileCandidate[] {
    const files: SampleFileCandidate[] = [];
    for (const course of response.courses ?? []) {
        for (const assign of course.assignments ?? []) {
            for (const att of assign.introattachments ?? []) {
                if (att.fileurl && att.filename) {
                    files.push({
                        source: "assign_intro",
                        filename: att.filename,
                        fileurl: att.fileurl,
                        filesize: att.filesize,
                    });
                }
            }
        }
    }
    return files;
}

export const DiagnosticPanel: FC = () => {
    const [busy, setBusy] = useState(false);
    const [diagOutput, setDiagOutput] = useState<unknown>(null);
    const [diagError, setDiagError] = useState<string | null>(null);

    const [courses, setCourses] = useState<MoodleCourse[]>([]);
    const [selectedCourseId, setSelectedCourseId] = useState<string>("");
    const [sampleFiles, setSampleFiles] = useState<SampleFileCandidate[]>([]);
    const [testFileUrl, setTestFileUrl] = useState<string>("");
    const [testFileName, setTestFileName] = useState<string>("");

    const [settings, setSettings] = useState<MaterialSyncSettings | null>(null);
    const [baseDirInput, setBaseDirInput] = useState<string>("WasedaMoodle");
    const [pathTemplateInput, setPathTemplateInput] = useState<PathTemplate>("course_section");
    const [conflictActionInput, setConflictActionInput] = useState<DownloadConflictAction>("overwrite");
    const [authModeInput, setAuthModeInput] = useState<DownloadAuthMode>("cookie_first");
    const [syncCourseIdsInput, setSyncCourseIdsInput] = useState<string>("");
    const [forceSync, setForceSync] = useState<boolean>(false);
    const [settingsMessage, setSettingsMessage] = useState<string | null>(null);

    const [syncState, setSyncState] = useState<SyncJobState | null>(null);
    const [ajaxContentsSummary, setAjaxContentsSummary] = useState<AjaxCourseContentsDiagResult | null>(null);
    const [ajaxFormatSummary, setAjaxFormatSummary] = useState<AjaxCourseFormatStateDiagResult | null>(null);
    const [htmlFallbackSummary, setHtmlFallbackSummary] = useState<HtmlCourseFallbackDiagResult | null>(null);
    const [comparisonSummary, setComparisonSummary] = useState<TokenVsAjaxComparisonResult | null>(null);

    useEffect(() => {
        void (async () => {
            try {
                const [loadedSettings, loadedState] = await Promise.all([
                    call("getMaterialSyncSettings"),
                    call("getMaterialSyncState"),
                ]);
                setSettings(loadedSettings);
                setBaseDirInput(loadedSettings.baseDir);
                setPathTemplateInput(loadedSettings.pathTemplate);
                setConflictActionInput(loadedSettings.conflictAction);
                setAuthModeInput(loadedSettings.downloadAuthMode);
                setSyncState(loadedState);
            } catch (e) {
                setDiagError(String(e));
            }
        })();

        const listener = (changes: Record<string, browser.storage.StorageChange>, areaName: string) => {
            if (areaName === "local" && changes[MATERIAL_SYNC_STATE_KEY]) {
                setSyncState((changes[MATERIAL_SYNC_STATE_KEY].newValue as SyncJobState | undefined) ?? null);
            }
        };
        browser.storage.onChanged.addListener(listener);
        return () => {
            browser.storage.onChanged.removeListener(listener);
        };
    }, []);

    const runAction = async (fn: () => Promise<unknown>) => {
        setBusy(true);
        setDiagError(null);
        try {
            const output = await fn();
            setDiagOutput(output);
        } catch (e) {
            setDiagError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    };

    const handleDiagnoseToken = () =>
        runAction(async () => {
            return await call("diagnoseWebServiceToken");
        });

    const handleLoadCourses = () =>
        runAction(async () => {
            const fetched = await call("fetchMoodleCourses");
            setCourses(fetched);
            if (!selectedCourseId && fetched.length > 0) {
                const firstVisible = fetched.find((c) => !c.hidden) ?? fetched[0];
                setSelectedCourseId(String(firstVisible.id));
            }
            return {
                count: fetched.length,
                courses: fetched.map((c) => ({ id: c.id, name: c.name, year: c.year, hidden: c.hidden })),
            };
        });

    const handlePresetCourseContents = () =>
        runAction(async () => {
            const courseid = Number(selectedCourseId);
            if (!Number.isInteger(courseid) || courseid <= 0) {
                throw new Error("有効な courseId を指定してください");
            }
            const sections = await call("core_course_get_contents", { courseid });
            const candidates = extractSampleFilesFromContents(sections);
            if (candidates.length > 0) {
                setSampleFiles((prev) => [...candidates, ...prev.filter((p) => p.source !== "course_content")]);
                if (!testFileUrl) {
                    setTestFileUrl(candidates[0].fileurl);
                    setTestFileName(candidates[0].filename);
                }
            }
            return {
                courseid,
                sectionCount: sections.length,
                detectedMaterialFiles: candidates.length,
                sampleFiles: candidates.slice(0, 10),
                sections,
            };
        });

    const handlePresetAssignments = () =>
        runAction(async () => {
            const courseid = Number(selectedCourseId);
            const req = Number.isInteger(courseid) && courseid > 0 ? { courseids: [courseid] } : {};
            const res = await call("mod_assign_get_assignments", req);
            const candidates = extractSampleFilesFromAssignments(res);
            if (candidates.length > 0) {
                setSampleFiles((prev) => [...candidates, ...prev.filter((p) => p.source !== "assign_intro")]);
                if (!testFileUrl) {
                    setTestFileUrl(candidates[0].fileurl);
                    setTestFileName(candidates[0].filename);
                }
            }
            return {
                courseCount: res.courses.length,
                detectedIntroAttachments: candidates.length,
                sampleAttachments: candidates.slice(0, 10),
                response: res,
            };
        });

    const handleTestDownload = (authMode: "cookie_only" | "blob_only") =>
        runAction(async () => {
            if (!testFileUrl.trim()) {
                throw new Error("テスト対象の fileurl を入力するか、プリセット実行で抽出してください");
            }
            return await call("diagnoseSingleFileDownload", {
                fileurl: testFileUrl.trim(),
                filename: testFileName.trim() || "sample.bin",
                authMode,
            });
        });

    const handleSaveSettings = async () => {
        setSettingsMessage(null);
        setDiagError(null);
        try {
            const updated = await call("updateMaterialSyncSettings", {
                baseDir: baseDirInput,
                pathTemplate: pathTemplateInput,
                conflictAction: conflictActionInput,
                downloadAuthMode: authModeInput,
            });
            setSettings(updated);
            setSettingsMessage("設定を保存しました");
        } catch (e) {
            setDiagError(e instanceof Error ? e.message : String(e));
        }
    };

    const parseCourseIdsInput = (): number[] | undefined => {
        const trimmed = syncCourseIdsInput.trim();
        if (!trimmed) return undefined;
        const ids = trimmed
            .split(/[,\s]+/)
            .map((v) => Number(v))
            .filter((n) => Number.isInteger(n) && n > 0);
        return ids.length > 0 ? ids : undefined;
    };

    const handleStartSync = (retryFailedOnly = false) =>
        runAction(async () => {
            const result = await call("startMaterialSync", {
                courseIds: parseCourseIdsInput(),
                force: forceSync,
                retryFailedOnly,
            });
            setSyncState(result);
            return result;
        });

    const handleCancelSync = () =>
        runAction(async () => {
            const cancelled = await call("cancelMaterialSync");
            return { cancelRequested: cancelled };
        });

    const requireSelectedCourseId = (): number => {
        const courseid = Number(selectedCourseId);
        if (!Number.isInteger(courseid) || courseid <= 0) {
            throw new Error("有効な courseId を指定してください（先に「コース一覧を取得」を実行すると選択できます）");
        }
        return courseid;
    };

    const handleDiagnoseAjaxCourseContents = () =>
        runAction(async () => {
            const courseid = requireSelectedCourseId();
            const res = await call("diagnoseAjaxCourseContents", courseid);
            setAjaxContentsSummary(res);
            return res;
        });

    const handleDiagnoseAjaxCourseFormatState = () =>
        runAction(async () => {
            const courseid = requireSelectedCourseId();
            const res = await call("diagnoseAjaxCourseFormatState", courseid);
            setAjaxFormatSummary(res);
            return res;
        });

    const handleDiagnoseHtmlFallback = () =>
        runAction(async () => {
            const courseid = requireSelectedCourseId();
            const res = await call("diagnoseHtmlCourseFallback", courseid);
            setHtmlFallbackSummary(res);
            return res;
        });

    const handleDiagnoseCompareTokenAndAjax = () =>
        runAction(async () => {
            const courseid = requireSelectedCourseId();
            const res = await call("diagnoseCompareTokenAndAjax", courseid);
            setComparisonSummary(res);
            return res;
        });

    return (
        <Box p={2} sx={{ overflow: "auto", height: "100%" }}>
            <Stack spacing={2}>
                <Typography variant="h6">資料同期 実機診断プリセット &amp; 手動同期</Typography>

                <Paper variant="outlined" sx={{ p: 2 }}>
                    <Stack spacing={1.5}>
                        <Typography variant="subtitle1" fontWeight="bold">
                            1. API・トークン・ダウンロード診断
                        </Typography>
                        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                            <Button variant="contained" disabled={busy} onClick={handleDiagnoseToken}>
                                トークン取得診断
                            </Button>
                            <Button variant="outlined" disabled={busy} onClick={handleLoadCourses}>
                                コース一覧を取得
                            </Button>
                        </Stack>

                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                            <TextField
                                size="small"
                                label="対象 courseId"
                                value={selectedCourseId}
                                onChange={(e) => setSelectedCourseId(e.target.value)}
                                sx={{ width: 180 }}
                            />
                            {courses.length > 0 && (
                                <FormControl size="small" sx={{ minWidth: 260 }}>
                                    <InputLabel id="diag-course-select-label">コースから選択</InputLabel>
                                    <Select
                                        labelId="diag-course-select-label"
                                        label="コースから選択"
                                        value={selectedCourseId}
                                        onChange={(e) => setSelectedCourseId(String(e.target.value))}
                                    >
                                        {courses.map((c) => (
                                            <MenuItem key={c.id} value={String(c.id)}>
                                                {c.id}: {c.name ?? "(無題)"} {c.hidden ? "[非表示]" : ""}
                                            </MenuItem>
                                        ))}
                                    </Select>
                                </FormControl>
                            )}
                            <Button variant="outlined" disabled={busy} onClick={handlePresetCourseContents}>
                                core_course_get_contents
                            </Button>
                            <Button variant="outlined" disabled={busy} onClick={handlePresetAssignments}>
                                mod_assign_get_assignments
                            </Button>
                        </Stack>

                        <Divider />

                        <Typography variant="subtitle2">1ファイル ダウンロード検証（Cookie 経由 / Blob 経由）</Typography>
                        {sampleFiles.length > 0 && (
                            <FormControl size="small" fullWidth>
                                <InputLabel id="diag-sample-file-label">抽出されたサンプルファイル</InputLabel>
                                <Select
                                    labelId="diag-sample-file-label"
                                    label="抽出されたサンプルファイル"
                                    value={testFileUrl}
                                    onChange={(e) => {
                                        const url = String(e.target.value);
                                        setTestFileUrl(url);
                                        const found = sampleFiles.find((f) => f.fileurl === url);
                                        if (found) setTestFileName(found.filename);
                                    }}
                                >
                                    {sampleFiles.map((f, idx) => (
                                        <MenuItem key={`${f.fileurl}-${idx}`} value={f.fileurl}>
                                            [{f.source}] {f.filename} ({f.filesize} bytes)
                                        </MenuItem>
                                    ))}
                                </Select>
                            </FormControl>
                        )}
                        <Stack direction="row" spacing={1}>
                            <TextField
                                size="small"
                                label="テスト対象 fileurl"
                                fullWidth
                                value={testFileUrl}
                                onChange={(e) => setTestFileUrl(e.target.value)}
                            />
                            <TextField
                                size="small"
                                label="ファイル名"
                                sx={{ width: 240 }}
                                value={testFileName}
                                onChange={(e) => setTestFileName(e.target.value)}
                            />
                        </Stack>
                        <Stack direction="row" spacing={1}>
                            <Button
                                variant="outlined"
                                disabled={busy || !testFileUrl}
                                onClick={() => handleTestDownload("cookie_only")}
                            >
                                Cookie 経由で 1 ファイル DL
                            </Button>
                            <Button
                                variant="outlined"
                                disabled={busy || !testFileUrl}
                                onClick={() => handleTestDownload("blob_only")}
                            >
                                Blob 経由で 1 ファイル DL
                            </Button>
                        </Stack>
                    </Stack>
                </Paper>

                <Paper variant="outlined" sx={{ p: 2 }}>
                    <Stack spacing={1.5}>
                        <Typography variant="subtitle1" fontWeight="bold">
                            2. PoC: Cookie + sesskey (ajax) / HTML フォールバック診断 &amp; QR 方式比較
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                            上で指定した courseId に対し、QR トークンを使わず Cookie + sesskey + 一時 DNR ルール（User-Agent:
                            MoodleMobile、終了時に必ず削除）で資料一覧が取れるかを検証します。sesskey・Cookie・トークンの値は表示・保存しません。
                        </Typography>
                        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                            <Button
                                variant="contained"
                                disabled={busy || !selectedCourseId}
                                onClick={handleDiagnoseAjaxCourseContents}
                            >
                                ajax で core_course_get_contents
                            </Button>
                            <Button
                                variant="outlined"
                                disabled={busy || !selectedCourseId}
                                onClick={handleDiagnoseAjaxCourseFormatState}
                            >
                                ajax で core_courseformat_get_state
                            </Button>
                            <Button
                                variant="outlined"
                                disabled={busy || !selectedCourseId}
                                onClick={handleDiagnoseHtmlFallback}
                            >
                                HTML 解析フォールバック試験（DL なし）
                            </Button>
                            <Button
                                variant="contained"
                                color="secondary"
                                disabled={busy || !selectedCourseId}
                                onClick={handleDiagnoseCompareTokenAndAjax}
                            >
                                QR トークン方式 vs ajax 方式を比較
                            </Button>
                        </Stack>

                        {ajaxContentsSummary && (
                            <Box sx={{ p: 1, bgcolor: "action.hover", borderRadius: 1 }}>
                                <Typography variant="body2">
                                    <strong>[ajax core_course_get_contents]</strong>{" "}
                                    {ajaxContentsSummary.ok
                                        ? `成功 / セクション: ${ajaxContentsSummary.sectionCount ?? 0} / ファイル: ${
                                              ajaxContentsSummary.fileCount ?? 0
                                          } (fileurl: ${ajaxContentsSummary.fieldCoverage?.withFileUrl ?? 0}, filesize: ${
                                              ajaxContentsSummary.fieldCoverage?.withFileSize ?? 0
                                          }, timemodified: ${ajaxContentsSummary.fieldCoverage?.withTimeModified ?? 0})`
                                        : `失敗 (${ajaxContentsSummary.errorcode ?? "no-code"}): ${
                                              ajaxContentsSummary.error ?? ""
                                          }`}{" "}
                                    / DNR ルール削除済み: {String(ajaxContentsSummary.sessionRuleRemoved)}
                                </Typography>
                            </Box>
                        )}

                        {ajaxFormatSummary && (
                            <Box sx={{ p: 1, bgcolor: "action.hover", borderRadius: 1 }}>
                                <Typography variant="body2">
                                    <strong>[ajax core_courseformat_get_state]</strong>{" "}
                                    {ajaxFormatSummary.ok
                                        ? `成功 / モジュール総数: ${
                                              ajaxFormatSummary.moduleCount ?? 0
                                          } / resource・folder: ${ajaxFormatSummary.resourceAndFolderCount ?? 0} (URL あり: ${
                                              ajaxFormatSummary.resourceAndFolderWithUrlCount ?? 0
                                          })`
                                        : `失敗 (${ajaxFormatSummary.errorcode ?? "no-code"}): ${
                                              ajaxFormatSummary.error ?? ""
                                          }`}{" "}
                                    / DNR ルール削除済み: {String(ajaxFormatSummary.sessionRuleRemoved)}
                                </Typography>
                            </Box>
                        )}

                        {htmlFallbackSummary && (
                            <Box sx={{ p: 1, bgcolor: "action.hover", borderRadius: 1 }}>
                                <Typography variant="body2">
                                    <strong>[HTML フォールバック試験]</strong>{" "}
                                    {htmlFallbackSummary.ok
                                        ? `成功 / resource リンク: ${htmlFallbackSummary.resourceLinkCount} 件 / folder リンク: ${htmlFallbackSummary.folderLinkCount} 件`
                                        : `失敗: ${htmlFallbackSummary.error ?? ""}`}
                                    {htmlFallbackSummary.resourceProbe &&
                                        ` / 1件解決(${htmlFallbackSummary.resourceProbe.resolutionMethod}): pluginfile=${String(
                                            htmlFallbackSummary.resourceProbe.isPluginFileUrl
                                        )}, HEAD=${String(htmlFallbackSummary.resourceProbe.headStatus ?? "-")}, Content-Length=${String(
                                            htmlFallbackSummary.resourceProbe.hasContentLength
                                        )}, Last-Modified=${String(htmlFallbackSummary.resourceProbe.hasLastModified)}`}
                                </Typography>
                            </Box>
                        )}

                        {comparisonSummary && (
                            <Box sx={{ p: 1, bgcolor: "action.hover", borderRadius: 1 }}>
                                <Typography variant="body2">
                                    <strong>[QR トークン方式 vs ajax 方式 比較]</strong> QR 方式:{" "}
                                    {comparisonSummary.tokenResult.ok
                                        ? `成功 (${comparisonSummary.tokenResult.fileCount ?? 0} 件)`
                                        : `失敗 (${comparisonSummary.tokenResult.error ?? ""})`}{" "}
                                    / ajax 方式:{" "}
                                    {comparisonSummary.ajaxResult.ok
                                        ? `成功 (${comparisonSummary.ajaxResult.fileCount ?? 0} 件)`
                                        : `失敗 (${comparisonSummary.ajaxResult.errorcode ?? ""} ${
                                              comparisonSummary.ajaxResult.error ?? ""
                                          })`}
                                    {comparisonSummary.comparison &&
                                        ` / 一致: ${comparisonSummary.comparison.commonCount} 件 / QR のみ: ${comparisonSummary.comparison.onlyInTokenCount} 件 / ajax のみ: ${comparisonSummary.comparison.onlyInAjaxCount} 件 / 項目差: ${comparisonSummary.comparison.fieldDiffCount} 件`}
                                </Typography>
                            </Box>
                        )}
                    </Stack>
                </Paper>

                <Paper variant="outlined" sx={{ p: 2 }}>
                    <Stack spacing={1.5}>
                        <Typography variant="subtitle1" fontWeight="bold">
                            3. 保存先設定 &amp; 手動同期
                        </Typography>
                        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                            <TextField
                                size="small"
                                label="Downloads 配下の保存フォルダ (baseDir)"
                                value={baseDirInput}
                                onChange={(e) => setBaseDirInput(e.target.value)}
                                sx={{ width: 260 }}
                            />
                            <FormControl size="small" sx={{ minWidth: 200 }}>
                                <InputLabel id="path-template-label">フォルダ構造</InputLabel>
                                <Select
                                    labelId="path-template-label"
                                    label="フォルダ構造"
                                    value={pathTemplateInput}
                                    onChange={(e) => setPathTemplateInput(e.target.value as PathTemplate)}
                                >
                                    <MenuItem value="course_section">科目 / セクション（既定）</MenuItem>
                                    <MenuItem value="course_flat">科目直下</MenuItem>
                                    <MenuItem value="year_course_section">年度 / 科目 / セクション</MenuItem>
                                </Select>
                            </FormControl>
                            <FormControl size="small" sx={{ minWidth: 160 }}>
                                <InputLabel id="conflict-action-label">重複時の動作</InputLabel>
                                <Select
                                    labelId="conflict-action-label"
                                    label="重複時の動作"
                                    value={conflictActionInput}
                                    onChange={(e) => setConflictActionInput(e.target.value as DownloadConflictAction)}
                                >
                                    <MenuItem value="overwrite">上書き (overwrite)</MenuItem>
                                    <MenuItem value="uniquify">別名保存 (uniquify)</MenuItem>
                                </Select>
                            </FormControl>
                            <FormControl size="small" sx={{ minWidth: 180 }}>
                                <InputLabel id="auth-mode-label">DL 認証方式</InputLabel>
                                <Select
                                    labelId="auth-mode-label"
                                    label="DL 認証方式"
                                    value={authModeInput}
                                    onChange={(e) => setAuthModeInput(e.target.value as DownloadAuthMode)}
                                >
                                    <MenuItem value="cookie_first">Cookie 優先 → Blob</MenuItem>
                                    <MenuItem value="cookie_only">Cookie のみ</MenuItem>
                                    <MenuItem value="blob_only">Blob のみ</MenuItem>
                                </Select>
                            </FormControl>
                            <Button variant="outlined" onClick={handleSaveSettings}>
                                設定を保存
                            </Button>
                        </Stack>

                        {settingsMessage && <Alert severity="success">{settingsMessage}</Alert>}
                        {settings && (
                            <Typography variant="caption" color="text.secondary">
                                現在の保存先: Downloads/{settings.baseDir} / サイズ上限:{" "}
                                {Math.round(settings.maxFileSizeBytes / (1024 * 1024))} MB
                            </Typography>
                        )}

                        <Divider />

                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                            <TextField
                                size="small"
                                label="対象 courseId（カンマ区切り・空で既定）"
                                value={syncCourseIdsInput}
                                onChange={(e) => setSyncCourseIdsInput(e.target.value)}
                                sx={{ width: 320 }}
                            />
                            <FormControlLabel
                                control={
                                    <Checkbox
                                        checked={forceSync}
                                        onChange={(e) => setForceSync(e.target.checked)}
                                    />
                                }
                                label="強制再取得 (force)"
                            />
                            <Button
                                variant="contained"
                                disabled={busy || syncState?.status === "running"}
                                onClick={() => handleStartSync(false)}
                            >
                                手動同期を開始
                            </Button>
                            <Button
                                variant="outlined"
                                disabled={busy || syncState?.status === "running"}
                                onClick={() => handleStartSync(true)}
                            >
                                失敗分を再試行
                            </Button>
                            <Button
                                variant="outlined"
                                color="warning"
                                disabled={syncState?.status !== "running"}
                                onClick={handleCancelSync}
                            >
                                キャンセル
                            </Button>
                        </Stack>

                        {syncState && (
                            <Box sx={{ p: 1.5, bgcolor: "action.hover", borderRadius: 1 }}>
                                <Typography variant="body2" fontWeight="bold">
                                    進捗: status={syncState.status} / phase={syncState.phase}
                                </Typography>
                                {syncState.status === "running" && <LinearProgress sx={{ my: 1 }} />}
                                <Typography variant="body2">
                                    コース: {syncState.completedCourses} / {syncState.totalCourses} | ファイル: 完了{" "}
                                    {syncState.completedFiles} / スキップ {syncState.skippedFiles} / 失敗{" "}
                                    {syncState.failedFiles} (全 {syncState.totalFiles})
                                </Typography>
                                {(syncState.currentCourseName || syncState.currentFileName) && (
                                    <Typography variant="caption" display="block">
                                        処理中: {syncState.currentCourseName ?? ""} / {syncState.currentFileName ?? ""}
                                    </Typography>
                                )}
                                {syncState.errorMessage && (
                                    <Alert severity="warning" sx={{ mt: 1 }}>
                                        {syncState.errorMessage}
                                    </Alert>
                                )}
                            </Box>
                        )}
                    </Stack>
                </Paper>

                {diagError && <Alert severity="error">{diagError}</Alert>}

                {diagOutput !== null && (
                    <Paper variant="outlined" sx={{ p: 2 }}>
                        <Typography variant="subtitle2" gutterBottom>
                            実行結果
                        </Typography>
                        <Box
                            component="pre"
                            sx={{
                                m: 0,
                                maxHeight: 360,
                                overflow: "auto",
                                fontSize: 12,
                                whiteSpace: "pre-wrap",
                                wordBreak: "break-all",
                            }}
                        >
                            {JSON.stringify(diagOutput, null, 2)}
                        </Box>
                    </Paper>
                )}
            </Stack>
        </Box>
    );
};
