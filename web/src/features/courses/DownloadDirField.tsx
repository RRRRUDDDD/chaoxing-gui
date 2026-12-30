import { useState } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { Button, Input, Label } from '../../components/ui';
import { isAndroidShell } from '../../lib/androidBridge';
import { desktopBridge, isTauriDesktop } from '../../lib/desktopBridge';
import { getDefaultDownloadDir, loadDownloadDir, saveDownloadDir } from '../../lib/downloadDir';

export interface DownloadDirFieldProps {
  disabled?: boolean;
}

export function DownloadDirField({ disabled = false }: DownloadDirFieldProps) {
  const androidShell = isAndroidShell();
  const defaultDownloadDir = getDefaultDownloadDir();
  const [downloadDir, setDownloadDir] = useState<string>(() => loadDownloadDir());
  const [picking, setPicking] = useState(false);
  const canPickFolder = isTauriDesktop() && !androidShell;

  const handleBlur = () => {
    const saved = saveDownloadDir(downloadDir);
    setDownloadDir(saved || defaultDownloadDir);
  };

  const handlePick = async () => {
    if (!canPickFolder || picking) return;
    setPicking(true);
    try {
      const picked = await desktopBridge.pickDownloadDir(downloadDir);
      if (picked) {
        setDownloadDir(picked);
        saveDownloadDir(picked);
      }
    } catch {
      // Keep typed path if native picker fails or is cancelled.
    } finally {
      setPicking(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="download-dir">下载目录</Label>
        <div className="flex gap-2">
          <Input
            id="download-dir"
            type="text"
            value={downloadDir}
            disabled={disabled}
            onChange={(event) => setDownloadDir(event.target.value)}
            onBlur={handleBlur}
            aria-describedby="download-dir-hint"
            spellCheck={false}
          />
          {!androidShell && (
            <Button
              type="button"
              variant="tonal"
              className="shrink-0"
              onClick={() => void handlePick()}
              disabled={disabled || !canPickFolder || picking}
              title={canPickFolder ? '在文件管理器中选择文件夹' : '选择文件夹仅支持桌面版'}
            >
              {picking ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{picking ? '打开中' : '选择文件夹'}</span>
            </Button>
          )}
        </div>
        <p id="download-dir-hint" className="text-xs text-on-surface-variant">
          文件将保存到此目录，默认 {defaultDownloadDir}；目录不存在时会自动创建。
        </p>
      </div>
      <p className="text-[13px] leading-relaxed text-on-surface-variant">
        先读取所选课程的资源列表，再勾选需要下载的视频、音频或文档文件。完成后可直接打开下载目录。
      </p>
    </div>
  );
}

export default DownloadDirField;
