import { useState } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button, Input, Label } from '../../components/ui';
import { isAndroidShell, openAndroidDownloadsFolder } from '../../lib/androidBridge';
import { useCapabilities } from '../../lib/capabilities';
import { desktopBridge, isTauriDesktop } from '../../lib/desktopBridge';
import { getDefaultDownloadDir, loadDownloadDir, saveDownloadDir } from '../../lib/downloadDir';

export interface DownloadDirFieldProps {
  disabled?: boolean;
}

export function DownloadDirField({ disabled = false }: DownloadDirFieldProps) {
  const androidShell = isAndroidShell();
  const { capabilities, platform } = useCapabilities();
  const defaultDownloadDir = getDefaultDownloadDir();
  const [downloadDir, setDownloadDir] = useState<string>(() => loadDownloadDir());
  const [picking, setPicking] = useState(false);
  const canPickFolder = isTauriDesktop() && !androidShell;
  const isMobileBrowser = !androidShell && !isTauriDesktop() && (platform === 'android' || !capabilities.open_downloads);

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

  const handleOpenAndroidDir = () => {
    const res = openAndroidDownloadsFolder();
    if (!res.ok) {
      toast.error(res.error || '无法打开下载目录，请在系统文件管理器中查看');
    }
  };

  if (androidShell) {
    const resolvedDir = downloadDir || defaultDownloadDir || '系统下载目录 (Download/ChaoxingGUI)';
    return (
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="download-dir">下载位置</Label>
          <div className="flex flex-wrap items-center gap-2 rounded-[12px] border border-outline-variant/50 bg-surface-container px-3 py-2.5">
            <p
              id="download-dir"
              className="selectable-content min-w-0 flex-1 break-all font-mono text-xs text-on-surface"
            >
              {resolvedDir}
            </p>
            <Button
              type="button"
              variant="tonal"
              size="sm"
              className="shrink-0"
              disabled={disabled}
              onClick={handleOpenAndroidDir}
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
              <span>打开下载目录</span>
            </Button>
          </div>
          <p id="download-dir-hint" className="text-xs text-on-surface-variant">
            Android 端会自动保存至应用下载目录，任务完成后也可在结果页一键导出到系统公共下载目录或分享给其他应用。
          </p>
        </div>
        <p className="text-[13px] leading-relaxed text-on-surface-variant">
          先读取所选课程的资源列表，再勾选需要下载的视频、音频或文档文件。
        </p>
      </div>
    );
  }

  if (isMobileBrowser) {
    return (
      <div className="space-y-3">
        <div className="rounded-[12px] border border-outline-variant/50 bg-surface-container px-3.5 py-2.5 text-xs leading-relaxed text-on-surface-variant">
          当前通过浏览器访问，课件会先由后端暂存，下载完成后可在进度页直接点击「下载文件」保存到本机设备。
        </div>
        <p className="text-[13px] leading-relaxed text-on-surface-variant">
          先读取所选课程的资源列表，再勾选需要下载的视频、音频或文档文件。
        </p>
      </div>
    );
  }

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
            placeholder={defaultDownloadDir ? `默认 ${defaultDownloadDir}` : '留空则使用后端默认下载目录'}
            onChange={(event) => setDownloadDir(event.target.value)}
            onBlur={handleBlur}
            aria-describedby="download-dir-hint"
            spellCheck={false}
          />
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
        </div>
        <p id="download-dir-hint" className="text-xs text-on-surface-variant">
          {defaultDownloadDir
            ? `文件将保存到此目录，默认 ${defaultDownloadDir}；目录不存在时会自动创建。`
            : '留空将保存到后端默认下载目录；目录不存在时会自动创建。'}
        </p>
      </div>
      <p className="text-[13px] leading-relaxed text-on-surface-variant">
        先读取所选课程的资源列表，再勾选需要下载的视频、音频或文档文件。完成后可直接打开下载目录或通过浏览器下载。
      </p>
    </div>
  );
}

export default DownloadDirField;
