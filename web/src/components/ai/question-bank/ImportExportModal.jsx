import { useState, useRef } from 'react';
import Button from '../../ui/Button';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ModalDialog } from '../aiShared';
import { FileUp, Loader2, Upload } from 'lucide-react';

const SAMPLE_JSON = JSON.stringify(
  [
    {
      question: '以下哪个协议属于传输层协议？',
      options: 'A. HTTP\nB. TCP\nC. IP\nD. ARP',
      questionType: 'single',
      answer: 'TCP',
      explanation: 'TCP 和 UDP 位于 OSI/TCP-IP 模型的传输层。',
    },
  ],
  null,
  2
);

const SAMPLE_CSV = 'question,options,questionType,answer\n"以下哪个协议属于传输层协议？","A. HTTP\nB. TCP\nC. IP\nD. ARP",single,TCP';

export function downloadExportedQuestions(content, fmt) {
  const blob = new Blob([content], {
    type: fmt === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ai-questions.${fmt}`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function ImportExportModal({
  open,
  targetFolderLabel,
  importing,
  onClose,
  onImport,
}) {
  const [importFormat, setImportFormat] = useState('json');
  const [importContent, setImportContent] = useState('');
  const fileInputRef = useRef(null);

  const handleImportFile = (file) => {
    if (!file) return;
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.csv')) setImportFormat('csv');
    else if (lower.endsWith('.json')) setImportFormat('json');
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setImportContent(reader.result);
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!importContent.trim() || importing) return;
    const ok = await onImport({ format: importFormat, content: importContent });
    if (ok) {
      setImportContent('');
    }
  };

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      title="批量导入题目"
      subtitle={`将导入到：${targetFolderLabel}`}
      maxWidth="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5">
        <div className="flex items-end justify-between gap-3">
          <div className="flex-1 space-y-1">
            <Label>数据格式</Label>
            <Select value={importFormat} onChange={(e) => setImportFormat(e.target.value)} className="h-9 text-xs">
              <option value="json">JSON 数组（question / answer / options / questionType）</option>
              <option value="csv">CSV 表格（表头含 question,answer,options,questionType）</option>
            </Select>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setImportContent(importFormat === 'json' ? SAMPLE_JSON : SAMPLE_CSV)}
          >
            填入示例
          </Button>
        </div>

        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            handleImportFile(e.dataTransfer?.files?.[0]);
          }}
          className="flex items-center justify-between rounded-xl border border-dashed border-line bg-canvas px-4 py-3 text-xs"
        >
          <div className="flex items-center gap-2 text-body">
            <FileUp className="h-4 w-4 text-brand" />
            <span>拖拽 .json / .csv 文件到此处，或选择本地文件</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
            选择文件
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.csv,application/json,text/csv"
            className="hidden"
            onChange={(e) => {
              handleImportFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>

        <textarea
          rows={8}
          required
          placeholder={importFormat === 'json' ? SAMPLE_JSON : SAMPLE_CSV}
          value={importContent}
          onChange={(e) => setImportContent(e.target.value)}
          className="w-full rounded-xl border border-line bg-surface p-3 font-mono text-xs text-ink placeholder:text-faint focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
        />

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button type="submit" size="sm" disabled={importing || !importContent.trim()}>
            {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
            {importing ? '导入中...' : '开始导入'}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}
