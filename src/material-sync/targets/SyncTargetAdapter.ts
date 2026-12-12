import {
    DownloadAuthMode,
    DownloadConflictAction,
    RemoteMaterialItem,
    SyncTargetId,
    TargetSyncRecord,
} from "../types";

export type TargetSaveRequest = {
    item: RemoteMaterialItem;
    relativePath: string;
    conflictAction: DownloadConflictAction;
    authMode: DownloadAuthMode;
    /** ダウンロード進行イベント受信時のハートビート通知（任意） */
    onProgress?: () => void;
};

export type TargetSaveResult = {
    targetFileId: number | string;
    targetWebUrl?: string;
    usedAuthMethod: "cookie" | "blob";
};

/**
 * 同期先（ローカル Downloads、将来の Google Drive 等）を抽象化するアダプタ境界。
 */
export interface SyncTargetAdapter {
    readonly targetId: SyncTargetId;
    /** 過去に同期済みのファイルがユーザーによってローカルから削除されているか確認する */
    isLocallyDeleted?(record: TargetSyncRecord): Promise<boolean>;
    /** 1 ファイルを同期先へ保存する */
    saveFile(request: TargetSaveRequest): Promise<TargetSaveResult>;
}
