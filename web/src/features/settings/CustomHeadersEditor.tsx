import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button, Input } from '../../components/ui';
import { normalizeCustomHeaders } from './settingsHelpers';

export interface CustomHeadersEditorProps {
  platformId: string;
  headers?: Record<string, string> | null;
  onChange: (headers: Record<string, string>) => void;
}

interface HeaderRow {
  id: string;
  key: string;
  value: string;
}

let rowSeq = 1;
const makeRow = (key = '', value = ''): HeaderRow => ({ id: `hdr_${rowSeq++}`, key, value });

function entriesFromHeaders(headers: unknown): HeaderRow[] {
  const normalized = normalizeCustomHeaders(headers);
  return Object.entries(normalized).map(([key, value]) => makeRow(key, value));
}

function serializeRows(rows: HeaderRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = String(row.key || '').trim();
    if (!k) continue;
    out[k] = String(row.value ?? '');
  }
  return out;
}

/**
 * Key-value editor for `platforms[].customHeaders` (proxy auth / enterprise gateways).
 * Keeps stable local row IDs so editing keys never steals focus.
 */
export function CustomHeadersEditor({ platformId, headers, onChange }: CustomHeadersEditorProps) {
  const [rows, setRows] = useState<HeaderRow[]>(() => entriesFromHeaders(headers));
  const lastPlatformRef = useRef(platformId);
  const lastSerializedRef = useRef(JSON.stringify(normalizeCustomHeaders(headers)));

  useEffect(() => {
    const incomingJson = JSON.stringify(normalizeCustomHeaders(headers));
    if (lastPlatformRef.current !== platformId || incomingJson !== lastSerializedRef.current) {
      lastPlatformRef.current = platformId;
      lastSerializedRef.current = incomingJson;
      setRows(entriesFromHeaders(headers));
    }
  }, [platformId, headers]);

  const commitRows = (nextRows: HeaderRow[]) => {
    setRows(nextRows);
    const serializedObj = serializeRows(nextRows);
    lastSerializedRef.current = JSON.stringify(serializedObj);
    onChange(serializedObj);
  };

  const handleRowChange = (id: string, field: 'key' | 'value', val: string) => {
    const nextRows = rows.map((row) => (row.id === id ? { ...row, [field]: val } : row));
    commitRows(nextRows);
  };

  const handleAddRow = () => {
    setRows((prev) => [...prev, makeRow('', '')]);
  };

  const handleDeleteRow = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    commitRows(nextRows);
  };

  return (
    <div className="space-y-2.5" data-testid="custom-headers-editor">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-on-surface-variant">
          适用于中转网关、企业代理或额外鉴权头（如 X-Proxy-Token）。
        </p>
        <Button type="button" variant="tonal" size="sm" onClick={handleAddRow}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>添加请求头</span>
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="rounded-[12px] border border-outline-variant/50 bg-app-canvas px-3 py-2.5 text-xs text-on-surface-variant">
          尚未配置自定义请求头
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((row, idx) => (
            <div key={row.id} className="grid grid-cols-1 gap-2 sm:grid-cols-12">
              <Input
                aria-label={`请求头名称 ${idx + 1}`}
                placeholder="Header Name（如 X-Custom-Auth）"
                value={row.key}
                onChange={(e) => handleRowChange(row.id, 'key', e.target.value)}
                className="font-mono text-xs sm:col-span-5"
              />
              <Input
                aria-label={`请求头值 ${idx + 1}`}
                placeholder="Header Value"
                value={row.value}
                onChange={(e) => handleRowChange(row.id, 'value', e.target.value)}
                className="font-mono text-xs sm:col-span-6"
              />
              <div className="flex items-center justify-end sm:col-span-1">
                <Button
                  type="button"
                  variant="text"
                  size="icon-sm"
                  aria-label={`删除请求头 ${row.key || idx + 1}`}
                  onClick={() => handleDeleteRow(row.id)}
                  className="text-on-surface-variant hover:text-error"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default CustomHeadersEditor;
