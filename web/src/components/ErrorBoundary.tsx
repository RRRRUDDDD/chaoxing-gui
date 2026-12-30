import React from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import Button from './ui/Button';

export interface ErrorBoundaryProps {
  children?: React.ReactNode;
  resetKey?: React.Key | null;
  embedded?: boolean;
}

export interface ErrorBoundaryState {
  error: unknown;
}

class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  handleReload = () => {
    window.location.reload();
  };

  handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    const { embedded = false } = this.props;
    if (!error) return this.props.children;
    const message = error instanceof Error ? error.message : String(error || '发生未知错误');

    const card = (
      <section
        role="alert"
        aria-live="assertive"
        className="w-full max-w-md rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center shadow-md-3"
      >
        <AlertCircle className="mx-auto mb-4 h-8 w-8 text-error" aria-hidden="true" />
        <h1 className="text-lg font-semibold text-on-surface">界面遇到意外错误</h1>
        <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">
          请刷新页面重新加载；后台正在运行的学习任务不会因此中断，刷新后可自动恢复查看。
        </p>
        {message && (
          <p className="mt-3 break-words rounded-lg bg-error-container px-3 py-2 text-left font-mono text-xs leading-relaxed text-on-error-container">
            {message}
          </p>
        )}
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <Button type="button" onClick={this.handleReload}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            刷新页面
          </Button>
          <Button type="button" variant="outline" onClick={this.handleReset}>
            尝试继续
          </Button>
        </div>
      </section>
    );

    if (embedded) {
      return (
        <div
          data-testid="route-error-boundary"
          className="flex h-full min-h-[280px] w-full items-center justify-center p-6"
        >
          {card}
        </div>
      );
    }

    return (
      <main className="flex min-h-dvh items-center justify-center bg-surface-container px-[clamp(1rem,4vw,4rem)] py-12 pt-safe pb-safe">
        {card}
      </main>
    );
  }
}

export { ErrorBoundary };
export default ErrorBoundary;
