import { useId, useRef, useState, type FormEvent } from 'react';
import { Download, FileUp, Upload } from 'lucide-react';
import {
  Button,
  Label,
  ResponsiveSheet,
  SegmentedButton,
  Textarea,
} from '../../components/ui';
import type { QuestionImportFormat, QuestionImportResult } from './questionBankConstants';

const SAMPLE_JSON = JSON.stringify(
  [
    {
      question: '以下哪个协议属于传输层协议？',
      options: 'A. HTTP\nB. TCP\nC. IP\nD. ARP',
      questionType: 'single',
      answer: 'TCP',
      explanation: 'TCP 和 UDP 位于 TCP/IP 模型的传输层。',
      difficulty: 1,
      importance: 2,
    },
  ],
  null,
  2,
);

const SAMPLE_CSV =
  'question,options,questionType,answer\n"以下哪个协议属于传输层协议？","A. HTTP\nB. TCP\nC. IP\nD. ARP",single,TCP';

const FORMAT_OPTIONS: Array<{ value: QuestionImportFormat; label: string }> = [
  { value: 'json', label: 'JSON 格式' },
  { value: 'csv', label: 'CSV 表格' },
];

export function downloadExportedQuestions(content: string, fmt: QuestionImportFormat): void {
  const blob = new Blob([content], {
    type: fmt === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ai-questions.${fmt}`;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface ImportExportSheetProps {
  open: boolean;
  targetFolderLabel?: string;
  importing?: boolean;
  onClose?: () => void;
  onImport?: (payload: { format: QuestionImportFormat; content: string }) => Promise<QuestionImportResult | null> | QuestionImportResult | null;
  onExport?: (fmt: QuestionImportFormat) => void | Promise<unknown>;
}

export function ImportExportSheet({
  open,
  targetFolderLabel = '默认文件夹',
  importing = false,
  onClose,
  onImport,
  onExport,
}: ImportExportSheetProps) {
  const [format, setFormat] = useState<QuestionImportFormat>('json');
  const [content, setContent] = useState<string>('');
  const [lastResult, setLastResult] = useState<QuestionImportResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const contentFieldId = useId();

  const handleReadFile = (file?: File | null) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.csv')) setFormat('csv');
    else if (lower.endsWith('.json')) setFormat('json');
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setContent(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!content.trim() || importing) return;
    const res = await onImport?.({ format, content });
    if (res) {
      setLastResult(res);
      setContent('');
    }
  };

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setLastResult(null);
          onClose?.();
        }
      }}
      title="批量导入与导出"
      description={`当前目标目录：${targetFolderLabel}`}
      desktopVariant="dialog"
      desktopSize="md"
      snapPoints={[0.88]}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-surface-container-low p-3">
          <span className="text-xs font-medium text-on-surface-variant">导出当前目录题目</span>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="tonal" onClick={() => void onExport?.('json')}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              导出 JSON
            </Button>
            <Button type="button" size="sm" variant="outlined" onClick={() => void onExport?.('csv')}>
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              导出 CSV
            </Button>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedButton
              ariaLabel="导入格式"
              size="sm"
              options={FORMAT_OPTIONS}
              value={format}
              onChange={(val) => setFormat(val as QuestionImportFormat)}
            />
            <Button
              type="button"
              size="sm"
              variant="text"
              onClick={() => setContent(format === 'json' ? SAMPLE_JSON : SAMPLE_CSV)}
            >
              填入示例数据
            </Button>
          </div>

          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              handleReadFile(e.dataTransfer?.files?.[0]);
            }}
            className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] border border-dashed border-outline bg-surface-container-low px-4 py-3 text-xs"
          >
            <div className="flex items-center gap-2 text-on-surface-variant">
              <FileUp className="h-4 w-4 text-primary" aria-hidden="true" />
              <span>拖拽 .json / .csv 文件到此处，或从本地选择</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outlined"
              onClick={() => fileInputRef.current?.click()}
            >
              选择文件
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.csv,application/json,text/csv"
              className="hidden"
              onChange={(e) => {
                handleReadFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={contentFieldId}>粘贴导入文本</Label>
            <Textarea
              id={contentFieldId}
              rows={7}
              required
              placeholder={format === 'json' ? SAMPLE_JSON : SAMPLE_CSV}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              className="font-mono text-xs"
            />
          </div>

          {lastResult && (
            <div
              role="status"
              className="rounded-[12px] bg-tertiary-container px-3.5 py-2.5 text-xs font-medium text-on-tertiary-container tnum"
            >
              成功导入 {lastResult.imported ?? 0} 题，跳过重复 {lastResult.skipped ?? 0} 题
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="text" size="sm" onClick={onClose}>
              关闭
            </Button>
            <Button type="submit" size="sm" variant="filled" loading={importing} disabled={!content.trim()}>
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              开始导入
            </Button>
          </div>
        </form>
      </div>
    </ResponsiveSheet>
  );
}

export default ImportExportSheet;
