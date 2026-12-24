import { beginExportActivity } from '../utils/exportActivity';
import { useCallback, useMemo, useRef, useState, type RefObject } from 'react';
import type { DocumentTab, ExportOptions, ExportRequest, NotificationSettings, WorkspaceDocument } from '../types';
import { notifyExportFinished, primeExportNotificationsPermission } from '../utils/exportNotifications';
import type { ImageWorkerClient } from '../utils/imageWorkerClient';
import { openDirectory, saveExportBlob, saveToDirectory } from '../utils/fileBridge';
import { appendDiagnostic } from '../utils/diagnostics';
import { computeHighlightDensity } from '../utils/imagePipeline';
import { formatError, type TransientNoticeState } from '../utils/appHelpers';
import { FailedFrame, FrameExportProgress } from '../components/ExportFramesControl';

interface FrameExportOptions {
  tabs: DocumentTab[];
  tabsRef: RefObject<DocumentTab[]>;
  activeTabId: string | null;
  selectedIds: string[];
  workerClientRef: RefObject<ImageWorkerClient | null>;
  usesNativeFileDialogs: boolean;
  getDocumentLook: (document: WorkspaceDocument) => Omit<ExportRequest, 'options'>;
  setIsRunningSelectionAction: (busy: boolean) => void;
  showTransientNotice: (message: string, tone: TransientNoticeState['tone']) => void;
  notificationSettings: NotificationSettings;
  /** Finds dust first on a frame that asks for it and was not shown since it opened. */
  withAutoDust: (document: WorkspaceDocument) => Promise<WorkspaceDocument>;
}

export function useFrameExport({
  tabs, tabsRef, activeTabId, selectedIds, workerClientRef, usesNativeFileDialogs,
  getDocumentLook, setIsRunningSelectionAction, showTransientNotice, notificationSettings, withAutoDust,
}: FrameExportOptions) {
  // Exports one open frame with its own settings and profile. `optionsOverride`
  // applies shared output settings (format, quality, color) while the frame
  // keeps its own file name.
  const renderDocumentExport = useCallback(async (documentId: string, optionsOverride?: ExportOptions) => {
    const worker = workerClientRef.current;
    const tab = tabsRef.current.find((candidate) => candidate.id === documentId) ?? null;
    if (!worker || !tab) {
      return null;
    }

    const result = await worker.export({
      ...getDocumentLook(await withAutoDust(tab.document)),
      outputProfileId: (optionsOverride ?? tab.document.exportOptions).outputProfileId,
      options: optionsOverride
        ? { ...optionsOverride, filenameBase: tab.document.exportOptions.filenameBase }
        : tab.document.exportOptions,
      sourceExif: tab.document.source.exif,
      highlightDensityEstimate: tab.document.histogram ? computeHighlightDensity(tab.document.histogram) : 0,
    });
    return { result, worker, tab };
  }, [getDocumentLook, tabsRef, withAutoDust, workerClientRef]);

  // Exports several frames, each with its own look, using the output settings
  // of the frame being edited (the Export panel). Unlike Convert Files, no
  // shared recipe is applied.
  const [frameExportProgress, setFrameExportProgress] = useState<FrameExportProgress | null>(null);
  const frameExportCancelledRef = useRef(false);
  const [failedFrames, setFailedFrames] = useState<{ frames: FailedFrame[]; outputPath: string | null }>({ frames: [], outputPath: null });

  const handleExportFrames = useCallback(async (tabIds: string[], retryPath: string | null = null) => {
    if (tabIds.length === 0 || frameExportProgress) return;
    let outputPath = retryPath;
    if (usesNativeFileDialogs && !outputPath) {
      outputPath = await openDirectory();
      if (!outputPath) return;
    }

    const sharedOptions = tabsRef.current.find((tab) => tab.id === activeTabId)?.document.exportOptions;
    const notifies = notificationSettings.enabled && notificationSettings.batchComplete;
    if (notifies) await primeExportNotificationsPermission();
    frameExportCancelledRef.current = false;
    setIsRunningSelectionAction(true);
    let exported = 0;
    const failures: FailedFrame[] = [];
    setFailedFrames({ frames: failures, outputPath });
    const releaseActivity = await beginExportActivity();
    try {
      for (const [index, tabId] of tabIds.entries()) {
        if (frameExportCancelledRef.current) break;
        const name = tabsRef.current.find((tab) => tab.id === tabId)?.document.source.name ?? tabId;
        setFrameExportProgress({ done: index, total: tabIds.length, currentName: name });
        try {
          const rendered = await renderDocumentExport(tabId, sharedOptions);
          if (!rendered) continue;
          if (outputPath) {
            await saveToDirectory(rendered.result.blob, rendered.result.filename, outputPath);
            await rendered.worker.evictPreviews(tabId).catch(() => undefined);
          } else {
            await saveExportBlob(rendered.result.blob, rendered.result.filename, (sharedOptions ?? rendered.tab.document.exportOptions).format);
          }
          exported += 1;
        } catch (exportError) {
          failures.push({ id: tabId, name, message: formatError(exportError) });
          appendDiagnostic({ level: 'error', code: 'FRAME_EXPORT_FAILED', message: formatError(exportError), context: { tabId } });
        }
      }
    } finally {
      await releaseActivity();
      setFrameExportProgress(null);
      setIsRunningSelectionAction(false);
    }

    setFailedFrames({ frames: failures, outputPath });
    const cancelled = frameExportCancelledRef.current;
    if (notifies) void notifyExportFinished({ kind: 'batch', successCount: exported, failureCount: failures.length, cancelled });
    showTransientNotice(
      failures.length
        ? `Exported ${exported} of ${tabIds.length} frames. The Export panel lists the ${failures.length} that failed.`
        : `${cancelled ? 'Export cancelled after' : 'Exported'} ${exported} frame${exported === 1 ? '' : 's'}${outputPath && exported > 0 ? ` to ${outputPath}` : ''}.`,
      failures.length || cancelled ? 'warning' : 'success',
    );
  }, [activeTabId, frameExportProgress, notificationSettings, renderDocumentExport, showTransientNotice, tabsRef, usesNativeFileDialogs, setIsRunningSelectionAction]);

  const handleExportFramesInScope = useCallback((scope: 'selected' | 'all') => {
    void handleExportFrames(scope === 'selected' ? selectedIds : tabsRef.current.map((tab) => tab.id));
  }, [selectedIds, handleExportFrames, tabsRef]);

  // A frame closed since the export can no longer be retried.
  const retryableFrames = useMemo(
    () => failedFrames.frames.filter((frame) => tabs.some((tab) => tab.id === frame.id)),
    [failedFrames, tabs],
  );
  const handleRetryFailedFrames = useCallback(() => {
    void handleExportFrames(retryableFrames.map((frame) => frame.id), failedFrames.outputPath);
  }, [failedFrames.outputPath, handleExportFrames, retryableFrames]);

  const handleCancelFrameExport = useCallback(() => {
    // Stops after the frame currently being written.
    frameExportCancelledRef.current = true;
  }, []);

  return {
    handleExportFrames, frameExportProgress, handleExportFramesInScope,
    retryableFrames, handleRetryFailedFrames, handleCancelFrameExport,
  };
}
